import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expandSyncLocalPath,
  normalizeRepoSubdir,
  normalizeSyncRepoUrl,
  readGitSyncRuntimeStatus,
  readPublicSyncConfig,
  writeSyncConfig,
  writeSyncSecretToken,
} from '../sync/config-store.mjs';
import { scrubSecretsFromGitOutput } from '../sync/git-runner.mjs';
import {
  acknowledgeMappingConflict,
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
