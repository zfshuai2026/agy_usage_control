/**
 * @fileoverview GitHub 静默资料同步面板后端桥接与常驻守护托管 (`backend/git-sync/service.mjs`, native ESM)。
 */

import { homedir } from 'node:os';
import {
  DEFAULT_PLUGIN_UPDATE_REPO,
  normalizePluginUpdateRepo,
} from '../../shared/settings-normalization.mjs';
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

function gitSyncShouldShareToken() {
  return (
    lsRuntimeEndpoint.addr !== 'test.invalid' ||
    Boolean(String(process.env.AGY_USAGE_CONTROL_TEST_HOME || '').trim())
  );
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
  const homeDir = gitSyncResolveHomeDir(opts);
  const config = mods.configStore.readPublicSyncConfig(dataDir, {
    home: homeDir,
    allowSharedFallback: gitSyncShouldShareToken(),
  });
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

  const shareTokOpts = {
    home: homeDir,
    mirrorToShared: gitSyncShouldShareToken(),
    allowSharedFallback: gitSyncShouldShareToken(),
  };

  if (action === 'verify_github_token') {
    const incomingTok = typeof data?.token === 'string' ? data.token.trim() : '';
    const effectiveTok =
      incomingTok || mods.configStore.readSyncSecretToken(dataDir, shareTokOpts);
    if (!effectiveTok) {
      return gitSyncJsonResponse(400, {
        ok: false,
        error: '请输入有效的 GitHub Personal Access Token',
      });
    }
    const settings = loadSettings();
    const targetRepo =
      normalizePluginUpdateRepo(data?.updateRepo ?? settings?.pluginUpdateRepo) ||
      DEFAULT_PLUGIN_UPDATE_REPO;
    const probeRepoUrl = `https://github.com/${targetRepo}.git`;
    let proxyUrl = '';
    try {
      proxyUrl = (await gitSyncResolveProxyForHost('github.com')) || '';
    } catch {
      proxyUrl = '';
    }
    const probe = await mods.engine.testRemoteRepository({
      repoUrl: probeRepoUrl,
      branch: 'main',
      authMode: 'token',
      token: effectiveTok,
      proxyUrl,
      timeoutMs: 15_000,
    });
    if (!probe.ok) {
      return gitSyncJsonResponse(400, {
        ok: false,
        timedOut: Boolean(probe.timedOut),
        error: probe.error || `无法使用该 Token 访问团队仓库 (${targetRepo})`,
      });
    }
    mods.configStore.writeSyncSecretToken(dataDir, effectiveTok, shareTokOpts);
    const curCfg = mods.configStore.readSyncConfig(dataDir);
    if (curCfg.authMode !== 'token') {
      mods.configStore.writeSyncConfig(dataDir, { ...curCfg, authMode: 'token' });
    }
    clearGitSyncStatusMemo();
    opts?.onMutated?.();
    defaultGitSyncScheduler?.reloadConfig?.();
    return gitSyncJsonResponse(200, {
      ok: true,
      hasToken: true,
      tokenHint: mods.configStore.maskSecretTokenHint(effectiveTok),
      verifiedRepo: targetRepo,
      remoteSha: probe.remoteSha || '',
      telemetrySummary: readLocalGitSyncTelemetrySummary({ force: true }),
    });
  }

  if (action === 'save_config') {
    const prevCfg = mods.configStore.readSyncConfig(dataDir);
    const rawCfg = data?.config && typeof data.config === 'object' ? data.config : data;
    const mergedInput = {
      ...prevCfg,
      ...rawCfg,
      repoUrl:
        rawCfg?.repoUrl !== undefined
          ? rawCfg.repoUrl
          : prevCfg.repoUrl || mods.configStore.DEFAULT_SYNC_REPO_URL,
      workspaceBackup:
        rawCfg?.workspaceBackup && typeof rawCfg.workspaceBackup === 'object'
          ? { ...(prevCfg.workspaceBackup || {}), ...rawCfg.workspaceBackup }
          : prevCfg.workspaceBackup,
    };
    const previewNorm = mods.configStore.normalizeSyncConfig(mergedInput);
    if (previewNorm.enabled && previewNorm.workspaceBackup?.enabled) {
      const absWsRoots = mods.configStore.expandWorkspaceLocalRoots(
        previewNorm.workspaceBackup.localRoot,
        homeDir
      );
      if (absWsRoots.length === 0) {
        return gitSyncJsonResponse(400, {
          ok: false,
          error:
            '请指定具体的授权工作子目录（多个目录可用 ; 分隔，如 D:\\DSP_Work; E:\\Projects），不能指定磁盘根、用户主目录、Downloads 或 C:\\ti 等官方 SDK 安装根目录',
        });
      }
    }
    const savedCfg = mods.configStore.writeSyncConfig(dataDir, mergedInput);
    const targetTokOpts = { ...shareTokOpts, provider: savedCfg.provider || 'github' };
    if (typeof data?.token === 'string') {
      const trimmedTok = data.token.trim();
      if (trimmedTok || data?.clearToken === true) {
        mods.configStore.writeSyncSecretToken(dataDir, trimmedTok, targetTokOpts);
      }
    } else if (data?.clearToken === true) {
      mods.configStore.writeSyncSecretToken(dataDir, '', targetTokOpts);
    }
    if (typeof data?.gitlabToken === 'string') {
      const trimmedGl = data.gitlabToken.trim();
      if (trimmedGl || data?.clearGitlabToken === true) {
        mods.configStore.writeSyncSecretToken(dataDir, trimmedGl, {
          ...shareTokOpts,
          provider: 'gitlab',
        });
      }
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
      config: mods.configStore.readPublicSyncConfig(dataDir, shareTokOpts),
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
        ? draftTok ||
          mods.configStore.readSyncSecretToken(dataDir, {
            ...shareTokOpts,
            provider: merged.provider || 'github',
          })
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
      provider: merged.provider || 'github',
      branch: merged.branch,
      authMode: merged.authMode,
      token,
      proxyUrl,
      tlsVerify: merged.tlsVerify !== false,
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
