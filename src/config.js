import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(MODULE_DIR, '..');

function toNumber(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return integer ? Math.floor(parsed) : parsed;
}

function normalizeRegistry(value) {
  try {
    const url = new URL(String(value || 'https://registry.npmjs.org/').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return 'https://registry.npmjs.org/';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
    return url.href;
  } catch {
    return 'https://registry.npmjs.org/';
  }
}

export function loadConfig(env = process.env, overrides = {}) {
  const rootDir = overrides.rootDir || PROJECT_ROOT;
  const dataDir = path.resolve(overrides.dataDir || env.DATA_DIR || path.join(rootDir, '.data'));

  return {
    rootDir,
    publicDir: overrides.publicDir || path.join(rootDir, 'public'),
    dataDir,
    artifactsDir: path.join(dataDir, 'artifacts'),
    incomingDir: path.join(dataDir, 'incoming'),
    workDir: path.join(dataDir, 'work'),
    historyFile: path.join(dataDir, 'history.json'),
    host: overrides.host || env.HOST || '127.0.0.1',
    port: overrides.port !== undefined ? toNumber(overrides.port, 3000, { min: 0, max: 65535, integer: true }) : toNumber(env.PORT, 3000, { min: 0, max: 65535, integer: true }),
    defaultRegistry: normalizeRegistry(overrides.defaultRegistry || env.DEFAULT_REGISTRY || 'https://registry.npmjs.org/'),
    envToken: overrides.envToken !== undefined ? String(overrides.envToken || '') : String(env.NPM_TOKEN || ''),
    maxFileSizeMb: toNumber(overrides.maxFileSizeMb ?? env.MAX_FILE_SIZE_MB, 100, { min: 1, max: 2048 }),
    maxTotalSizeMb: toNumber(overrides.maxTotalSizeMb ?? env.MAX_TOTAL_SIZE_MB, 300, { min: 1, max: 4096 }),
    publishTimeoutMs: toNumber(overrides.publishTimeoutMs ?? env.PUBLISH_TIMEOUT_MS, 180_000, { min: 1000, max: 1_800_000 }),
    packTimeoutMs: toNumber(overrides.packTimeoutMs ?? env.PACK_TIMEOUT_MS, 120_000, { min: 1000, max: 1_800_000 }),
    verifyTimeoutMs: toNumber(overrides.verifyTimeoutMs ?? env.VERIFY_TIMEOUT_MS, 120_000, { min: 1000, max: 1_800_000 }),
    verifyIntervalMs: toNumber(overrides.verifyIntervalMs ?? env.VERIFY_INTERVAL_MS, 2_000, { min: 100, max: 60_000 }),
    concurrency: toNumber(overrides.concurrency ?? env.PUBLISH_CONCURRENCY, 2, { min: 1, max: 8, integer: true }),
    historyLimit: toNumber(overrides.historyLimit ?? env.HISTORY_LIMIT, 50, { min: 1, max: 500, integer: true })
  };
}
