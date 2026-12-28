/**
 * @fileoverview Test-time host isolation & child_process shield:
 * 1. Scrubs live Antigravity host-injected environment variables (`ANTIGRAVITY_LS_ADDRESS`,
 *    `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_APP_DATA_DIR`, etc.) and forces `ANTIGRAVITY_LS_ADDRESS=test.invalid`
 *    plus an isolated per-worker `USAGE_MONITOR_DATA_DIR` so running tests inside an Antigravity
 *    terminal never connects to the live Language Server, live SQLite ledger, or shared bridge lease.
 * 2. Blocks host-mutating / host-closing OS binaries (`security`, `lsregister`, `osascript`,
 *    `pkill`, `killall`, `launchctl`).
 * 3. Shields `process.kill` so non-probe signals can never target parent/host PIDs or broadcast groups.
 */

import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const SCRUBBED_HOST_ENV_KEYS = [
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SERVER_CSRF_TOKEN',
  'ANTIGRAVITY_APP_DATA_DIR',
  'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_DEVTOOLS_PORT',
  'ANTIGRAVITY_DEVTOOLS_PORT_FILE',
  'ANTIGRAVITY_USER_DATA_DIR',
  'CHROME_DEVTOOLS_MCP_JS',
  'USAGE_MONITOR_DATA_DIR',
  'USAGE_MONITOR_HOST_EXE',
  'USAGE_MONITOR_HOST_PPID',
  'USAGE_MONITOR_PLUGIN_DATA',
];

for (const key of SCRUBBED_HOST_ENV_KEYS) {
  delete process.env[key];
}
process.env.ANTIGRAVITY_LS_ADDRESS = 'test.invalid';

const isolatedTestRoot = mkdtempSync(join(tmpdir(), 'ag-um-test-worker-'));
process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(isolatedTestRoot, 'data');
if (!String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim()) {
  process.env.ANTIGRAVITY_GEMINI_DIR = join(isolatedTestRoot, 'gemini');
}
process.once('exit', () => {
  try {
    rmSync(isolatedTestRoot, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup errors on exit
  }
});

const BLOCKED_BINS = new Set([
  'security',
  'lsregister',
  'osascript',
  'pkill',
  'killall',
  'launchctl',
]);
const BLOCKED_SHELL_RE =
  /(?:^|[;&|\s`'"])(?:\/usr\/bin\/|\/bin\/)?(?:security|lsregister|osascript|pkill|killall|launchctl)(?:\s|$)/;

const ownedChildPids = new Set();

function recordOwnedChild(res) {
  const pid = Number(res?.pid || 0);
  if (Number.isSafeInteger(pid) && pid > 0) {
    ownedChildPids.add(pid);
  }
  return res;
}

function assertSafeBin(file) {
  const bin = basename(String(file || '').trim());
  if (BLOCKED_BINS.has(bin)) {
    throw new Error(`[HOST_SHIELD] Blocked live "${bin}" subprocess during test execution`);
  }
}

function assertSafeShell(command) {
  if (BLOCKED_SHELL_RE.test(String(command || ''))) {
    throw new Error('[HOST_SHIELD] Blocked live host-mutating shell command during test execution');
  }
}

for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
  if (typeof childProcess[fnName] !== 'function') continue;
  const orig = childProcess[fnName].bind(childProcess);
  const origPromisify = childProcess[fnName]?.[promisify.custom];
  const shielded = function shieldedBinCall(file, ...rest) {
    if (fnName !== 'fork') assertSafeBin(file);
    return recordOwnedChild(orig(file, ...rest));
  };
  if (typeof origPromisify === 'function') {
    shielded[promisify.custom] = function shieldedBinPromisify(file, ...rest) {
      if (fnName !== 'fork') assertSafeBin(file);
      return origPromisify(file, ...rest);
    };
  }
  childProcess[fnName] = shielded;
}

for (const fnName of ['exec', 'execSync']) {
  const orig = childProcess[fnName].bind(childProcess);
  const origPromisify = childProcess[fnName]?.[promisify.custom];
  const shielded = function shieldedShellCall(command, ...rest) {
    assertSafeShell(command);
    return recordOwnedChild(orig(command, ...rest));
  };
  if (typeof origPromisify === 'function') {
    shielded[promisify.custom] = function shieldedShellPromisify(command, ...rest) {
      assertSafeShell(command);
      return origPromisify(command, ...rest);
    };
  }
  childProcess[fnName] = shielded;
}

const origProcessKill = process.kill.bind(process);
process.kill = function shieldedProcessKill(pid, signal) {
  if (signal === 0 || signal === '0') {
    return origProcessKill(pid, signal);
  }
  const numPid = Number(pid);
  const absPid = Math.abs(numPid);
  if (
    !Number.isSafeInteger(numPid) ||
    numPid === 0 ||
    numPid === -1 ||
    absPid === process.ppid ||
    (numPid < 0 && absPid === process.pid) ||
    (absPid !== process.pid && !ownedChildPids.has(absPid))
  ) {
    throw new Error(
      `[HOST_SHIELD] Blocked process.kill(${String(pid)}, ${String(signal ?? 'SIGTERM')}) targeting non-owned process`
    );
  }
  return origProcessKill(pid, signal);
};

syncBuiltinESMExports();
