import { HttpError } from './errors.js';

function normalizeBase(registry) {
  const value = String(registry || '');
  return value.endsWith('/') ? value : `${value}/`;
}

export function encodePackageName(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : encodeURIComponent(name);
}

function buildHeaders(token, otp = '') {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`
  };
  if (otp) headers['npm-otp'] = otp;
  return headers;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function upstreamError(status, data, fallback) {
  const code = String(data?.code || data?.error || '');
  const detail = String(data?.error || data?.message || '').trim();
  const combined = `${code} ${detail}`;
  if (/Granular access tokens that bypass two-factor authentication may not perform this action/i.test(combined)) {
    return new HttpError(
      400,
      '当前 Token 是开启了「绕过双重验证（bypass 2FA）」的 Granular Access Token，npm 不允许用它删除包（unpublish）。请改用未开启 bypass 2FA 的 Token 并填写验证器动态码，或使用网页登录会话后重试',
      'UNPUBLISH_TOKEN_NOT_ALLOWED'
    );
  }
  if (/EOTP|one-time pass(?:word)?|two-factor|2FA/i.test(combined)) {
    return new HttpError(
      400,
      '该 npm 账号要求双重验证：请在确认框中填写验证器动态码，或使用可绕过 2FA 的 Granular Access Token',
      'REGISTRY_OTP_REQUIRED'
    );
  }
  if (status === 401 || status === 403) {
    return new HttpError(
      400,
      'Token 无效或没有权限执行此操作，请检查 Token 是否有效并具备 Read and write 权限',
      'REGISTRY_AUTH_FAILED'
    );
  }
  if (status === 404) {
    return new HttpError(404, 'Registry 中不存在该包', 'PACKAGE_NOT_FOUND');
  }
  return new HttpError(
    502,
    `Registry 请求失败（HTTP ${status}）${detail ? `：${detail.slice(0, 200)}` : ''}`,
    'REGISTRY_ERROR'
  );
}

async function requestJson(url, options, { timeoutMs, fetchImpl, failureMessage }) {
  let response;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    response = await fetchImpl(url, { ...options, signal });
  } catch (error) {
    throw new HttpError(502, `无法连接 Registry：${error?.message || '网络错误'}`, 'REGISTRY_UNREACHABLE');
  }
  const data = await readJson(response);
  if (!response.ok) {
    throw upstreamError(response.status, data, failureMessage);
  }
  return { response, data };
}

export async function listAccountPackages({ registry, token, timeoutMs = 30_000, fetchImpl = globalThis.fetch }) {
  if (!token) {
    throw new HttpError(400, '请填写 NPM Token（或在服务器环境变量中配置 NPM_TOKEN）', 'TOKEN_REQUIRED');
  }
  const base = normalizeBase(registry);
  const headers = buildHeaders(token);
  const { data: who } = await requestJson(
    `${base}-/whoami`,
    { headers },
    { timeoutMs, fetchImpl, failureMessage: '获取当前 Token 账号失败' }
  );
  const username = typeof who?.username === 'string' ? who.username.trim() : '';
  if (!username) {
    throw new HttpError(502, 'Registry 未返回当前 Token 对应的账号名', 'WHOAMI_FAILED');
  }

  const pageSize = 250;
  const maxResults = 1000;
  const seen = new Set();
  const items = [];
  for (let from = 0; from < maxResults; from += pageSize) {
    const params = new URLSearchParams({
      text: `maintainer:${username}`,
      size: String(pageSize),
      from: String(from)
    });
    const { data } = await requestJson(
      `${base}-/v1/search?${params.toString()}`,
      { headers },
      { timeoutMs, fetchImpl, failureMessage: '搜索账号下的包失败' }
    );
    const objects = Array.isArray(data?.objects) ? data.objects : [];
    for (const object of objects) {
      const pkg = object?.package;
      if (!pkg || typeof pkg.name !== 'string' || !pkg.name || seen.has(pkg.name)) continue;
      seen.add(pkg.name);
      items.push({
        name: pkg.name,
        version: typeof pkg.version === 'string' ? pkg.version : '',
        description: typeof pkg.description === 'string' ? pkg.description : '',
        date: typeof pkg.date === 'string' ? pkg.date : '',
        publisher: typeof pkg.publisher?.username === 'string' ? pkg.publisher.username : '',
        maintainers: Array.isArray(pkg.maintainers)
          ? pkg.maintainers.map((entry) => (typeof entry?.username === 'string' ? entry.username : '')).filter(Boolean)
          : []
      });
    }
    const total = Number(data?.total) || 0;
    if (!objects.length || objects.length < pageSize || (total && items.length >= total)) break;
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  return { username, items };
}

export async function waitForPackageGone({
  registry,
  name,
  token = '',
  timeoutMs = 15_000,
  intervalMs = 1_000,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const base = normalizeBase(registry);
  const encoded = encodePackageName(name);
  const headers = { Accept: 'application/json', 'Cache-Control': 'no-cache' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lastStatus = null;
  for (;;) {
    try {
      const response = await fetchImpl(`${base}${encoded}?write=true`, { headers, cache: 'no-store' });
      lastStatus = response.status;
      if (response.status === 404) {
        try { await response.body?.cancel?.(); } catch { /* ignore */ }
        return { gone: true, status: 404 };
      }
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
    } catch { /* network errors are retried until the deadline */ }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { gone: false, status: lastStatus };
    await sleep(Math.min(Math.max(0, intervalMs), remaining));
  }
}

export async function unpublishPackage({ registry, token, name, otp = '', timeoutMs = 60_000, fetchImpl = globalThis.fetch }) {
  if (!token) {
    throw new HttpError(400, '请填写 NPM Token（或在服务器环境变量中配置 NPM_TOKEN）', 'TOKEN_REQUIRED');
  }
  const base = normalizeBase(registry);
  const encoded = encodePackageName(name);
  const headers = buildHeaders(token, otp);

  let packument;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${base}${encoded}?write=true`, { headers, signal });
    if (response.status === 404) return { ok: true, name, alreadyAbsent: true };
    const data = await readJson(response);
    if (!response.ok) throw upstreamError(response.status, data, '读取包信息失败');
    packument = data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `无法连接 Registry：${error?.message || '网络错误'}`, 'REGISTRY_UNREACHABLE');
  }

  const rev = typeof packument?._rev === 'string' ? packument._rev : '';
  if (!rev) {
    throw new HttpError(502, 'Registry 返回的包信息缺少 _rev，无法执行删除', 'UNPUBLISH_FAILED');
  }

  let response;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    response = await fetchImpl(`${base}${encoded}/-rev/${encodeURIComponent(rev)}`, {
      method: 'DELETE',
      headers,
      signal
    });
  } catch (error) {
    throw new HttpError(502, `无法连接 Registry：${error?.message || '网络错误'}`, 'REGISTRY_UNREACHABLE');
  }
  if (response.status === 404) return { ok: true, name, alreadyAbsent: true };
  if (!response.ok) {
    throw upstreamError(response.status, await readJson(response), '删除包失败');
  }
  return {
    ok: true,
    name,
    rev,
    versions: packument?.versions && typeof packument.versions === 'object' ? Object.keys(packument.versions) : []
  };
}
