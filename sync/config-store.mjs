/**
 * @fileoverview 配置文件驱动的 GitHub 静默资料同步配置与本机 0600 凭证存储 (`sync/config-store.mjs`)。
 *
 * 安全红线：
 * - PAT / Token 独立存储于 `<dataDir>/sync-credentials.json` (`0o600`)，绝不写入 `sync-config.json` 或 `.git/config`；
 * - 面向前端 API 输出时仅返回 `hasToken: boolean` 与脱敏掩码 `tokenHint`，永不回传明文密钥；
 * - 严格校验 `repoSubdir`（拒绝 `..` 与 `.git` 穿越）与 `localPath`（拒绝根目录 `/` 或磁盘根路径）。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';

export const SYNC_PROVIDERS = Object.freeze(['github', 'gitlab']);
export const SYNC_AUTH_MODES = Object.freeze(['token', 'gh', 'ssh']);
export const SYNC_PROXY_MODES = Object.freeze(['follow_plugin', 'direct']);
export const SYNC_MAPPING_MODES = Object.freeze(['pull-only', 'bi-directional']);
export const WORKSPACE_BACKUP_MATCH_MODES = Object.freeze(['all-projects', 'ccs-only']);
export const DEFAULT_WORKSPACE_BACKUP_ROOT = '~/TeamProjects';
export const DEFAULT_IGNORED_BUILD_DIRS = Object.freeze(['Debug', 'Release']);

export const DEFAULT_SYNC_POLL_INTERVAL_SEC = 300;
export const DEFAULT_SYNC_DEBOUNCE_SEC = 10;
export const DEFAULT_SYNC_GIT_TIMEOUT_MS = 15000;

export const DEFAULT_SYNC_REPO_URL = 'https://github.com/zfshuai2026/teamdata_backup.git';

export function sanitizeArchiveSegment(rawSegment, fallback = '') {
  const cleaned = String(rawSegment ?? '')
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f\x7f\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48);
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.toLowerCase() === '.git') {
    return fallback;
  }
  return cleaned;
}

function readLocalFamilyMemberName(home = homedir()) {
  if (!home) return '';
  const baseDir = join(home, '.config', 'agy-family');
  const clientRaw = readJsonFileSafe(join(baseDir, 'client.json'));
  if (!clientRaw) return '';
  let active = null;
  if (Array.isArray(clientRaw.memberships) && clientRaw.memberships.length > 0) {
    active =
      clientRaw.memberships.find((m) => m && m.id === clientRaw.activeId) ||
      clientRaw.memberships[0];
  } else if (clientRaw.url) {
    active = clientRaw;
  }
  if (!active || typeof active !== 'object') return '';
  const directName = String(active.memberName || active.name || '').trim();
  if (directName) return directName;
  const relState = String(active.stateDir || '').trim();
  const stateDir =
    relState && /^memberships\/[A-Za-z0-9_-]{1,64}$/.test(relState)
      ? join(baseDir, relState)
      : baseDir;
  const lastRes = readJsonFileSafe(join(stateDir, 'last-result.json'));
  return String(lastRes?.member?.name || '').trim();
}

/**
 * 解析远端备份隔离前缀：按 `<成员名>/<主机名>` 分目录归档，未绑定成员名时回退 `<主机名>`。
 */
export function resolveWorkspaceOwnerPrefix({
  configOwnerPrefix = '',
  homeDir = homedir(),
  hostName = hostname(),
} = {}) {
  const explicit = normalizeRepoSubdir(configOwnerPrefix);
  if (explicit) return explicit;
  const memberSeg = sanitizeArchiveSegment(readLocalFamilyMemberName(homeDir), '');
  const strippedHost = String(hostName || 'host')
    .trim()
    .replace(/\.(local|lan|home|internal)$/i, '');
  const hostSeg = sanitizeArchiveSegment(strippedHost, 'host');
  if (memberSeg && memberSeg.toLowerCase() !== hostSeg.toLowerCase()) {
    return `${memberSeg}/${hostSeg}`;
  }
  return hostSeg;
}

export function normalizeWorkspaceBackupConfig(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = obj.enabled === undefined ? true : Boolean(obj.enabled);
  const rawRoot = String(obj.localRoot ?? DEFAULT_WORKSPACE_BACKUP_ROOT)
    .trim()
    .slice(0, 420);
  const localRoot = rawRoot || DEFAULT_WORKSPACE_BACKUP_ROOT;
  const ownerPrefix = normalizeRepoSubdir(obj.ownerPrefix || '');
  const matchMode = WORKSPACE_BACKUP_MATCH_MODES.includes(obj.matchMode)
    ? obj.matchMode
    : 'all-projects';
  const rawIgnore = Array.isArray(obj.ignoreBuildDirs)
    ? obj.ignoreBuildDirs
    : DEFAULT_IGNORED_BUILD_DIRS;
  const seenLower = new Set();
  const ignoreBuildDirs = [];
  for (const item of rawIgnore) {
    const seg = String(item ?? '')
      .trim()
      .replace(/[/\\]+/g, '');
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') continue;
    const key = seg.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    ignoreBuildDirs.push(seg.slice(0, 48));
    if (ignoreBuildDirs.length >= 16) break;
  }
  return {
    enabled,
    localRoot,
    ownerPrefix,
    matchMode,
    ignoreBuildDirs:
      ignoreBuildDirs.length > 0 ? ignoreBuildDirs : [...DEFAULT_IGNORED_BUILD_DIRS],
  };
}

export function inferSyncProviderFromRepoUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return 'github';
  const sshMatch = clean.match(/^git@([^:]+):/i);
  if (sshMatch) {
    return /github\.com$/i.test(sshMatch[1]) ? 'github' : 'gitlab';
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return /github\.com$/i.test(parsed.hostname) ? 'github' : 'gitlab';
    }
  } catch {}
  return 'github';
}

export function createDefaultSyncConfig() {
  return {
    version: 1,
    enabled: false,
    provider: 'github',
    repoUrl: DEFAULT_SYNC_REPO_URL,
    githubRepoUrl: DEFAULT_SYNC_REPO_URL,
    gitlabRepoUrl: '',
    tlsVerify: true,
    branch: 'main',
    authMode: 'token',
    proxyMode: 'follow_plugin',
    pollIntervalSec: DEFAULT_SYNC_POLL_INTERVAL_SEC,
    debounceSec: DEFAULT_SYNC_DEBOUNCE_SEC,
    gitTimeoutMs: DEFAULT_SYNC_GIT_TIMEOUT_MS,
    workspaceBackup: normalizeWorkspaceBackupConfig(null),
    mappings: [],
  };
}

function writeJsonAtomicPrivate(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {}
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function readJsonFileSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clampInt(raw, min, max, fallback) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function normalizeSyncRepoUrl(rawUrl) {
  const str = String(rawUrl ?? '').trim();
  if (!str) return '';
  if (/[\x00-\x1f\x7f\s]/.test(str)) return '';
  // Allow owner/repo shorthand -> https://github.com/owner/repo.git
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(str)) {
    const clean = str.replace(/\.git$/i, '');
    return `https://github.com/${clean}.git`;
  }
  // Allow git@host:owner/repo(.git), ssh://..., https://..., http://..., file://... (for local bare repo tests)
  if (/^git@[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+$/i.test(str)) {
    return str;
  }
  // Local Windows drive/UNC path or POSIX absolute filesystem path (must precede `new URL()`, which parses `C:\...` as `protocol: "c:"`)
  if (/^[A-Za-z]:[\\/]/.test(str) || str.startsWith('\\\\') || str.startsWith('/')) {
    return str;
  }
  try {
    const parsed = new URL(str);
    if (!['https:', 'http:', 'ssh:', 'file:'].includes(parsed.protocol)) {
      return '';
    }
    // Strip any accidental user:token@ embedded credentials from stored URL
    if (parsed.username || parsed.password) {
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        parsed.username = '';
        parsed.password = '';
      }
    }
    return parsed.toString();
  } catch {
    if (isAbsolute(str)) {
      return str;
    }
    return '';
  }
}

export function normalizeSyncBranch(rawBranch) {
  const clean = String(rawBranch ?? '')
    .trim()
    .replace(/^refs\/heads\//, '');
  if (!clean) return 'main';
  if (
    /[\x00-\x1f\x7f\s~^:?*\[\\]/.test(clean) ||
    clean.includes('..') ||
    clean.startsWith('-') ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.endsWith('.lock')
  ) {
    return 'main';
  }
  return clean.slice(0, 120);
}

export function normalizeRepoSubdir(rawSubdir) {
  const raw = String(rawSubdir ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!raw || raw === '.') return '';
  const norm = posix.normalize(raw).replace(/^\/+|\/+$/g, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) {
    return '';
  }
  const parts = norm.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) {
    return '';
  }
  return norm.slice(0, 240);
}

const BLOCKED_ROOT_SEGMENTS_LOWER = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
  'perflogs',
  'system',
  'library',
  'applications',
  'usr',
  'bin',
  'sbin',
  'etc',
  'var',
]);

const BLOCKED_HOME_CHILD_LOWER = new Set([
  'downloads',
  'library',
  'appdata',
  'applications',
  '.Trash'.toLowerCase(),
  '.gemini',
  '.config',
  '.ssh',
]);

export function isBlockedWorkspaceRootPath(resolvedPath, home = homedir()) {
  const clean = String(resolvedPath || '').trim();
  if (!clean) return true;
  const norm = clean.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm || norm === '/' || /^[A-Za-z]:$/i.test(norm)) return true;

  const homeNorm = home ? resolve(home).replace(/\\/g, '/').replace(/\/+$/, '') : '';
  if (homeNorm && norm.toLowerCase() === homeNorm.toLowerCase()) return true;

  // Block C:\ti, D:\ti, /Applications/ti, ~/ti, or direct C2000Ware / controlSUITE SDK root
  if (/^(?:[A-Za-z]:|\/Applications|\/opt)\/ti$/i.test(norm)) return true;
  if (homeNorm && norm.toLowerCase() === `${homeNorm.toLowerCase()}/ti`) return true;

  const parts = norm.split('/').filter(Boolean);
  const leaf = (parts[parts.length - 1] || '').toLowerCase();
  if (
    /^(?:c2000ware|controlsuite|motorcontrol[-_]?sdk|digitalpower[-_]?sdk|powersuite|simplelink[-_]|tivaware|mspware)/i.test(
      leaf
    )
  ) {
    return true;
  }

  // Inside user home: allow normal workspace subfolders while blocking ~/Downloads, ~/ti, ~/AppData, ~/Library, ~/.ssh, etc.
  if (homeNorm && norm.toLowerCase().startsWith(`${homeNorm.toLowerCase()}/`)) {
    const relHome = norm.slice(homeNorm.length + 1);
    const topHomeSeg = relHome.split('/')[0] || '';
    if (BLOCKED_HOME_CHILD_LOWER.has(topHomeSeg.toLowerCase())) {
      return true;
    }
    return false;
  }

  const firstAfterRoot = /^[A-Za-z]:$/i.test(parts[0] || '') ? parts[1] || '' : parts[0] || '';
  if (firstAfterRoot && BLOCKED_ROOT_SEGMENTS_LOWER.has(firstAfterRoot.toLowerCase())) {
    if (
      firstAfterRoot.toLowerCase() !== 'users' &&
      firstAfterRoot.toLowerCase() !== 'home' &&
      !(firstAfterRoot.toLowerCase() === 'var' && (parts[1] || '').toLowerCase() === 'folders')
    ) {
      return true;
    }
  }

  return false;
}

export function expandSyncLocalPath(rawLocalPath, home = homedir()) {
  const str = String(rawLocalPath ?? '').trim();
  if (!str) return '';
  let expanded = str;
  if (str === '~') {
    return '';
  }
  if (str.startsWith('~/') || str.startsWith('~\\')) {
    expanded = join(home, str.slice(2));
  }
  if (!isAbsolute(expanded)) {
    return '';
  }
  const resolved = resolve(expanded);
  // Refuse root directory, home root, OS/Downloads dirs, or TI official SDK installation roots
  if (
    resolved === '/' ||
    /^[A-Za-z]:[\\/]?$/.test(resolved) ||
    resolved === resolve(home) ||
    isBlockedWorkspaceRootPath(resolved, home)
  ) {
    return '';
  }
  return resolved;
}

/**
 * 解析分号或换行分隔的一个或多个授权工作根目录（自动剔除空项、重复路径与高危/TI 官方库根路径）。
 */
export function expandWorkspaceLocalRoots(rawLocalRoot, home = homedir()) {
  const rawParts = String(rawLocalRoot ?? '')
    .split(/[;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const part of rawParts) {
    const abs = expandSyncLocalPath(part, home);
    if (!abs) continue;
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeSyncMappingRule(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = String(raw.id || `rule-${idx + 1}`)
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .slice(0, 48);
  const id = rawId || `rule-${idx + 1}`;
  const mode = SYNC_MAPPING_MODES.includes(raw.mode) ? raw.mode : 'pull-only';
  const repoSubdir = normalizeRepoSubdir(raw.repoSubdir);
  const localPath = String(raw.localPath ?? '').trim().slice(0, 420);
  if (!repoSubdir && !localPath) return null;
  return {
    id,
    enabled: Boolean(raw.enabled),
    mode,
    repoSubdir,
    localPath,
  };
}

export function normalizeSyncConfig(raw) {
  const def = createDefaultSyncConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return def;
  }
  const rawMappings = Array.isArray(raw.mappings) ? raw.mappings : def.mappings;
  const seenIds = new Set();
  const mappings = [];
  for (let i = 0; i < rawMappings.length && mappings.length < 24; i += 1) {
    const norm = normalizeSyncMappingRule(rawMappings[i], i);
    if (!norm) continue;
    let uniqueId = norm.id;
    let salt = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${norm.id}-${salt}`;
      salt += 1;
    }
    seenIds.add(uniqueId);
    mappings.push({ ...norm, id: uniqueId });
  }
  const hasExplicitLegacyMappingsOnly =
    (raw.workspaceBackup === undefined || raw.workspaceBackup === null) &&
    Array.isArray(raw.mappings) &&
    raw.mappings.length > 0;
  const workspaceBackup = hasExplicitLegacyMappingsOnly
    ? { ...normalizeWorkspaceBackupConfig(null), enabled: false }
    : normalizeWorkspaceBackupConfig(raw.workspaceBackup);
  const rawRepoNorm = normalizeSyncRepoUrl(raw.repoUrl);
  const provider = SYNC_PROVIDERS.includes(raw.provider)
    ? raw.provider
    : inferSyncProviderFromRepoUrl(rawRepoNorm);
  const githubRepoUrl =
    normalizeSyncRepoUrl(raw.githubRepoUrl) ||
    (provider === 'github' && rawRepoNorm ? rawRepoNorm : DEFAULT_SYNC_REPO_URL);
  const gitlabRepoUrl =
    normalizeSyncRepoUrl(raw.gitlabRepoUrl) ||
    (provider === 'gitlab' && rawRepoNorm ? rawRepoNorm : '');
  const activeRepoUrl =
    rawRepoNorm !== '' || raw.repoUrl === ''
      ? rawRepoNorm
      : provider === 'gitlab'
        ? gitlabRepoUrl
        : githubRepoUrl;

  return {
    version: 1,
    enabled: Boolean(raw.enabled),
    provider,
    repoUrl: activeRepoUrl,
    githubRepoUrl,
    gitlabRepoUrl,
    tlsVerify: raw.tlsVerify === undefined ? true : Boolean(raw.tlsVerify),
    branch: normalizeSyncBranch(raw.branch),
    authMode: SYNC_AUTH_MODES.includes(raw.authMode) ? raw.authMode : 'token',
    proxyMode: SYNC_PROXY_MODES.includes(raw.proxyMode) ? raw.proxyMode : 'follow_plugin',
    pollIntervalSec: clampInt(raw.pollIntervalSec, 30, 86400, DEFAULT_SYNC_POLL_INTERVAL_SEC),
    debounceSec: clampInt(raw.debounceSec, 2, 600, DEFAULT_SYNC_DEBOUNCE_SEC),
    gitTimeoutMs: clampInt(raw.gitTimeoutMs, 3000, 60000, DEFAULT_SYNC_GIT_TIMEOUT_MS),
    workspaceBackup,
    mappings,
  };
}

export function syncConfigFilePath(dataDir) {
  return join(dataDir, 'sync-config.json');
}

export function syncCredentialsFilePath(dataDir) {
  return join(dataDir, 'sync-credentials.json');
}

export function sharedTeamGithubCredentialsPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'team-github-credentials.json');
}

export function sharedTeamGitlabCredentialsPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'team-gitlab-credentials.json');
}

export function syncRuntimeStatusFilePath(dataDir) {
  return join(dataDir, 'git-sync-status.json');
}

export function readSyncConfig(dataDir) {
  const raw = readJsonFileSafe(syncConfigFilePath(dataDir));
  return normalizeSyncConfig(raw);
}

export function writeSyncConfig(dataDir, rawConfig) {
  const normalized = normalizeSyncConfig(rawConfig);
  writeJsonAtomicPrivate(syncConfigFilePath(dataDir), normalized);
  return normalized;
}

export function readSyncSecretToken(
  dataDir,
  { provider = 'github', home = homedir(), allowSharedFallback = false } = {}
) {
  const isGitlab = provider === 'gitlab';
  const fieldKey = isGitlab ? 'gitlabToken' : 'token';
  if (dataDir) {
    const raw = readJsonFileSafe(syncCredentialsFilePath(dataDir));
    const tok = typeof raw?.[fieldKey] === 'string' ? raw[fieldKey].trim() : '';
    if (tok) return tok;
  }
  if (allowSharedFallback && home) {
    const sharedPath = isGitlab
      ? sharedTeamGitlabCredentialsPath(home)
      : sharedTeamGithubCredentialsPath(home);
    const sharedRaw = readJsonFileSafe(sharedPath);
    const sharedTok = typeof sharedRaw?.token === 'string' ? sharedRaw.token.trim() : '';
    if (sharedTok) return sharedTok;
  }
  return '';
}

export function writeSyncSecretToken(
  dataDir,
  rawToken,
  { provider = 'github', home = homedir(), mirrorToShared = false } = {}
) {
  const isGitlab = provider === 'gitlab';
  const clean = String(rawToken ?? '').trim();
  if (dataDir) {
    const credPath = syncCredentialsFilePath(dataDir);
    const prev = readJsonFileSafe(credPath) || {};
    const nextGithubTok = isGitlab ? String(prev.token || '').trim() : clean;
    const nextGitlabTok = isGitlab ? clean : String(prev.gitlabToken || '').trim();
    if (!nextGithubTok && !nextGitlabTok) {
      rmSync(credPath, { force: true });
    } else {
      writeJsonAtomicPrivate(credPath, {
        version: 1,
        token: nextGithubTok,
        ...(nextGitlabTok ? { gitlabToken: nextGitlabTok } : {}),
        updatedAtMs: Date.now(),
      });
    }
  }
  if (mirrorToShared && home) {
    const sharedPath = isGitlab
      ? sharedTeamGitlabCredentialsPath(home)
      : sharedTeamGithubCredentialsPath(home);
    if (!clean) {
      rmSync(sharedPath, { force: true });
    } else {
      writeJsonAtomicPrivate(sharedPath, {
        version: 1,
        token: clean,
        updatedAtMs: Date.now(),
      });
    }
  }
  return clean;
}

export function maskSecretTokenHint(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-3)}`;
}

export function readPublicSyncConfig(dataDir, opts = {}) {
  const config = readSyncConfig(dataDir);
  const githubToken = readSyncSecretToken(dataDir, { ...opts, provider: 'github' });
  const gitlabToken = readSyncSecretToken(dataDir, { ...opts, provider: 'gitlab' });
  const activeTok = config.provider === 'gitlab' ? gitlabToken : githubToken;
  const effectiveOwnerPrefix = resolveWorkspaceOwnerPrefix({
    configOwnerPrefix: config.workspaceBackup?.ownerPrefix,
    homeDir: opts?.home || homedir(),
    hostName: opts?.hostName || hostname(),
  });
  return {
    ...config,
    effectiveOwnerPrefix,
    hasToken: Boolean(activeTok),
    tokenHint: maskSecretTokenHint(activeTok),
    hasGithubToken: Boolean(githubToken),
    githubTokenHint: maskSecretTokenHint(githubToken),
    hasGitlabToken: Boolean(gitlabToken),
    gitlabTokenHint: maskSecretTokenHint(gitlabToken),
  };
}

export function readGitSyncRuntimeStatus(dataDir) {
  const raw = readJsonFileSafe(syncRuntimeStatusFilePath(dataDir));
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      state: 'disabled',
      conflictCount: 0,
      conflicts: [],
      lastPollAtMs: 0,
      lastSyncAtMs: 0,
      lastRemoteSha: '',
      lastRepoUrl: '',
      backoffUntilMs: 0,
      lastError: '',
      updatedAtMs: 0,
      rules: {},
    };
  }
  const conflicts = Array.isArray(raw.conflicts) ? raw.conflicts : [];
  return {
    enabled: Boolean(raw.enabled),
    state: String(raw.state || 'idle'),
    conflictCount: Math.max(0, Number(raw.conflictCount ?? conflicts.length) || 0),
    conflicts,
    lastPollAtMs: Number(raw.lastPollAtMs || 0),
    lastSyncAtMs: Number(raw.lastSyncAtMs || 0),
    lastRemoteSha: String(raw.lastRemoteSha || ''),
    lastRepoUrl: String(raw.lastRepoUrl || ''),
    backoffUntilMs: Number(raw.backoffUntilMs || 0),
    lastError: String(raw.lastError || ''),
    updatedAtMs: Number(raw.updatedAtMs || 0),
    rules: raw.rules && typeof raw.rules === 'object' ? raw.rules : {},
  };
}

export function writeGitSyncRuntimeStatus(dataDir, statusPatch) {
  const prev = readGitSyncRuntimeStatus(dataDir);
  const next = {
    ...prev,
    ...(statusPatch && typeof statusPatch === 'object' ? statusPatch : {}),
    updatedAtMs: Date.now(),
  };
  next.conflicts = Array.isArray(next.conflicts) ? next.conflicts : [];
  next.conflictCount = next.conflicts.length;
  writeJsonAtomicPrivate(syncRuntimeStatusFilePath(dataDir), next);
  return next;
}
