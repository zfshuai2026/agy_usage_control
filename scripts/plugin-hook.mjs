#!/usr/bin/env node
/**
 * @fileoverview Native Antigravity 2.0 plugin hook bridge (`hooks.json` -> `agy-family`).
 *
 * Responsibilities:
 * 1. Forwards `PreInvocation` (0-Token `/family` slash commands + `auto-lock` dual-pool
 *    0-Token over-quota interception + `426` version gate) and `Stop` (detached delta sync)
 *    to the bundled `packages/cli` implementation;
 * 2. Deduplicates cleanly during transition if the user ALSO still has an active standalone
 *    `~/.gemini/config/hooks.json` -> `"agy-family"` entry whose target CLI file exists on disk,
 *    preventing duplicate `/family` responses or double Stop sync spawns;
 * 3. Sets `AGY_FAMILY_PLUGIN_HOOK=1` so `handleStop` and detached `drain-pending` workers
 *    recognize the native plugin hook without requiring manual `~/.gemini/config/hooks.json` edits.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(SCRIPT_DIR, '..');
const BUNDLED_CLI_PATH = join(PLUGIN_ROOT, 'packages', 'cli', 'bin', 'agy-family.mjs');

function resolveHomeDir(env = process.env) {
  const explicit = String(env?.AGY_USAGE_CONTROL_TEST_HOME || '').trim();
  return explicit || homedir();
}

function extractCliScriptFromHookCommand(rawCmd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd) return '';
  // Match quoted or unquoted path ending in agy-family.mjs or agy-family-hook-run-*.cmd
  const mjsMatch = cmd.match(/['"]([^'"]+agy-family\.mjs)['"]|(\S+agy-family\.mjs)\b/i);
  if (mjsMatch) return mjsMatch[1] || mjsMatch[2] || '';
  const cmdMatch = cmd.match(/['"]([^'"]+agy-family-hook-run-[^'"]+\.cmd)['"]|(\S+agy-family-hook-run-\S+\.cmd)\b/i);
  if (cmdMatch) return cmdMatch[1] || cmdMatch[2] || '';
  return '';
}

/**
 * Returns true if global `~/.gemini/config/hooks.json` already has an active (`enabled !== false`)
 * standalone `"agy-family"` handler for the same lifecycle event (`PreInvocation` or `Stop`)
 * whose target script exists on disk (and is not this plugin's own script).
 */
export function shouldDeferToActiveGlobalFamilyHook(eventArg, { home = resolveHomeDir(), env = process.env } = {}) {
  if (env?.AGY_USAGE_CONTROL_IGNORE_GLOBAL_HOOK === '1') return false;
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(home, '.gemini');
  const globalHooksPath = join(geminiBase, 'config', 'hooks.json');
  if (!existsSync(globalHooksPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(globalHooksPath, 'utf8').replace(/^\uFEFF/, ''));
    const entry = parsed?.['agy-family'];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (entry.enabled === false) return false;
    const eventKey = eventArg === 'pre-invocation' ? 'PreInvocation' : eventArg === 'stop' ? 'Stop' : '';
    if (!eventKey) return false;
    const handlers = Array.isArray(entry[eventKey]) ? entry[eventKey] : [];
    for (const h of handlers) {
      const cmd = String(h?.command || '').trim();
      if (!cmd || cmd.includes('plugin-hook.mjs')) continue;
      const targetScript = extractCliScriptFromHookCommand(cmd);
      if (targetScript && existsSync(targetScript)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function readJsonSafeLocal(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function inspectTeamPluginActivationState({
  home = resolveHomeDir(),
  env = process.env,
} = {}) {
  const familyDir =
    String(env?.AGY_USAGE_CONTROL_FAMILY_DIR || '').trim() ||
    join(home, '.config', 'agy-family');
  const clientRaw = readJsonSafeLocal(join(familyDir, 'client.json'));
  const hasBoardMembership = Boolean(
    clientRaw &&
      ((Array.isArray(clientRaw.memberships) &&
        clientRaw.memberships.some(
          (m) => m && typeof m === 'object' && String(m.url || '').trim() && String(m.token || '').trim()
        )) ||
        (String(clientRaw.url || '').trim() && String(clientRaw.token || '').trim()))
  );

  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(home, '.gemini');
  const tokenCandidates = [
    env?.USAGE_MONITOR_DATA_DIR ? join(String(env.USAGE_MONITOR_DATA_DIR).trim(), 'sync-credentials.json') : '',
    env?.AGY_USAGE_CONTROL_SYNC_DATA_DIR
      ? join(String(env.AGY_USAGE_CONTROL_SYNC_DATA_DIR).trim(), 'sync-credentials.json')
      : '',
    env?.PLUGIN_DATA ? join(String(env.PLUGIN_DATA).trim(), 'sync-credentials.json') : '',
    join(familyDir, 'team-github-credentials.json'),
    join(geminiBase, 'antigravity', 'sidecar_data', 'agy-usage-control', 'panel', 'data', 'sync-credentials.json'),
    join(geminiBase, 'antigravity-ide', 'sidecar_data', 'agy-usage-control', 'panel', 'data', 'sync-credentials.json'),
    join(geminiBase, 'antigravity-cli', 'sidecar_data', 'agy-usage-control', 'panel', 'data', 'sync-credentials.json'),
  ].filter(Boolean);

  let hasGithubToken = false;
  for (const fp of tokenCandidates) {
    const cred = readJsonSafeLocal(fp);
    if (typeof cred?.token === 'string' && cred.token.trim()) {
      hasGithubToken = true;
      break;
    }
  }

  return {
    ready: hasBoardMembership && hasGithubToken,
    hasBoardMembership,
    hasGithubToken,
  };
}

function buildActivationGateBlockResponse(activationState) {
  const missing = [];
  if (!activationState.hasBoardMembership) {
    missing.push('① 统计看板邀请密钥 (agyfam://join?...)');
  }
  if (!activationState.hasGithubToken) {
    missing.push('② 团队私有仓库 GitHub Token');
  }
  const msg = [
    `🔒 AGY Usage & Team Control 插件未激活（待配置：${missing.join('、')}）。`,
    '请打开右侧辅助栏「AGY Usage & Team Control」面板填入上述两项凭证完成验证激活后再开始使用；',
    '也可在终端一键激活：node ~/.gemini/config/plugins/agy-usage-control/scripts/team-setup.mjs --invite "agyfam://join?..." --github-token "<TOKEN>"',
  ].join('\n');
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: msg,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

export async function runPluginHook(eventArg = process.argv[2] || '', options = {}) {
  const cleanEvent = String(eventArg || '').trim().toLowerCase();
  if (cleanEvent !== 'pre-invocation' && cleanEvent !== 'stop') {
    return {};
  }
  const home = options.home || resolveHomeDir(options.env || process.env);
  const env = options.env || process.env;

  let payload = options.payload;
  if (!payload) {
    let raw = '';
    if (!process.stdin.isTTY) {
      for await (const chunk of process.stdin) {
        raw += chunk;
      }
    }
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    payload = {};
    if (trimmed) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        payload = {};
      }
    }
  }

  if (cleanEvent === 'pre-invocation' && env?.AGY_USAGE_CONTROL_SKIP_ACTIVATION_GATE !== '1') {
    const rawPrompt = String(payload?.lastUserInput ?? payload?.prompt ?? '').trim();
    const isSlashFamilyCmd = /^\/family(?:\s|$)/i.test(rawPrompt);
    const hasInvocationContext =
      Boolean(rawPrompt) ||
      payload?.conversationId !== undefined ||
      payload?.invocationNum !== undefined;
    const isTurnStart = (Number(payload?.invocationNum) || 0) === 0;
    if (hasInvocationContext && isTurnStart && !isSlashFamilyCmd) {
      const act = inspectTeamPluginActivationState({ home, env });
      if (!act.ready) {
        return buildActivationGateBlockResponse(act);
      }
    }
  }

  if (shouldDeferToActiveGlobalFamilyHook(cleanEvent, { home, env })) {
    return {};
  }

  process.env.AGY_FAMILY_PLUGIN_HOOK = '1';

  const [{ handlePreInvocation, handleStop, detectHookSurface }, { extractEmailFromHookPayload, hashEmailSha256, writeActiveAccountCache }] =
    await Promise.all([
      import('../packages/cli/src/hook.mjs'),
      import('../packages/core/src/index.mjs'),
    ]);

  if (cleanEvent === 'pre-invocation') {
    return (await handlePreInvocation(payload, { home, cliPath: BUNDLED_CLI_PATH })) || {};
  }

  const surface = detectHookSurface(payload, home, env);
  const hookEmail = surface !== 'hosted' && extractEmailFromHookPayload(payload);
  if (hookEmail) {
    const h = hashEmailSha256(hookEmail);
    if (h) writeActiveAccountCache(h, { home, slot: surface, source: 'hook' });
  }
  const childEnvBase = { ...env, AGY_FAMILY_PLUGIN_HOOK: '1' };
  const { hostedWorkerEnv } = await import('../packages/cli/src/hosted-plugin.mjs');
  return (
    handleStop({
      home,
      executable: process.execPath,
      cliPath: BUNDLED_CLI_PATH,
      spawnFn:
        surface === 'hosted'
          ? (exe, args, opts) =>
              spawn(exe, args, {
                ...opts,
                cwd: home,
                env: { ...hostedWorkerEnv(opts?.env || childEnvBase, home), AGY_FAMILY_PLUGIN_HOOK: '1' },
              })
          : (exe, args, opts) =>
              spawn(exe, args, {
                ...opts,
                cwd: home,
                env: { ...(opts?.env || childEnvBase), AGY_FAMILY_PLUGIN_HOOK: '1' },
              }),
    }) || {}
  );
}

const isDirect =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirect) {
  runPluginHook()
    .then((res) => {
      process.stdout.write(JSON.stringify(res || {}));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
