/**
 * @fileoverview 零依赖安全 Git 子进程执行器 (`sync/git-runner.mjs`)。
 *
 * 核心特性：
 * - 严格超时控制（默认 15s）：超时立即终止子进程并返回 `timedOut: true`；
 * - 零落盘密钥注入：`authMode === 'token'` 时仅在内存命令行通过 `git -c http.<origin>/.extraheader=...` 注入 Basic 头，
 *   绝不写入 `.git/config` 或远端 URL，且对 stdout/stderr 自动执行密钥脱敏擦除；
 * - 自动代理穿透：支持注入插件已配置的 HTTP/SOCKS5 代理（如 `http://127.0.0.1:10808`）；
 * - 断网/代理未开自动分类（`isTransientNetworkError`）供上层调度器静默退避。
 */

import { spawn } from 'node:child_process';

const DEFAULT_GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const TRANSIENT_NETWORK_ERR_RE =
  /timed?\s*out|could not resolve host|couldn'?t connect|cannot connect|failed to connect|connection refused|network is unreachable|early eof|recv failure|reset by peer|unable to access|proxy|tunnel|tls|ssl_error|temporary failure|operation timed out|kex_exchange_identification|no route to host/i;

export function scrubSecretsFromGitOutput(rawText, secrets = []) {
  let out = String(rawText ?? '');
  for (const sec of secrets) {
    const clean = String(sec || '').trim();
    if (clean && clean.length >= 4) {
      out = out.split(clean).join('***');
    }
  }
  out = out.replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic ***');
  out = out.replace(/(https?:\/\/)([^/@\s]+@)/gi, '$1***@');
  return out.trim();
}

export function isTransientGitNetworkError({ timedOut = false, stderr = '', error = '' } = {}) {
  if (timedOut) return true;
  const combined = `${stderr || ''}\n${error || ''}`;
  return TRANSIENT_NETWORK_ERR_RE.test(combined);
}

function resolveHttpOriginPrefix(repoUrl) {
  try {
    const parsed = new URL(String(repoUrl || '').trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return `${parsed.origin}/`;
    }
  } catch {}
  return 'https://github.com/';
}

function extractRepoHostname(repoUrl) {
  const clean = String(repoUrl || '').trim();
  if (!clean) return '';
  const sshMatch = clean.match(/^git@([^:]+):/i);
  if (sshMatch) return sshMatch[1].toLowerCase();
  try {
    const parsed = new URL(clean);
    return String(parsed.hostname || '')
      .replace(/^\[|\]$/g, '')
      .toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 识别是否为本机回环或局域网 / 内网自建 GitLab 主机（自动绕过外网 HTTP 代理直连）。
 */
export function isPrivateOrLocalGitHost(repoUrl) {
  const host = extractRepoHostname(repoUrl);
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (!host.includes('.')) return true;
  if (/\.(?:local|lan|internal|intranet|corp|home)$/i.test(host)) return true;
  return false;
}

export function buildGitAuthAndProxyArgs({
  repoUrl = '',
  provider = 'github',
  authMode = 'token',
  token = '',
  proxyUrl = '',
  tlsVerify = true,
} = {}) {
  const prefixArgs = ['-c', 'core.quotepath=false'];
  const secretsToScrub = [];
  const cleanProxy = String(proxyUrl || '').trim();
  const isHttpRepo = /^https?:\/\//i.test(String(repoUrl || '').trim());
  const originPrefix = resolveHttpOriginPrefix(repoUrl);
  const originNoSlash = originPrefix.replace(/\/+$/, '');
  const bypassLanProxy = isHttpRepo && isPrivateOrLocalGitHost(repoUrl);

  if (bypassLanProxy) {
    prefixArgs.push(
      '-c',
      'http.proxy=',
      '-c',
      'https.proxy=',
      '-c',
      `http.${originNoSlash}.proxy=`,
      '-c',
      `http.${originPrefix}.proxy=`
    );
  } else if (cleanProxy) {
    prefixArgs.push(
      '-c',
      `http.proxy=${cleanProxy}`,
      '-c',
      `https.proxy=${cleanProxy}`,
      '-c',
      `http.${originNoSlash}.proxy=${cleanProxy}`,
      '-c',
      `http.${originPrefix}.proxy=${cleanProxy}`
    );
  }

  if (isHttpRepo && tlsVerify === false) {
    prefixArgs.push(
      '-c',
      `http.${originNoSlash}.sslVerify=false`,
      '-c',
      `http.${originPrefix}.sslVerify=false`
    );
  }

  if (isHttpRepo) {
    if (authMode === 'token' && token) {
      const cleanTok = String(token).trim();
      const host = extractRepoHostname(repoUrl);
      const useGitlabOauth2User =
        provider === 'gitlab' ||
        cleanTok.startsWith('glpat-') ||
        (Boolean(host) && !/github\.com$/i.test(host));
      const basicUser = useGitlabOauth2User ? 'oauth2' : 'x-access-token';
      const b64 = Buffer.from(`${basicUser}:${cleanTok}`, 'utf8').toString('base64');
      prefixArgs.push(
        '-c',
        `http.${originPrefix}.extraheader=Authorization: Basic ${b64}`
      );
      secretsToScrub.push(cleanTok, b64);
    } else if (authMode === 'gh') {
      prefixArgs.push('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential');
    }
  }

  return { prefixArgs, secretsToScrub, bypassLanProxy };
}

/**
 * 执行单条受控 Git 命令，严格保证在 `timeoutMs` 内返回且绝不弹出交互式密码提示框。
 *
 * @param {string[]} gitArgs
 * @param {{
 *   cwd?: string,
 *   timeoutMs?: number,
 *   repoUrl?: string,
 *   authMode?: 'token'|'gh'|'ssh',
 *   token?: string,
 *   proxyUrl?: string,
 *   env?: Record<string, string|undefined>,
 *   gitBinary?: string,
 * }} [options]
 */
export function runGitCommand(
  gitArgs,
  {
    cwd = undefined,
    timeoutMs = 15_000,
    repoUrl = '',
    provider = 'github',
    authMode = 'token',
    token = '',
    proxyUrl = '',
    tlsVerify = true,
    env = process.env,
    gitBinary = 'git',
  } = {}
) {
  const safeTimeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || 15_000));
  const { prefixArgs, secretsToScrub, bypassLanProxy } = buildGitAuthAndProxyArgs({
    repoUrl,
    provider,
    authMode,
    token,
    proxyUrl,
    tlsVerify,
  });
  const fullArgs = [...prefixArgs, ...gitArgs];

  const childEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LC_ALL: 'C',
    GIT_SSH_COMMAND:
      env?.GIT_SSH_COMMAND ||
      'ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new',
  };
  const cleanProxy = String(proxyUrl || '').trim();
  if (bypassLanProxy) {
    delete childEnv.HTTP_PROXY;
    delete childEnv.HTTPS_PROXY;
    delete childEnv.ALL_PROXY;
    delete childEnv.http_proxy;
    delete childEnv.https_proxy;
    delete childEnv.all_proxy;
  } else if (cleanProxy) {
    childEnv.HTTP_PROXY = cleanProxy;
    childEnv.HTTPS_PROXY = cleanProxy;
    childEnv.ALL_PROXY = cleanProxy;
    childEnv.http_proxy = cleanProxy;
    childEnv.https_proxy = cleanProxy;
    childEnv.all_proxy = cleanProxy;
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;

    let child;
    try {
      child = spawn(gitBinary, fullArgs, {
        ...(cwd ? { cwd } : {}),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (spawnErr) {
      const errMsg = scrubSecretsFromGitOutput(spawnErr?.message || spawnErr, secretsToScrub);
      resolve({
        ok: false,
        code: -1,
        timedOut: false,
        isTransientNetwork: isTransientGitNetworkError({ error: errMsg }),
        stdout: '',
        stderr: errMsg,
      });
      return;
    }

    const finish = (code, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const stdout = scrubSecretsFromGitOutput(
        Buffer.concat(outChunks).toString('utf8'),
        secretsToScrub
      );
      const rawStderr = Buffer.concat(errChunks).toString('utf8');
      const combinedErr = extraErr ? `${rawStderr}\n${extraErr}` : rawStderr;
      const stderr = scrubSecretsFromGitOutput(combinedErr, secretsToScrub);
      const ok = !timedOut && code === 0;
      resolve({
        ok,
        code: timedOut ? -2 : (code ?? -1),
        timedOut,
        isTransientNetwork: !ok && isTransientGitNetworkError({ timedOut, stderr }),
        stdout,
        stderr,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 450);
      killTimer.unref?.();
    }, safeTimeout);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (outBytes < DEFAULT_GIT_MAX_OUTPUT_BYTES) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (errBytes < DEFAULT_GIT_MAX_OUTPUT_BYTES) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });
    child.on('error', (err) => finish(-1, err?.message || String(err)));
    child.on('close', (code) => finish(code));
  });
}
