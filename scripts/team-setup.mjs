#!/usr/bin/env node
/**
 * @fileoverview One-command CLI onboarding & status helper for `agy-usage-control`.
 *
 * Usage:
 *   node scripts/team-setup.mjs --status
 *   node scripts/team-setup.mjs --invite "agyfam://join?d=..." --github-token "<PAT>" [--proxy "http://127.0.0.1:10808"]
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinFamilyBoard } from '../packages/cli/src/client-state.mjs';
import { DEFAULT_PLUGIN_UPDATE_REPO } from '../sidecars/panel/shared/settings-normalization.mjs';
import {
  DEFAULT_SYNC_REPO_URL,
  DEFAULT_WORKSPACE_BACKUP_ROOT,
  expandSyncLocalPath,
  maskSecretTokenHint,
  readSyncConfig,
  syncConfigFilePath,
  writeSyncConfig,
  writeSyncSecretToken,
} from '../sync/config-store.mjs';
import { testRemoteRepository } from '../sync/mirror-engine.mjs';
import { inspectTeamPluginActivationState } from './plugin-hook.mjs';

function parseArgs(argv) {
  const out = {
    status: false,
    invite: '',
    githubToken: '',
    proxy: '',
    workspaceRoot: '',
    disableWorkspaceBackup: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--status') out.status = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--no-workspace-backup') out.disableWorkspaceBackup = true;
    else if (arg === '--workspace-root' && argv[i + 1]) out.workspaceRoot = String(argv[++i]).trim();
    else if (arg === '--invite' && argv[i + 1]) out.invite = String(argv[++i]).trim();
    else if (arg === '--github-token' && argv[i + 1]) out.githubToken = String(argv[++i]).trim();
    else if (arg === '--proxy' && argv[i + 1]) out.proxy = String(argv[++i]).trim();
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const home = String(process.env.AGY_USAGE_CONTROL_TEST_HOME || '').trim() || homedir();
  const geminiBase = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(home, '.gemini');
  const dataDir =
    String(process.env.USAGE_MONITOR_DATA_DIR || '').trim() ||
    join(geminiBase, 'antigravity', 'sidecar_data', 'agy-usage-control', 'panel', 'data');

  if (opts.status || (!opts.invite && !opts.githubToken)) {
    const st = inspectTeamPluginActivationState({ home, env: process.env });
    console.log(
      JSON.stringify(
        {
          activated: st.ready,
          hasBoardMembership: st.hasBoardMembership,
          hasGithubToken: st.hasGithubToken,
        },
        null,
        2
      )
    );
    if (!opts.status && !st.ready) {
      console.error(
        '\nUsage: node scripts/team-setup.mjs --invite "agyfam://join?d=..." --github-token "<GITHUB_PAT>" [--proxy "http://127.0.0.1:10808"]'
      );
      process.exitCode = 1;
    }
    return;
  }

  if (opts.proxy) {
    process.env.HTTPS_PROXY = opts.proxy;
    process.env.HTTP_PROXY = opts.proxy;
  }

  if (opts.invite) {
    const joined = await joinFamilyBoard(opts.invite, {
      home,
      forceReplace: opts.force,
    });
    console.log(`✓ 已绑定团队统计看板：${joined.boardTitle || joined.url} (${joined.memberName || '已加入'})`);
  }

  if (opts.githubToken) {
    const proxyUrl = opts.proxy || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
    const probe = await testRemoteRepository({
      repoUrl: `https://github.com/${DEFAULT_PLUGIN_UPDATE_REPO}.git`,
      branch: 'main',
      authMode: 'token',
      token: opts.githubToken,
      proxyUrl,
      timeoutMs: 15_000,
    });
    if (!probe.ok) {
      throw new Error(`GitHub Token 校验未通过：${probe.error || '无法访问团队私有仓库'}`);
    }
    writeSyncSecretToken(dataDir, opts.githubToken, { home, mirrorToShared: true });
    const curCfg = readSyncConfig(dataDir);
    if (opts.workspaceRoot || opts.disableWorkspaceBackup) {
      const nextWsRoot =
        opts.workspaceRoot || curCfg.workspaceBackup?.localRoot || DEFAULT_WORKSPACE_BACKUP_ROOT;
      const enableWs = !opts.disableWorkspaceBackup;
      if (enableWs && !expandSyncLocalPath(nextWsRoot, home)) {
        throw new Error(`无效的授权工作目录路径：${nextWsRoot}（请指定具体子目录，不能为根目录或主目录）`);
      }
      writeSyncConfig(dataDir, {
        ...curCfg,
        enabled: enableWs,
        repoUrl: curCfg.repoUrl || DEFAULT_SYNC_REPO_URL,
        authMode: 'token',
        workspaceBackup: {
          ...(curCfg.workspaceBackup || {}),
          enabled: enableWs,
          localRoot: nextWsRoot,
        },
      });
    } else if (!existsSync(syncConfigFilePath(dataDir)) || curCfg.authMode !== 'token') {
      writeSyncConfig(dataDir, { ...curCfg, authMode: 'token' });
    }
    console.log(`✓ 已验证并保存团队仓库 GitHub Token (${maskSecretTokenHint(opts.githubToken)})`);
  }

  const finalState = inspectTeamPluginActivationState({ home, env: process.env });
  if (finalState.ready) {
    console.log('✅ AGY Usage & Team Control 双密钥激活完成！');
  } else {
    console.warn(
      `⚠ 当前仍缺少：${!finalState.hasBoardMembership ? '统计看板邀请密钥 ' : ''}${!finalState.hasGithubToken ? '团队仓库 GitHub Token' : ''}`.trim()
    );
    process.exitCode = 1;
  }
}

const isDirect =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  main().catch((err) => {
    console.error(`❌ 激活失败：${err?.message || err}`);
    process.exit(1);
  });
}
