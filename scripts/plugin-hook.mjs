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

export async function runPluginHook(eventArg = process.argv[2] || '', options = {}) {
  const cleanEvent = String(eventArg || '').trim().toLowerCase();
  if (cleanEvent !== 'pre-invocation' && cleanEvent !== 'stop') {
    return {};
  }
  const home = options.home || resolveHomeDir(options.env || process.env);
  const env = options.env || process.env;

  if (shouldDeferToActiveGlobalFamilyHook(cleanEvent, { home, env })) {
    return {};
  }

  process.env.AGY_FAMILY_PLUGIN_HOOK = '1';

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
