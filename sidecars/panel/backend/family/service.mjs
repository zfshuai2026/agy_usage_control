/**
 * @fileoverview 团队看板（`agy-family`）面板后端桥接服务 (`backend/family/service.mjs`, native ESM)。
 *
 * 职责边界：
 * - 通过懒加载动态 `import()` 复用 Monorepo 内置 `packages/core` 与 `packages/cli` 的完整同步、看板查询、免密票据与邀请码加入能力；
 * - 自动继承插件内置网络代理配置（`resolveEffectivePluginProxyUrl` + `openNetworkProxyTunnelSocket`）；
 * - 严格执行零密钥出境红线：`client.json` 的 `token`、`viewKey`、`deviceId` 及 `hosts.json` 的 `adminKey` 永不出现在任何 HTTP 响应体中。
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { resolveEffectivePluginProxyUrl } from '../proxy/system-proxy.mjs';
import { openNetworkProxyTunnelSocket } from '../proxy/tunnel.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
   buildEndpointErrorResponse,
  resolveActionEndpoint,
} from '../upstream/endpoints.mjs';
import {
  clearFamilyLocalSummaryMemo,
  readLocalFamilyQuotaSummary,
} from './local-summary.mjs';

const FAM_SVC_VALID_PERIODS = new Set(['today', '7d', 'cycle', '30d']);
const FAM_SVC_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

let famSvcMonorepoModsPromise = null;

async function famSvcLoadMonorepoModules() {
  if (!famSvcMonorepoModsPromise) {
    famSvcMonorepoModsPromise = Promise.all([
      import('../../../../packages/core/src/index.mjs'),
      import('../../../../packages/cli/src/client-state.mjs'),
      import('../../../../packages/cli/src/host.mjs'),
      import('../../../../packages/cli/src/hook.mjs'),
      import('../../../../packages/cli/src/browser.mjs'),
    ]).then(([coreMod, clientStateMod, hostMod, hookMod, browserMod]) => ({
      core: coreMod,
      clientState: clientStateMod,
      host: hostMod,
      hook: hookMod,
      browser: browserMod,
    }));
  }
  return famSvcMonorepoModsPromise;
}

function famSvcResolveHomeDir(opts = {}) {
  if (opts?.homeDir) return String(opts.homeDir);
  const envHome = String(process.env.AGY_USAGE_CONTROL_TEST_HOME || '').trim();
  if (envHome) return envHome;
  return homedir();
}

function famSvcJsonResponse(status, payload) {
  return {
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

function famSvcSanitizeOrigin(rawUrl) {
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

function famSvcSanitizeText(raw, maxLen = 120) {
  return String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function famSvcNumOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * 构建遵循插件代理设置的 `fetch` 兼容传输函数（同时支持 HTTPS CONNECT/SOCKS5 隧道下的 GET 与 POST）。
 */
export function createFamilyProxyFetch({
  settings = null,
  customFetchFn = null,
  timeoutMs = 12_000,
} = {}) {
  if (typeof customFetchFn === 'function') {
    return customFetchFn;
  }
  const activeSettings = settings || loadSettings();
  return async function familyProxyAwareFetch(inputUrl, init = {}) {
    const target = new URL(String(inputUrl));
    if (target.protocol !== 'https:') {
      return globalThis.fetch(String(inputUrl), init);
    }
    const proxyUrl = await resolveEffectivePluginProxyUrl(target.hostname, {
      settings: activeSettings,
    });
    if (!proxyUrl) {
      return globalThis.fetch(String(inputUrl), init);
    }

    const signal = init?.signal;
    signal?.throwIfAborted?.();
    const targetPort = Number(target.port || 443);
    const socket = await openNetworkProxyTunnelSocket(
      { http, https, net, tls },
      target.hostname,
      targetPort,
      proxyUrl,
      { timeoutMs: Math.min(timeoutMs, 10_000), signal }
    );
    if (!socket) {
      return globalThis.fetch(String(inputUrl), init);
    }
    if (signal?.aborted) {
      socket.destroy();
      signal.throwIfAborted();
    }

    const method = String(init?.method || 'GET').toUpperCase();
    const rawBody = init?.body;
    const bodyBuf =
      rawBody === undefined || rawBody === null
        ? null
        : Buffer.isBuffer(rawBody)
          ? rawBody
          : Buffer.from(String(rawBody), 'utf8');
    const reqHeaders = {
      'User-Agent': 'agy-usage-control/1.0',
      ...(init?.headers && typeof init.headers === 'object' ? init.headers : {}),
    };
    if (bodyBuf && reqHeaders['Content-Length'] === undefined && reqHeaders['content-length'] === undefined) {
      reqHeaders['Content-Length'] = bodyBuf.length;
    }

    let socketConsumed = false;
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => {
      socketConsumed = true;
      return socket;
    };
    const onAbort = () => {
      if (!socketConsumed) {
        try {
          socket.destroy();
        } catch {}
      }
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (!socketConsumed) {
          try {
            socket.destroy();
          } catch {}
        }
        try {
          agent.destroy();
        } catch {}
        if (ok) resolve(val);
        else reject(val);
      };

      const req = https.request(
        target,
        {
          method,
          headers: reqHeaders,
          agent,
          ...(signal ? { signal } : {}),
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          const chunks = [];
          let totalBytes = 0;
          res.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > FAM_SVC_MAX_RESPONSE_BYTES) {
              req.destroy(new Error('Family board response exceeded size limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => finish(false, err));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const textStr = buf.toString('utf8');
            finish(true, {
              ok: status >= 200 && status < 300,
              status,
              headers: {
                get(name) {
                  const key = String(name || '').toLowerCase();
                  const val = res.headers?.[key];
                  return Array.isArray(val) ? val.join(', ') : val ?? null;
                },
              },
              async text() {
                return textStr;
              },
              async json() {
                return JSON.parse(textStr);
              },
            });
          });
        }
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`Family board request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      req.on('error', (err) => finish(false, err));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

function famSvcSanitizePoolSubUsage(rawPool) {
  if (!rawPool || typeof rawPool !== 'object') return null;
  return {
    available: Boolean(rawPool.available),
    unlimited: Boolean(rawPool.unlimited),
    quotaPct: famSvcNumOrNull(rawPool.quotaPct),
    memberPoolPct: famSvcNumOrNull(rawPool.memberPoolPct),
    quotaUsedPct: famSvcNumOrNull(rawPool.quotaUsedPct),
  };
}

function famSvcSanitizeLock(rawLock) {
  if (!rawLock || typeof rawLock !== 'object') return null;
  return {
    locked: Boolean(rawLock.locked),
    deferred: Boolean(rawLock.deferred),
    provisional: Boolean(rawLock.provisional),
    source: famSvcSanitizeText(rawLock.source, 32),
    deferReason: famSvcSanitizeText(rawLock.deferReason, 40),
    reason: famSvcSanitizeText(rawLock.reason, 160),
    until: Number(rawLock.until) > 0 ? Number(rawLock.until) : null,
    lockedPools: Array.isArray(rawLock.lockedPools)
      ? rawLock.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
      : [],
    pendingMembers: Array.isArray(rawLock.pendingMembers)
      ? rawLock.pendingMembers.map((n) => famSvcSanitizeText(n, 32)).filter(Boolean).slice(0, 6)
      : [],
  };
}

function famSvcSanitizeMember(rawMember, selfMemberId = '') {
  if (!rawMember || typeof rawMember !== 'object') return null;
  const id = famSvcSanitizeText(rawMember.id, 64);
  return {
    id,
    isMe: Boolean(selfMemberId && id === selfMemberId),
    name: famSvcSanitizeText(rawMember.name, 48) || 'Member',
    role: famSvcSanitizeText(rawMember.role, 24) || 'member',
    online: Boolean(rawMember.online),
    lastSeenAt: Number(rawMember.lastSeenAt) > 0 ? Number(rawMember.lastSeenAt) : null,
    quotaMode: famSvcSanitizeText(rawMember.quotaMode, 24) || 'subscription',
    quotaPct: famSvcNumOrNull(rawMember.quotaPct),
    isAutoQuota: Boolean(rawMember.isAutoQuota),
    quotaUsedPct: famSvcNumOrNull(rawMember.quotaUsedPct),
    poolUsedPct: famSvcNumOrNull(rawMember.poolUsedPct),
    sharePct: famSvcNumOrNull(rawMember.sharePct),
    quotaStatus: famSvcSanitizeText(rawMember.quotaStatus, 24) || 'ok',
    limitingQuotaPool: famSvcSanitizeText(rawMember.limitingQuotaPool, 24),
    accountStatus: famSvcSanitizeText(rawMember.accountStatus, 24),
    usedTokens: Math.max(0, Math.floor(Number(rawMember.usedTokens) || 0)),
    steps: Math.max(0, Math.floor(Number(rawMember.steps) || 0)),
    dailyUsedUsd: famSvcNumOrNull(rawMember.dailyUsedUsd),
    weeklyUsedUsd: famSvcNumOrNull(rawMember.weeklyUsedUsd),
    cycleUsedUsd: famSvcNumOrNull(rawMember.cycleUsedUsd),
    subscriptionUsage: rawMember.subscriptionUsage
      ? {
          gemini: famSvcSanitizePoolSubUsage(rawMember.subscriptionUsage.gemini),
          thirdParty: famSvcSanitizePoolSubUsage(rawMember.subscriptionUsage.thirdParty),
        }
      : null,
    lock: famSvcSanitizeLock(rawMember.lock),
    recentDevices: Array.isArray(rawMember.recentDevices)
      ? rawMember.recentDevices.slice(0, 6).map((d) => ({
          tag: famSvcSanitizeText(d?.tag, 24),
          usageThroughAt: Number(d?.usageThroughAt) > 0 ? Number(d.usageThroughAt) : null,
        }))
      : [],
  };
}

function famSvcSanitizeBoardPayload(board, selfMemberId = '') {
  if (!board || typeof board !== 'object') return null;
  const mq = board.masterSubscriptionQuota;
  const rawSummary = board.summary || {};
  const members = Array.isArray(board.members)
    ? board.members.map((m) => famSvcSanitizeMember(m, selfMemberId)).filter(Boolean)
    : [];
  const me = members.find((m) => m.isMe) || null;

  return {
    boardTitle: famSvcSanitizeText(board.boardTitle, 80),
    period: famSvcSanitizeText(board.period, 16) || 'today',
    serverVersion: famSvcSanitizeText(board.serverVersion, 32),
    masterSubscriptionQuota:
      mq && typeof mq === 'object'
        ? {
            configured: Boolean(mq.configured),
            planTier: famSvcSanitizeText(mq.planTier, 48),
            planTierReference: Boolean(mq.planTierReference),
            updatedAt: Number(mq.updatedAt) > 0 ? Number(mq.updatedAt) : null,
            gemini: mq.gemini
              ? {
                  fiveHourPct: famSvcNumOrNull(mq.gemini.fiveHourPct),
                  fiveHourResetInMs: famSvcNumOrNull(mq.gemini.fiveHourResetInMs),
                  weeklyPct: famSvcNumOrNull(mq.gemini.weeklyPct),
                  weeklyResetInMs: famSvcNumOrNull(mq.gemini.weeklyResetInMs),
                }
              : null,
            thirdParty: mq.thirdParty
              ? {
                  fiveHourPct: famSvcNumOrNull(mq.thirdParty.fiveHourPct),
                  fiveHourResetInMs: famSvcNumOrNull(mq.thirdParty.fiveHourResetInMs),
                  weeklyPct: famSvcNumOrNull(mq.thirdParty.weeklyPct),
                  weeklyResetInMs: famSvcNumOrNull(mq.thirdParty.weeklyResetInMs),
                }
              : null,
          }
        : { configured: false },
    summary: {
      quotaMode: famSvcSanitizeText(rawSummary.quotaMode, 24) || 'subscription',
      onlineCount: Math.max(0, Math.floor(Number(rawSummary.onlineCount) || 0)),
      memberCount: Math.max(0, Math.floor(Number(rawSummary.memberCount) || members.length)),
      maxMembers: Math.max(1, Math.floor(Number(rawSummary.maxMembers) || 6)),
      totalUsd: famSvcNumOrNull(rawSummary.totalUsd) ?? 0,
      totalTokens: Math.max(0, Math.floor(Number(rawSummary.totalTokens) || 0)),
      totalSteps: Math.max(0, Math.floor(Number(rawSummary.totalSteps) || 0)),
      quotaWindows: Array.isArray(rawSummary.quotaWindows)
        ? rawSummary.quotaWindows.slice(0, 8).map((w) => ({
            pool: famSvcSanitizeText(w?.pool, 32),
            status: famSvcSanitizeText(w?.status, 24),
            reason: famSvcSanitizeText(w?.reason, 40),
            unlimited: Boolean(w?.unlimited),
            unattributedPct: famSvcNumOrNull(w?.unattributedPct),
            pendingCoveragePct: famSvcNumOrNull(w?.pendingCoveragePct),
          }))
        : [],
    },
    me,
    members,
  };
}

function famSvcBuildSanitizedGroups(clientState, hostsReg, sameBoardUrlFn) {
  const groups = [];
  for (const m of clientState.memberships) {
    const matchedHost = hostsReg.hosts.find((h) => h?.url && sameBoardUrlFn(h.url, m.url));
    groups.push({
      id: String(m.id || 'primary'),
      kind: 'membership',
      isActive: String(m.id || '') === String(clientState.activeId || ''),
      hasAdminAccess: Boolean(matchedHost?.adminKey),
      boardTitle: famSvcSanitizeText(m.boardTitle || matchedHost?.boardTitle || matchedHost?.name, 80),
      boardOrigin: famSvcSanitizeOrigin(m.url),
      memberId: famSvcSanitizeText(m.memberId, 64),
      memberName: famSvcSanitizeText(m.memberName, 48),
      isBoundAccount: Boolean(m.expectedEmailHash),
      joinedAt: Number(m.joinedAt) > 0 ? Number(m.joinedAt) : null,
    });
  }
  for (const h of hostsReg.hosts) {
    if (!h?.url) continue;
    if (clientState.memberships.some((m) => sameBoardUrlFn(m.url, h.url))) continue;
    groups.push({
      id: `host:${h.id}`,
      kind: 'host',
      isActive: groups.length === 0 || String(h.id) === String(hostsReg.active || ''),
      hasAdminAccess: Boolean(h.adminKey),
      boardTitle: famSvcSanitizeText(h.boardTitle || h.name || h.id, 80),
      boardOrigin: famSvcSanitizeOrigin(h.url),
      memberId: '',
      memberName: '',
      isBoundAccount: false,
      joinedAt: Number(h.deployedAt || h.updatedAt) > 0 ? Number(h.deployedAt || h.updatedAt) : null,
    });
  }
  return groups;
}

function famSvcResolveTargetGroup(requestedGroupId, clientState, hostsReg, sameBoardUrlFn) {
  const req = String(requestedGroupId || '').trim();
  if (req.startsWith('host:')) {
    const hostId = req.slice('host:'.length);
    const hostEntry = hostsReg.hosts.find((h) => String(h.id) === hostId) || null;
    if (hostEntry) {
      return { membership: null, hostEntry, groupId: `host:${hostEntry.id}` };
    }
  }
  if (req) {
    const m = clientState.memberships.find((item) => String(item.id) === req) || null;
    if (m) {
      const hostEntry = hostsReg.hosts.find((h) => h?.url && sameBoardUrlFn(h.url, m.url)) || null;
      return { membership: m, hostEntry, groupId: String(m.id) };
    }
  }
  const activeMembership =
    clientState.memberships.find((m) => String(m.id) === String(clientState.activeId)) ||
    clientState.memberships[0] ||
    null;
  if (activeMembership) {
    const hostEntry =
      hostsReg.hosts.find((h) => h?.url && sameBoardUrlFn(h.url, activeMembership.url)) || null;
    return {
      membership: activeMembership,
      hostEntry,
      groupId: String(activeMembership.id),
    };
  }
  const activeHost =
    hostsReg.hosts.find((h) => String(h.id) === String(hostsReg.active)) ||
    hostsReg.hosts[0] ||
    null;
  if (activeHost) {
    return { membership: null, hostEntry: activeHost, groupId: `host:${activeHost.id}` };
  }
  return { membership: null, hostEntry: null, groupId: '' };
}

export async function executeFamilyGetAction(data = {}, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  if (epCtx.isTrueRemote) {
    return famSvcJsonResponse(200, {
      ok: false,
      configured: false,
      error: 'unsupported_remote',
    });
  }

  const mods = await famSvcLoadMonorepoModules();
  const home = famSvcResolveHomeDir(opts);
  const rawPeriod = String(data?.period || 'today').trim().toLowerCase();
  const period = FAM_SVC_VALID_PERIODS.has(rawPeriod) ? rawPeriod : 'today';

  const clientState = mods.clientState.readClientMemberships(home);
  const hostsReg = mods.host.readHostsRegistry({ home });
  const groups = famSvcBuildSanitizedGroups(clientState, hostsReg, mods.core.sameBoardUrl);
  const localSummary = readLocalFamilyQuotaSummary({ force: Boolean(data?.refresh) });

  if (groups.length === 0) {
    return famSvcJsonResponse(200, {
      ok: true,
      configured: false,
      clientVersion: mods.core.AGY_FAMILY_VERSION,
      period,
      activeGroupId: '',
      groups: [],
      localSummary,
      board: null,
      boardError: '',
      lastSyncError: '',
    });
  }

  const target = famSvcResolveTargetGroup(
    data?.groupId,
    clientState,
    hostsReg,
    mods.core.sameBoardUrl
  );
  const targetUrl = target.membership?.url || target.hostEntry?.url || '';
  const stateDir = target.membership
    ? mods.clientState.resolveMembershipStateDir(home, target.membership)
    : '';
  const rawLastErr = stateDir
    ? mods.clientState.readJsonSafe(join(stateDir, 'last-sync-error.json'))
    : null;
  const lastSyncError = rawLastErr?.error ? famSvcSanitizeText(rawLastErr.error, 200) : '';

  const fetchFn = createFamilyProxyFetch({ customFetchFn: opts?.fetchFn });
  let board = null;
  let boardError = '';
  if (targetUrl) {
    try {
      const rawBoard = await mods.core.fetchBoardSummary({
        url: targetUrl,
        period,
        viewKey: target.membership?.viewKey || '',
        token: target.membership?.token || '',
        adminKey: target.hostEntry?.adminKey || '',
        fetchFn,
        timeoutMs: 10_000,
      });
      board = famSvcSanitizeBoardPayload(rawBoard, target.membership?.memberId || '');
    } catch (err) {
      boardError = famSvcSanitizeText(err?.message || err, 220);
    }
  }

  return famSvcJsonResponse(200, {
    ok: true,
    configured: true,
    clientVersion: mods.core.AGY_FAMILY_VERSION,
    period,
    activeGroupId: target.groupId,
    boardOrigin: famSvcSanitizeOrigin(targetUrl),
    groups,
    localSummary,
    board,
    boardError,
    lastSyncError,
  });
}

export async function executeFamilyPostAction(data = {}, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  if (epCtx.isTrueRemote) {
    return famSvcJsonResponse(400, {
      ok: false,
      error: 'unsupported_remote',
    });
  }

  const mods = await famSvcLoadMonorepoModules();
  const home = famSvcResolveHomeDir(opts);
  const action = String(data?.action || '').trim().toLowerCase();
  const fetchFn = createFamilyProxyFetch({ customFetchFn: opts?.fetchFn });

  if (action === 'select_group') {
    const groupId = String(data?.groupId || '').trim();
    const state = mods.clientState.readClientMemberships(home);
    if (groupId && state.memberships.some((m) => String(m.id) === groupId)) {
      mods.clientState.writeClientMemberships(home, {
        ...state,
        activeId: groupId,
      });
      clearFamilyLocalSummaryMemo();
    }
    return famSvcJsonResponse(200, {
      ok: true,
      activeGroupId: groupId,
      localSummary: readLocalFamilyQuotaSummary({ force: true }),
    });
  }

  if (action === 'sync') {
    const state = mods.clientState.readClientMemberships(home);
    const reqGroupId = String(data?.groupId || '').trim();
    const targets = reqGroupId
      ? state.memberships.filter((m) => String(m.id) === reqGroupId && m.url && m.token)
      : state.memberships.filter((m) => m?.url && m?.token);
    if (targets.length === 0) {
      return famSvcJsonResponse(400, {
        ok: false,
        error: 'not_joined',
      });
    }
    const fullSync = Boolean(data?.fullSync);
    const results = [];
    for (const cfg of targets) {
      try {
        const res = await mods.hook.runHeadlessSync({
          cfg,
          fullSync,
          home,
          fetchFn,
        });
        results.push({
          groupId: cfg.id,
          ok: true,
          acceptedBuckets: Number(res?.acceptedBuckets || 0),
          pausedByAccountMismatch: Boolean(res?.pausedByAccountMismatch),
        });
      } catch (err) {
        results.push({
          groupId: cfg.id,
          ok: false,
          error: famSvcSanitizeText(err?.message || err, 200),
        });
      }
    }
    clearFamilyLocalSummaryMemo();
    const allOk = results.every((r) => r.ok);
    return famSvcJsonResponse(allOk ? 200 : 207, {
      ok: allOk,
      results,
      error: allOk ? '' : results.find((r) => !r.ok)?.error || 'sync_failed',
      localSummary: readLocalFamilyQuotaSummary({ force: true }),
    });
  }

  if (action === 'open') {
    const clientState = mods.clientState.readClientMemberships(home);
    const hostsReg = mods.host.readHostsRegistry({ home });
    const target = famSvcResolveTargetGroup(
      data?.groupId,
      clientState,
      hostsReg,
      mods.core.sameBoardUrl
    );
    const targetUrl = target.membership?.url || target.hostEntry?.url || '';
    const token = target.membership?.token || '';
    const adminKey = target.hostEntry?.adminKey || '';
    if (!targetUrl || (!token && !adminKey)) {
      return famSvcJsonResponse(400, {
        ok: false,
        error: 'not_configured',
      });
    }
    try {
      const ticketRes = await mods.core.requestWebLoginTicket({
        url: targetUrl,
        token,
        adminKey,
        readonly: false,
        ttlSec: 60,
        fetchFn,
        timeoutMs: 10_000,
      });
      const linkOnly =
        Boolean(data?.linkOnly) ||
        lsRuntimeEndpoint.addr === 'test.invalid' ||
        opts?.openBrowser === false;
      const opened = linkOnly
        ? false
        : mods.browser.openUrlInSystemBrowser(ticketRes.enterUrl, {
            ...(opts?.spawnSyncFn ? { spawnSyncFn: opts.spawnSyncFn } : {}),
          });
      return famSvcJsonResponse(200, {
        ok: true,
        opened,
        enterUrl: ticketRes.enterUrl,
        expiresInSec: 60,
      });
    } catch (err) {
      return famSvcJsonResponse(502, {
        ok: false,
        error: famSvcSanitizeText(err?.message || err, 220),
      });
    }
  }

  if (action === 'join') {
    const inviteInput = String(data?.invite || '').trim();
    if (!inviteInput) {
      return famSvcJsonResponse(400, {
        ok: false,
        error: 'missing_invite',
      });
    }
    try {
      const joined = await mods.clientState.joinFamilyBoard(inviteInput, {
        home,
        forceReplace: Boolean(data?.force),
        fetchFn,
      });
      if (opts?.skipInitialSync !== true) {
        try {
          await mods.hook.runHeadlessSync({
            cfg: joined,
            fullSync: false,
            home,
            fetchFn,
          });
        } catch {
          // 首次加入后的静默同步若失败不阻断加入成功结果
        }
      }
      clearFamilyLocalSummaryMemo();
      return famSvcJsonResponse(200, {
        ok: true,
        joined: {
          id: String(joined.id || 'primary'),
          boardTitle: famSvcSanitizeText(joined.boardTitle, 80),
          boardOrigin: famSvcSanitizeOrigin(joined.url),
          memberId: famSvcSanitizeText(joined.memberId, 64),
          memberName: famSvcSanitizeText(joined.memberName, 48),
          joinAction: String(joined.joinAction || 'joined'),
          totalMemberships: Number(joined.totalMemberships || 1),
        },
        localSummary: readLocalFamilyQuotaSummary({ force: true }),
      });
    } catch (err) {
      const isConflict = err?.code === 'MEMBERSHIP_CONFLICT' || /conflict|already joined/i.test(String(err?.message || ''));
      return famSvcJsonResponse(isConflict ? 409 : 400, {
        ok: false,
        conflict: isConflict,
        error: famSvcSanitizeText(err?.message || err, 220),
      });
    }
  }

  if (action === 'leave') {
    const removeAll = Boolean(data?.all);
    const selector = removeAll ? '' : String(data?.groupId || '').trim();
    try {
      const removedRes = mods.clientState.removeClientMembership(home, selector, {
        all: removeAll,
      });
      clearFamilyLocalSummaryMemo();
      return famSvcJsonResponse(200, {
        ok: true,
        removedCount: Array.isArray(removedRes?.removed) ? removedRes.removed.length : 0,
        remainingCount: Array.isArray(removedRes?.remaining) ? removedRes.remaining.length : 0,
        localSummary: readLocalFamilyQuotaSummary({ force: true }),
      });
    } catch (err) {
      return famSvcJsonResponse(400, {
        ok: false,
        error: famSvcSanitizeText(err?.message || err, 200),
      });
    }
  }

  return famSvcJsonResponse(400, {
    ok: false,
    error: 'unsupported_family_action',
  });
}
