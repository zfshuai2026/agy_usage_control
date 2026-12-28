/**
 * @fileoverview In-process non-blocking statusLine tap bridge for the unified plugin.
 *
 * Feeds official Antigravity CLI `statusLine` JSON payloads into `agy-family` so:
 * 1. `~/.config/agy-family/quota-cache.json` stays fresh (5h & weekly pools + planTier + account hash);
 * 2. Throttled detached background syncs (`master sync` / `member sync`) wake on schedule;
 * 3. Zero bytes are ever written to `stdout` (leaving terminal ANSI output exclusively to `usage-monitor`).
 */

import '../../core/src/quiet-sqlite-warning.mjs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSha256Hex } from '../../core/src/account.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../core/src/fs-json.mjs';
import { normalizeBaseUrl, sameBoardUrl } from '../../core/src/invite.mjs';
import { ingestActiveStatusLine, resolveMasterConfigForBoard } from '../../core/src/quota.mjs';
import { resolveSyncIntervalSeconds } from '../../core/src/sync-interval.mjs';
import { readHostsRegistry, resolveHostStateDir } from './host.mjs';
import { withNodeEnvProxy } from './pending-sync.mjs';

const MEMBERSHIP_STATE_REL_RE = /^memberships\/[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_CLI_BIN_PATH = fileURLToPath(new URL('../bin/agy-family.mjs', import.meta.url));

function safeNormUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return normalizeBaseUrl(rawUrl);
  } catch {
    return '';
  }
}

function resolveMembershipStateDirLight(home, membership) {
  const base = join(home, '.config', 'agy-family');
  const rel = typeof membership?.stateDir === 'string' ? membership.stateDir.trim() : '';
  if (!rel || !MEMBERSHIP_STATE_REL_RE.test(rel)) return base;
  return join(base, rel);
}

function readMembershipsLight(home) {
  const raw = readJsonSafe(join(home, '.config', 'agy-family', 'client.json'));
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.memberships)) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < raw.memberships.length; i++) {
      const m = raw.memberships[i];
      if (!m || typeof m !== 'object' || !m.url) continue;
      const id =
        String(m.id || (i === 0 ? 'primary' : `grp_${i + 1}`)).trim() ||
        (i === 0 ? 'primary' : `grp_${i + 1}`);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        stateDir:
          typeof m.stateDir === 'string' && MEMBERSHIP_STATE_REL_RE.test(m.stateDir.trim())
            ? m.stateDir.trim()
            : '',
        url: String(m.url).trim(),
        token: String(m.token || '').trim(),
        expectedEmailHash: normalizeSha256Hex(m.expectedEmailHash || ''),
      });
    }
    return out;
  }
  if (!raw.url) return [];
  return [
    {
      id: String(raw.id || 'primary').trim() || 'primary',
      stateDir:
        typeof raw.stateDir === 'string' && MEMBERSHIP_STATE_REL_RE.test(raw.stateDir.trim())
          ? raw.stateDir.trim()
          : '',
      url: String(raw.url).trim(),
      token: String(raw.token || '').trim(),
      expectedEmailHash: normalizeSha256Hex(raw.expectedEmailHash || ''),
    },
  ];
}

/**
 * Silently ingests an Antigravity CLI `statusLine` payload into `agy-family` quota cache
 * and dispatches throttled detached master/member syncs when due.
 *
 * @param {Record<string, unknown>|null} payload
 * @param {{
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   cliPath?: string,
 *   spawnFn?: typeof spawn,
 *   allowBackgroundSpawn?: boolean,
 * }} [options]
 */
export function tapFamilyStatusLinePayload(
  payload,
  {
    home = homedir(),
    env = process.env,
    cliPath = DEFAULT_CLI_BIN_PATH,
    spawnFn = spawn,
    allowBackgroundSpawn = true,
  } = {}
) {
  const fallback = { captured: false, matchedMaster: false, emailHash: '', quota: null };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return fallback;
  }
  try {
    let capturedRes = fallback;
    try {
      capturedRes = ingestActiveStatusLine(payload, { home, fastNonBlocking: true }) || fallback;
    } catch {
      capturedRes = fallback;
    }

    if (!allowBackgroundSpawn) {
      return capturedRes;
    }

    const memberships = readMembershipsLight(home);
    const capturedHash = normalizeSha256Hex(capturedRes.emailHash || '');
    const matchedMasterUrls = new Set();

    if (capturedRes.captured && capturedHash) {
      try {
        const hostReg = readHostsRegistry({ home });
        for (const h of hostReg.hosts) {
          if (!h?.url || !h.adminKey) continue;
          const resolved = resolveMasterConfigForBoard({ home, url: h.url, hosts: hostReg.hosts });
          if (!resolved.binding || normalizeSha256Hex(resolved.binding.emailHash) !== capturedHash) {
            continue;
          }
          const normUrl = safeNormUrl(h.url);
          if (!normUrl) continue;
          matchedMasterUrls.add(normUrl);
          try {
            const hostDir = resolveHostStateDir(home, h);
            const joinedMatch = memberships.find((m) => m?.url && sameBoardUrl(m.url, normUrl));
            const intervalDir = joinedMatch
              ? resolveMembershipStateDirLight(home, joinedMatch)
              : hostDir;
            const hostPushIntervalMs = Math.max(
              15_000,
              resolveSyncIntervalSeconds({ home, stateDir: intervalDir }) * 1000
            );
            const throttlePath = join(hostDir, 'last-master-push.json');
            const prev = readJsonSafe(throttlePath);
            const now = Date.now();
            if (!prev?.ts || now - Number(prev.ts) >= hostPushIntervalMs) {
              writeJsonAtomic(throttlePath, { ts: now }, 0o600);
              const nextEnv = withNodeEnvProxy({ ...env, AGY_FAMILY_PLUGIN_HOOK: '1' });
              const child = spawnFn(
                process.execPath,
                [cliPath, 'master', 'sync', '--url', normUrl, '--quiet', '--no-probe'],
                {
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                  cwd: home,
                  env: nextEnv,
                }
              );
              child?.on?.('error', () => {});
              child?.unref?.();
            }
          } catch {}
        }
      } catch {}
    }

    try {
      for (const clientCfg of memberships) {
        const expectedHash = normalizeSha256Hex(clientCfg?.expectedEmailHash || '');
        const memberMatches = Boolean(
          clientCfg?.url &&
            clientCfg?.token &&
            (!expectedHash || !capturedHash || capturedHash === expectedHash)
        );
        if (!memberMatches) continue;
        const mStateDir = resolveMembershipStateDirLight(home, clientCfg);
        const mPushIntervalMs = Math.max(
          15_000,
          resolveSyncIntervalSeconds({ home, stateDir: mStateDir }) * 1000
        );
        const mIdleHeartbeatMs = Math.max(10 * 60_000, mPushIntervalMs);
        const hasFreshMemberQuota = Boolean(
          capturedRes.captured &&
            !matchedMasterUrls.has(safeNormUrl(clientCfg.url)) &&
            (!expectedHash || (capturedHash && capturedHash === expectedHash))
        );
        const throttlePath = join(
          mStateDir,
          hasFreshMemberQuota ? 'last-member-quota-push.json' : 'last-idle-coverage-push.json'
        );
        const minGapMs = hasFreshMemberQuota ? mPushIntervalMs : mIdleHeartbeatMs;
        const prev = readJsonSafe(throttlePath);
        const now = Date.now();
        if (!prev?.ts || now - Number(prev.ts) >= minGapMs) {
          writeJsonAtomic(throttlePath, { ts: now }, 0o600);
          const spawnArgs = [
            cliPath,
            'sync',
            '--quiet',
            '--no-probe',
            ...(clientCfg.id
              ? ['--membership-id', clientCfg.id]
              : ['--group', safeNormUrl(clientCfg.url) || clientCfg.url, '--member-only']),
          ];
          const child = spawnFn(process.execPath, spawnArgs, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            cwd: home,
            env: withNodeEnvProxy({
              ...env,
              AGY_FAMILY_SYNC_CLAIMED: '1',
              AGY_FAMILY_PLUGIN_HOOK: '1',
            }),
          });
          child?.on?.('error', () => {});
          child?.unref?.();
        }
      }
    } catch {}

    return capturedRes;
  } catch {
    return fallback;
  }
}
