import crypto from 'node:crypto';
import { HttpError } from './errors.js';

export function parseManifestBuffer(buffer) {
  try {
    const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '');
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('根节点必须是 JSON 对象');
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `根目录 package.json 不是合法的 JSON：${error.message}`, 'INVALID_PACKAGE_JSON');
  }
}

export function buildZipFilename(name, version) {
  const base = name.replace(/^@/, '').replace(/\//g, '-');
  const filename = `${base}-${version}.zip`;
  if (filename.length <= 180) return filename;
  const hash = crypto.createHash('sha1').update(`${name}@${version}`).digest('hex').slice(0, 8);
  const suffix = `-${version}.zip`;
  const maxBase = Math.max(12, 180 - hash.length - 1 - suffix.length);
  return `${base.slice(0, maxBase)}-${hash}${suffix}`;
}

function buildPublishConfig(config) {
  const publishConfig = { registry: config.registry };
  if (config.name.startsWith('@')) publishConfig.access = config.access;
  return publishConfig;
}

export function buildPublishManifest({ config, sourceManifest, zipFilename, zipEnabled, encrypted }) {
  if (zipEnabled) {
    const manifest = {
      name: config.name,
      version: config.version
    };

    const description = config.description
      || (sourceManifest && typeof sourceManifest.description === 'string' ? sourceManifest.description.trim() : '')
      || 'Archive package published with NPM Auto Publisher';
    manifest.description = description;
    manifest.license = config.license || 'UNLICENSED';

    if (sourceManifest) {
      for (const key of ['author', 'contributors', 'homepage', 'repository', 'bugs', 'keywords', 'funding']) {
        if (sourceManifest[key] !== undefined) manifest[key] = sourceManifest[key];
      }
    }

    manifest.files = [zipFilename];
    manifest.publishConfig = buildPublishConfig(config);
    manifest.npmPublisher = {
      archive: zipFilename,
      encrypted: Boolean(encrypted),
      encryption: encrypted ? 'AES-256' : null
    };
    return { manifest, removedPrivate: false };
  }

  const manifest = sourceManifest ? structuredClone(sourceManifest) : {};
  manifest.name = config.name;
  manifest.version = config.version;

  if (config.description) {
    manifest.description = config.description;
  } else if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    delete manifest.description;
  }

  if (config.license) {
    manifest.license = config.license;
  } else if (!manifest.license) {
    manifest.license = 'UNLICENSED';
  }

  let removedPrivate = false;
  if (manifest.private === true) {
    delete manifest.private;
    removedPrivate = true;
  }

  const existingPublishConfig = manifest.publishConfig && typeof manifest.publishConfig === 'object' && !Array.isArray(manifest.publishConfig)
    ? manifest.publishConfig
    : {};
  const publishConfig = { ...existingPublishConfig, ...buildPublishConfig(config) };
  delete publishConfig.tag;
  if (!config.name.startsWith('@')) delete publishConfig.access;
  manifest.publishConfig = publishConfig;

  return { manifest, removedPrivate };
}
