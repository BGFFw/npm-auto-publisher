import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { loadConfig } from './config.js';
import { HttpError } from './lib/errors.js';
import { JobManager } from './lib/jobManager.js';
import { parseManifestBuffer } from './lib/manifest.js';
import { listAccountPackages } from './lib/packageAdmin.js';
import { PackageDeleteManager } from './lib/packageDeleteManager.js';
import {
  buildPublishConfig,
  isUuid,
  sanitizeRelativePath,
  validateOtp,
  validatePackageName,
  validateRegistry,
  validateToken
} from './lib/validation.js';

const TERMINAL_STATUSES = new Set(['success', 'failed']);

function multerErrorMessage(error, config) {
  switch (error.code) {
    case 'LIMIT_FILE_SIZE':
      return `单个文件超过大小限制（最多 ${config.maxFileSizeMb} MB）`;
    case 'LIMIT_UNEXPECTED_FILE':
      return '上传字段不正确，请使用 files 字段上传文件';
    case 'LIMIT_FIELD_VALUE':
    case 'LIMIT_FIELD_COUNT':
      return '发布配置字段过多或内容过大';
    default:
      return `上传失败：${error.message}`;
  }
}

export function createApp(overrides = {}) {
  const config = loadConfig(process.env, overrides);
  const manager = new JobManager(config);
  const deleteManager = new PackageDeleteManager(config);
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    );
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const storage = multer.diskStorage({
    destination(req, file, callback) {
      try {
        if (!req._incomingDir) {
          req._incomingDir = path.join(config.incomingDir, crypto.randomUUID());
          fs.mkdirSync(req._incomingDir, { recursive: true });
        }
        callback(null, req._incomingDir);
      } catch (error) {
        callback(error);
      }
    },
    filename(req, file, callback) {
      callback(null, `${crypto.randomUUID()}.part`);
    }
  });

  const uploadMiddleware = multer({
    storage,
    preservePath: true,
    defParamCharset: 'utf8',
    limits: {
      fileSize: Math.floor(config.maxFileSizeMb * 1024 * 1024),
      fields: 10,
      fieldSize: 1024 * 1024
    }
  }).array('files');

  function handleUpload(req, res, next) {
    uploadMiddleware(req, res, (error) => {
      if (!error) {
        next();
        return;
      }
      const incomingDir = req._incomingDir;
      if (incomingDir) {
        fs.promises.rm(incomingDir, { recursive: true, force: true }).catch(() => {});
      }
      if (error instanceof multer.MulterError) {
        const status = error.code === 'LIMIT_FIELD_COUNT' || error.code === 'LIMIT_FIELD_VALUE' ? 400 : 413;
        next(new HttpError(status, multerErrorMessage(error, config), error.code));
        return;
      }
      next(error);
    });
  }

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, name: 'npm-auto-publisher', version: '1.0.0', time: new Date().toISOString() });
  });

  app.get('/api/config', (req, res) => {
    res.json({
      defaultRegistry: config.defaultRegistry,
      hasEnvToken: Boolean(config.envToken),
      limits: {
        maxFileSizeMb: config.maxFileSizeMb,
        maxTotalSizeMb: config.maxTotalSizeMb
      },
      defaultTag: 'latest',
      defaultAccess: 'public'
    });
  });

  app.get('/api/history', (req, res) => {
    res.json({ items: manager.listHistory() });
  });

  app.post('/api/publish', handleUpload, async (req, res, next) => {
    const incomingDir = req._incomingDir;
    try {
      if (typeof req.body?.config !== 'string' || !req.body.config.trim()) {
        throw new HttpError(400, '缺少发布配置', 'MISSING_CONFIG');
      }
      let rawConfig;
      try {
        rawConfig = JSON.parse(req.body.config);
      } catch {
        throw new HttpError(400, '发布配置不是合法的 JSON', 'INVALID_CONFIG');
      }

      const uploaded = Array.isArray(req.files) ? req.files : [];
      if (!uploaded.length) {
        throw new HttpError(400, '请先上传至少一个文件', 'NO_FILES');
      }

      const maxTotalBytes = config.maxTotalSizeMb * 1024 * 1024;
      const totalBytes = uploaded.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
      if (totalBytes > maxTotalBytes) {
        throw new HttpError(413, `上传文件总大小超过限制（最多 ${config.maxTotalSizeMb} MB）`, 'TOTAL_SIZE_LIMIT');
      }

      const seen = new Set();
      const files = uploaded.map((file) => {
        const relativePath = sanitizeRelativePath(file.originalname);
        if (seen.has(relativePath)) {
          throw new HttpError(400, `上传列表中包含重复路径：${relativePath}`, 'DUPLICATE_PATH');
        }
        seen.add(relativePath);
        return {
          tempPath: file.path,
          path: relativePath,
          size: Number(file.size) || 0
        };
      }).sort((a, b) => a.path.localeCompare(b.path));

      let sourceManifest = null;
      const manifestEntry = files.find((file) => file.path === 'package.json');
      if (manifestEntry) {
        if (manifestEntry.size > 2 * 1024 * 1024) {
          throw new HttpError(400, '根目录 package.json 过大（最多 2 MB）', 'PACKAGE_JSON_TOO_LARGE');
        }
        const buffer = await fs.promises.readFile(manifestEntry.tempPath);
        sourceManifest = parseManifestBuffer(buffer);
      }

      const { publishConfig, token, zipPassword, otp } = buildPublishConfig(rawConfig, {
        envToken: config.envToken,
        defaultRegistry: config.defaultRegistry,
        sourceManifest,
        filePaths: files.map((file) => file.path)
      });

      const snapshot = manager.submit({
        publishConfig,
        token,
        zipPassword,
        otp,
        incomingDir,
        files,
        sourceManifest
      });
      req._incomingDir = null;
      res.status(202).json({ jobId: snapshot.id, job: snapshot });
    } catch (error) {
      if (incomingDir) {
        await fs.promises.rm(incomingDir, { recursive: true, force: true }).catch(() => {});
      }
      next(error);
    }
  });

  app.get('/api/jobs/:id', (req, res) => {
    const { id } = req.params;
    if (!isUuid(id)) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }
    const snapshot = manager.getJobSnapshot(id);
    if (!snapshot) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }
    res.json({ job: snapshot });
  });

  app.get('/api/jobs/:id/events', (req, res) => {
    const { id } = req.params;
    if (!isUuid(id)) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }
    const job = manager.jobs.get(id);
    if (!job) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    req.socket?.setNoDelay?.(true);

    let closed = false;
    let unsubscribe = null;
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
    };

    const send = (snapshot) => {
      if (closed || res.writableEnded) return;
      res.write(`event: job\ndata: ${JSON.stringify(snapshot)}\n\n`);
    };

    const initial = manager.toPublic(job);
    send(initial);
    if (TERMINAL_STATUSES.has(initial.status)) {
      cleanup();
      res.end();
      return;
    }

    unsubscribe = manager.subscribe(id, (snapshot) => {
      send(snapshot);
      if (TERMINAL_STATUSES.has(snapshot.status)) {
        cleanup();
        res.end();
      }
    });
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
  });

  app.get('/api/jobs/:id/download', (req, res, next) => {
    const artifact = manager.getArtifact(req.params.id);
    if (!artifact) {
      res.status(404).json({ error: '该任务没有可下载的 ZIP 归档' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(artifact.size));
    res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    const stream = fs.createReadStream(artifact.filePath);
    stream.on('error', (error) => {
      if (!res.headersSent) next(error);
      else res.destroy(error);
    });
    stream.pipe(res);
  });

  app.delete('/api/history/:id', async (req, res, next) => {
    try {
      await manager.deleteHistory(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/packages/list', async (req, res, next) => {
    try {
      const registry = validateRegistry(req.body?.registry || config.defaultRegistry);
      const token = validateToken(req.body?.token) || validateToken(config.envToken);
      const result = await listAccountPackages({ registry, token });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/packages/delete', async (req, res, next) => {
    try {
      const registry = validateRegistry(req.body?.registry || config.defaultRegistry);
      const token = validateToken(req.body?.token) || validateToken(config.envToken);
      const name = validatePackageName(req.body?.name);
      const otp = validateOtp(req.body?.otp);
      const task = deleteManager.start({ registry, token, name, otp });
      res.status(202).json({ taskId: task.id, task });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/packages/delete/:taskId', (req, res) => {
    const { taskId } = req.params;
    if (!isUuid(taskId)) {
      res.status(404).json({ error: '删除任务不存在或已过期' });
      return;
    }
    const task = deleteManager.get(taskId);
    if (!task) {
      res.status(404).json({ error: '删除任务不存在或已过期' });
      return;
    }
    res.json({ task });
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });

  app.use(express.static(config.publicDir, { index: 'index.html', etag: true, maxAge: 0 }));

  app.use((req, res) => {
    res.status(404).json({ error: '页面不存在' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      res.destroy?.();
      return;
    }
    let status = 500;
    let message = '服务器内部错误，请稍后重试';
    let code = 'INTERNAL_ERROR';
    if (error instanceof HttpError) {
      status = error.status;
      message = error.message;
      code = error.code;
    } else if (error?.type === 'entity.too.large') {
      status = 413;
      message = '请求内容过大';
      code = 'PAYLOAD_TOO_LARGE';
    } else if (error?.code === 'LIMIT_FILE_SIZE') {
      status = 413;
      message = multerErrorMessage(error, config);
      code = error.code;
    } else if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
      status = error.status;
      message = error.expose ? error.message : '请求无效';
      code = 'BAD_REQUEST';
    } else {
      console.error('[server] 未处理的错误：', error);
    }
    res.status(status).json({ error: message, code });
  });

  return { app, config, manager };
}
