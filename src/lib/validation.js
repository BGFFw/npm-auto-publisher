import crypto from 'node:crypto';
import path from 'node:path';
import semver from 'semver';
import validateNpmPackageName from 'validate-npm-package-name';
import { HttpError } from './errors.js';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const PROTECTED_NAMES = new Set(['.npmrc', '.git', 'node_modules', '.ds_store', 'thumbs.db']);
const INVALID_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;
const RANDOM_GROUPS = [
  'ABCDEFGHJKLMNPQRSTUVWXYZ',
  'abcdefghijkmnopqrstuvwxyz',
  '23456789',
  '!@#$%^&*-_=+?'
];
const RANDOM_ALPHABET = RANDOM_GROUPS.join('');

export function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function sanitizeRelativePath(raw) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, '上传文件的路径格式不正确', 'INVALID_PATH');
  }

  let value = raw.replace(/\\/g, '/').replace(/\u0000/g, '');
  value = value.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');

  const segments = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new HttpError(400, '文件路径包含非法目录片段（..）', 'INVALID_PATH');
    }
    if (segment.length > 255) {
      throw new HttpError(400, '文件名过长（单个片段最多 255 个字符）', 'INVALID_PATH');
    }
    if (INVALID_SEGMENT_CHARS.test(segment)) {
      throw new HttpError(400, `文件名包含不支持的字符：${segment}`, 'INVALID_PATH');
    }
    if (/[. ]$/.test(segment)) {
      throw new HttpError(400, `文件名不能以空格或句点结尾：${segment}`, 'INVALID_PATH');
    }
    if (WINDOWS_RESERVED.test(segment)) {
      throw new HttpError(400, `文件名属于系统保留名称：${segment}`, 'INVALID_PATH');
    }
    if (PROTECTED_NAMES.has(segment.toLowerCase())) {
      throw new HttpError(400, `不允许上传受限文件或目录：${segment}（请先从上传列表中移除）`, 'PROTECTED_PATH');
    }
    segments.push(segment);
  }

  if (!segments.length) {
    throw new HttpError(400, '上传文件缺少有效文件名', 'INVALID_PATH');
  }

  const normalized = segments.join('/');
  if (normalized.length > 800) {
    throw new HttpError(400, '文件路径过长', 'INVALID_PATH');
  }
  return normalized;
}

export function normalizePackageName(raw) {
  let value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');

  if (value.length > 214) value = value.slice(0, 214);
  value = value.replace(/[._-]+$/g, '');
  return value || 'my-npm-package';
}

export function inferPackageName(filePaths, sourceManifest) {
  if (sourceManifest && typeof sourceManifest.name === 'string' && sourceManifest.name.trim()) {
    return sourceManifest.name.trim();
  }
  const first = [...filePaths].sort()[0] || 'package';
  const base = path.posix.basename(first);
  const stem = base.replace(/\.[^.]+$/, '') || base;
  return normalizePackageName(stem);
}

export function validatePackageName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) {
    throw new HttpError(400, '请填写包名', 'INVALID_PACKAGE_NAME');
  }
  if (name.length > 214) {
    throw new HttpError(400, '包名过长（最多 214 个字符）', 'INVALID_PACKAGE_NAME');
  }
  const result = validateNpmPackageName(name);
  if (!result.validForNewPackages) {
    const reasons = [...(result.errors || []), ...(result.warnings || [])].join('；');
    throw new HttpError(
      400,
      `包名不合法${reasons ? `：${reasons}` : '，请使用小写字母、数字和连字符，作用域格式为 @scope/name'}`,
      'INVALID_PACKAGE_NAME'
    );
  }
  return name;
}

export function validateVersion(raw) {
  const version = String(raw ?? '').trim();
  if (!version || version.length > 64 || semver.valid(version) !== version) {
    throw new HttpError(400, '版本号不合法，需符合 SemVer（例如 1.0.0 或 1.2.0-beta.1）', 'INVALID_VERSION');
  }
  return version;
}

export function validateRegistry(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new HttpError(400, 'Registry 地址格式不正确', 'INVALID_REGISTRY');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new HttpError(400, 'Registry 地址仅支持 http:// 或 https://', 'INVALID_REGISTRY');
  }
  if (url.username || url.password) {
    throw new HttpError(400, 'Registry 地址中请不要包含用户名或密码，请使用 Token 字段认证', 'INVALID_REGISTRY');
  }
  if (url.search || url.hash) {
    throw new HttpError(400, 'Registry 地址请不要包含查询参数或锚点', 'INVALID_REGISTRY');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  return url.href;
}

export function validateTag(raw) {
  const tag = String(raw ?? 'latest').trim() || 'latest';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag) || semver.validRange(tag)) {
    throw new HttpError(400, '发布标签不合法，请使用 latest、next、beta 等非版本号字符串', 'INVALID_TAG');
  }
  return tag;
}

export function validateAccess(raw, name) {
  const access = String(raw ?? 'public').trim() || 'public';
  if (!['public', 'restricted'].includes(access)) {
    throw new HttpError(400, '访问权限仅支持 public 或 restricted', 'INVALID_ACCESS');
  }
  if (access === 'restricted' && !name.startsWith('@')) {
    throw new HttpError(400, 'restricted 仅适用于 @scope/package 形式的作用域包', 'INVALID_ACCESS');
  }
  return access;
}

export function generateRandomPassword(length = 24) {
  const size = Math.max(16, length);
  const chars = [];
  for (const group of RANDOM_GROUPS) {
    chars.push(group[crypto.randomInt(group.length)]);
  }
  while (chars.length < size) {
    chars.push(RANDOM_ALPHABET[crypto.randomInt(RANDOM_ALPHABET.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function validateToken(raw) {
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (token && (token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(token))) {
    throw new HttpError(400, 'NPM Token 格式不正确，请检查是否包含空格或换行', 'INVALID_TOKEN');
  }
  return token;
}

export function validateOtp(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new HttpError(400, '一次性验证码格式不正确', 'INVALID_OTP');
  }
  // Authenticator apps often display codes as "123 456"; npm expects the
  // compact form. Hyphens are accepted for backup/recovery style codes.
  const otp = raw.trim().replace(/[\s-]+/g, '');
  if (!otp) return '';
  if (otp.length < 6 || otp.length > 64 || !/^[A-Za-z0-9]+$/.test(otp)) {
    throw new HttpError(400, '一次性验证码格式不正确，请填写 6–64 位数字或字母', 'INVALID_OTP');
  }
  return otp;
}

export function buildPublishConfig(raw, { envToken = '', defaultRegistry, sourceManifest = null, filePaths = [] } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, '发布配置格式不正确', 'INVALID_CONFIG');
  }

  const zipRaw = raw.zip && typeof raw.zip === 'object' && !Array.isArray(raw.zip) ? raw.zip : {};
  const zipEnabled = Boolean(zipRaw.enabled);
  let encryption = 'none';
  let zipPassword = null;

  if (zipEnabled) {
    encryption = ['none', 'custom', 'random'].includes(zipRaw.encryption) ? zipRaw.encryption : 'random';
    if (encryption === 'random') {
      zipPassword = generateRandomPassword(24);
    } else if (encryption === 'custom') {
      if (typeof zipRaw.password !== 'string' || zipRaw.password.length === 0) {
        throw new HttpError(400, '请填写 ZIP 自定义解压密码', 'ZIP_PASSWORD_REQUIRED');
      }
      if (zipRaw.password.length > 256) {
        throw new HttpError(400, 'ZIP 解压密码过长（最多 256 个字符）', 'ZIP_PASSWORD_TOO_LONG');
      }
      if (zipRaw.password.includes('\u0000')) {
        throw new HttpError(400, 'ZIP 解压密码包含不支持的字符', 'ZIP_PASSWORD_INVALID');
      }
      zipPassword = zipRaw.password;
    }
  }

  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name = validatePackageName(rawName || inferPackageName(filePaths, sourceManifest));

  const rawVersion = typeof raw.version === 'string' ? raw.version.trim() : '';
  const manifestVersion = sourceManifest && typeof sourceManifest.version === 'string' ? sourceManifest.version.trim() : '';
  const version = validateVersion(rawVersion || manifestVersion || '1.0.0');

  const registry = validateRegistry(raw.registry || defaultRegistry);
  const tag = validateTag(raw.tag ?? 'latest');
  const access = validateAccess(raw.access ?? 'public', name);

  const rawDescription = typeof raw.description === 'string' ? raw.description.trim() : '';
  const manifestDescription = sourceManifest && typeof sourceManifest.description === 'string'
    ? sourceManifest.description.trim()
    : '';
  const description = (rawDescription || manifestDescription).slice(0, 500);

  const manifestLicense = sourceManifest && typeof sourceManifest.license === 'string'
    ? sourceManifest.license.trim()
    : '';
  const rawLicense = typeof raw.license === 'string' ? raw.license.trim() : '';
  const license = (rawLicense || manifestLicense || 'UNLICENSED').slice(0, 64);

  let token = validateToken(raw.token);
  if (!token) token = validateToken(envToken);
  const dryRun = Boolean(raw.dryRun);
  // Dry Run never talks to the registry and therefore never needs a 2FA code.
  const otp = dryRun ? '' : validateOtp(raw.otp);

  return {
    publishConfig: {
      name,
      version,
      registry,
      tag,
      access,
      description,
      license,
      dryRun,
      zip: { enabled: zipEnabled, encryption }
    },
    token,
    zipPassword,
    otp
  };
}

export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    output = output.split(secret).join('***');
  }
  output = output.replace(/((?:_authToken|_auth|_password)\s*[=:]\s*)[^\s"']+/gi, '$1***');
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/g, '$1***');
  output = output.replace(/(--otp(?:=|\s+))[^\s"']+/gi, '$1***');
  return output;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}
