/**
 * @fileoverview GitHub 静默资料同步常驻异步调度器 (`sync/scheduler.mjs`)。
 *
 * 职责边界：
 * - 延迟非阻塞启动（默认启动后 5s 异步首次巡检，0 Token 开销，绝不拖慢宿主启动）；
 * - 跨进程文件租约锁：当 `sidecar-worker` 与 `bridge-daemon` 同时存活时，仅单一实例持有定时轮询与 `fs.watch` 监听；
 * - 本地 `bi-directional` 目录变更防抖触发（`debounceSec`）+ 远端 `ls-remote` 定时轮询（`pollIntervalSec`）；
 * - 断网 / 代理未开时静默指数退避（30s -> 60s -> 120s -> 300s -> 最大 900s），不抛未捕获异常。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expandSyncLocalPath,
  expandWorkspaceLocalRoots,
  readGitSyncRuntimeStatus,
  readSyncConfig,
  writeGitSyncRuntimeStatus,
} from './config-store.mjs';
import { syncRepositoryOnce } from './mirror-engine.mjs';

const LEASE_TTL_MS = 45_000;
const LEASE_RENEW_MS = 18_000;
const STARTUP_DELAY_MS = 5_000;
const BACKOFF_STEPS_MS = [30_000, 60_000, 120_000, 300_000, 900_000];

function isPidRunning(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function resolveLeaseFilePath(dataDir) {
  const hash = createHash('sha256').update(String(dataDir)).digest('hex').slice(0, 12);
  return join(tmpdir(), `agy-usage-control-gitsync-lease-${hash}.json`);
}

export function createGitSyncScheduler({
  dataDir,
  homeDir = homedir(),
  resolveProxyUrlFn = null,
  onStatusChange = null,
  startupDelayMs = STARTUP_DELAY_MS,
  gitBinary = 'git',
} = {}) {
  const instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const leasePath = resolveLeaseFilePath(dataDir);

  let started = false;
  let stopped = false;
  let inFlightPromise = null;
  let pendingTriggerForce = false;
  let consecutiveFailures = 0;
  let startupTimer = null;
  let pollTimer = null;
  let debounceTimer = null;
  let leaseTimer = null;
  const activeWatchers = new Map();

  function tryAcquireOrRenewLease(nowMs = Date.now()) {
    if (stopped) return false;
    try {
      if (existsSync(leasePath)) {
        const raw = JSON.parse(readFileSync(leasePath, 'utf8'));
        const holderAlive =
          raw &&
          raw.instanceId !== instanceId &&
          nowMs - Number(raw.renewedAtMs || 0) < LEASE_TTL_MS &&
          isPidRunning(raw.pid);
        if (holderAlive) {
          return false;
        }
      }
      writeFileSync(
        leasePath,
        JSON.stringify({
          instanceId,
          pid: process.pid,
          renewedAtMs: nowMs,
        }),
        { encoding: 'utf8', mode: 0o600 }
      );
      return true;
    } catch {
      return false;
    }
  }

  function releaseLeaseIfOwned() {
    try {
      if (!existsSync(leasePath)) return;
      const raw = JSON.parse(readFileSync(leasePath, 'utf8'));
      if (raw?.instanceId === instanceId) {
        rmSync(leasePath, { force: true });
      }
    } catch {}
  }

  function closeAllWatchers() {
    for (const watcher of activeWatchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    activeWatchers.clear();
  }

  function scheduleDebouncedBiDirSync() {
    if (stopped) return;
    const cfg = readSyncConfig(dataDir);
    if (!cfg.enabled || !cfg.repoUrl) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    const delayMs = Math.max(2000, Number(cfg.debounceSec || 10) * 1000);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runCycle({ force: false, bypassLease: false });
    }, delayMs);
    debounceTimer.unref?.();
  }

  function reconcileWatchers() {
    if (stopped) {
      closeAllWatchers();
      return;
    }
    const cfg = readSyncConfig(dataDir);
    const status = readGitSyncRuntimeStatus(dataDir);
    const conflictIds = new Set((status.conflicts || []).map((c) => String(c.ruleId || '')));
    const desiredPaths = new Set();

    if (cfg.enabled && cfg.repoUrl) {
      const watchTargets = [];
      for (const rule of cfg.mappings) {
        if (!rule.enabled || rule.mode !== 'bi-directional') continue;
        if (conflictIds.has(rule.id)) continue;
        const abs = expandSyncLocalPath(rule.localPath, homeDir);
        if (abs) watchTargets.push({ abs, ignoreBuildDirs: [] });
      }
      if (cfg.workspaceBackup?.enabled) {
        const wsRoots = expandWorkspaceLocalRoots(cfg.workspaceBackup.localRoot, homeDir);
        for (const wsAbs of wsRoots) {
          watchTargets.push({
            abs: wsAbs,
            ignoreBuildDirs: cfg.workspaceBackup.ignoreBuildDirs || ['Debug', 'Release'],
          });
        }
      }
      for (const target of watchTargets) {
        const { abs, ignoreBuildDirs } = target;
        desiredPaths.add(abs);
        if (!activeWatchers.has(abs)) {
          try {
            mkdirSync(abs, { recursive: true });
            const ignoreLower = new Set(
              (ignoreBuildDirs || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
            );
            const w = watch(
              abs,
              { recursive: process.platform === 'darwin' || process.platform === 'win32' },
              (_event, filename) => {
                const rawName = String(filename || '').replace(/\\/g, '/');
                const segs = rawName.split('/').filter(Boolean);
                if (
                  segs.some((seg) => {
                    const low = seg.toLowerCase();
                    return (
                      seg === '.git' ||
                      seg === '.metadata' ||
                      seg === 'RemoteSystemsTempFiles' ||
                      seg === 'node_modules' ||
                      seg === '.DS_Store' ||
                      seg === 'Thumbs.db' ||
                      ignoreLower.has(low)
                    );
                  })
                ) {
                  return;
                }
                scheduleDebouncedBiDirSync();
              }
            );
            w.on?.('error', () => {});
            activeWatchers.set(abs, w);
          } catch {
            // 平台不支持 recursive watch 或目录不可监听时自动退化为定时轮询双向同步
          }
        }
      }
    }

    for (const [watchedPath, watcher] of activeWatchers.entries()) {
      if (!desiredPaths.has(watchedPath)) {
        try {
          watcher.close();
        } catch {}
        activeWatchers.delete(watchedPath);
      }
    }
  }

  function scheduleNextPoll(delayOverrideMs = 0) {
    if (stopped) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const cfg = readSyncConfig(dataDir);
    if (!cfg.enabled || !cfg.repoUrl) return;
    const baseMs = Math.max(30_000, Number(cfg.pollIntervalSec || 300) * 1000);
    const nextDelayMs = delayOverrideMs > 0 ? delayOverrideMs : baseMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runCycle({ force: false, bypassLease: false });
    }, nextDelayMs);
    pollTimer.unref?.();
  }

  async function runCycle({ force = false, bypassLease = false } = {}) {
    if (stopped && !bypassLease) {
      return { ok: false, skipped: true, reason: 'stopped' };
    }
    if (!bypassLease && !tryAcquireOrRenewLease()) {
      closeAllWatchers();
      scheduleNextPoll(60_000);
      return { ok: true, skipped: true, reason: 'lease_held_by_peer' };
    }
    reconcileWatchers();

    if (inFlightPromise) {
      if (force) pendingTriggerForce = true;
      return inFlightPromise;
    }

    inFlightPromise = (async () => {
      try {
        const res = await syncRepositoryOnce({
          dataDir,
          homeDir,
          resolveProxyUrlFn,
          force,
          gitBinary,
        });

        if (!res.ok && res.isTransientNetwork) {
          const stepIdx = Math.min(BACKOFF_STEPS_MS.length - 1, consecutiveFailures);
          const backoffMs = BACKOFF_STEPS_MS[stepIdx];
          consecutiveFailures += 1;
          const backoffStatus = writeGitSyncRuntimeStatus(dataDir, {
            enabled: true,
            state: 'backoff',
            backoffUntilMs: Date.now() + backoffMs,
            lastPollAtMs: Date.now(),
            lastError: String(res.error || 'Network or proxy unreachable').slice(0, 220),
          });
          onStatusChange?.(backoffStatus);
          scheduleNextPoll(backoffMs);
          return { ...res, backoffMs, status: backoffStatus };
        }

        if (!res.ok && !res.hasConflict) {
          const errStatus = writeGitSyncRuntimeStatus(dataDir, {
            enabled: true,
            state: 'error',
            lastPollAtMs: Date.now(),
            lastError: String(res.error || 'Git sync failed').slice(0, 220),
          });
          onStatusChange?.(errStatus);
          scheduleNextPoll();
          return { ...res, status: errStatus };
        }

        consecutiveFailures = 0;
        reconcileWatchers();
        onStatusChange?.(res.status);
        scheduleNextPoll();
        return res;
      } catch (err) {
        const safeErr = String(err?.message || err || 'Unexpected sync error').slice(0, 220);
        const fallbackStatus = writeGitSyncRuntimeStatus(dataDir, {
          lastError: safeErr,
        });
        onStatusChange?.(fallbackStatus);
        scheduleNextPoll(60_000);
        return { ok: false, error: safeErr, status: fallbackStatus };
      } finally {
        inFlightPromise = null;
        if (pendingTriggerForce && !stopped) {
          pendingTriggerForce = false;
          void runCycle({ force: true, bypassLease: true });
        }
      }
    })();

    return inFlightPromise;
  }

  function start() {
    if (started) return;
    started = true;
    stopped = false;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (stopped) return;
      if (tryAcquireOrRenewLease()) {
        reconcileWatchers();
      }
      void runCycle({ force: false, bypassLease: false });
    }, Math.max(50, Number(startupDelayMs) || STARTUP_DELAY_MS));
    startupTimer.unref?.();

    leaseTimer = setInterval(() => {
      if (stopped) return;
      if (tryAcquireOrRenewLease()) {
        reconcileWatchers();
      } else {
        closeAllWatchers();
      }
    }, LEASE_RENEW_MS);
    leaseTimer.unref?.();
  }

  async function stop() {
    stopped = true;
    started = false;
    for (const t of [startupTimer, pollTimer, debounceTimer]) {
      if (t) clearTimeout(t);
    }
    if (leaseTimer) clearInterval(leaseTimer);
    startupTimer = null;
    pollTimer = null;
    debounceTimer = null;
    leaseTimer = null;
    closeAllWatchers();
    if (inFlightPromise) {
      try {
        await inFlightPromise;
      } catch {}
    }
    releaseLeaseIfOwned();
  }

  function reloadConfig() {
    consecutiveFailures = 0;
    if (!stopped && tryAcquireOrRenewLease()) {
      reconcileWatchers();
      scheduleNextPoll();
    }
  }

  function syncNow() {
    consecutiveFailures = 0;
    return runCycle({ force: true, bypassLease: true });
  }

  return {
    start,
    stop,
    reloadConfig,
    syncNow,
  };
}
