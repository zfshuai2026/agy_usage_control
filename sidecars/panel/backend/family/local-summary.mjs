/**
 * @fileoverview 零密钥泄漏的本机 `agy-family` 状态摘要读取器（供遥测胶囊槽位 `team_quota` 与 CLI 状态栏复用）。
 *
 * 安全红线：
 * - 严禁向返回对象写入 `token`、`adminKey`、`viewKey`、`deviceId` 或任何明文邮箱与凭证；
 * - 仅提取脱敏后的团队名称、看板 Origin、个人配额百分比、剩余份额百分比与双池锁定状态；
 * - 默认带 4 秒轻量内存缓存，零网络请求、零 SQLite 扫描开销。
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lsRuntimeEndpoint } from '../core/environment.mjs';

export const FAMILY_LOCAL_MEMO_TTL_MS = 4000;
const FAM_LOCAL_OFFLINE_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FAM_LOCAL_REL_STATE_RE = /^memberships\/[a-zA-Z0-9_-]{1,64}$/;

let famLocalSummaryMemo = {
  dirKey: '',
  atMs: 0,
  value: null,
};

export function clearFamilyLocalSummaryMemo() {
  famLocalSummaryMemo = {
    dirKey: '',
    atMs: 0,
    value: null,
  };
}

export function resolveFamilyConfigDir() {
  const explicitDir = String(process.env.AGY_USAGE_CONTROL_FAMILY_DIR || '').trim();
  if (explicitDir) return explicitDir;
  const testHome = String(process.env.AGY_USAGE_CONTROL_TEST_HOME || '').trim();
  if (testHome) return join(testHome, '.config', 'agy-family');
  if (lsRuntimeEndpoint.addr === 'test.invalid') return '';
  return join(homedir(), '.config', 'agy-family');
}

function famLocalReadJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function famLocalSanitizeOrigin(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return '';
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

function famLocalRoundPct(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 10) / 10;
}

function famLocalExtractMemberships(rawClient) {
  if (!rawClient || typeof rawClient !== 'object') {
    return { activeId: '', list: [] };
  }
  if (Array.isArray(rawClient.memberships)) {
    const list = rawClient.memberships.filter((m) => m && typeof m === 'object' && m.url);
    const activeId = list.some((m) => m.id === rawClient.activeId)
      ? String(rawClient.activeId)
      : String(list[0]?.id || '');
    return { activeId, list };
  }
  if (rawClient.url) {
    const id = String(rawClient.id || 'primary');
    return { activeId: id, list: [{ ...rawClient, id }] };
  }
  return { activeId: '', list: [] };
}

function famLocalIsLockActive(lock, snapTsMs, nowMs) {
  if (!lock || lock.locked !== true) return false;
  const until = Number(lock.until) || 0;
  if (until > 0 && until <= nowMs) return false;
  if (!until && (lock.source === 'auto-quota' || lock.source === 'auto-cap')) {
    if (snapTsMs > 0 && nowMs - snapTsMs > FAM_LOCAL_OFFLINE_LOCK_MAX_AGE_MS) {
      return false;
    }
  }
  return true;
}

export function readLocalFamilyQuotaSummary({ force = false, nowMs = Date.now() } = {}) {
  const baseDir = resolveFamilyConfigDir();
  if (!baseDir) {
    return { configured: false };
  }
  if (
    !force &&
    famLocalSummaryMemo.value &&
    famLocalSummaryMemo.dirKey === baseDir &&
    nowMs - famLocalSummaryMemo.atMs < FAMILY_LOCAL_MEMO_TTL_MS
  ) {
    return famLocalSummaryMemo.value;
  }

  const rawClient = famLocalReadJsonSafe(join(baseDir, 'client.json'));
  const rawHosts = famLocalReadJsonSafe(join(baseDir, 'hosts.json'));
  const rawLegacyHost = !rawHosts ? famLocalReadJsonSafe(join(baseDir, 'host.json')) : null;

  const { activeId, list: memberships } = famLocalExtractMemberships(rawClient);
  const hostsList = Array.isArray(rawHosts?.hosts)
    ? rawHosts.hosts.filter((h) => h && typeof h === 'object' && h.url)
    : rawLegacyHost?.url
      ? [rawLegacyHost]
      : [];

  if (memberships.length === 0 && hostsList.length === 0) {
    const emptyVal = { configured: false };
    famLocalSummaryMemo = { dirKey: baseDir, atMs: nowMs, value: emptyVal };
    return emptyVal;
  }

  const activeMembership =
    memberships.find((m) => String(m.id || '') === activeId) || memberships[0] || null;

  if (!activeMembership) {
    const hostActive =
      hostsList.find((h) => String(h.id || '') === String(rawHosts?.active || '')) || hostsList[0];
    const hostOnlyVal = {
      configured: true,
      hasMembership: false,
      hasHostedBoard: true,
      groupCount: hostsList.length,
      activeGroupId: String(hostActive?.id || 'host'),
      boardTitle: String(hostActive?.boardTitle || hostActive?.name || '').slice(0, 80),
      boardOrigin: famLocalSanitizeOrigin(hostActive?.url),
      memberName: '',
      role: 'manager',
      quotaMode: 'subscription',
      quotaStatus: 'ok',
      accountStatus: '',
      quotaPct: null,
      quotaUsedPct: null,
      remainingPct: null,
      poolUsedPct: null,
      sharePct: null,
      limitingPool: '',
      locked: false,
      lockedPools: [],
      syncedAtMs: Number(hostActive?.updatedAt || hostActive?.deployedAt || 0) || 0,
      hasSyncError: false,
    };
    famLocalSummaryMemo = { dirKey: baseDir, atMs: nowMs, value: hostOnlyVal };
    return hostOnlyVal;
  }

  const relDir = String(activeMembership.stateDir || '').trim();
  const stateDir = relDir && FAM_LOCAL_REL_STATE_RE.test(relDir) ? join(baseDir, relDir) : baseDir;
  const lastRes = famLocalReadJsonSafe(join(stateDir, 'last-result.json'));
  const lockSnap = famLocalReadJsonSafe(join(stateDir, 'lock-state.json'));
  const lastErr = famLocalReadJsonSafe(join(stateDir, 'last-sync-error.json'));

  const member = lastRes?.member && typeof lastRes.member === 'object' ? lastRes.member : null;
  const lastResAt = Math.max(Number(lastRes?.localSavedAt || 0), Number(lastRes?.syncedAt || 0));
  const lockSnapAt = Math.max(Number(lockSnap?.checkedAt || 0), Number(lockSnap?.syncedAt || 0));
  const preferLockSnap = Boolean(
    lockSnap &&
      lockSnap.url === activeMembership.url &&
      lockSnapAt >= lastResAt
  );

  const activeLockObj = preferLockSnap
    ? lockSnap?.lock || member?.lock || null
    : member?.lock || lockSnap?.lock || null;
  const lockRefTs = preferLockSnap ? lockSnapAt : lastResAt || lockSnapAt;
  const locked = famLocalIsLockActive(activeLockObj, lockRefTs, nowMs);
  const lockedPools = locked && Array.isArray(activeLockObj?.lockedPools)
    ? activeLockObj.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
    : [];

  const quotaMode = String(
    (preferLockSnap ? lockSnap?.quotaMode : member?.quotaMode) ||
      member?.quotaMode ||
      lockSnap?.quotaMode ||
      'subscription'
  );
  const quotaStatus = String(
    (preferLockSnap ? lockSnap?.quotaStatus : member?.quotaStatus) ||
      member?.quotaStatus ||
      lockSnap?.quotaStatus ||
      (lastRes ? 'ok' : 'pending')
  );
  const quotaPct = famLocalRoundPct(
    preferLockSnap && lockSnap?.quotaPct !== undefined ? lockSnap.quotaPct : member?.quotaPct
  );
  const quotaUsedPct = famLocalRoundPct(
    preferLockSnap && lockSnap?.quotaUsedPct !== undefined
      ? lockSnap.quotaUsedPct
      : member?.quotaUsedPct
  );
  const poolUsedPct = famLocalRoundPct(
    preferLockSnap && lockSnap?.poolUsedPct !== undefined
      ? lockSnap.poolUsedPct
      : member?.poolUsedPct
  );
  const sharePct = famLocalRoundPct(member?.sharePct);
  const limitingPool = String(
    (preferLockSnap ? lockSnap?.limitingQuotaPool : member?.limitingQuotaPool) ||
      member?.limitingQuotaPool ||
      ''
  );

  let remainingPct = null;
  if (quotaStatus !== 'pending') {
    if (quotaPct !== null && quotaPct <= 0) {
      remainingPct = 0;
    } else if (quotaUsedPct !== null) {
      remainingPct = Math.max(0, Math.min(100, Math.round(100 - quotaUsedPct)));
    } else if (quotaPct !== null && sharePct !== null && quotaPct > 0) {
      const derivedUsed = (sharePct / quotaPct) * 100;
      remainingPct = Math.max(0, Math.min(100, Math.round(100 - derivedUsed)));
    }
  }

  const syncedAtMs = Math.max(lastResAt, lockSnapAt, 0);
  const errAtMs = Number(lastErr?.at || lastErr?.timestamp || 0);
  const hasSyncError = Boolean(lastErr?.error && (!syncedAtMs || errAtMs >= syncedAtMs));

  const summaryVal = {
    configured: true,
    hasMembership: true,
    hasHostedBoard: hostsList.length > 0,
    groupCount: memberships.length,
    activeGroupId: String(activeMembership.id || 'primary'),
    boardTitle: String(activeMembership.boardTitle || '').slice(0, 80),
    boardOrigin: famLocalSanitizeOrigin(activeMembership.url),
    memberName: String(member?.name || activeMembership.memberName || '').slice(0, 48),
    role: String(member?.role || lockSnap?.role || activeMembership.role || 'member'),
    quotaMode,
    quotaStatus,
    accountStatus: String(member?.accountStatus || ''),
    quotaPct,
    quotaUsedPct,
    remainingPct,
    poolUsedPct,
    sharePct,
    limitingPool: limitingPool === 'gemini' || limitingPool === 'thirdParty' ? limitingPool : '',
    locked,
    lockedPools,
    syncedAtMs,
    hasSyncError,
  };

  famLocalSummaryMemo = { dirKey: baseDir, atMs: nowMs, value: summaryVal };
  return summaryVal;
}
