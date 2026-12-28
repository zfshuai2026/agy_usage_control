/**
 * @fileoverview 零阻塞 GitHub 静默资料同步状态快照读取器 (`backend/git-sync/status-store.mjs`, VM 兼容轻量模块)。
 *
 * 供 `telemetry/service.mjs` 与浮层胶囊读取 `gitSyncStatus`（含 `conflictCount` 与备份分支告警列表），
 * 4 秒内存缓存，零子进程开销、零密钥字段。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, lsRuntimeEndpoint } from '../core/environment.mjs';

export const GIT_SYNC_STATUS_MEMO_TTL_MS = 4000;

let gitSyncStatusMemo = {
  dirKey: '',
  atMs: 0,
  value: null,
};

export function clearGitSyncStatusMemo() {
  gitSyncStatusMemo = {
    dirKey: '',
    atMs: 0,
    value: null,
  };
}

export function readLocalGitSyncTelemetrySummary({ force = false, nowMs = Date.now() } = {}) {
  const explicitDir = String(process.env.AGY_USAGE_CONTROL_SYNC_DATA_DIR || '').trim();
  if (!explicitDir && lsRuntimeEndpoint.addr === 'test.invalid') {
    return {
      enabled: false,
      state: 'disabled',
      conflictCount: 0,
      conflicts: [],
      updatedAtMs: 0,
    };
  }
  const targetDataDir = explicitDir || DATA_DIR;
  if (
    !force &&
    gitSyncStatusMemo.value &&
    gitSyncStatusMemo.dirKey === targetDataDir &&
    nowMs - gitSyncStatusMemo.atMs < GIT_SYNC_STATUS_MEMO_TTL_MS
  ) {
    return gitSyncStatusMemo.value;
  }

  const statusFile = join(targetDataDir, 'git-sync-status.json');
  let parsed = null;
  if (existsSync(statusFile)) {
    try {
      const raw = readFileSync(statusFile, 'utf8').replace(/^\uFEFF/, '');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') parsed = obj;
    } catch {
      parsed = null;
    }
  }

  const rawConflicts = Array.isArray(parsed?.conflicts) ? parsed.conflicts : [];
  const conflicts = rawConflicts.slice(0, 8).map((c) => ({
    ruleId: String(c?.ruleId || ''),
    repoSubdir: String(c?.repoSubdir || ''),
    localPath: String(c?.localPath || ''),
    backupBranch: String(c?.backupBranch || ''),
    files: Array.isArray(c?.files) ? c.files.slice(0, 12).map(String) : [],
    atMs: Number(c?.atMs || 0),
  }));

  const summary = {
    enabled: Boolean(parsed?.enabled),
    state: String(parsed?.state || 'disabled'),
    conflictCount: conflicts.length,
    conflicts,
    lastSyncAtMs: Number(parsed?.lastSyncAtMs || 0),
    lastRemoteSha: String(parsed?.lastRemoteSha || '').slice(0, 40),
    backoffUntilMs: Number(parsed?.backoffUntilMs || 0),
    lastError: String(parsed?.lastError || '').slice(0, 200),
    updatedAtMs: Number(parsed?.updatedAtMs || 0),
  };

  gitSyncStatusMemo = {
    dirKey: targetDataDir,
    atMs: nowMs,
    value: summary,
  };
  return summary;
}
