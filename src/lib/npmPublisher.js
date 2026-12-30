import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawn } from 'cross-spawn';
import { redactSecrets } from './validation.js';

const MAX_CAPTURE = 4 * 1024 * 1024;
const AUTH_BRIDGE_PATH = fileURLToPath(new URL('./npmAuthBridge.cjs', import.meta.url));
let cachedNpmCli = undefined;

export class NpmCommandError extends Error {
  constructor(message, { stdout = '', stderr = '', code = -1, timedOut = false } = {}) {
    super(message);
    this.name = 'NpmCommandError';
    this.stdout = stdout;
    this.stderr = stderr;
    this.code = code;
    this.timedOut = timedOut;
  }
}

export function buildNpmEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.NPM_TOKEN;
  delete env.npm_config_otp;
  delete env.NPM_PUBLISHER_NPM_DIR;
  delete env.NPM_PUBLISHER_AUTH_MARKER;
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.npm_config_color = 'false';
  env.npm_config_progress = 'false';
  env.npm_config_update_notifier = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  return env;
}

export function buildNpmrcContent(registry, token) {
  const url = new URL(registry);
  const authKey = `//${url.host}${url.pathname}`;
  return `registry=${registry}\n${authKey}:_authToken=${token}\n`;
}

export async function writeNpmrc(filePath, registry, token) {
  await fs.promises.writeFile(filePath, buildNpmrcContent(registry, token), { mode: 0o600 });
}

/**
 * Locate npm's JavaScript CLI entry so it can be started through node with
 * our 2FA bridge preloaded. Works with the standard Windows installer layout,
 * Unix prefix installs, and npm_execpath when launched through `npm start`.
 */
export function resolveNpmCli() {
  if (cachedNpmCli !== undefined) return cachedNpmCli;

  const candidates = [];
  const useFile = (candidate) => {
    if (!candidate) return null;
    try {
      const resolved = fs.realpathSync(candidate);
      if (!/\.(?:c?js|mjs)$/i.test(resolved)) return null;
      return fs.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  };
  const addPrefixCandidates = (binDir) => {
    candidates.push(path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.resolve(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.join(binDir, 'npm', 'bin', 'npm-cli.js'));
  };

  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath);
  addPrefixCandidates(path.dirname(process.execPath));
  for (const entry of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    addPrefixCandidates(entry);
    candidates.push(path.join(entry, 'npm'));
  }

  for (const candidate of candidates) {
    const found = useFile(candidate);
    if (found) {
      cachedNpmCli = found;
      return cachedNpmCli;
    }
  }

  try {
    const lookup = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['root', '-g'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, shell: process.platform === 'win32' }
    );
    const globalRoot = String(lookup.stdout || '').trim();
    if (lookup.status === 0 && globalRoot) {
      const found = useFile(path.join(globalRoot, 'npm', 'bin', 'npm-cli.js'));
      if (found) {
        cachedNpmCli = found;
        return cachedNpmCli;
      }
    }
  } catch { /* resolution below returns null */ }

  cachedNpmCli = null;
  return null;
}

function supportsBrowserAuthBridge(npmCli) {
  // npm keeps these two internal modules outside its package exports map.
  // They are present in npm 10/11; on an unknown layout, fall back to plain
  // npm so ordinary publishes keep working and 2FA users can enter an OTP.
  const npmRoot = path.dirname(path.dirname(npmCli));
  return ['open-url.js', 'read-user-info.js'].every((file) => fs.existsSync(path.join(npmRoot, 'lib', 'utils', file)));
}

function runNpm(args, { cwd, env, timeoutMs, secrets = [], bridge = null }) {
  return new Promise((resolve) => {
    let child;
    try {
      const command = bridge ? process.execPath : 'npm';
      const commandArgs = bridge
        ? ['--require', AUTH_BRIDGE_PATH, bridge.npmCli, ...args]
        : args;
      const childEnv = bridge
        ? {
            ...env,
            NPM_PUBLISHER_NPM_DIR: path.dirname(path.dirname(bridge.npmCli)),
            NPM_PUBLISHER_AUTH_MARKER: bridge.marker
          }
        : env;
      child = spawn(command, commandArgs, {
        cwd,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve({ code: -1, signal: null, stdout: '', stderr: redactSecrets(error.message, secrets), timedOut: false });
      return;
    }

    let stdout = '';
    let pendingStdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let forceTimer = null;

    const append = (current, chunk) => {
      const next = current + chunk;
      return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
    };

    const handleStdoutLine = (line) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (bridge && normalized.startsWith(bridge.marker)) {
        try {
          const event = JSON.parse(normalized.slice(bridge.marker.length));
          if (event?.type === 'npm-web-auth' && typeof event.url === 'string' && /^https?:\/\//i.test(event.url)) {
            bridge.onAuth?.({
              url: event.url,
              title: typeof event.title === 'string' ? event.title : ''
            });
          }
        } catch { /* ignore malformed bridge events */ }
        return;
      }
      stdout = append(stdout, `${normalized}\n`);
    };

    const flushStdout = () => {
      if (!pendingStdout) return;
      handleStdoutLine(pendingStdout);
      pendingStdout = '';
    };

    const finish = (code, signal, spawnError = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      flushStdout();
      resolve({
        code: typeof code === 'number' ? code : -1,
        signal: signal || null,
        stdout: redactSecrets(stdout, secrets),
        stderr: redactSecrets(spawnError ? `${stderr}\n${spawnError}` : stderr, secrets),
        timedOut
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      forceTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 1500);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      pendingStdout += chunk;
      let newline = pendingStdout.indexOf('\n');
      while (newline !== -1) {
        handleStdoutLine(pendingStdout.slice(0, newline));
        pendingStdout = pendingStdout.slice(newline + 1);
        newline = pendingStdout.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });
    child.on('error', (error) => finish(-1, null, error.message));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

export function parseNpmJson(text) {
  const source = String(text ?? '').trim();
  if (!source) return null;
  try { return JSON.parse(source); } catch { /* fall through */ }
  for (const [open, close] of [['[', ']'], ['{', '}']]) {
    const start = source.indexOf(open);
    const end = source.lastIndexOf(close);
    if (start >= 0 && end > start) {
      try { return JSON.parse(source.slice(start, end + 1)); } catch { /* continue */ }
    }
  }
  return null;
}

export function meaningfulNpmLines(text, limit = 30) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^npm error A complete log of this run can be found in:/i.test(line))
    .slice(-limit);
}

export function extractPackInfo(parsed) {
  const isPackInfo = (value) => Boolean(value) && typeof value === 'object' && Array.isArray(value.files);
  // npm <= 11 returns an array of pack results: [{ id, files, ... }].
  if (Array.isArray(parsed)) {
    return parsed.find(isPackInfo) || null;
  }
  if (!isPackInfo(parsed) && parsed && typeof parsed === 'object') {
    // npm 12+ returns an object keyed by package name: { "pkg-name": { id, files, ... } }.
    return Object.values(parsed).find(isPackInfo) || null;
  }
  return isPackInfo(parsed) ? parsed : null;
}

export async function packDryRun({ packageDir, cacheDir, env, timeoutMs, secrets = [] }) {
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts', '--cache', cacheDir];
  const result = await runNpm(args, { cwd: packageDir, env, timeoutMs, secrets });
  if (result.timedOut || result.code !== 0) {
    throw new NpmCommandError('npm pack 预检失败', result);
  }
  const parsed = parseNpmJson(result.stdout);
  const info = extractPackInfo(parsed);
  if (!info) {
    throw new NpmCommandError('npm pack 预检输出无法解析', result);
  }
  return {
    filename: info.filename || '',
    size: Number(info.size) || 0,
    unpackedSize: Number(info.unpackedSize) || 0,
    entryCount: Number(info.entryCount) || info.files.length,
    files: info.files,
    stderr: result.stderr
  };
}

export async function waitForPublishedVersion({
  registry,
  name,
  version,
  token = '',
  timeoutMs = 120_000,
  intervalMs = 2_000,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onAttempt = null
}) {
  const base = String(registry || '').endsWith('/') ? String(registry) : `${registry}/`;
  const encodedName = name.startsWith('@') ? name.replace('/', '%2f') : encodeURIComponent(name);
  const url = `${base}${encodedName}`;
  const headers = { Accept: 'application/json', 'Cache-Control': 'no-cache' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const started = Date.now();
  let attempts = 0;
  let lastStatus = null;
  let lastError = '';

  for (;;) {
    attempts += 1;
    lastStatus = null;
    lastError = '';
    try {
      const remaining = Math.max(1000, deadline - Date.now());
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(Math.min(remaining, 15_000))
        : undefined;
      const response = await fetchImpl(url, { headers, cache: 'no-store', signal });
      lastStatus = response.status;
      if (response.ok) {
        let doc = null;
        try { doc = await response.json(); } catch { doc = null; }
        const versions = doc && typeof doc === 'object' ? doc.versions : null;
        if (versions && typeof versions === 'object' && Object.prototype.hasOwnProperty.call(versions, version)) {
          return {
            verified: true,
            attempts,
            status: response.status,
            url,
            elapsedMs: Date.now() - started,
            version: versions[version]
          };
        }
      } else {
        try { await response.body?.cancel?.(); } catch { /* ignore */ }
      }
    } catch (error) {
      lastError = error && error.message ? error.message : String(error);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        verified: false,
        attempts,
        status: lastStatus,
        error: lastError,
        url,
        elapsedMs: Date.now() - started
      };
    }
    if (typeof onAttempt === 'function') {
      try {
        onAttempt({ attempt: attempts, status: lastStatus, error: lastError, remainingMs: remaining });
      } catch { /* progress callbacks must not abort verification */ }
    }
    await sleep(Math.min(Math.max(0, intervalMs), remaining));
  }
}

export async function publishPackage({
  packageDir,
  registry,
  tag,
  access,
  name,
  npmrcPath = null,
  cacheDir,
  dryRun = false,
  env,
  timeoutMs,
  secrets = [],
  otp = '',
  onAuth = null
}) {
  const otpCode = typeof otp === 'string' ? otp.trim() : '';
  const allSecrets = otpCode ? [...secrets, otpCode] : secrets;
  const args = [
    'publish',
    '--json',
    '--ignore-scripts',
    '--registry', registry,
    '--tag', tag,
    '--cache', cacheDir
  ];
  if (npmrcPath) args.push('--userconfig', npmrcPath);
  if (name.startsWith('@')) args.push('--access', access);
  if (dryRun) {
    args.push('--dry-run');
  } else if (otpCode) {
    // Authenticator code supplied by the user for this run only.
    args.push(`--otp=${otpCode}`);
  }

  let bridge = null;
  if (!dryRun && !otpCode) {
    const npmCli = resolveNpmCli();
    if (npmCli && supportsBrowserAuthBridge(npmCli)) {
      bridge = {
        npmCli,
        marker: `__NPM_PUBLISHER_AUTH_${crypto.randomBytes(12).toString('hex')}__`,
        onAuth: typeof onAuth === 'function' ? onAuth : null
      };
    }
  }

  const result = await runNpm(args, {
    cwd: packageDir,
    env,
    timeoutMs,
    secrets: allSecrets,
    bridge
  });
  if (result.timedOut || result.code !== 0) {
    const error = new NpmCommandError('npm publish 执行失败', result);
    error.otpSubmitted = Boolean(otpCode);
    throw error;
  }
  return {
    json: parseNpmJson(result.stdout),
    stdout: result.stdout,
    stderr: result.stderr
  };
}

export async function unpublishPackageCli({
  cwd,
  name,
  registry,
  npmrcPath = null,
  cacheDir,
  env,
  timeoutMs,
  secrets = [],
  otp = '',
  onAuth = null
}) {
  const otpCode = typeof otp === 'string' ? otp.trim() : '';
  const allSecrets = otpCode ? [...secrets, otpCode] : secrets;
  const args = [
    'unpublish',
    name,
    '--force',
    '--registry', registry,
    '--cache', cacheDir
  ];
  if (npmrcPath) args.push('--userconfig', npmrcPath);
  if (otpCode) args.push(`--otp=${otpCode}`);

  let bridge = null;
  if (!otpCode) {
    const npmCli = resolveNpmCli();
    if (npmCli && supportsBrowserAuthBridge(npmCli)) {
      bridge = {
        npmCli,
        marker: `__NPM_PUBLISHER_AUTH_${crypto.randomBytes(12).toString('hex')}__`,
        onAuth: typeof onAuth === 'function' ? onAuth : null
      };
    }
  }

  const result = await runNpm(args, {
    cwd,
    env,
    timeoutMs,
    secrets: allSecrets,
    bridge
  });
  if (result.timedOut || result.code !== 0) {
    const error = new NpmCommandError('npm unpublish 执行失败', result);
    error.otpSubmitted = Boolean(otpCode);
    throw error;
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

export function extractNpmErrorLines(error) {
  if (!(error instanceof NpmCommandError)) return [];
  const lines = meaningfulNpmLines(error.stderr, 24);
  if (lines.length) return lines;
  return meaningfulNpmLines(error.stdout, 24);
}

export function friendlyNpmError(error) {
  const text = `${error?.stderr || ''}\n${error?.stdout || ''}\n${error?.message || ''}`;

  if (error?.timedOut) {
    return 'npm 命令执行超时，请检查网络或 Registry 响应速度后重试';
  }
  if (/npm auth bridge could not locate/.test(text)) {
    return '当前 npm CLI 版本与自动浏览器验证不兼容；请在「双重验证方式」中选择「验证器动态码」并填写当前动态码后重试，或升级 npm';
  }
  if (/Granular access tokens that bypass two-factor authentication may not perform this action/i.test(text)) {
    return '当前 Token 开启了「绕过双重验证（bypass 2FA）」，npm 不允许用它删除包（unpublish）。请改用未开启 bypass 2FA 的 Token，再通过浏览器 Passkey 验证后重试';
  }
  if (/NPM_PUBLISHER_OTP_REQUIRED/.test(text)) {
    return error?.otpSubmitted
      ? '一次性验证码无效或已过期，请等待验证器刷新后重新填写最新验证码'
      : '该账号启用了双因素认证，但 Registry 未提供浏览器验证入口；请在「双重验证方式」中选择「验证器动态码」并填写当前动态码后重试';
  }
  if (/EOTP|one-time pass(?:word)?|two-factor|2FA/i.test(text)) {
    return error?.otpSubmitted
      ? '一次性验证码无效或已过期，请等待验证器刷新后重新填写最新验证码'
      : '该账号启用了双因素认证，但 Registry 未提供浏览器验证入口；请在「双重验证方式」中选择「验证器动态码」并填写当前动态码后重试';
  }
  if (/ENEEDAUTH|E401|401 Unauthorized|Unable to authenticate|need auth/i.test(text)) {
    return 'npm 认证失败：请检查 NPM Token 是否有效，以及是否拥有目标包的发布权限';
  }
  // npm 的 404/409 文案里也可能带有 "permission" / "cannot publish over"，
  // 所以必须先识别更具体的状态码，再匹配宽泛的 403 文案。
  if (/E409|EPUBLISHCONFLICT|409 Conflict|cannot publish over(?: the)? previously published/i.test(text)) {
    return '版本冲突（409）：该包的此版本已存在，请提升版本号后重试';
  }
  if (/E404|404 Not Found/i.test(text)) {
    return 'Registry 返回 404（E404）：请确认 Registry 地址正确，并检查 Token 是否具有创建新包与写入目标包的权限（Granular Token 需开启 Read and write；包名或作用域未被占用）';
  }
  if (/E403|403 Forbidden|You do not have permission|Forbidden/i.test(text)) {
    return '没有发布权限（403）：当前 Token 无权发布该包或作用域，或包名已被其他用户占用';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|socket hang up/i.test(text)) {
    return '无法连接目标 Registry，请检查 Registry 地址与网络连通性';
  }
  if (/E422|422 Unprocessable/i.test(text)) {
    return 'Registry 拒绝发布（422）：请检查包名、版本与访问权限设置';
  }

  const lines = String(error?.stderr || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const npmErrorLine = [...lines].reverse().find((line) => /^npm error /i.test(line) && !/complete log/i.test(line));
  const fallback = npmErrorLine ? npmErrorLine.replace(/^npm error\s+/i, '') : (error?.message || 'npm 命令执行失败');
  return fallback.slice(0, 360);
}
