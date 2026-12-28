/**
 * @fileoverview GitHub 静默资料同步面板后端桥接与常驻守护托管 (`backend/git-sync/service.mjs`, native ESM)。
 */

import { homedir } from 'node:os';
import { DATA_DIR, lsRuntimeEndpoint } from '../core/environment.mjs';
import { resolveEffectivePluginProxyUrl } from '../proxy/system-proxy.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
} from '../upstream/endpoints.mjs';
import {
  clearGitSyncStatusMemo,
  readLocalGitSyncTelemetrySummary,
} from './status-store.mjs';

let gitSyncBridgeModsPromise = null;
let defaultGitSyncScheduler = null;

async function gitSyncLoadModules() {
  if (!gitSyncBridgeModsPromise) {
    gitSyncBridgeModsPromise = Promise.all([
      import('../../../../sync/config-store.mjs'),
      import('../../../../sync/mirror-engine.mjs'),
      import('../../../../sync/scheduler.mjs'),
    ]).then(([configMod, engineMod, schedulerMod]) => ({
      configStore: configMod,
      engine: engineMod,
      scheduler: schedulerMod,
    }));
  }
  return gitSyncBridgeModsPromise;
}

function gitSyncResolveDataDir(opts = {}) {
  if (opts?.dataDir) return String(opts.dataDir);
  const envDir = String(process.env.AGY_USAGE_CONTROL_SYNC_DATA_DIR || '').trim();
  if (envDir) return envDir;
  return DATA_DIR;
}

function gitSyncResolveHomeDir(opts = {}) {
  if (opts?.homeDir) return String(opts.homeDir);
  const envHome = String(process.env.AGY_USAGE_CONTROL_TEST_HOME || '').trim();
  if (envHome) return envHome;
  return homedir();
}

function gitSyncJsonResponse(status, payload) {
  return {
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

function gitSyncResolveProxyForHost(targetHost) {
  return resolveEffectivePluginProxyUrl(targetHost || 'github.com', {
    settings: loadSettings(),
  });
}

export async function startDefaultGitSyncDaemon(opts = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid' && !opts?.allowInTest) return null;
  if (defaultGitSyncScheduler) return defaultGitSyncScheduler;
  const mods = await gitSyncLoadModules();
  const dataDir = gitSyncResolveDataDir(opts);
  const homeDir = gitSyncResolveHomeDir(opts);
  defaultGitSyncScheduler = mods.scheduler.createGitSyncScheduler({
    dataDir,
    homeDir,
    resolveProxyUrlFn: gitSyncResolveProxyForHost,
    onStatusChange: () => {
      clearGitSyncStatusMemo();
      opts?.onMutated?.();
    },
  });
  defaultGitSyncScheduler.start();
  return defaultGitSyncScheduler;
}

export async function stopDefaultGitSyncDaemon() {
  const cur = defaultGitSyncScheduler;
  defaultGitSyncScheduler = null;
  if (cur) {
    await cur.stop();
  }
}

export async function executeGitSyncGetAction(data = {}, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  if (epCtx.isTrueRemote) {
    return gitSyncJsonResponse(200, {
      ok: false,
      error: 'unsupported_remote',
    });
  }
  const mods = await gitSyncLoadModules();
  const dataDir = gitSyncResolveDataDir(opts);
  const config = mods.configStore.readPublicSyncConfig(dataDir);
  const status = mods.configStore.readGitSyncRuntimeStatus(dataDir);
  return gitSyncJsonResponse(200, {
    ok: true,
    config,
    status,
  });
}

export async function executeGitSyncPostAction(data = {}, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  if (epCtx.isTrueRemote) {
    return gitSyncJsonResponse(400, {
      ok: false,
      error: 'unsupported_remote',
    });
  }

  const mods = await gitSyncLoadModules();
  const dataDir = gitSyncResolveDataDir(opts);
  const homeDir = gitSyncResolveHomeDir(opts);
  const action = String(data?.action || '').trim().toLowerCase();

  if (action === 'save_config') {
    const rawCfg = data?.config && typeof data.config === 'object' ? data.config : data;
    const savedCfg = mods.configStore.writeSyncConfig(dataDir, rawCfg);
    if (typeof data?.token === 'string') {
      const trimmedTok = data.token.trim();
      if (trimmedTok || data?.clearToken === true) {
        mods.configStore.writeSyncSecretToken(dataDir, trimmedTok);
      }
    } else if (data?.clearToken === true) {
      mods.configStore.writeSyncSecretToken(dataDir, '');
    }
    const curStatus = mods.configStore.readGitSyncRuntimeStatus(dataDir);
    const updatedStatus = mods.configStore.writeGitSyncRuntimeStatus(dataDir, {
      enabled: Boolean(savedCfg.enabled && savedCfg.repoUrl),
      state:
        !savedCfg.enabled || !savedCfg.repoUrl
          ? 'disabled'
          : curStatus.conflicts.length > 0
            ? 'conflict'
            : 'idle',
      backoffUntilMs: 0,
      lastError: '',
    });
    clearGitSyncStatusMemo();
    opts?.onMutated?.();
    defaultGitSyncScheduler?.reloadConfig?.();
    if (savedCfg.enabled && savedCfg.repoUrl && data?.triggerSync === true) {
      if (defaultGitSyncScheduler) {
        void defaultGitSyncScheduler.syncNow();
      }
    }
    return gitSyncJsonResponse(200, {
      ok: true,
      config: mods.configStore.readPublicSyncConfig(dataDir),
      status: updatedStatus,
    });
  }

  if (action === 'test_connection') {
    const saved = mods.configStore.readSyncConfig(dataDir);
    const draft = data?.config && typeof data.config === 'object' ? data.config : {};
    const merged = mods.configStore.normalizeSyncConfig({ ...saved, ...draft });
    if (!merged.repoUrl) {
      return gitSyncJsonResponse(400, { ok: false, error: 'Missing repository URL' });
    }
    const draftTok = typeof data?.token === 'string' && data.token.trim() ? data.token.trim() : '';
    const token =
      merged.authMode === 'token'
        ? draftTok || mods.configStore.readSyncSecretToken(dataDir)
        : '';
    let proxyUrl = '';
    if (merged.proxyMode === 'follow_plugin') {
      try {
        let host = 'github.com';
        try {
          host = new URL(merged.repoUrl).hostname || 'github.com';
        } catch {}
        proxyUrl = (await gitSyncResolveProxyForHost(host)) || '';
      } catch {
        proxyUrl = '';
      }
    }
    const probe = await mods.engine.testRemoteRepository({
      repoUrl: merged.repoUrl,
      branch: merged.branch,
      authMode: merged.authMode,
      token,
      proxyUrl,
      timeoutMs: merged.gitTimeoutMs,
    });
    return gitSyncJsonResponse(probe.ok ? 200 : 502, {
      ok: probe.ok,
      remoteSha: probe.remoteSha || '',
      emptyRemoteBranch: Boolean(probe.emptyRemoteBranch),
      timedOut: Boolean(probe.timedOut),
      error: probe.error || '',
    });
  }

  if (action === 'sync_now') {
    const res = defaultGitSyncScheduler
      ? await defaultGitSyncScheduler.syncNow()
      : await mods.engine.syncRepositoryOnce({
          dataDir,
          homeDir,
          resolveProxyUrlFn: gitSyncResolveProxyForHost,
          force: true,
        });
    clearGitSyncStatusMemo();
    opts?.onMutated?.();
    return gitSyncJsonResponse(200, {
      ok: Boolean(res?.ok),
      hasConflict: Boolean(res?.hasConflict),
      skipped: Boolean(res?.skipped),
      remoteSha: res?.remoteSha || '',
      error: res?.error || '',
      status: mods.configStore.readGitSyncRuntimeStatus(dataDir),
      telemetrySummary: readLocalGitSyncTelemetrySummary({ force: true }),
    });
  }

  if (action === 'ack_conflict') {
    const ruleId = String(data?.ruleId || '').trim();
    const status = mods.engine.acknowledgeMappingConflict(dataDir, ruleId);
    clearGitSyncStatusMemo();
    opts?.onMutated?.();
    defaultGitSyncScheduler?.reloadConfig?.();
    return gitSyncJsonResponse(200, {
      ok: true,
      status,
      telemetrySummary: readLocalGitSyncTelemetrySummary({ force: true }),
    });
  }

  return gitSyncJsonResponse(400, {
    ok: false,
    error: 'unsupported_git_sync_action',
  });
}
