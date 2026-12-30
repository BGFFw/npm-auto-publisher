import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createZipArchive } from './archive.js';
import { HttpError } from './errors.js';
import { buildPublishManifest, buildZipFilename } from './manifest.js';
import {
  buildNpmEnv,
  extractNpmErrorLines,
  friendlyNpmError,
  meaningfulNpmLines,
  NpmCommandError,
  packDryRun,
  publishPackage,
  waitForPublishedVersion,
  writeNpmrc
} from './npmPublisher.js';
import { formatBytes, isUuid, redactSecrets } from './validation.js';

const MAX_LOGS = 260;

function buildSteps(config) {
  const zipOn = config.zip.enabled;
  const encrypted = zipOn && config.zip.encryption !== 'none';
  return [
    { id: 'prepare', label: '校验上传内容', status: 'pending', detail: '' },
    {
      id: 'archive',
      label: '创建 ZIP 归档',
      status: zipOn ? 'pending' : 'skipped',
      detail: zipOn ? '' : '未启用归档'
    },
    {
      id: 'encrypt',
      label: 'AES-256 加密归档',
      status: encrypted ? 'pending' : 'skipped',
      detail: !zipOn ? '未启用归档' : (encrypted ? '' : '未启用加密')
    },
    { id: 'manifest', label: '生成发布清单', status: 'pending', detail: '' },
    { id: 'pack', label: 'npm 打包预检', status: 'pending', detail: '' },
    {
      id: 'publish',
      label: config.dryRun ? '发布预检（Dry Run）' : '发布到 npm',
      status: 'pending',
      detail: ''
    },
    {
      id: 'verify',
      label: '确认发布生效',
      status: config.dryRun ? 'skipped' : 'pending',
      detail: config.dryRun ? 'Dry Run 无需确认' : ''
    }
  ];
}

async function moveFile(source, destination) {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.promises.rename(source, destination);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    await fs.promises.copyFile(source, destination);
    await fs.promises.unlink(source).catch(() => {});
  }
}

export class JobManager {
  constructor(config, { logger = console } = {}) {
    this.config = config;
    this.logger = logger;
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
    this.listeners = new Map();
    this.history = [];
    this.npmEnv = buildNpmEnv(config.baseEnv || process.env);

    for (const dir of [config.dataDir, config.artifactsDir, config.incomingDir, config.workDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Orphaned work directories from a previous crash are safe to discard.
    fs.rmSync(config.workDir, { recursive: true, force: true });
    fs.mkdirSync(config.workDir, { recursive: true });
    fs.rmSync(config.incomingDir, { recursive: true, force: true });
    fs.mkdirSync(config.incomingDir, { recursive: true });

    this._loadHistory();
  }

  _loadHistory() {
    try {
      const raw = fs.readFileSync(this.config.historyFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('history.json 根节点不是数组');
      this.history = parsed
        .filter((item) => item && typeof item === 'object' && isUuid(item.id))
        .map((item) => {
          const clean = { ...item };
          if (clean.artifact && typeof clean.artifact === 'object') {
            clean.artifact = { ...clean.artifact };
            delete clean.artifact.password;
          }
          delete clean.logs;
          delete clean.steps;
          delete clean.token;
          delete clean.auth;
          return clean;
        })
        .slice(0, this.config.historyLimit);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn?.(`[history] 历史记录读取失败，已从空列表开始：${error.message}`);
      }
      this.history = [];
    }
  }

  _saveHistory() {
    try {
      const tempFile = `${this.config.historyFile}.${process.pid}.tmp`;
      fs.writeFileSync(tempFile, `${JSON.stringify(this.history, null, 2)}\n`, 'utf8');
      fs.renameSync(tempFile, this.config.historyFile);
    } catch (error) {
      this.logger.error?.(`[history] 写入历史记录失败：${error.message}`);
    }
  }

  toPublic(job) {
    return structuredClone({
      id: job.id,
      status: job.status,
      progress: job.progress,
      steps: job.steps,
      logs: job.logs,
      config: job.config,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
      artifact: job.artifact,
      result: job.result,
      // Transient 2FA challenge for the live console only; never persisted.
      auth: job.auth || null
    });
  }

  _emit(job) {
    const set = this.listeners.get(job.id);
    if (!set || !set.size) return;
    const snapshot = this.toPublic(job);
    for (const listener of [...set]) {
      try { listener(snapshot); } catch { /* listener failures must not affect jobs */ }
    }
  }

  subscribe(id, listener) {
    let set = this.listeners.get(id);
    if (!set) {
      set = new Set();
      this.listeners.set(id, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(id);
    };
  }

  _log(job, level, text, emit = true) {
    const transientSecrets = [job._token, job._password, job._otp, ...(job._authSecrets || [])].filter(Boolean);
    const cleaned = redactSecrets(String(text ?? ''), transientSecrets);
    const now = new Date().toISOString();
    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.replace(/\s+$/, '');
      if (!line) continue;
      job.logs.push({ time: now, level, text: line.slice(0, 1800) });
    }
    if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
    if (emit) this._emit(job);
  }

  _startStep(job, id) {
    const step = job.steps.find((item) => item.id === id);
    if (step) {
      step.status = 'running';
      step.detail = '';
    }
    this._emit(job);
  }

  _finishStep(job, id, detail = '') {
    const step = job.steps.find((item) => item.id === id);
    if (step) {
      step.status = 'done';
      step.detail = detail;
    }
    this._emit(job);
  }

  _failCurrentStep(job, detail) {
    const running = job.steps.find((item) => item.status === 'running');
    if (running) {
      running.status = 'failed';
      running.detail = String(detail || '').slice(0, 180);
    }
  }

  _setProgress(job, progress, emit = true) {
    job.progress = Math.max(0, Math.min(100, Math.round(progress)));
    if (emit) this._emit(job);
  }

  submit(spec) {
    const id = crypto.randomUUID();
    const { publishConfig, token, zipPassword, otp, incomingDir, files, sourceManifest } = spec;
    const totalBytes = files.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    const job = {
      id,
      status: 'queued',
      progress: 2,
      steps: buildSteps(publishConfig),
      logs: [],
      config: publishConfig,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      error: null,
      artifact: null,
      result: null,
      auth: null,
      _token: token || '',
      _password: zipPassword || null,
      _otp: otp || '',
      _authSecrets: [],
      _authNotified: false,
      _incomingDir: incomingDir,
      _files: files,
      _sourceManifest: sourceManifest || null
    };

    this._log(job, 'info', `任务已创建：${files.length} 个文件，共 ${formatBytes(totalBytes)}`, false);
    this.jobs.set(id, job);
    this.queue.push(job);
    setImmediate(() => this._drain());
    return this.toPublic(job);
  }

  _drain() {
    while (this.active < this.config.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active += 1;
      this._run(job)
        .catch((error) => this.logger.error?.(`[job ${job.id}] 未捕获的任务异常：${error.message}`))
        .finally(() => {
          this.active -= 1;
          this._pruneJobs();
          this._drain();
        });
    }
  }

  _pruneJobs() {
    if (this.jobs.size <= 80) return;
    for (const [id, job] of this.jobs) {
      if (job.status === 'success' || job.status === 'failed') this.jobs.delete(id);
      if (this.jobs.size <= 60) break;
    }
  }

  _recordHistory(job) {
    const artifact = job.artifact ? { ...job.artifact } : null;
    if (artifact) delete artifact.password;

    const record = {
      id: job.id,
      name: job.config.name,
      version: job.config.version,
      registry: job.config.registry,
      tag: job.config.tag,
      access: job.config.access,
      description: job.config.description,
      dryRun: job.config.dryRun,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
      artifact,
      result: job.result,
      fileCount: job.result?.fileCount ?? job._files?.length ?? 0
    };

    this.history = [record, ...this.history.filter((item) => item.id !== job.id)].slice(0, this.config.historyLimit);
    this._saveHistory();
  }

  async _run(job) {
    const config = job.config;
    const secrets = [job._token, job._otp, job._password].filter(Boolean);
    const zipEnabled = config.zip.enabled;
    const zipPassword = job._password;
    const filePaths = job._files.map((item) => item.path);
    const totalBytes = job._files.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    const workDir = path.join(this.config.workDir, job.id);
    const incomingDir = job._incomingDir;
    const sourceDir = path.join(workDir, 'source');
    const packageDir = path.join(workDir, 'package');
    const cacheDir = path.join(workDir, 'npm-cache');
    let zipFilename = null;
    let artifactPath = null;
    let packInfo = null;

    try {
      job.status = 'running';
      job.startedAt = new Date().toISOString();
      this._setProgress(job, 5);

      // Step 1: prepare files in an isolated work directory.
      this._startStep(job, 'prepare');
      await fs.promises.mkdir(sourceDir, { recursive: true });
      await fs.promises.mkdir(packageDir, { recursive: true });
      await fs.promises.mkdir(cacheDir, { recursive: true });
      for (const file of job._files) {
        const destination = path.join(sourceDir, ...file.path.split('/'));
        await moveFile(file.tempPath, destination);
      }
      this._log(job, 'success', `上传校验通过：${filePaths.length} 个文件，共 ${formatBytes(totalBytes)}`, false);
      this._finishStep(job, 'prepare', `${filePaths.length} 个文件 · ${formatBytes(totalBytes)}`);
      this._setProgress(job, 12);

      if (zipEnabled) {
        // Step 2: create the ZIP archive (encrypted in-stream when requested).
        this._startStep(job, 'archive');
        zipFilename = buildZipFilename(config.name, config.version);
        const zipPath = path.join(workDir, zipFilename);
        this._log(job, 'info', `正在创建 ZIP 归档 ${zipFilename}${zipPassword ? '（AES-256 加密）' : ''}…`, false);
        const archiveInfo = await createZipArchive({
          sourceDir,
          filePaths,
          outputPath: zipPath,
          password: zipPassword
        });

        const artifactDir = path.join(this.config.artifactsDir, job.id);
        await fs.promises.mkdir(artifactDir, { recursive: true });
        artifactPath = path.join(artifactDir, zipFilename);
        await fs.promises.copyFile(zipPath, artifactPath);

        job.artifact = {
          filename: zipFilename,
          size: archiveInfo.size,
          encrypted: Boolean(zipPassword),
          encryption: zipPassword ? 'AES-256' : null,
          passwordMode: config.zip.encryption,
          password: zipPassword || null
        };
        this._log(job, 'success', `ZIP 归档已创建：${zipFilename}（${formatBytes(archiveInfo.size)}）`, false);
        this._finishStep(job, 'archive', `${filePaths.length} 个文件 · ${formatBytes(archiveInfo.size)}`);
        this._setProgress(job, 38);

        if (zipPassword) {
          this._startStep(job, 'encrypt');
          this._log(job, 'success', 'ZIP 归档已使用 AES-256 加密（WinZip AES / AE-1）', false);
          this._finishStep(job, 'encrypt', 'AES-256 · 已加密');
          this._setProgress(job, 48);
        }

        // Step 3: manifest for archive-only package.
        this._startStep(job, 'manifest');
        const { manifest } = buildPublishManifest({
          config,
          sourceManifest: job._sourceManifest,
          zipFilename,
          zipEnabled: true,
          encrypted: Boolean(zipPassword)
        });
        await fs.promises.writeFile(path.join(packageDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await fs.promises.copyFile(artifactPath, path.join(packageDir, zipFilename));
        this._log(job, 'success', '已生成发布清单 package.json（归档模式：仅 ZIP 与清单进入 npm 包）', false);
        this._finishStep(job, 'manifest', '归档模式 · ZIP + package.json');
        this._setProgress(job, 56);
      } else {
        // Step 3: direct package manifest in the uploaded tree.
        this._startStep(job, 'manifest');
        const { manifest, removedPrivate } = buildPublishManifest({
          config,
          sourceManifest: job._sourceManifest,
          zipFilename: null,
          zipEnabled: false,
          encrypted: false
        });
        await fs.promises.writeFile(path.join(sourceDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        if (removedPrivate) {
          this._log(job, 'info', '已移除原 package.json 中的 "private": true，以便发布到 npm', false);
        }
        this._log(job, 'success', '发布清单 package.json 已准备完成（直接发布模式）', false);
        this._finishStep(job, 'manifest', '直接发布 · 原始文件 + package.json');
        this._setProgress(job, 56);
      }

      const effectivePackageDir = zipEnabled ? packageDir : sourceDir;

      // Step 4: npm pack preflight.
      this._startStep(job, 'pack');
      this._log(job, 'info', '正在执行 npm pack --dry-run 预检…', false);
      this._setProgress(job, 62);
      packInfo = await packDryRun({
        packageDir: effectivePackageDir,
        cacheDir,
        env: this.npmEnv,
        timeoutMs: this.config.packTimeoutMs,
        secrets
      });
      const packedPaths = packInfo.files.map((file) => file.path);
      if (!packedPaths.includes('package.json')) {
        throw new Error('npm 打包预检结果缺少 package.json');
      }
      if (zipEnabled && !packedPaths.includes(zipFilename)) {
        throw new Error(`npm 打包预检结果未包含 ZIP 归档 ${zipFilename}`);
      }
      this._log(
        job,
        'success',
        `npm 打包预检通过：${packInfo.entryCount} 个文件，包大小 ${formatBytes(packInfo.size)}（解压后 ${formatBytes(packInfo.unpackedSize)}）`,
        false
      );
      this._finishStep(job, 'pack', `${packInfo.entryCount} 个文件 · 压缩后 ${formatBytes(packInfo.size)}`);
      this._setProgress(job, 76);

      // Step 5: publish (or dry-run publish).
      this._startStep(job, 'publish');
      let npmrcPath = null;
      if (job._token) {
        npmrcPath = path.join(workDir, 'npmrc');
        await writeNpmrc(npmrcPath, config.registry, job._token);
      }
      this._log(
        job,
        'info',
        config.dryRun
          ? 'Dry Run 模式：执行 npm publish --dry-run，不会上传到 Registry'
          : `正在发布 ${config.name}@${config.version} 到 ${config.registry}（tag: ${config.tag}）…`,
        false
      );
      this._setProgress(job, 82);

      const handleAuthChallenge = (event) => {
        let parsed;
        try {
          parsed = new URL(event?.url);
        } catch {
          return;
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) return;
        const authUrl = parsed.href;
        if (!job._authSecrets.includes(authUrl)) job._authSecrets.push(authUrl);
        if (!secrets.includes(authUrl)) secrets.push(authUrl);
        job.auth = {
          state: 'pending',
          url: authUrl,
          openedAt: new Date().toISOString()
        };
        if (!job._authNotified) {
          job._authNotified = true;
          this._log(
            job,
            'info',
            'npm 要求完成双重验证：请点击右侧「打开 npm 验证页面」，用指纹、面容、设备 PIN、Passkey 或手机扫码完成验证，发布会自动继续；链接仅在本次任务运行期间显示。',
            false
          );
        }
        this._emit(job);
      };

      const publishResult = await publishPackage({
        packageDir: effectivePackageDir,
        registry: config.registry,
        tag: config.tag,
        access: config.access,
        name: config.name,
        npmrcPath,
        cacheDir,
        dryRun: config.dryRun,
        env: this.npmEnv,
        timeoutMs: this.config.publishTimeoutMs,
        secrets,
        otp: job._otp,
        onAuth: handleAuthChallenge
      });

      job.auth = null;
      const noticeLines = meaningfulNpmLines(publishResult.stderr, 8).filter((line) => !/Unknown user config/i.test(line));
      for (const line of noticeLines) this._log(job, 'info', line, false);

      this._log(
        job,
        'success',
        config.dryRun ? 'npm publish --dry-run 预检通过，未上传到 Registry' : 'npm publish 返回成功，等待 Registry 确认版本生效…',
        false
      );
      this._finishStep(job, 'publish', config.dryRun ? '预检通过，未上传' : `已提交 · ${config.tag}`);
      this._setProgress(job, 90);

      let verified = false;
      if (!config.dryRun) {
        this._startStep(job, 'verify');
        this._log(job, 'info', `正在向 ${config.registry} 确认 ${config.name}@${config.version} 是否已生效…`, false);
        this._setProgress(job, 92);
        const verification = await waitForPublishedVersion({
          registry: config.registry,
          name: config.name,
          version: config.version,
          token: job._token || '',
          timeoutMs: this.config.verifyTimeoutMs,
          intervalMs: this.config.verifyIntervalMs,
          onAttempt: ({ attempt, status, error }) => {
            const step = job.steps.find((item) => item.id === 'verify');
            if (step) step.detail = `等待 Registry 生效 · 第 ${attempt} 次检查`;
            if (attempt === 1 || attempt % 3 === 0) {
              const detail = status ? `HTTP ${status}` : (error ? `网络暂不可达：${error}` : '版本尚未出现');
              this._log(job, 'info', `Registry 尚未返回 ${config.name}@${config.version}（第 ${attempt} 次检查，${detail}），继续等待…`, false);
            }
            this._setProgress(job, Math.min(97, 92 + Math.min(attempt, 5)));
          }
        });
        if (!verification.verified) {
          const detail = verification.status
            ? `最后一次响应 HTTP ${verification.status}`
            : (verification.error ? `最后一次请求失败：${verification.error}` : '未查询到该版本');
          throw new Error(
            `npm publish 已返回成功，但在 ${Math.round(this.config.verifyTimeoutMs / 1000)} 秒内未在 Registry 查询到 ${config.name}@${config.version}（${detail}）。` +
            '版本可能仍在校验中，请稍后手动确认，避免重复发布同一版本。'
          );
        }
        verified = true;
        this._log(
          job,
          'success',
          `Registry 已确认 ${config.name}@${config.version} 生效（第 ${verification.attempts} 次检查，用时 ${Math.max(1, Math.round(verification.elapsedMs / 1000))} 秒）`,
          false
        );
        this._finishStep(job, 'verify', `已生效 · 第 ${verification.attempts} 次检查`);
        this._setProgress(job, 98);
      }

      job.result = {
        name: config.name,
        version: config.version,
        registry: config.registry,
        tag: config.tag,
        access: config.access,
        dryRun: config.dryRun,
        published: !config.dryRun,
        verified,
        fileCount: filePaths.length,
        packedSize: packInfo.size,
        unpackedSize: packInfo.unpackedSize,
        packEntries: packInfo.entryCount,
        archiveMode: zipEnabled,
        zip: zipEnabled
          ? {
              filename: zipFilename,
              encrypted: Boolean(zipPassword),
              encryption: zipPassword ? 'AES-256' : null,
              passwordMode: config.zip.encryption
            }
          : null
      };

      job.status = 'success';
      job.progress = 100;
      job.finishedAt = new Date().toISOString();
      this._log(
        job,
        'success',
        config.dryRun
          ? `预检通过：${config.name}@${config.version}（未上传到 Registry）`
          : `发布成功：${config.name}@${config.version} 已发布到 ${config.registry}`,
        false
      );
      this._recordHistory(job);
      this._emit(job);
    } catch (error) {
      const rawMessage = error?.message || '发布失败';
      const friendly = error instanceof NpmCommandError ? friendlyNpmError(error) : rawMessage;
      job.error = redactSecrets(friendly, secrets);
      job.status = 'failed';
      job.auth = null;
      job.finishedAt = new Date().toISOString();

      if (error instanceof NpmCommandError) {
        for (const line of extractNpmErrorLines(error)) this._log(job, 'error', line, false);
      }
      this._failCurrentStep(job, job.error);
      this._log(job, 'error', job.error, false);
      this._recordHistory(job);
      this._emit(job);
    } finally {
      job._token = '';
      job._password = null;
      job._otp = '';
      job._authSecrets = [];
      job.auth = null;
      job._files = [];
      job._incomingDir = null;
      try {
        await fs.promises.rm(workDir, { recursive: true, force: true });
      } catch (error) {
        this.logger.warn?.(`[job ${job.id}] 清理工作目录失败：${error.message}`);
      }
      if (incomingDir) {
        try {
          await fs.promises.rm(incomingDir, { recursive: true, force: true });
        } catch (error) {
          this.logger.warn?.(`[job ${job.id}] 清理上传临时目录失败：${error.message}`);
        }
      }
    }
  }

  getJobSnapshot(id) {
    const job = this.jobs.get(id);
    return job ? this.toPublic(job) : null;
  }

  listHistory() {
    return structuredClone(this.history);
  }

  async deleteHistory(id) {
    if (!isUuid(id)) throw new HttpError(400, '任务 ID 不合法', 'INVALID_JOB_ID');
    const live = this.jobs.get(id);
    if (live && (live.status === 'queued' || live.status === 'running')) {
      throw new HttpError(409, '任务正在进行中，暂时不能删除', 'JOB_ACTIVE');
    }
    const artifactDir = path.join(this.config.artifactsDir, id);
    if (path.dirname(artifactDir) !== this.config.artifactsDir) {
      throw new HttpError(400, '任务 ID 不合法', 'INVALID_JOB_ID');
    }
    await fs.promises.rm(artifactDir, { recursive: true, force: true });
    const before = this.history.length;
    this.history = this.history.filter((item) => item.id !== id);
    if (this.history.length !== before) this._saveHistory();
    this.jobs.delete(id);
  }

  getArtifact(id) {
    if (!isUuid(id)) return null;
    const live = this.jobs.get(id);
    const record = live || this.history.find((item) => item.id === id);
    const artifact = record?.artifact;
    if (!artifact || typeof artifact.filename !== 'string') return null;
    if (path.basename(artifact.filename) !== artifact.filename) return null;
    const filePath = path.join(this.config.artifactsDir, id, artifact.filename);
    if (path.dirname(filePath) !== path.join(this.config.artifactsDir, id)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
      return { filePath, filename: artifact.filename, size: stat.size };
    } catch {
      return null;
    }
  }
}
