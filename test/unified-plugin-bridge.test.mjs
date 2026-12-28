import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectAntigravityIntegration } from '../packages/cli/src/hook.mjs';
import {
  inspectTeamPluginActivationState,
  runPluginHook,
  shouldDeferToActiveGlobalFamilyHook,
} from '../scripts/plugin-hook.mjs';
import {
  applyCliStatusLineToSettingsObject,
  isLegacyAgyFamilyStatusLineCommand,
} from '../sidecars/panel/backend/cli/install.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('plugin hooks.json bridge executes 0-token /family when global hook is absent and deduplicates when active global agy-family hook exists', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-uc-hook-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // 1. No global hooks.json -> plugin hook handles /family directly with 0 tokens
  const resDirect = await runPluginHook('pre-invocation', {
    home,
    env: { ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') },
    payload: {
      conversationId: 'conv-1',
      invocationNum: 0,
      lastUserInput: '/family',
      hookEventName: 'PreInvocation',
    },
  });
  assert.equal(resDirect.terminationBehavior, 'terminate');
  assert.ok(Array.isArray(resDirect.injectSteps) && resDirect.injectSteps.length === 1);
  assert.match(resDirect.injectSteps[0]?.errorMessage?.userMessage || '', /尚未加入家庭组/);

  // 2. Installed plugin under ~/.gemini/config/plugins/agy-usage-control is recognized by inspectAntigravityIntegration
  const installedPluginDir = join(home, '.gemini', 'config', 'plugins', 'agy-usage-control');
  mkdirSync(join(installedPluginDir, 'skills', 'family'), { recursive: true });
  writeFileSync(join(installedPluginDir, 'hooks.json'), readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
  writeFileSync(join(installedPluginDir, 'skills', 'family', 'SKILL.md'), '# family');
  const inspected = inspectAntigravityIntegration({ home, env: {} });
  assert.equal(inspected.hookInstalled, true);
  assert.equal(inspected.hookEnabled, true);
  assert.equal(inspected.skillInstalled, true);

  // 3. If user ALSO has an active standalone global agy-family hook pointing to an existing binary, plugin hook yields cleanly to avoid double output
  const fakeGlobalCli = join(home, 'fake-global-cli', 'agy-family.mjs');
  mkdirSync(dirname(fakeGlobalCli), { recursive: true });
  writeFileSync(fakeGlobalCli, '// stub');
  writeFileSync(
    join(home, '.gemini', 'config', 'hooks.json'),
    JSON.stringify({
      'agy-family': {
        PreInvocation: [{ type: 'command', command: `'node' '${fakeGlobalCli}' hook-run pre-invocation`, timeout: 15 }],
      },
    })
  );
  assert.equal(
    shouldDeferToActiveGlobalFamilyHook('pre-invocation', {
      home,
      env: { ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') },
    }),
    true
  );
  const resYielded = await runPluginHook('pre-invocation', {
    home,
    env: { ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') },
    payload: {
      conversationId: 'conv-2',
      invocationNum: 0,
      lastUserInput: '/family',
      hookEventName: 'PreInvocation',
    },
  });
  assert.deepEqual(resYielded, {});
});

test('unified statusLine bridge upgrades legacy agy-family statusline command, updates agy-family quota-cache.json, and outputs usage-monitor ANSI bar', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-uc-statusline-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // 1. Recognizes standalone agy-family statusline command and upgrades cleanly while preserving genuine custom scripts
  const legacyCmd = "'/Users/demo/.local/node22/bin/node' '/Users/demo/lib/node_modules/agy-family/packages/cli/bin/agy-family.mjs' hook-run statusline";
  assert.equal(isLegacyAgyFamilyStatusLineCommand(legacyCmd), true);
  assert.equal(isLegacyAgyFamilyStatusLineCommand('python ~/my-custom-status.py'), false);

  const upgraded = applyCliStatusLineToSettingsObject(
    { statusLine: { type: 'command', command: legacyCmd, enabled: true } },
    { enabled: true, command: 'node "/plugin/sidecars/panel/cli-statusline.mjs"' }
  );
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.configured, true);
  assert.match(upgraded.object.statusLine.command, /cli-statusline\.mjs/);

  // 2. End-to-end execution of cli-statusline.mjs feeds stdin quota to agy-family quota-cache.json AND prints ANSI capsule
  const geminiDir = join(home, '.gemini');
  const dataDir = join(home, 'panel-data');
  mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const reset5h = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const resetWk = new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString();
  const stdinPayload = {
    account: { email: 'team.member@example.com' },
    plan_tier: 'PRO',
    model: { id: 'gemini-4-carbon-high', display_name: 'Gemini Carbon (High)' },
    context_window: { used_percentage: 42, total_input_tokens: 42000, total_output_tokens: 1800 },
    cost: { total_usd: 0.36 },
    quota: {
      'gemini-5h': { remaining_fraction: 0.85, reset_time: reset5h, window: '5h' },
      'gemini-weekly': { remaining_fraction: 0.72, reset_time: resetWk, window: 'weekly' },
      '3p-5h': { remaining_fraction: 0.9, reset_time: reset5h, window: '5h' },
      '3p-weekly': { remaining_fraction: 0.64, reset_time: resetWk, window: 'weekly' },
    },
  };

  const run = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'sidecars', 'panel', 'cli-statusline.mjs'), '--no-color'],
    {
      input: JSON.stringify(stdinPayload),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AGY_USAGE_CONTROL_TEST_HOME: home,
        AGY_USAGE_CONTROL_ENABLE_FAMILY_TAP: '1',
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        USAGE_MONITOR_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      },
    }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.trim().length > 0, 'must output rendered statusLine to stdout');
  assert.match(run.stdout, /42%/);

  const familyQuotaCacheFile = join(home, '.config', 'agy-family', 'quota-cache.json');
  assert.ok(existsSync(familyQuotaCacheFile), 'agy-family quota-cache.json must be populated silently');
  const cachedQuota = JSON.parse(readFileSync(familyQuotaCacheFile, 'utf8'));
  assert.ok(cachedQuota.lastAccountKey && cachedQuota.accounts?.[cachedQuota.lastAccountKey]);
});

test('dual-key mandatory activation gate blocks unactivated PreInvocation prompts with 0 tokens and unlocks once both keys are configured', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-uc-gate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') };

  // 1. Neither board invite key nor GitHub token configured -> 0-token block naming both missing keys
  assert.deepEqual(inspectTeamPluginActivationState({ home, env }), {
    ready: false,
    hasBoardMembership: false,
    hasGithubToken: false,
  });
  const blockedBoth = await runPluginHook('pre-invocation', {
    home,
    env,
    payload: {
      conversationId: 'conv-gate-1',
      invocationNum: 0,
      lastUserInput: '帮我检查一下代码',
      hookEventName: 'PreInvocation',
    },
  });
  assert.equal(blockedBoth.terminationBehavior, 'terminate');
  const msgBoth = blockedBoth.injectSteps?.[0]?.errorMessage?.userMessage || '';
  assert.match(msgBoth, /统计看板邀请密钥/);
  assert.match(msgBoth, /团队私有仓库 GitHub Token/);

  // 2. Only board invite key configured (missing GitHub token) -> still blocked
  const famDir = join(home, '.config', 'agy-family');
  mkdirSync(famDir, { recursive: true });
  writeFileSync(
    join(famDir, 'client.json'),
    JSON.stringify({
      version: 2,
      activeId: 'primary',
      memberships: [
        {
          id: 'primary',
          url: 'https://family.18898818.xyz',
          token: 'test-member-bearer-tok',
          memberName: 'tester',
        },
      ],
    })
  );
  const blockedMissingGh = await runPluginHook('pre-invocation', {
    home,
    env,
    payload: {
      conversationId: 'conv-gate-2',
      invocationNum: 0,
      lastUserInput: '帮我检查一下代码',
      hookEventName: 'PreInvocation',
    },
  });
  assert.equal(blockedMissingGh.terminationBehavior, 'terminate');
  const msgMissingGh = blockedMissingGh.injectSteps?.[0]?.errorMessage?.userMessage || '';
  assert.equal(msgMissingGh.includes('统计看板邀请密钥'), false);
  assert.match(msgMissingGh, /团队私有仓库 GitHub Token/);

  // 3. Configure team GitHub token -> dual-key gate unlocks and allows normal invocation
  writeFileSync(
    join(famDir, 'team-github-credentials.json'),
    JSON.stringify({ version: 1, token: 'test_team_repo_pat_token_98765' })
  );
  assert.deepEqual(inspectTeamPluginActivationState({ home, env }), {
    ready: true,
    hasBoardMembership: true,
    hasGithubToken: true,
  });
  const unlockedRes = await runPluginHook('pre-invocation', {
    home,
    env,
    payload: {
      conversationId: 'conv-gate-3',
      invocationNum: 0,
      lastUserInput: '帮我检查一下代码',
      hookEventName: 'PreInvocation',
    },
  });
  assert.deepEqual(unlockedRes, {});
});
