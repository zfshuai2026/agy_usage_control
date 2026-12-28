/**
 * @fileoverview GitHub 静默资料同步镜像与无损冲突保护引擎 (`sync/mirror-engine.mjs`)。
 *
 * 支持策略：
 * 1. `pull-only`：通过 `git ls-remote` 轻量检测远端分支 SHA 变更，按需拉取并单向同步 `<repoSubdir>` -> `<localPath>`；
 * 2. `bi-directional`：本地目录变更防抖后提交至隔离镜像仓，`fetch` + `rebase` + `push` 双向同步。
 *
 * 防丢数据铁律：
 * - 一旦 `bi-directional` 发生合并冲突，立即执行 `git rebase --abort`，从本地提交创建 `conflict-backup/<host>-<timestamp>` 备份分支
 *   （并尽力推送至远端备份分支），**严禁覆盖或回滚用户 `<localPath>` 目录中的任何未合并文件**，同时将规则置为 `conflict` 暂停态，
 *   驱动面板与悬浮胶囊亮起冲突告警。
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import {
  DEFAULT_IGNORED_BUILD_DIRS,
  expandSyncLocalPath,
  normalizeRepoSubdir,
  readGitSyncRuntimeStatus,
  readSyncConfig,
  readSyncSecretToken,
  resolveWorkspaceOwnerPrefix,
  sanitizeArchiveSegment,
  writeGitSyncRuntimeStatus,
} from './config-store.mjs';
import { runGitCommand } from './git-runner.mjs';

const IGNORED_SYNC_ENTRY_NAMES = new Set([
  '.git',
  '.DS_Store',
  'Thumbs.db',
  '.metadata',
  'RemoteSystemsTempFiles',
  'node_modules',
]);

/**
 * 识别一个目录是否为完整的 TI DSP Code Composer Studio (CCS) 工程根目录。
 * 覆盖 CCS v3.3 (`*.pjt`)、CCS v4~v12 Eclipse CDT (`.ccsproject` / `.cproject` + `.project`) 及 CCS v20+ Theia 工程。
 */
export function isTiCcsProjectDir(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return false;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  let hasCcsProject = false;
  let hasCProject = false;
  let hasDotProject = false;
  let hasLegacyPjt = false;
  let hasTiLinkerOrCfg = false;
  let hasTargetConfigsDir = false;

  for (const ent of entries) {
    const name = ent.name;
    const lower = name.toLowerCase();
    if (ent.isFile()) {
      if (lower === '.ccsproject') hasCcsProject = true;
      else if (lower === '.cproject') hasCProject = true;
      else if (lower === '.project') hasDotProject = true;
      else if (lower.endsWith('.pjt')) hasLegacyPjt = true;
      else if (
        lower.endsWith('.cmd') ||
        lower.endsWith('.syscfg') ||
        lower.endsWith('.ccxml') ||
        lower.endsWith('.gel')
      ) {
        hasTiLinkerOrCfg = true;
      }
    } else if (ent.isDirectory() && lower === 'targetconfigs') {
      hasTargetConfigsDir = true;
    }
  }

  if (hasCcsProject || hasLegacyPjt) return true;
  if (hasCProject && hasDotProject) return true;
  if (hasDotProject && (hasTiLinkerOrCfg || hasTargetConfigsDir)) return true;
  if (hasTargetConfigsDir && hasTiLinkerOrCfg) return true;
  if (hasDotProject) {
    try {
      const projXml = readFileSync(join(dirPath, '.project'), 'utf8').slice(0, 16384);
      if (/ti\.ccstudio|com\.ti\.|org\.eclipse\.cdt/i.test(projXml)) {
        return true;
      }
    } catch {}
  }
  return false;
}

function buildIgnoredDirLowerSet(ignoredDirNames) {
  const out = new Set();
  if (Array.isArray(ignoredDirNames)) {
    for (const item of ignoredDirNames) {
      const key = String(item ?? '').trim().toLowerCase();
      if (key) out.add(key);
    }
  }
  return out;
}

function shouldIgnoreSyncEntry(name, isDir, ignoredDirLower) {
  if (IGNORED_SYNC_ENTRY_NAMES.has(name)) return true;
  if (isDir && ignoredDirLower && ignoredDirLower.has(name.toLowerCase())) {
    return true;
  }
  return false;
}

function formatBackupTimestamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function sanitizeHostSlug(rawHost = hostname()) {
  const clean = String(rawHost || 'host')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
  return clean || 'host';
}

export function resolveMirrorDir(dataDir, repoUrl, branch) {
  const digest = createHash('sha256')
    .update(`${String(repoUrl || '').trim()}|${String(branch || 'main').trim()}`)
    .digest('hex')
    .slice(0, 16);
  return join(dataDir, 'git-sync', 'mirrors', digest);
}

function filesAreIdentical(fileA, fileB) {
  try {
    const stA = lstatSync(fileA);
    const stB = lstatSync(fileB);
    if (!stA.isFile() || !stB.isFile()) return false;
    if (stA.size !== stB.size) return false;
    return readFileSync(fileA).equals(readFileSync(fileB));
  } catch {
    return false;
  }
}

/**
 * 递归同步目录树（自动跳过 `.git`、符号链接以及工程指定的 `Debug/`、`Release/` 等编译输出目录；
 * 且在反向同步清理多余文件时同样保护本地 `Debug/`、`Release/` 不被误删，确保不影响正在进行的 CCS JTAG 调试）。
 *
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {{ deleteExtraneous?: boolean, ignoredDirNames?: string[] }} [options]
 * @returns {{ copied: number, deleted: number }}
 */
export function syncDirectoryTree(
  srcDir,
  dstDir,
  { deleteExtraneous = true, ignoredDirNames = null } = {}
) {
  let copied = 0;
  let deleted = 0;
  const ignoredDirLower = buildIgnoredDirLowerSet(ignoredDirNames);

  if (!existsSync(srcDir)) {
    if (deleteExtraneous && existsSync(dstDir)) {
      for (const entry of readdirSync(dstDir)) {
        const dstPath = join(dstDir, entry);
        let isDir = false;
        try {
          isDir = lstatSync(dstPath).isDirectory();
        } catch {}
        if (shouldIgnoreSyncEntry(entry, isDir, ignoredDirLower)) continue;
        rmSync(dstPath, { recursive: true, force: true });
        deleted += 1;
      }
    }
    return { copied, deleted };
  }

  mkdirSync(dstDir, { recursive: true });
  const srcEntries = readdirSync(srcDir, { withFileTypes: true });
  const seenNames = new Set();

  for (const entry of srcEntries) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const lst = lstatSync(srcPath);
    if (lst.isSymbolicLink()) continue;
    if (shouldIgnoreSyncEntry(entry.name, lst.isDirectory(), ignoredDirLower)) continue;
    seenNames.add(entry.name);

    if (lst.isDirectory()) {
      if (existsSync(dstPath) && !lstatSync(dstPath).isDirectory()) {
        rmSync(dstPath, { recursive: true, force: true });
      }
      const sub = syncDirectoryTree(srcPath, dstPath, { deleteExtraneous, ignoredDirNames });
      copied += sub.copied;
      deleted += sub.deleted;
    } else if (lst.isFile()) {
      if (existsSync(dstPath) && lstatSync(dstPath).isDirectory()) {
        rmSync(dstPath, { recursive: true, force: true });
      }
      if (!existsSync(dstPath) || !filesAreIdentical(srcPath, dstPath)) {
        mkdirSync(dirname(dstPath), { recursive: true });
        copyFileSync(srcPath, dstPath);
        copied += 1;
      }
    }
  }

  if (deleteExtraneous && existsSync(dstDir)) {
    for (const dstEntry of readdirSync(dstDir)) {
      if (seenNames.has(dstEntry)) continue;
      const dstPath = join(dstDir, dstEntry);
      let isDir = false;
      try {
        isDir = lstatSync(dstPath).isDirectory();
      } catch {}
      if (shouldIgnoreSyncEntry(dstEntry, isDir, ignoredDirLower)) continue;
      rmSync(dstPath, { recursive: true, force: true });
      deleted += 1;
    }
  }

  return { copied, deleted };
}

function makeWorkspaceRuleId(repoSubdir) {
  const digest = createHash('sha1').update(String(repoSubdir)).digest('hex').slice(0, 10);
  return `ws-${digest}`;
}

/**
 * 在用户显式授权的单一团队工作根目录内自动发现工程（优先深度识别完整 TI DSP CCS 工程，同时支持普通工程子目录），
 * 按 `<成员/主机名>/<工程名>` 映射为独立的 `bi-directional` 双向备份单元。
 */
export function discoverWorkspaceBackupRules({
  workspaceBackup,
  homeDir = homedir(),
  hostName = hostname(),
  mirrorDir = '',
  prevRules = {},
  maxDepth = 3,
} = {}) {
  if (!workspaceBackup || !workspaceBackup.enabled) return [];
  const absRoot = expandSyncLocalPath(workspaceBackup.localRoot, homeDir);
  if (!absRoot) return [];

  const ownerPrefix = resolveWorkspaceOwnerPrefix({
    configOwnerPrefix: workspaceBackup.ownerPrefix,
    homeDir,
    hostName,
  });
  if (!ownerPrefix) return [];

  const ignoreBuildDirs = Array.isArray(workspaceBackup.ignoreBuildDirs)
    ? workspaceBackup.ignoreBuildDirs
    : [...DEFAULT_IGNORED_BUILD_DIRS];
  const ignoredDirLower = buildIgnoredDirLowerSet(ignoreBuildDirs);
  const matchCcsOnly = workspaceBackup.matchMode === 'ccs-only';
  const rulesBySubdir = new Map();

  const registerProjectRule = (relPosixPath, absDir, isCcsProject) => {
    const repoSubdir = normalizeRepoSubdir(posix.join(ownerPrefix, relPosixPath));
    if (!repoSubdir || rulesBySubdir.has(repoSubdir)) return;
    rulesBySubdir.set(repoSubdir, {
      id: makeWorkspaceRuleId(repoSubdir),
      enabled: true,
      mode: 'bi-directional',
      isWorkspaceProject: true,
      isCcsProject: Boolean(isCcsProject),
      repoSubdir,
      localPath: absDir,
      absLocalPath: absDir,
      ignoreBuildDirs,
    });
  };

  if (existsSync(absRoot)) {
    if (isTiCcsProjectDir(absRoot)) {
      const rootSlug = sanitizeArchiveSegment(basename(absRoot), 'ccs-project');
      registerProjectRule(rootSlug, absRoot, true);
    } else {
      const scanNestedCcs = (dirPath, relParts, depth) => {
        if (depth > maxDepth) return 0;
        let entries;
        try {
          entries = readdirSync(dirPath, { withFileTypes: true });
        } catch {
          return 0;
        }
        let foundCount = 0;
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          if (ent.name.startsWith('.')) continue;
          if (shouldIgnoreSyncEntry(ent.name, true, ignoredDirLower)) continue;
          const childAbs = join(dirPath, ent.name);
          try {
            if (lstatSync(childAbs).isSymbolicLink()) continue;
          } catch {
            continue;
          }
          const nextParts = [...relParts, ent.name];
          if (isTiCcsProjectDir(childAbs)) {
            registerProjectRule(nextParts.join('/'), childAbs, true);
            foundCount += 1;
          } else {
            const nestedFound = scanNestedCcs(childAbs, nextParts, depth + 1);
            foundCount += nestedFound;
            if (depth === 1 && nestedFound === 0 && !matchCcsOnly) {
              registerProjectRule(ent.name, childAbs, false);
            }
          }
        }
        return foundCount;
      };
      scanNestedCcs(absRoot, [], 1);
    }
  }

  // 远端双向恢复：若镜像仓 `<ownerPrefix>/` 下已有备份工程且本机尚未存在（非本机已同步后主动移走），自动加入拉取恢复队列
  if (mirrorDir && !isTiCcsProjectDir(absRoot)) {
    const mirrorOwnerDir = join(mirrorDir, ownerPrefix);
    if (existsSync(mirrorOwnerDir)) {
      const scanRemoteProjects = (dirPath, relParts, depth) => {
        if (depth > maxDepth) return;
        let entries;
        try {
          entries = readdirSync(dirPath, { withFileTypes: true });
        } catch {
          return;
        }
        const looksLikeLeafProject =
          depth >= 1 &&
          (isTiCcsProjectDir(dirPath) ||
            entries.some((e) => e.isFile() && !IGNORED_SYNC_ENTRY_NAMES.has(e.name)));
        if (looksLikeLeafProject && relParts.length > 0) {
          if (!matchCcsOnly || isTiCcsProjectDir(dirPath)) {
            const relPosix = relParts.join('/');
            const repoSubdir = normalizeRepoSubdir(posix.join(ownerPrefix, relPosix));
            if (repoSubdir && !rulesBySubdir.has(repoSubdir)) {
              const ruleId = makeWorkspaceRuleId(repoSubdir);
              const targetAbs = join(absRoot, ...relParts);
              if (!existsSync(targetAbs) && !prevRules?.[ruleId]?.lastSha) {
                registerProjectRule(relPosix, targetAbs, isTiCcsProjectDir(dirPath));
              }
            }
          }
          return;
        }
        for (const ent of entries) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          if (shouldIgnoreSyncEntry(ent.name, true, ignoredDirLower)) continue;
          scanRemoteProjects(join(dirPath, ent.name), [...relParts, ent.name], depth + 1);
        }
      };
      scanRemoteProjects(mirrorOwnerDir, [], 0);
    }
  }

  return [...rulesBySubdir.values()];
}

function parseLsRemoteHeadSha(stdout, branch) {
  const targetRef = `refs/heads/${branch}`;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/);
    if (/^[0-9a-f]{40}$/i.test(sha) && (!ref || ref === targetRef || ref === 'HEAD')) {
      return sha.toLowerCase();
    }
  }
  return '';
}

/**
 * 轻量探测远端仓库连通性与目标分支最新 SHA（`git ls-remote`）。
 */
export async function testRemoteRepository({
  repoUrl,
  branch = 'main',
  authMode = 'token',
  token = '',
  proxyUrl = '',
  timeoutMs = 15_000,
  gitBinary = 'git',
} = {}) {
  if (!repoUrl) {
    return { ok: false, error: 'Missing repository URL' };
  }
  const res = await runGitCommand(
    ['ls-remote', '--heads', repoUrl, `refs/heads/${branch}`],
    {
      timeoutMs,
      repoUrl,
      authMode,
      token,
      proxyUrl,
      gitBinary,
    }
  );
  if (!res.ok) {
    return {
      ok: false,
      timedOut: res.timedOut,
      isTransientNetwork: res.isTransientNetwork,
      error: res.stderr || (res.timedOut ? `Git ls-remote timed out (${timeoutMs}ms)` : 'Git ls-remote failed'),
    };
  }
  const remoteSha = parseLsRemoteHeadSha(res.stdout, branch);
  return {
    ok: true,
    remoteSha,
    emptyRemoteBranch: !remoteSha,
  };
}

async function ensureMirrorInitialized({
  mirrorDir,
  repoUrl,
  branch,
  gitOpts,
}) {
  const dotGit = join(mirrorDir, '.git');
  if (!existsSync(dotGit)) {
    mkdirSync(mirrorDir, { recursive: true });
    const initRes = await runGitCommand(['init', '-b', branch], { ...gitOpts, cwd: mirrorDir });
    if (!initRes.ok) {
      // Fallback for older Git versions without `init -b`
      const fallbackInit = await runGitCommand(['init'], { ...gitOpts, cwd: mirrorDir });
      if (!fallbackInit.ok) {
        throw new Error(fallbackInit.stderr || 'Failed to initialize git mirror');
      }
      await runGitCommand(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], {
        ...gitOpts,
        cwd: mirrorDir,
      });
    }
  }
  // Ensure deterministic fallback committer identity, disable interactive GPG signing, and preserve
  // exact LF/CRLF file bytes across macOS, Linux, and Windows inside the isolated mirror.
  await runGitCommand(['config', 'user.name', 'AGY Silent Sync'], { ...gitOpts, cwd: mirrorDir });
  await runGitCommand(['config', 'user.email', 'agy-sync@users.noreply.github.com'], {
    ...gitOpts,
    cwd: mirrorDir,
  });
  await runGitCommand(['config', 'commit.gpgsign', 'false'], { ...gitOpts, cwd: mirrorDir });
  await runGitCommand(['config', 'core.autocrlf', 'false'], { ...gitOpts, cwd: mirrorDir });
  await runGitCommand(['config', 'core.quotepath', 'false'], { ...gitOpts, cwd: mirrorDir });

  const remoteRes = await runGitCommand(['remote', 'get-url', 'origin'], {
    ...gitOpts,
    cwd: mirrorDir,
  });
  if (!remoteRes.ok) {
    await runGitCommand(['remote', 'add', 'origin', repoUrl], { ...gitOpts, cwd: mirrorDir });
  } else if (remoteRes.stdout.trim() !== repoUrl) {
    await runGitCommand(['remote', 'set-url', 'origin', repoUrl], { ...gitOpts, cwd: mirrorDir });
  }
}

async function readMirrorHeadSha(mirrorDir, gitOpts) {
  const res = await runGitCommand(['rev-parse', '--verify', 'HEAD'], {
    ...gitOpts,
    cwd: mirrorDir,
  });
  return res.ok ? res.stdout.trim().toLowerCase() : '';
}

/**
 * 解除指定规则的冲突暂停状态（用户确认本地冲突已处理后调用）。
 */
export function acknowledgeMappingConflict(dataDir, ruleId = '') {
  const cur = readGitSyncRuntimeStatus(dataDir);
  const cleanId = String(ruleId || '').trim();
  const nextConflicts = cleanId
    ? cur.conflicts.filter((c) => String(c?.ruleId || '') !== cleanId)
    : [];
  const nextRules = { ...(cur.rules || {}) };
  for (const [id, rState] of Object.entries(nextRules)) {
    if (!cleanId || id === cleanId) {
      if (rState?.status === 'conflict') {
        nextRules[id] = {
          ...rState,
          status: 'idle',
          conflictBranch: '',
          conflictFiles: [],
          lastError: '',
        };
      }
    }
  }
  const nextState = nextConflicts.length > 0 ? 'conflict' : cur.enabled ? 'idle' : 'disabled';
  return writeGitSyncRuntimeStatus(dataDir, {
    state: nextState,
    conflicts: nextConflicts,
    rules: nextRules,
  });
}

/**
 * 执行一次完整的仓库静默同步周期（支持后台定时轮询、文件变更防抖触发与面板手动「立即同步」）。
 */
export async function syncRepositoryOnce({
  dataDir,
  homeDir = homedir(),
  hostName = hostname(),
  resolveProxyUrlFn = null,
  force = false,
  nowMs = Date.now(),
  gitBinary = 'git',
} = {}) {
  const config = readSyncConfig(dataDir);
  const prevStatus = readGitSyncRuntimeStatus(dataDir);

  if (!config.enabled || !config.repoUrl) {
    const disabledStatus = writeGitSyncRuntimeStatus(dataDir, {
      enabled: Boolean(config.enabled && config.repoUrl),
      state: 'disabled',
      backoffUntilMs: 0,
    });
    return { ok: true, skipped: true, reason: 'disabled', status: disabledStatus };
  }

  const explicitMappings = config.mappings
    .map((m) => ({
      ...m,
      repoSubdir: normalizeRepoSubdir(m.repoSubdir),
      absLocalPath: expandSyncLocalPath(m.localPath, homeDir),
      ignoreBuildDirs: null,
    }))
    .filter((m) => m.enabled && m.repoSubdir && m.absLocalPath);

  const absWorkspaceRoot = config.workspaceBackup?.enabled
    ? expandSyncLocalPath(config.workspaceBackup.localRoot, homeDir)
    : '';
  if (absWorkspaceRoot && !existsSync(absWorkspaceRoot)) {
    try {
      mkdirSync(absWorkspaceRoot, { recursive: true });
    } catch {}
  }

  const mirrorDir = resolveMirrorDir(dataDir, config.repoUrl, config.branch);
  const initialWsRules = absWorkspaceRoot
    ? discoverWorkspaceBackupRules({
        workspaceBackup: config.workspaceBackup,
        homeDir,
        hostName,
        mirrorDir: existsSync(mirrorDir) ? mirrorDir : '',
        prevRules: prevStatus.rules || {},
      })
    : [];

  const mergeActiveRules = (wsRules) => {
    const bySubdir = new Map();
    for (const m of explicitMappings) bySubdir.set(m.repoSubdir, m);
    for (const w of wsRules) {
      if (!bySubdir.has(w.repoSubdir)) bySubdir.set(w.repoSubdir, w);
    }
    return [...bySubdir.values()];
  };

  let activeMappings = mergeActiveRules(initialWsRules);

  if (activeMappings.length === 0 && !absWorkspaceRoot) {
    const idleStatus = writeGitSyncRuntimeStatus(dataDir, {
      enabled: true,
      state: prevStatus.conflicts.length > 0 ? 'conflict' : 'idle',
      lastPollAtMs: nowMs,
      lastError: '',
    });
    return { ok: true, skipped: true, reason: 'no_active_mappings', status: idleStatus };
  }

  const token =
    config.authMode === 'token'
      ? readSyncSecretToken(dataDir, {
          home: homeDir,
          allowSharedFallback: Boolean(homeDir),
        })
      : '';
  let proxyUrl = '';
  if (config.proxyMode === 'follow_plugin' && typeof resolveProxyUrlFn === 'function') {
    try {
      let targetHost = 'github.com';
      try {
        targetHost = new URL(config.repoUrl).hostname || 'github.com';
      } catch {}
      proxyUrl = (await resolveProxyUrlFn(targetHost)) || '';
    } catch {
      proxyUrl = '';
    }
  }

  const gitOpts = {
    timeoutMs: config.gitTimeoutMs,
    repoUrl: config.repoUrl,
    authMode: config.authMode,
    token,
    proxyUrl,
    gitBinary,
  };

  // 1. 轻量 ls-remote 检测远端分支 SHA
  const probe = await testRemoteRepository({
    repoUrl: config.repoUrl,
    branch: config.branch,
    authMode: config.authMode,
    token,
    proxyUrl,
    timeoutMs: config.gitTimeoutMs,
    gitBinary,
  });

  if (!probe.ok) {
    return {
      ok: false,
      isTransientNetwork: Boolean(probe.isTransientNetwork),
      timedOut: Boolean(probe.timedOut),
      error: probe.error,
      status: prevStatus,
    };
  }

  const remoteSha = probe.remoteSha || '';
  await ensureMirrorInitialized({
    mirrorDir,
    repoUrl: config.repoUrl,
    branch: config.branch,
    gitOpts,
  });

  const nextRules = { ...(prevStatus.rules || {}) };
  const activeConflictsMap = new Map(
    (prevStatus.conflicts || []).map((c) => [String(c.ruleId || ''), c])
  );

  const hasBiDirRules =
    Boolean(absWorkspaceRoot) ||
    activeMappings.some((m) => m.mode === 'bi-directional' && !activeConflictsMap.has(m.id));
  const allPullRulesUpToDate =
    !force &&
    !hasBiDirRules &&
    Boolean(remoteSha) &&
    remoteSha === prevStatus.lastRemoteSha &&
    activeMappings
      .filter((m) => m.mode === 'pull-only')
      .every(
        (m) => nextRules[m.id]?.lastSha === remoteSha && existsSync(m.absLocalPath)
      );

  if (allPullRulesUpToDate) {
    const quickStatus = writeGitSyncRuntimeStatus(dataDir, {
      enabled: true,
      state: activeConflictsMap.size > 0 ? 'conflict' : 'synced',
      lastPollAtMs: nowMs,
      backoffUntilMs: 0,
      lastError: '',
      conflicts: [...activeConflictsMap.values()],
      rules: nextRules,
    });
    return { ok: true, skipped: true, reason: 'up_to_date', remoteSha, status: quickStatus };
  }

  // 2. 若镜像仓尚未有初始 HEAD 且远端已有提交，先拉取建立基线提交
  let mirrorHeadSha = await readMirrorHeadSha(mirrorDir, gitOpts);
  if (!mirrorHeadSha && remoteSha) {
    const initFetch = await runGitCommand(
      ['fetch', '--prune', 'origin', `+refs/heads/${config.branch}:refs/remotes/origin/${config.branch}`],
      { ...gitOpts, cwd: mirrorDir }
    );
    if (!initFetch.ok) {
      return {
        ok: false,
        isTransientNetwork: initFetch.isTransientNetwork,
        timedOut: initFetch.timedOut,
        error: initFetch.stderr || 'Initial git fetch failed',
        status: prevStatus,
      };
    }
    const coRes = await runGitCommand(
      ['checkout', '-B', config.branch, `refs/remotes/origin/${config.branch}`],
      { ...gitOpts, cwd: mirrorDir }
    );
    if (!coRes.ok) {
      return { ok: false, isTransientNetwork: false, error: coRes.stderr, status: prevStatus };
    }
    mirrorHeadSha = await readMirrorHeadSha(mirrorDir, gitOpts);
    if (absWorkspaceRoot) {
      activeMappings = mergeActiveRules(
        discoverWorkspaceBackupRules({
          workspaceBackup: config.workspaceBackup,
          homeDir,
          hostName,
          mirrorDir,
          prevRules: prevStatus.rules || {},
        })
      );
    }
  }

  // 3. 处理 bi-directional 本地修改暂存与提交
  const stagedBiDirRules = [];
  for (const rule of activeMappings) {
    if (rule.mode !== 'bi-directional') continue;
    if (activeConflictsMap.has(rule.id)) continue;

    const mirrorSubdir = join(mirrorDir, rule.repoSubdir);
    const hasSyncedBefore = Boolean(nextRules[rule.id]?.lastSha);
    if (existsSync(rule.absLocalPath)) {
      // 首次初始化时采用非破坏合并拷贝（不删除远端已有文件），常规稳态同步时完整镜像增删改（始终忽略并保护 Debug/Release）
      syncDirectoryTree(rule.absLocalPath, mirrorSubdir, {
        deleteExtraneous: hasSyncedBefore,
        ignoredDirNames: rule.ignoreBuildDirs || null,
      });
      await runGitCommand(['add', '-A', '--', rule.repoSubdir], { ...gitOpts, cwd: mirrorDir });
    }
    stagedBiDirRules.push(rule);
  }

  let hasLocalCommit = false;
  let localCommitSha = '';
  if (stagedBiDirRules.length > 0) {
    const statusRes = await runGitCommand(['status', '--porcelain'], {
      ...gitOpts,
      cwd: mirrorDir,
    });
    if (statusRes.ok && statusRes.stdout.trim().length > 0) {
      const subdirsLabel = stagedBiDirRules.map((r) => r.repoSubdir).join(', ').slice(0, 72);
      const commitRes = await runGitCommand(
        [
          '-c',
          'user.name=AGY Silent Sync',
          '-c',
          'user.email=agy-sync@users.noreply.github.com',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          `chore(sync): update ${subdirsLabel}`,
        ],
        { ...gitOpts, cwd: mirrorDir }
      );
      if (commitRes.ok) {
        hasLocalCommit = true;
        localCommitSha = await readMirrorHeadSha(mirrorDir, gitOpts);
        mirrorHeadSha = localCommitSha;
      }
    }
  }

  // 4. 拉取远端最新提交并执行快进或 Rebase（含冲突无损备份保护！）
  let rebasedCleanly = true;
  if (remoteSha) {
    const fetchRes = await runGitCommand(
      ['fetch', '--prune', 'origin', `+refs/heads/${config.branch}:refs/remotes/origin/${config.branch}`],
      { ...gitOpts, cwd: mirrorDir }
    );
    if (!fetchRes.ok) {
      return {
        ok: false,
        isTransientNetwork: fetchRes.isTransientNetwork,
        timedOut: fetchRes.timedOut,
        error: fetchRes.stderr || 'Git fetch failed',
        status: prevStatus,
      };
    }

    const remoteRef = `refs/remotes/origin/${config.branch}`;
    const fetchedShaRes = await runGitCommand(['rev-parse', '--verify', remoteRef], {
      ...gitOpts,
      cwd: mirrorDir,
    });
    const fetchedSha = fetchedShaRes.ok ? fetchedShaRes.stdout.trim().toLowerCase() : remoteSha;

    if (!mirrorHeadSha) {
      await runGitCommand(['checkout', '-B', config.branch, remoteRef], {
        ...gitOpts,
        cwd: mirrorDir,
      });
      mirrorHeadSha = fetchedSha;
    } else if (mirrorHeadSha !== fetchedSha) {
      if (!hasLocalCommit) {
        const ffRes = await runGitCommand(['merge', '--ff-only', remoteRef], {
          ...gitOpts,
          cwd: mirrorDir,
        });
        if (!ffRes.ok) {
          // 镜像仓无本地待推送提交时，安全对齐远端分支（不影响用户目录）
          await runGitCommand(['checkout', '-B', config.branch, remoteRef], {
            ...gitOpts,
            cwd: mirrorDir,
          });
        }
        mirrorHeadSha = await readMirrorHeadSha(mirrorDir, gitOpts);
      } else {
        const rebaseRes = await runGitCommand(
          [
            '-c',
            'user.name=AGY Silent Sync',
            '-c',
            'user.email=agy-sync@users.noreply.github.com',
            '-c',
            'commit.gpgsign=false',
            'rebase',
            remoteRef,
          ],
          {
            ...gitOpts,
            cwd: mirrorDir,
          }
        );
        if (!rebaseRes.ok) {
          rebasedCleanly = false;
          // 提取冲突文件列表
          const diffConflicts = await runGitCommand(
            ['diff', '--name-only', '--diff-filter=U'],
            { ...gitOpts, cwd: mirrorDir }
          );
          const conflictFiles = diffConflicts.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);

          // 立即中止 Rebase，绝不污染或回滚用户本地目录！
          await runGitCommand(['rebase', '--abort'], { ...gitOpts, cwd: mirrorDir });

          const backupBranch = `conflict-backup/${sanitizeHostSlug()}-${formatBackupTimestamp(nowMs)}`;
          await runGitCommand(['branch', backupBranch, localCommitSha], {
            ...gitOpts,
            cwd: mirrorDir,
          });
          // 尽力将冲突备份分支推送到远端保存（离线失败也不丢本地镜像备份分支）
          const pushBackupRes = await runGitCommand(
            ['push', 'origin', `${backupBranch}:refs/heads/${backupBranch}`],
            { ...gitOpts, cwd: mirrorDir }
          );

          // 将内部镜像主分支指针移回远端基线（备份分支已完整保留 localCommitSha，且绝不触碰用户 absLocalPath！）
          await runGitCommand(['checkout', '-B', config.branch, remoteRef], {
            ...gitOpts,
            cwd: mirrorDir,
          });
          mirrorHeadSha = fetchedSha;

          for (const rule of stagedBiDirRules) {
            const matchedFiles = conflictFiles.filter(
              (f) => f === rule.repoSubdir || f.startsWith(`${rule.repoSubdir}/`)
            );
            if (conflictFiles.length === 0 || matchedFiles.length > 0) {
              const conflictRecord = {
                ruleId: rule.id,
                repoSubdir: rule.repoSubdir,
                localPath: rule.localPath,
                backupBranch,
                backupPushed: Boolean(pushBackupRes.ok),
                localCommitSha,
                remoteSha: fetchedSha,
                files: matchedFiles.length > 0 ? matchedFiles : conflictFiles,
                atMs: nowMs,
              };
              activeConflictsMap.set(rule.id, conflictRecord);
              nextRules[rule.id] = {
                ...(nextRules[rule.id] || {}),
                id: rule.id,
                mode: rule.mode,
                status: 'conflict',
                conflictBranch: backupBranch,
                conflictFiles: conflictRecord.files,
                lastError: `Merge conflict saved to ${backupBranch}`,
              };
            }
          }
        } else {
          mirrorHeadSha = await readMirrorHeadSha(mirrorDir, gitOpts);
        }
      }
    }
  }

  // 5. 若存在无冲突的本地或 Rebase 后待推送提交，推送至远端分支
  if (rebasedCleanly && mirrorHeadSha && mirrorHeadSha !== remoteSha && stagedBiDirRules.length > 0) {
    const pushRes = await runGitCommand(
      ['push', 'origin', `HEAD:refs/heads/${config.branch}`],
      { ...gitOpts, cwd: mirrorDir }
    );
    if (!pushRes.ok) {
      return {
        ok: false,
        isTransientNetwork: pushRes.isTransientNetwork,
        timedOut: pushRes.timedOut,
        error: pushRes.stderr || 'Git push failed',
        status: prevStatus,
      };
    }
    mirrorHeadSha = await readMirrorHeadSha(mirrorDir, gitOpts);
  }

  // 若远端刚刚拉取了本机尚不存在的新备份工程，刷新一次工作区恢复规则
  if (absWorkspaceRoot && remoteSha) {
    activeMappings = mergeActiveRules(
      discoverWorkspaceBackupRules({
        workspaceBackup: config.workspaceBackup,
        homeDir,
        hostName,
        mirrorDir,
        prevRules: prevStatus.rules || {},
      })
    );
  }

  // 6. 将镜像仓已对齐的子目录同步落盘到本地目标路径（严格跳过处于 conflict 保护态的规则，并保护本地 Debug/Release！）
  for (const rule of activeMappings) {
    if (activeConflictsMap.has(rule.id)) continue;
    const mirrorSubdir = join(mirrorDir, rule.repoSubdir);
    if (existsSync(mirrorSubdir)) {
      syncDirectoryTree(mirrorSubdir, rule.absLocalPath, {
        deleteExtraneous: true,
        ignoredDirNames: rule.ignoreBuildDirs || null,
      });
    } else if (rule.mode === 'bi-directional') {
      mkdirSync(rule.absLocalPath, { recursive: true });
    }
    nextRules[rule.id] = {
      id: rule.id,
      mode: rule.mode,
      repoSubdir: rule.repoSubdir,
      isWorkspaceProject: Boolean(rule.isWorkspaceProject),
      isCcsProject: Boolean(rule.isCcsProject),
      status: 'synced',
      lastSyncAtMs: nowMs,
      lastSha: mirrorHeadSha || remoteSha,
      conflictBranch: '',
      conflictFiles: [],
      lastError: '',
    };
  }

  const finalConflicts = [...activeConflictsMap.values()];
  const updatedStatus = writeGitSyncRuntimeStatus(dataDir, {
    enabled: true,
    state: finalConflicts.length > 0 ? 'conflict' : 'synced',
    conflicts: finalConflicts,
    lastPollAtMs: nowMs,
    lastSyncAtMs: nowMs,
    lastRemoteSha: mirrorHeadSha || remoteSha,
    backoffUntilMs: 0,
    lastError: '',
    rules: nextRules,
  });

  return {
    ok: finalConflicts.length === 0,
    hasConflict: finalConflicts.length > 0,
    remoteSha: mirrorHeadSha || remoteSha,
    status: updatedStatus,
  };
}
