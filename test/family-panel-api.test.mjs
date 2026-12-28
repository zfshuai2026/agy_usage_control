import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearFamilyLocalSummaryMemo,
  readLocalFamilyQuotaSummary,
} from '../sidecars/panel/backend/family/local-summary.mjs';
import {
  executeFamilyGetAction,
  executeFamilyPostAction,
} from '../sidecars/panel/backend/family/service.mjs';
import {
  RING_CIRCUMFERENCE,
} from '../sidecars/panel/src/components/widgets/CapsuleBarWidget.js';
import {
  resolveCapsuleMetricPresentation,
} from '../sidecars/panel/src/registries/metricRegistry.js';

test('Family panel API and local summary strictly redact tokens/adminKeys and compute remaining share', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-family-panel-test-'));
  const famDir = join(home, '.config', 'agy-family');
  mkdirSync(famDir, { recursive: true });
  const prevEnvDir = process.env.AGY_USAGE_CONTROL_FAMILY_DIR;
  process.env.AGY_USAGE_CONTROL_FAMILY_DIR = famDir;
  t.after(() => {
    if (prevEnvDir === undefined) delete process.env.AGY_USAGE_CONTROL_FAMILY_DIR;
    else process.env.AGY_USAGE_CONTROL_FAMILY_DIR = prevEnvDir;
    clearFamilyLocalSummaryMemo();
    rmSync(home, { recursive: true, force: true });
  });

  const SECRET_MEMBER_TOKEN = 'agm_TOP_SECRET_BEARER_TOKEN_DO_NOT_LEAK';
  const SECRET_VIEW_KEY = 'agv_TOP_SECRET_VIEW_KEY_DO_NOT_LEAK';
  const SECRET_ADMIN_KEY = 'adm_TOP_SECRET_ADMIN_KEY_DO_NOT_LEAK';
  const SECRET_DEVICE_ID = 'dev_PRIVATE_FINGERPRINT_998877';

  writeFileSync(
    join(famDir, 'client.json'),
    JSON.stringify({
      version: 2,
      deviceId: SECRET_DEVICE_ID,
      activeId: 'primary',
      memberships: [
        {
          id: 'primary',
          stateDir: '',
          deviceId: SECRET_DEVICE_ID,
          url: 'https://family.example.com',
          token: SECRET_MEMBER_TOKEN,
          viewKey: SECRET_VIEW_KEY,
          memberId: 'mem_1',
          memberName: 'Alice',
          boardTitle: 'Core R&D Team',
          expectedEmailHash: 'a'.repeat(64),
        },
      ],
    }),
    'utf8'
  );

  writeFileSync(
    join(famDir, 'hosts.json'),
    JSON.stringify({
      version: 1,
      active: 'core-team',
      hosts: [
        {
          id: 'core-team',
          name: 'Core R&D Team',
          url: 'https://family.example.com',
          adminKey: SECRET_ADMIN_KEY,
        },
      ],
    }),
    'utf8'
  );

  writeFileSync(
    join(famDir, 'last-result.json'),
    JSON.stringify({
      syncedAt: Date.now(),
      localSavedAt: Date.now(),
      member: {
        id: 'mem_1',
        name: 'Alice',
        role: 'manager',
        accountStatus: 'verified',
        quotaMode: 'subscription',
        quotaStatus: 'ok',
        quotaPct: 25,
        quotaUsedPct: 40,
        poolUsedPct: 10,
        sharePct: 35,
        limitingQuotaPool: 'gemini',
        lock: { locked: false, lockedPools: [] },
      },
    }),
    'utf8'
  );

  clearFamilyLocalSummaryMemo();
  const localSum = readLocalFamilyQuotaSummary({ force: true });
  assert.equal(localSum.configured, true);
  assert.equal(localSum.remainingPct, 60);
  assert.equal(localSum.quotaPct, 25);
  assert.equal(localSum.quotaUsedPct, 40);
  assert.equal(localSum.locked, false);

  const serializedLocal = JSON.stringify(localSum);
  for (const secret of [SECRET_MEMBER_TOKEN, SECRET_VIEW_KEY, SECRET_ADMIN_KEY, SECRET_DEVICE_ID]) {
    assert.equal(serializedLocal.includes(secret), false, `Leaked secret in localSummary: ${secret}`);
  }

  // Mock fetchFn for /api/board and /api/auth/ticket
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/board')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            boardTitle: 'Core R&D Team',
            period: 'today',
            serverVersion: '0.7.28',
            masterSubscriptionQuota: {
              configured: true,
              planTier: 'Google One AI Ultra',
              gemini: { fiveHourPct: 88, weeklyPct: 72 },
              thirdParty: { fiveHourPct: 65, weeklyPct: 54 },
            },
            summary: {
              quotaMode: 'subscription',
              onlineCount: 2,
              memberCount: 2,
              maxMembers: 6,
              totalUsd: 14.5,
              totalTokens: 980000,
              totalSteps: 42,
            },
            members: [
              {
                id: 'mem_1',
                name: 'Alice',
                role: 'manager',
                online: true,
                quotaPct: 25,
                quotaUsedPct: 40,
                poolUsedPct: 10,
                sharePct: 60,
                quotaStatus: 'ok',
                accountStatus: 'verified',
                usedTokens: 600000,
                steps: 26,
                dailyUsedUsd: 8.7,
                unexpectedSecretField: SECRET_ADMIN_KEY,
              },
            ],
          };
        },
      };
    }
    if (u.includes('/api/auth/ticket')) {
      assert.equal(init.method, 'POST');
      const ticket = 'agt_1234567890abcdef12345678';
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            ticket,
            enterUrl: `https://family.example.com/auth/enter?t=${ticket}`,
          });
        },
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const getRes = await executeFamilyGetAction(
    { period: 'today', refresh: true },
    { homeDir: home, fetchFn: mockFetch }
  );
  assert.equal(getRes.status, 200);
  for (const secret of [SECRET_MEMBER_TOKEN, SECRET_VIEW_KEY, SECRET_ADMIN_KEY, SECRET_DEVICE_ID]) {
    assert.equal(getRes.body.includes(secret), false, `Leaked secret in /api/family: ${secret}`);
  }
  const parsedGet = JSON.parse(getRes.body);
  assert.equal(parsedGet.configured, true);
  assert.equal(parsedGet.board.masterSubscriptionQuota.gemini.fiveHourPct, 88);
  assert.equal(parsedGet.board.me.name, 'Alice');
  assert.equal(parsedGet.groups[0].hasAdminAccess, true);

  const openRes = await executeFamilyPostAction(
    { action: 'open', linkOnly: true },
    { homeDir: home, fetchFn: mockFetch, openBrowser: false }
  );
  assert.equal(openRes.status, 200);
  const parsedOpen = JSON.parse(openRes.body);
  assert.equal(parsedOpen.ok, true);
  assert.match(parsedOpen.enterUrl, /^https:\/\/family\.example\.com\/auth\/enter\?t=agt_/);

  // Verify Capsule `team_quota` presentation for normal & locked states
  const normalPres = resolveCapsuleMetricPresentation(
    'team_quota',
    { hasTelemetry: true, familyQuota: localSum, settings: {} },
    RING_CIRCUMFERENCE
  );
  assert.equal(normalPres.hidden, false);
  assert.equal(normalPres.barPct, 60);
  assert.match(normalPres.text, /60%/);

  const lockedPres = resolveCapsuleMetricPresentation(
    'team_quota',
    { hasTelemetry: true, familyQuota: { ...localSum, locked: true }, settings: {} },
    RING_CIRCUMFERENCE
  );
  assert.equal(lockedPres.danger, true);
  assert.equal(lockedPres.toneClass, 'tone-danger');
});
