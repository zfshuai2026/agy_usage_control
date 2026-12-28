import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expandSyncLocalPath,
  expandWorkspaceLocalRoots,
  isBlockedWorkspaceRootPath,
  normalizeRepoSubdir,
  normalizeSyncRepoUrl,
  readGitSyncRuntimeStatus,
  readPublicSyncConfig,
  readSyncSecretToken,
  writeSyncConfig,
  writeSyncSecretToken,
} from '../sync/config-store.mjs';
import {
  buildGitAuthAndProxyArgs,
  isPrivateOrLocalGitHost,
  scrubSecretsFromGitOutput,
} from '../sync/git-runner.mjs';
import {
  acknowledgeMappingConflict,
  discoverWorkspaceBackupRules,
  isSuppressedTiSdkOrJunkDir,
  isTiCcsProjectDir,
  syncDirectoryTree,
  syncRepositoryOnce,
  testRemoteRepository,
} from '../sync/mirror-engine.mjs';
import { createGitSyncScheduler } from '../sync/scheduler.mjs';

function gitExec(cwd, args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, stdio: 'pipe' }
  )
    .toString('utf8')
    .trim();
}

function createBareRepoWithSeed(rootDir) {
  const bareDir = join(rootDir, 'remote.git');
  const seedDir = join(rootDir, 'seed');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  gitExec(bareDir, ['init', '--bare', '-b', 'main']);
  gitExec(seedDir, ['init', '-b', 'main']);
  gitExec(seedDir, ['remote', 'add', 'origin', bareDir]);
  mkdirSync(join(seedDir, 'standards'), { recursive: true });
  mkdirSync(join(seedDir, 'notes'), { recursive: true });
  writeFileSync(join(seedDir, 'standards', 'rule.md'), '# Team Rule v1\n', 'utf8');
  writeFileSync(join(seedDir, 'notes', 'shared.md'), 'Initial shared line\n', 'utf8');
  gitExec(seedDir, ['add', '-A']);
  gitExec(seedDir, ['commit', '-m', 'initial seed']);
  gitExec(seedDir, ['push', '-u', 'origin', 'main']);
  return { bareDir, seedDir };
}

test('sync config-store isolates PAT token from public config and blocks path traversal', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-cfg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(normalizeRepoSubdir('../etc/passwd'), '');
  assert.equal(normalizeRepoSubdir('foo/.git/hooks'), '');
  assert.equal(normalizeRepoSubdir('team-rules/sub/'), 'team-rules/sub');
  assert.equal(
    normalizeSyncRepoUrl('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\remote.git'),
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\remote.git'
  );
  assert.equal(expandSyncLocalPath('/', root), '');
  assert.equal(expandSyncLocalPath('~', root), '');
  assert.equal(expandSyncLocalPath('~/TeamDocs', root), join(root, 'TeamDocs'));

  writeSyncConfig(root, {
    enabled: true,
    repoUrl: 'https://user:leaked_secret@github.com/org/materials.git',
    branch: 'main',
    authMode: 'token',
    mappings: [
      {
        id: 'r1',
        enabled: true,
        mode: 'pull-only',
        repoSubdir: 'standards',
        localPath: '~/Materials/standards',
      },
    ],
  });
  writeSyncSecretToken(root, 'ghp_SUPER_SECRET_PAT_TOKEN_123456');

  const rawCfgText = readFileSync(join(root, 'sync-config.json'), 'utf8');
  assert.equal(rawCfgText.includes('leaked_secret'), false);
  assert.equal(rawCfgText.includes('ghp_SUPER_SECRET_PAT_TOKEN_123456'), false);

  const pub = readPublicSyncConfig(root);
  assert.equal(pub.hasToken, true);
  assert.equal(Object.hasOwn(pub, 'token'), false);
  assert.equal(JSON.stringify(pub).includes('ghp_SUPER_SECRET_PAT_TOKEN_123456'), false);

  const scrubbed = scrubSecretsFromGitOutput(
    'fatal: AUTHORIZATION: basic Z2hwX1NVUEVS https://tok@github.com/org/repo.git ghp_SUPER_SECRET_PAT_TOKEN_123456',
    ['ghp_SUPER_SECRET_PAT_TOKEN_123456']
  );
  assert.equal(scrubbed.includes('ghp_SUPER_SECRET_PAT_TOKEN_123456'), false);
  assert.equal(scrubbed.includes('Z2hwX1NVUEVS'), false);
  assert.equal(scrubbed.includes('tok@'), false);
});

test('pull-only and bi-directional mappings sync cleanly and preserve local edits on merge conflict with backup branch', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { bareDir, seedDir } = createBareRepoWithSeed(root);
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const localStandards = join(homeDir, 'Materials', 'standards');
  const localNotes = join(homeDir, 'Materials', 'notes');

  writeSyncConfig(dataDir, {
    enabled: true,
    repoUrl: bareDir,
    branch: 'main',
    authMode: 'ssh',
    mappings: [
      {
        id: 'pull-std',
        enabled: true,
        mode: 'pull-only',
        repoSubdir: 'standards',
        localPath: localStandards,
      },
      {
        id: 'bidir-notes',
        enabled: true,
        mode: 'bi-directional',
        repoSubdir: 'notes',
        localPath: localNotes,
      },
    ],
  });

  // 1. Initial sync pulls both directories from remote
  const first = await syncRepositoryOnce({ dataDir, homeDir });
  assert.equal(first.ok, true);
  assert.equal(readFileSync(join(localStandards, 'rule.md'), 'utf8'), '# Team Rule v1\n');
  assert.equal(readFileSync(join(localNotes, 'shared.md'), 'utf8'), 'Initial shared line\n');

  // 2. Upstream updates pull-only directory; local edits bi-directional directory (non-conflicting)
  writeFileSync(join(seedDir, 'standards', 'rule.md'), '# Team Rule v2\n', 'utf8');
  gitExec(seedDir, ['add', '-A']);
  gitExec(seedDir, ['commit', '-m', 'upgrade rule to v2']);
  gitExec(seedDir, ['push', 'origin', 'main']);

  writeFileSync(join(localNotes, 'local-added.md'), 'Created locally\n', 'utf8');

  const second = await syncRepositoryOnce({ dataDir, homeDir });
  assert.equal(second.ok, true);
  assert.equal(readFileSync(join(localStandards, 'rule.md'), 'utf8'), '# Team Rule v2\n');

  gitExec(seedDir, ['pull', '--rebase', 'origin', 'main']);
  assert.equal(readFileSync(join(seedDir, 'notes', 'local-added.md'), 'utf8'), 'Created locally\n');

  // 3. Concurrent conflicting edit on notes/shared.md -> MUST preserve local content & push backup branch!
  writeFileSync(join(seedDir, 'notes', 'shared.md'), 'REMOTE CONFLICTING VERSION\n', 'utf8');
  gitExec(seedDir, ['add', '-A']);
  gitExec(seedDir, ['commit', '-m', 'remote conflicting edit']);
  gitExec(seedDir, ['push', 'origin', 'main']);

  const preciousLocalContent = 'PRECIOUS UNSYNCED LOCAL EDIT - NEVER LOSE THIS!\n';
  writeFileSync(join(localNotes, 'shared.md'), preciousLocalContent, 'utf8');

  const conflictRun = await syncRepositoryOnce({ dataDir, homeDir });
  assert.equal(conflictRun.ok, false);
  assert.equal(conflictRun.hasConflict, true);

  // IRON RULE 1: Local working file MUST NOT be overwritten or reset --hard!
  assert.equal(readFileSync(join(localNotes, 'shared.md'), 'utf8'), preciousLocalContent);

  // IRON RULE 2: Backup branch MUST exist on remote and status MUST record conflict!
  const statusAfterConflict = readGitSyncRuntimeStatus(dataDir);
  assert.equal(statusAfterConflict.state, 'conflict');
  assert.equal(statusAfterConflict.conflictCount, 1);
  const backupBranch = statusAfterConflict.conflicts[0]?.backupBranch || '';
  assert.match(backupBranch, /^conflict-backup\//);

  const remoteBranches = gitExec(bareDir, ['branch', '--list']);
  assert.ok(
    remoteBranches.includes(backupBranch),
    `Expected remote bare repo to contain backup branch ${backupBranch}, got: ${remoteBranches}`
  );

  // IRON RULE 3: Acknowledge conflict -> next sync commits and pushes user's resolved local file!
  const resolvedContent = 'MERGED BY USER: REMOTE + PRECIOUS LOCAL\n';
  writeFileSync(join(localNotes, 'shared.md'), resolvedContent, 'utf8');
  const cleared = acknowledgeMappingConflict(dataDir, 'bidir-notes');
  assert.equal(cleared.conflictCount, 0);

  const recoveryRun = await syncRepositoryOnce({ dataDir, homeDir, force: true });
  assert.equal(recoveryRun.ok, true);
  gitExec(seedDir, ['pull', '--rebase', 'origin', 'main']);
  assert.equal(readFileSync(join(seedDir, 'notes', 'shared.md'), 'utf8'), resolvedContent);
});

test('unreachable proxy or timeout triggers silent exponential backoff without throwing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-backoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  mkdirSync(join(homeDir, 'Docs'), { recursive: true });

  // Point proxy to an unused closed local port so git fails immediately with proxy connection refused
  const probe = await testRemoteRepository({
    repoUrl: 'https://github.com/example/unreachable-repo.git',
    branch: 'main',
    authMode: 'token',
    proxyUrl: 'http://127.0.0.1:1',
    timeoutMs: 3000,
  });
  assert.equal(probe.ok, false);
  assert.equal(probe.isTransientNetwork, true);

  writeSyncConfig(dataDir, {
    enabled: true,
    repoUrl: 'https://github.com/example/unreachable-repo.git',
    branch: 'main',
    authMode: 'token',
    proxyMode: 'follow_plugin',
    gitTimeoutMs: 3000,
    mappings: [
      {
        id: 'pull-docs',
        enabled: true,
        mode: 'pull-only',
        repoSubdir: 'docs',
        localPath: join(homeDir, 'Docs'),
      },
    ],
  });

  const scheduler = createGitSyncScheduler({
    dataDir,
    homeDir,
    resolveProxyUrlFn: async () => 'http://127.0.0.1:1',
  });
  t.after(() => scheduler.stop());

  const res = await scheduler.syncNow();
  assert.equal(res.ok, false);
  assert.equal(res.isTransientNetwork, true);
  const st = readGitSyncRuntimeStatus(dataDir);
  assert.equal(st.state, 'backoff');
  assert.ok(st.backoffUntilMs > Date.now());
  assert.equal(existsSync(join(homeDir, 'Docs')), true);
});

test('authorized workspace backup archives TI DSP CCS projects under <member/host>/<project>, skips Debug/Release, preserves local JTAG build files, and restores bidirectionally', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-ccs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bareDir = join(root, 'teamdata_backup.git');
  mkdirSync(bareDir, { recursive: true });
  gitExec(bareDir, ['init', '--bare', '-b', 'main']);

  // Member A on WIN-DSP01 with an authorized ~/TeamProjects workspace containing a CCS Workspace + nested TI DSP CCS project
  const homeA = join(root, 'home-a');
  const dataA = join(root, 'data-a');
  mkdirSync(join(homeA, '.config', 'agy-family'), { recursive: true });
  writeFileSync(
    join(homeA, '.config', 'agy-family', 'client.json'),
    JSON.stringify({ url: 'https://family.example.invalid', memberName: 'zhuangfushuai' }),
    'utf8'
  );

  const wsRootA = join(homeA, 'TeamProjects');
  const ccsWorkspaceDir = join(wsRootA, 'CCS_OBC_Workspace');
  const ccsProjDir = join(ccsWorkspaceDir, 'LLC_3kW_F280049C');
  mkdirSync(join(ccsWorkspaceDir, '.metadata'), { recursive: true });
  writeFileSync(join(ccsWorkspaceDir, '.metadata', 'lock'), 'eclipse-lock', 'utf8');
  mkdirSync(join(ccsProjDir, 'targetConfigs'), { recursive: true });
  mkdirSync(join(ccsProjDir, 'Debug'), { recursive: true });
  mkdirSync(join(ccsProjDir, 'Release'), { recursive: true });

  writeFileSync(join(ccsProjDir, '.ccsproject'), '<projectOptions/>', 'utf8');
  writeFileSync(join(ccsProjDir, '.cproject'), '<cproject/>', 'utf8');
  writeFileSync(join(ccsProjDir, '.project'), '<projectDescription/>', 'utf8');
  writeFileSync(join(ccsProjDir, '28004x_generic_flash_lnk.cmd'), 'MEMORY { PAGE 0 : }', 'utf8');
  writeFileSync(join(ccsProjDir, 'llc_control.syscfg'), '// TI SysConfig\n', 'utf8');
  writeFileSync(join(ccsProjDir, 'targetConfigs', 'TMS320F280049C.ccxml'), '<configurations/>', 'utf8');
  writeFileSync(join(ccsProjDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
  // Build outputs inside Debug/ & Release/ must NEVER be uploaded, yet must remain untouched locally!
  writeFileSync(join(ccsProjDir, 'Debug', 'LLC_3kW_F280049C.out'), 'DSP_BINARY_OUT', 'utf8');
  writeFileSync(join(ccsProjDir, 'Debug', 'main.obj'), 'DSP_OBJ', 'utf8');
  writeFileSync(join(ccsProjDir, 'Release', 'LLC_3kW_F280049C.hex'), 'DSP_HEX', 'utf8');

  assert.equal(isTiCcsProjectDir(ccsProjDir), true);
  assert.equal(isTiCcsProjectDir(ccsWorkspaceDir), false);

  writeSyncConfig(dataA, {
    enabled: true,
    repoUrl: bareDir,
    branch: 'main',
    authMode: 'ssh',
    workspaceBackup: {
      enabled: true,
      localRoot: '~/TeamProjects',
      matchMode: 'all-projects',
      ignoreBuildDirs: ['Debug', 'Release'],
    },
    mappings: [],
  });

  const discovered = discoverWorkspaceBackupRules({
    workspaceBackup: {
      enabled: true,
      localRoot: '~/TeamProjects',
      matchMode: 'all-projects',
      ignoreBuildDirs: ['Debug', 'Release'],
    },
    homeDir: homeA,
    hostName: 'WIN-DSP01.local',
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].isCcsProject, true);
  assert.equal(
    discovered[0].repoSubdir,
    'zhuangfushuai/WIN-DSP01/CCS_OBC_Workspace/LLC_3kW_F280049C'
  );

  // Sync from empty bare remote -> initializes main branch & backs up complete CCS project without Debug/Release/.metadata
  const syncA = await syncRepositoryOnce({
    dataDir: dataA,
    homeDir: homeA,
    hostName: 'WIN-DSP01.local',
  });
  assert.equal(syncA.ok, true);
  // Local Debug/ & Release/ build outputs stay untouched for active CCS JTAG debugging!
  assert.equal(existsSync(join(ccsProjDir, 'Debug', 'LLC_3kW_F280049C.out')), true);
  assert.equal(existsSync(join(ccsProjDir, 'Release', 'LLC_3kW_F280049C.hex')), true);

  // Inspect remote tree directly: must contain .ccsproject, .cmd, main.c, targetConfigs, and ZERO Debug/Release/.metadata!
  const remoteTree = gitExec(bareDir, ['ls-tree', '-r', '--name-only', 'main']);
  assert.ok(
    remoteTree.includes('zhuangfushuai/WIN-DSP01/CCS_OBC_Workspace/LLC_3kW_F280049C/.ccsproject')
  );
  assert.ok(
    remoteTree.includes(
      'zhuangfushuai/WIN-DSP01/CCS_OBC_Workspace/LLC_3kW_F280049C/28004x_generic_flash_lnk.cmd'
    )
  );
  assert.ok(
    remoteTree.includes('zhuangfushuai/WIN-DSP01/CCS_OBC_Workspace/LLC_3kW_F280049C/main.c')
  );
  assert.equal(remoteTree.includes('/Debug/'), false);
  assert.equal(remoteTree.includes('/Release/'), false);
  assert.equal(remoteTree.includes('.metadata'), false);

  // Member B with the SAME CCS project name archives independently without overwriting Member A
  const homeB = join(root, 'home-b');
  const dataB = join(root, 'data-b');
  mkdirSync(join(homeB, '.config', 'agy-family'), { recursive: true });
  writeFileSync(
    join(homeB, '.config', 'agy-family', 'client.json'),
    JSON.stringify({ url: 'https://family.example.invalid', memberName: 'teammate-li' }),
    'utf8'
  );
  const ccsProjB = join(homeB, 'TeamProjects', 'LLC_3kW_F280049C');
  mkdirSync(ccsProjB, { recursive: true });
  writeFileSync(join(ccsProjB, '.ccsproject'), '<projectOptions/>', 'utf8');
  writeFileSync(join(ccsProjB, 'main.c'), '// Teammate Li independent version\n', 'utf8');
  writeSyncConfig(dataB, {
    enabled: true,
    repoUrl: bareDir,
    branch: 'main',
    authMode: 'ssh',
    workspaceBackup: { enabled: true, localRoot: '~/TeamProjects' },
  });
  const syncB = await syncRepositoryOnce({
    dataDir: dataB,
    homeDir: homeB,
    hostName: 'LAB-PC02',
  });
  assert.equal(syncB.ok, true);
  const treeAfterB = gitExec(bareDir, ['ls-tree', '-r', '--name-only', 'main']);
  assert.ok(treeAfterB.includes('teammate-li/LAB-PC02/LLC_3kW_F280049C/main.c'));
  assert.ok(
    treeAfterB.includes('zhuangfushuai/WIN-DSP01/CCS_OBC_Workspace/LLC_3kW_F280049C/main.c')
  );

  // Bidirectional restore: clean reinstall for Member A on WIN-DSP01 restores backed-up CCS project into empty ~/TeamProjects
  const homeARestore = join(root, 'home-a-restore');
  const dataARestore = join(root, 'data-a-restore');
  mkdirSync(join(homeARestore, '.config', 'agy-family'), { recursive: true });
  writeFileSync(
    join(homeARestore, '.config', 'agy-family', 'client.json'),
    JSON.stringify({ url: 'https://family.example.invalid', memberName: 'zhuangfushuai' }),
    'utf8'
  );
  writeSyncConfig(dataARestore, {
    enabled: true,
    repoUrl: bareDir,
    branch: 'main',
    authMode: 'ssh',
    workspaceBackup: { enabled: true, localRoot: '~/TeamProjects' },
  });
  const restoreRes = await syncRepositoryOnce({
    dataDir: dataARestore,
    homeDir: homeARestore,
    hostName: 'WIN-DSP01.local',
  });
  assert.equal(restoreRes.ok, true);
  assert.equal(
    readFileSync(
      join(
        homeARestore,
        'TeamProjects',
        'CCS_OBC_Workspace',
        'LLC_3kW_F280049C',
        'main.c'
      ),
      'utf8'
    ),
    'int main(void) { return 0; }\n'
  );
});

test('TI official SDK suites (C2000Ware, controlSUITE, MotorControl_SDK, ccs*, .tirex, C:\\ti), Downloads/temp/bak junk, and >95MB files are suppressed across multi-root workspaces', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-sdk-suppress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Root path blockers reject C:\ti, D:\ti, ~/ti, ~/Downloads, C2000Ware roots, while allowing semicolon-separated multi-roots
  assert.equal(isBlockedWorkspaceRootPath('C:\\ti', root), true);
  assert.equal(isBlockedWorkspaceRootPath('D:\\ti', root), true);
  assert.equal(isBlockedWorkspaceRootPath(join(root, 'ti'), root), true);
  assert.equal(isBlockedWorkspaceRootPath(join(root, 'Downloads'), root), true);
  assert.equal(isBlockedWorkspaceRootPath(join(root, 'C2000Ware_5_02_00_00'), root), true);
  assert.deepEqual(
    expandWorkspaceLocalRoots('~/DSP_Work_A; ~/Downloads; ~/ti; ~/DSP_Work_B', root),
    [join(root, 'DSP_Work_A'), join(root, 'DSP_Work_B')]
  );

  // 2. Populate authorized workspace roots with BOTH real CCS projects AND massive simulated TI SDK / junk traps
  const workA = join(root, 'DSP_Work_A');
  const workB = join(root, 'DSP_Work_B');

  // Real user CCS project in workA
  const realLlc = join(workA, 'OBC_LLC_3kW_User');
  mkdirSync(realLlc, { recursive: true });
  writeFileSync(join(realLlc, '.ccsproject'), '<projectOptions/>', 'utf8');
  writeFileSync(join(realLlc, 'llc_isr.c'), 'void llc_isr(void) {}\n', 'utf8');

  // Real user CCS project in workB
  const realPfc = join(workB, 'TotemPole_PFC_F280039C');
  mkdirSync(realPfc, { recursive: true });
  writeFileSync(join(realPfc, '.ccsproject'), '<projectOptions/>', 'utf8');
  writeFileSync(join(realPfc, 'pfc_ctrl.c'), 'void pfc_ctrl(void) {}\n', 'utf8');

  // Trap 1: C2000Ware_5_02_00_00 with official .ccsproject example inside
  const trapC2000WareEx = join(
    workA,
    'C2000Ware_5_02_00_00',
    'driverlib',
    'f28004x',
    'examples',
    'epwm_ex1'
  );
  mkdirSync(trapC2000WareEx, { recursive: true });
  writeFileSync(join(trapC2000WareEx, '.ccsproject'), '<projectOptions/>', 'utf8');

  // Trap 2: controlSUITE, MotorControl_SDK, ccs1280 IDE folder, and `ti/` install root
  for (const trapRel of [
    ['controlSUITE', 'development_kits', 'HVPSFB_v1.1'],
    ['MotorControl_SDK_5_01_00_00', 'solutions', 'tmdshvmtrinspin'],
    ['ccs1280', 'ccs', 'eclipse'],
    ['ti', 'c2000', 'example_proj'],
  ]) {
    const p = join(workA, ...trapRel);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, '.ccsproject'), '<projectOptions/>', 'utf8');
  }

  // Trap 3: Renamed custom folder that actually contains `.tirex` or `driverlib` + `device_support`
  const renamedSdk = join(workA, 'TI_Official_Package');
  mkdirSync(join(renamedSdk, '.tirex'), { recursive: true });
  mkdirSync(join(renamedSdk, 'ex_adc'), { recursive: true });
  writeFileSync(join(renamedSdk, 'ex_adc', '.ccsproject'), '<projectOptions/>', 'utf8');

  const renamedWare = join(workB, 'My_Copied_SDK_Tree');
  mkdirSync(join(renamedWare, 'driverlib'), { recursive: true });
  mkdirSync(join(renamedWare, 'device_support', 'ex1'), { recursive: true });
  writeFileSync(join(renamedWare, 'device_support', 'ex1', '.ccsproject'), '<projectOptions/>', 'utf8');

  // Trap 4: Downloads, Temp, and `.bak` / `历史备份` junk directories
  for (const junkName of ['Downloads', 'Temp', 'OBC_LLC_old.bak', '历史备份_2025', 'temp_extract']) {
    const jp = join(workB, junkName);
    mkdirSync(jp, { recursive: true });
    writeFileSync(join(jp, '.ccsproject'), '<projectOptions/>', 'utf8');
  }

  assert.equal(isSuppressedTiSdkOrJunkDir('C2000Ware_5_02_00_00'), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('controlSUITE'), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('MotorControl_SDK_5_01_00_00'), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('ccs1280', join(workA, 'ccs1280')), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('ti', join(workA, 'ti')), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('TI_Official_Package', renamedSdk), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('My_Copied_SDK_Tree', renamedWare), true);
  assert.equal(isSuppressedTiSdkOrJunkDir('OBC_LLC_3kW_User', realLlc), false);

  const rules = discoverWorkspaceBackupRules({
    workspaceBackup: {
      enabled: true,
      localRoot: '~/DSP_Work_A; ~/DSP_Work_B',
      matchMode: 'all-projects',
    },
    homeDir: root,
    hostName: 'DSP-BENCH-01',
  });

  // ONLY the 2 genuine user projects are discovered; ALL 10 TI SDK / toolchain / junk traps are pruned at depth-0!
  assert.deepEqual(
    rules.map((r) => r.repoSubdir).sort(),
    [
      'DSP-BENCH-01/OBC_LLC_3kW_User',
      'DSP-BENCH-01/TotemPole_PFC_F280039C',
    ]
  );

  // 3. Oversize file guard: files > maxFileSizeBytes are skipped during upload AND preserved untouched locally during reverse sync
  const mirrorSample = join(root, 'mirror-sample');
  writeFileSync(join(realLlc, 'huge_scope_capture.wfm'), 'X'.repeat(4096), 'utf8');
  syncDirectoryTree(realLlc, mirrorSample, {
    deleteExtraneous: true,
    maxFileSizeBytes: 1024,
  });
  assert.equal(existsSync(join(mirrorSample, 'llc_isr.c')), true);
  assert.equal(existsSync(join(mirrorSample, 'huge_scope_capture.wfm')), false);

  // Reverse sync (mirror -> local) must NOT delete the local oversize waveform file!
  syncDirectoryTree(mirrorSample, realLlc, {
    deleteExtraneous: true,
    maxFileSizeBytes: 1024,
  });
  assert.equal(existsSync(join(realLlc, 'huge_scope_capture.wfm')), true);
});

test('GitLab provider isolates glpat token from GitHub token, uses oauth2:<token> HTTP Basic auth, supports self-signed TLS toggle, and bypasses external proxy for LAN GitLab', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-gitsync-gitlab-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');

  // 1. Dual-provider credential isolation: saving GitLab token must NEVER overwrite GitHub plugin-update token
  writeSyncSecretToken(dataDir, 'ghp_GITHUB_UPDATE_TOKEN_AAA111', {
    provider: 'github',
    home: homeDir,
    mirrorToShared: true,
  });
  writeSyncSecretToken(dataDir, 'glpat-GITLAB_BACKUP_TOKEN_BBB222', {
    provider: 'gitlab',
    home: homeDir,
    mirrorToShared: true,
  });

  assert.equal(
    readSyncSecretToken(dataDir, { provider: 'github', home: homeDir }),
    'ghp_GITHUB_UPDATE_TOKEN_AAA111'
  );
  assert.equal(
    readSyncSecretToken(dataDir, { provider: 'gitlab', home: homeDir }),
    'glpat-GITLAB_BACKUP_TOKEN_BBB222'
  );

  writeSyncConfig(dataDir, {
    enabled: true,
    provider: 'gitlab',
    repoUrl: 'http://192.168.10.88:8929/pe-team/dsp-backup.git',
    tlsVerify: false,
  });

  const pub = readPublicSyncConfig(dataDir, { home: homeDir });
  assert.equal(pub.provider, 'gitlab');
  assert.equal(pub.hasGithubToken, true);
  assert.equal(pub.hasGitlabToken, true);
  assert.equal(pub.hasToken, true);
  assert.equal(JSON.stringify(pub).includes('ghp_GITHUB_UPDATE_TOKEN_AAA111'), false);
  assert.equal(JSON.stringify(pub).includes('glpat-GITLAB_BACKUP_TOKEN_BBB222'), false);

  // 2. LAN host detection, proxy bypass, self-signed TLS flag, and oauth2:<token> vs x-access-token:<token>
  assert.equal(isPrivateOrLocalGitHost('http://192.168.10.88:8929/pe/backup.git'), true);
  assert.equal(isPrivateOrLocalGitHost('http://10.0.5.12/pe/backup.git'), true);
  assert.equal(isPrivateOrLocalGitHost('https://gitlab.pe.local/pe/backup.git'), true);
  assert.equal(isPrivateOrLocalGitHost('http://gitlab/pe/backup.git'), true);
  assert.equal(isPrivateOrLocalGitHost('https://github.com/zfshuai2026/teamdata_backup.git'), false);
  assert.equal(isPrivateOrLocalGitHost('https://gitlab.com/org/cloud-repo.git'), false);

  const glArgs = buildGitAuthAndProxyArgs({
    repoUrl: 'https://192.168.10.88:8443/pe/backup.git',
    provider: 'gitlab',
    authMode: 'token',
    token: 'glpat-SECRET123',
    proxyUrl: 'http://127.0.0.1:10808',
    tlsVerify: false,
  });
  assert.equal(glArgs.bypassLanProxy, true);
  assert.equal(glArgs.prefixArgs.includes('http.proxy='), true);
  assert.equal(
    glArgs.prefixArgs.includes('http.https://192.168.10.88:8443/.sslVerify=false'),
    true
  );
  const expectedGlB64 = Buffer.from('oauth2:glpat-SECRET123', 'utf8').toString('base64');
  assert.equal(
    glArgs.prefixArgs.includes(
      `http.https://192.168.10.88:8443/.extraheader=Authorization: Basic ${expectedGlB64}`
    ),
    true
  );

  // 3. End-to-end real `git ls-remote` against a local HTTP GitLab Smart-HTTP mock server with dead proxyUrl
  const fakeSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const expectedHeader = `Basic ${Buffer.from('oauth2:glpat-LIVE_LOCAL_777', 'utf8').toString('base64')}`;
  let receivedAuth = '';

  const pktLine = (str) => {
    const buf = Buffer.from(str, 'utf8');
    const lenHex = (buf.length + 4).toString(16).padStart(4, '0');
    return Buffer.concat([Buffer.from(lenHex, 'ascii'), buf]);
  };

  const srv = createServer((req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    if (receivedAuth !== expectedHeader) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitLab"' });
      res.end('HTTP Basic: Access denied\n');
      return;
    }
    if (String(req.url || '').includes('/info/refs?service=git-upload-pack')) {
      const body = Buffer.concat([
        pktLine('# service=git-upload-pack\n'),
        Buffer.from('0000', 'ascii'),
        pktLine(`${fakeSha} HEAD\0multi_ack thin-pack side-band side-band-64k ofs-delta\n`),
        pktLine(`${fakeSha} refs/heads/main\n`),
        Buffer.from('0000', 'ascii'),
      ]);
      res.writeHead(200, {
        'Content-Type': 'application/x-git-upload-pack-advertisement',
        'Cache-Control': 'no-cache',
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  // Note: proxyUrl points to closed port 127.0.0.1:1 — proves LAN GitLab automatically bypasses external proxy!
  const probeOk = await testRemoteRepository({
    repoUrl: `http://127.0.0.1:${port}/pe-team/dsp-backup.git`,
    provider: 'gitlab',
    branch: 'main',
    authMode: 'token',
    token: 'glpat-LIVE_LOCAL_777',
    proxyUrl: 'http://127.0.0.1:1',
    timeoutMs: 8000,
  });
  assert.equal(probeOk.ok, true, `Expected ls-remote ok, got: ${probeOk.error}`);
  assert.equal(probeOk.remoteSha, fakeSha);
  assert.equal(receivedAuth, expectedHeader);
});
