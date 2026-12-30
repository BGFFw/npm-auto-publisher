import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildNpmEnv,
  friendlyNpmError,
  NpmCommandError,
  unpublishPackageCli,
  writeNpmrc
} from './npmPublisher.js';
import { waitForPackageGone } from './packageAdmin.js';
import { redactSecrets } from './validation.js';

const MAX_TASKS = 80;

export class PackageDeleteManager {
  constructor(config, { env = config.baseEnv || process.env, logger = console } = {}) {
    this.config = config;
    this.npmEnv = buildNpmEnv(env);
    this.logger = logger;
    this.tasks = new Map();
  }

  toPublic(task) {
    return {
      id: task.id,
      name: task.name,
      registry: task.registry,
      status: task.status,
      authUrl: task.status === 'auth' ? task.authUrl : null,
      error: task.error,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt
    };
  }

  get(id) {
    const task = this.tasks.get(id);
    return task ? this.toPublic(task) : null;
  }

  _prune() {
    if (this.tasks.size <= MAX_TASKS) return;
    for (const [id, task] of this.tasks) {
      if (task.status === 'success' || task.status === 'failed') this.tasks.delete(id);
      if (this.tasks.size <= MAX_TASKS - 20) break;
    }
  }

  start({ registry, token, name, otp = '' }) {
    const id = crypto.randomUUID();
    const task = {
      id,
      name,
      registry,
      status: 'running',
      authUrl: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };
    this.tasks.set(id, task);
    this._prune();
    this._run(task, token, otp).catch((error) => {
      this.logger.error?.(`[delete ${id}] 未捕获的任务异常：${error.message}`);
    });
    return this.toPublic(task);
  }

  async _run(task, token, otp) {
    const secrets = [token, otp].filter(Boolean);
    const dir = path.join(this.config.workDir, `delete-${task.id}`);
    const workDir = path.join(dir, 'work');
    const cacheDir = path.join(dir, 'npm-cache');
    try {
      await fs.promises.mkdir(workDir, { recursive: true });
      await fs.promises.mkdir(cacheDir, { recursive: true });
      // npm unpublish resolves its local prefix from package.json. Without a
      // package.json in cwd, npm 12 falls back to the user's global ~/.npmrc
      // token and ignores --userconfig, which breaks token isolation.
      await fs.promises.writeFile(
        path.join(workDir, 'package.json'),
        `${JSON.stringify({ name: 'npm-auto-publisher-delete', version: '0.0.0', private: true }, null, 2)}\n`,
        'utf8'
      );
      let npmrcPath = null;
      if (token) {
        npmrcPath = path.join(dir, 'npmrc');
        await writeNpmrc(npmrcPath, task.registry, token);
      }
      await unpublishPackageCli({
        cwd: workDir,
        name: task.name,
        registry: task.registry,
        npmrcPath,
        cacheDir,
        env: this.npmEnv,
        timeoutMs: this.config.publishTimeoutMs,
        secrets,
        otp,
        onAuth: ({ url }) => {
          if (task.status === 'running' || task.status === 'auth') {
            task.authUrl = url;
            task.status = 'auth';
          }
        }
      });
      task.authUrl = null;
      task.status = 'running';
      const check = await waitForPackageGone({
        registry: task.registry,
        name: task.name,
        token,
        timeoutMs: 15_000,
        intervalMs: 1_000
      });
      if (!check.gone) {
        throw new Error('npm unpublish 已执行，但 Registry 仍能查询到该包，删除可能未生效（请检查 Token 权限或稍后重试）');
      }
      task.status = 'success';
      task.finishedAt = new Date().toISOString();
    } catch (error) {
      const message = error instanceof NpmCommandError
        ? friendlyNpmError(error)
        : (error?.message || '删除包失败');
      task.error = redactSecrets(message, secrets);
      task.status = 'failed';
      task.finishedAt = new Date().toISOString();
    } finally {
      task.authUrl = null;
      try {
        await fs.promises.rm(dir, { recursive: true, force: true });
      } catch (error) {
        this.logger.warn?.(`[delete ${task.id}] 清理临时目录失败：${error.message}`);
      }
    }
  }
}
