import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { BlobReader, Uint8ArrayWriter, ZipReader, configure } from '@zip.js/zip.js';
import { createApp } from '../src/app.js';
import { sanitizeRelativePath } from '../src/lib/validation.js';
import { startMockRegistry } from './support/mockRegistry.js';
import { readTarGz } from './support/tar.js';

configure({ useWebWorkers: false });

let mock;
let server;
let appConfig;
let baseUrl;
let dataDir;
const ENV_TOKEN = 'env-token-abc-123';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseConfig(name, version, overrides = {}) {
  return {
    name,
    version,
    registry: mock.baseUrl,
    token: '',
    tag: 'latest',
    access: 'public',
    description: '',
    license: 'MIT',
    dryRun: false,
    zip: { enabled: false, encryption: 'none', password: '' },
    ...overrides
  };
}

async function submit(files, config) {
  const form = new FormData();
  form.append('config', JSON.stringify(config));
  for (const file of files) {
    const content = typeof file.content === 'string' ? file.content : JSON.stringify(file.content);
    form.append('files', new Blob([content], { type: file.type || 'application/octet-stream' }), file.path);
  }
  const response = await fetch(`${baseUrl}api/publish`, { method: 'POST', body: form });
  const body = await response.json();
  return { status: response.status, body };
}

async function waitForJob(jobId, timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${baseUrl}api/jobs/${jobId}`);
    assert.equal(response.status, 200);
    const { job } = await response.json();
    if (job.status === 'success' || job.status === 'failed') return job;
    await sleep(120);
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function waitForJobState(jobId, predicate, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${baseUrl}api/jobs/${jobId}`);
    assert.equal(response.status, 200);
    const { job } = await response.json();
    if (predicate(job) || job.status === 'success' || job.status === 'failed') return job;
    await sleep(60);
  }
  throw new Error(`Timed out waiting for job state ${jobId}`);
}

async function waitForCondition(check, timeoutMs = 6000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function collectJobEvents(jobId) {
  const state = { text: '', status: 0, contentType: '' };
  const promise = (async () => {
    const response = await fetch(`${baseUrl}api/jobs/${jobId}/events`);
    state.status = response.status;
    state.contentType = response.headers.get('content-type') || '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      state.text += decoder.decode(value, { stream: true });
    }
    state.text += decoder.decode();
  })();
  return { state, promise };
}

async function readZip(buffer, password) {
  const reader = new ZipReader(new BlobReader(new Blob([buffer])));
  try {
    const entries = await reader.getEntries();
    const result = [];
    for (const entry of entries) {
      if (entry.directory) continue;
      const data = await entry.getData(new Uint8ArrayWriter(), password ? { password } : undefined);
      result.push({
        name: entry.filename,
        encrypted: Boolean(entry.encrypted),
        data: Buffer.from(data)
      });
    }
    return result;
  } finally {
    await reader.close();
  }
}

async function downloadArtifact(jobId) {
  const response = await fetch(`${baseUrl}api/jobs/${jobId}/download`);
  assert.equal(response.status, 200);
  return {
    response,
    buffer: Buffer.from(await response.arrayBuffer())
  };
}

async function historyItems() {
  const response = await fetch(`${baseUrl}api/history`);
  assert.equal(response.status, 200);
  return (await response.json()).items;
}

async function assertTempDirsClean() {
  // Terminal status is emitted just before the async finally block removes
  // work/incoming directories, so allow that cleanup a brief moment to settle.
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const dirty = [appConfig.incomingDir, appConfig.workDir].filter((dir) => fs.existsSync(dir) && fs.readdirSync(dir).length > 0);
    if (!dirty.length) return;
    await sleep(40);
  }
  for (const dir of [appConfig.incomingDir, appConfig.workDir]) {
    if (!fs.existsSync(dir)) continue;
    assert.deepEqual(fs.readdirSync(dir), [], `${dir} should be empty after jobs finish`);
  }
}

function assertSecretsAbsent(value, secrets, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `${label} must not contain secret ${secret}`);
  }
}

before(async () => {
  mock = await startMockRegistry();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-auto-publisher-test-'));
  const created = createApp({
    dataDir,
    port: 0,
    envToken: ENV_TOKEN,
    defaultRegistry: mock.baseUrl,
    publishTimeoutMs: 60_000,
    packTimeoutMs: 60_000
  });
  appConfig = created.config;
  server = http.createServer(created.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  if (mock) await mock.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('encrypted random-password ZIP: upload, pack, publish, download, decrypt and delete', { timeout: 120_000 }, async () => {
  mock.reset();
  const token = 'npm_explicit_secret_token_9f8a7b';
  const name = '@demo/archive-kit';
  const version = '1.2.3';
  const zipFilename = 'demo-archive-kit-1.2.3.zip';
  const files = [
    {
      path: 'package.json',
      content: {
        name,
        version,
        description: 'Encrypted archive fixture',
        license: 'MIT',
        private: true,
        main: 'src/index.js',
        scripts: { postinstall: 'node should-never-run.js' },
        dependencies: { 'left-pad': '^1.3.0' }
      }
    },
    { path: 'src/index.js', content: 'export const secret = "plain source must stay inside the encrypted zip";\n' },
    { path: 'src/中文文件.txt', content: '中文内容 + UTF-8 路径 + emoji 🚀\n' },
    { path: 'empty.txt', content: '' }
  ];
  const config = baseConfig(name, version, {
    token,
    access: 'restricted',
    tag: 'beta',
    description: 'Override description',
    zip: { enabled: true, encryption: 'random', password: '' }
  });

  const submitted = await submit(files, config);
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.dryRun, false);
  assert.equal(job.result.published, true);
  assert.equal(job.result.name, name);
  assert.equal(job.result.version, version);
  assert.equal(job.result.zip.filename, zipFilename);
  assert.equal(job.result.zip.encrypted, true);
  assert.equal(job.artifact.filename, zipFilename);
  assert.equal(job.artifact.encrypted, true);
  assert.equal(job.artifact.passwordMode, 'random');
  assert.equal(job.artifact.password.length, 24);

  assert.equal(mock.state.puts, 1);
  assert.equal(mock.state.publishes.length, 1);
  const published = mock.state.publishes[0];
  assert.equal(published.name, name);
  assert.equal(published.version, version);
  assert.equal(published.authorization, `Bearer ${token}`);
  assert.equal(published.metadata['dist-tags'].beta, version);
  assert.match(published.versionDoc.dist.tarball, /archive-kit-1\.2\.3\.tgz$/);
  assert.match(published.versionDoc.dist.integrity, /^sha512-/);

  // The npm tarball contains only package.json and the encrypted archive.
  const tarEntries = readTarGz(published.tarball);
  assert.deepEqual([...tarEntries.keys()].sort(), ['package/package.json', `package/${zipFilename}`].sort());
  const publishedManifest = JSON.parse(tarEntries.get('package/package.json').toString('utf8'));
  assert.equal(publishedManifest.name, name);
  assert.equal(publishedManifest.version, version);
  assert.equal(publishedManifest.description, 'Override description');
  assert.equal(publishedManifest.license, 'MIT');
  assert.equal(publishedManifest.private, undefined);
  assert.equal(publishedManifest.scripts, undefined);
  assert.equal(publishedManifest.files[0], zipFilename);
  assert.equal(publishedManifest.npmPublisher.encrypted, true);
  assert.equal(publishedManifest.npmPublisher.encryption, 'AES-256');
  assert.equal(publishedManifest.publishConfig.access, 'restricted');
  // Archive mode publishes a minimal wrapper manifest: runtime dependencies and
  // entry points of the original project stay inside the ZIP and are not reinstalled by npm.
  assert.equal(publishedManifest.dependencies, undefined);
  assert.equal(publishedManifest.main, undefined);
  const packedZipBytes = tarEntries.get(`package/${zipFilename}`);
  for (const plaintext of ['plain source must stay inside', '中文内容', 'should-never-run.js']) {
    assert.equal(packedZipBytes.includes(Buffer.from(plaintext, 'utf8')), false, 'plaintext leaked outside the encrypted zip');
    assert.equal(published.tarball.includes(Buffer.from(plaintext, 'utf8')), false, 'plaintext leaked in the published tarball');
  }

  // Download and decrypt using the per-job generated password.
  const { response, buffer } = await downloadArtifact(job.id);
  assert.match(response.headers.get('content-type'), /application\/zip/);
  assert.match(response.headers.get('content-disposition'), new RegExp(zipFilename.replaceAll('.', '\\.')));
  assert.deepEqual(buffer, packedZipBytes);
  const zipEntries = await readZip(buffer, job.artifact.password);
  assert.deepEqual(zipEntries.map((entry) => entry.name).sort(), files.map((file) => file.path).sort());
  for (const entry of zipEntries) {
    assert.equal(entry.encrypted, true, `${entry.name} should be AES encrypted`);
    const source = files.find((file) => file.path === entry.name);
    const expected = typeof source.content === 'string' ? source.content : JSON.stringify(source.content);
    assert.equal(entry.data.toString('utf8'), expected);
  }
  await assert.rejects(() => readZip(buffer, 'definitely-the-wrong-password'));
  await assert.rejects(() => readZip(buffer, ''));

  // SSE endpoint replays the terminal snapshot and closes.
  const sse = await fetch(`${baseUrl}api/jobs/${job.id}/events`);
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  const sseText = await sse.text();
  assert.match(sseText, /event: job/);
  assert.match(sseText, /"status":"success"/);

  // Logs and persisted history never contain the token or the archive password.
  const logsText = job.logs.map((line) => line.text).join('\n');
  assertSecretsAbsent(logsText, [token, job.artifact.password], 'job logs');
  assertSecretsAbsent(JSON.stringify(job.result), [token, job.artifact.password], 'job result');
  const history = await historyItems();
  const item = history.find((entry) => entry.id === job.id);
  assert.ok(item, 'history item should exist');
  assert.equal(item.status, 'success');
  assert.equal(item.artifact.filename, zipFilename);
  assert.equal(item.artifact.password, undefined);
  assert.equal(item.result.published, true);
  assertSecretsAbsent(item, [token, job.artifact.password], 'history item');
  const historyDisk = fs.readFileSync(appConfig.historyFile, 'utf8');
  assertSecretsAbsent(historyDisk, [token, job.artifact.password], 'history.json');
  await assertTempDirsClean();

  // History deletion removes the record and its local archive, not the registry publication.
  const deleteResponse = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleteResponse.status, 200);
  assert.equal((await historyItems()).some((entry) => entry.id === job.id), false);
  assert.equal((await fetch(`${baseUrl}api/jobs/${job.id}/download`)).status, 404);
  const artifactDir = path.join(appConfig.artifactsDir, job.id);
  assert.equal(fs.existsSync(artifactDir), false);
  assert.equal(mock.state.publishes.length, 1);
});

test('custom-password ZIP with dry-run: no registry PUT, downloadable archive decrypts with custom password', { timeout: 120_000 }, async () => {
  mock.reset();
  const password = 'My 自定义 P@ss-2026!';
  const name = '@demo/custom-kit';
  const version = '0.3.0-beta.1';
  const zipFilename = 'demo-custom-kit-0.3.0-beta.1.zip';
  const files = [
    { path: 'package.json', content: { name, version, private: true, scripts: { prepublishOnly: 'exit 1' } } },
    { path: 'src/secret.txt', content: 'custom-password archive payload 秘密内容' }
  ];
  const submitted = await submit(files, baseConfig(name, version, {
    token: 'dry-run-token-value',
    dryRun: true,
    access: 'restricted',
    zip: { enabled: true, encryption: 'custom', password }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.dryRun, true);
  assert.equal(job.result.published, false);
  assert.equal(job.result.zip.encrypted, true);
  assert.equal(job.artifact.filename, zipFilename);
  assert.equal(job.artifact.password, password);
  assert.equal(job.artifact.passwordMode, 'custom');
  assert.equal(mock.state.puts, 0);
  assert.equal(mock.state.publishes.length, 0);

  const { buffer } = await downloadArtifact(job.id);
  const entries = await readZip(buffer, password);
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ['package.json', 'src/secret.txt']);
  assert.equal(entries.every((entry) => entry.encrypted), true);
  assert.equal(entries.find((entry) => entry.name === 'src/secret.txt').data.toString('utf8'), 'custom-password archive payload 秘密内容');
  await assert.rejects(() => readZip(buffer, 'My 自定义 P@ss-2026'));

  const logsText = job.logs.map((line) => line.text).join('\n');
  assertSecretsAbsent(logsText, [password, 'dry-run-token-value'], 'dry-run logs');
  const item = (await historyItems()).find((entry) => entry.id === job.id);
  assert.equal(item.result.dryRun, true);
  assertSecretsAbsent(item, [password, 'dry-run-token-value'], 'dry-run history item');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [password, 'dry-run-token-value'], 'history.json');
  await assertTempDirsClean();

  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('unencrypted ZIP dry-run: archive is readable without a password', { timeout: 120_000 }, async () => {
  mock.reset();
  const name = 'zip-plain-kit';
  const version = '1.0.0';
  const zipFilename = 'zip-plain-kit-1.0.0.zip';
  const files = [
    { path: 'package.json', content: { name, version, description: 'Plain archive' } },
    { path: 'data/hello.txt', content: 'hello unencrypted archive' }
  ];
  const submitted = await submit(files, baseConfig(name, version, {
    token: 'plain-token-value',
    dryRun: true,
    zip: { enabled: true, encryption: 'none', password: '' }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.zip.encrypted, false);
  assert.equal(job.artifact.encrypted, false);
  assert.equal(job.artifact.password, null);
  assert.equal(job.artifact.filename, zipFilename);
  assert.equal(mock.state.puts, 0);
  const { buffer } = await downloadArtifact(job.id);
  const entries = await readZip(buffer);
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ['data/hello.txt', 'package.json']);
  assert.equal(entries.every((entry) => entry.encrypted === false), true);
  assert.equal(entries.find((entry) => entry.name === 'data/hello.txt').data.toString('utf8'), 'hello unencrypted archive');
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('direct publish without ZIP: keeps project files, removes private, uses server NPM_TOKEN', { timeout: 120_000 }, async () => {
  mock.reset();
  const name = 'direct-kit-demo';
  const version = '0.8.0';
  const files = [
    {
      path: 'package.json',
      content: {
        name: 'old-name',
        version: '0.0.1',
        description: 'Old description',
        license: 'ISC',
        private: true,
        main: 'lib/工具.js',
        scripts: { postinstall: 'node should-not-run.js', test: 'node test.js' },
        files: ['lib']
      }
    },
    { path: 'lib/工具.js', content: 'export const answer = 42;\n' },
    { path: 'README.md', content: '# Direct Kit\n\nPublished directly from the web tool.\n' }
  ];
  const submitted = await submit(files, baseConfig(name, version, {
    token: '',
    tag: 'next',
    description: 'Direct package description',
    license: 'Apache-2.0',
    zip: { enabled: false, encryption: 'none', password: '' }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.dryRun, false);
  assert.equal(job.result.published, true);
  assert.equal(job.result.zip, null);
  assert.equal(job.artifact, null);
  assert.equal(mock.state.puts, 1);
  const published = mock.state.publishes[0];
  assert.equal(published.name, name);
  assert.equal(published.version, version);
  assert.equal(published.authorization, `Bearer ${ENV_TOKEN}`);
  assert.equal(published.metadata['dist-tags'].next, version);
  const tarEntries = readTarGz(published.tarball);
  assert.deepEqual([...tarEntries.keys()].sort(), ['package/README.md', 'package/lib/工具.js', 'package/package.json']);
  const publishedManifest = JSON.parse(tarEntries.get('package/package.json').toString('utf8'));
  assert.equal(publishedManifest.name, name);
  assert.equal(publishedManifest.version, version);
  assert.equal(publishedManifest.description, 'Direct package description');
  assert.equal(publishedManifest.license, 'Apache-2.0');
  assert.equal(publishedManifest.private, undefined);
  assert.deepEqual(publishedManifest.scripts, { postinstall: 'node should-not-run.js', test: 'node test.js' });
  assert.equal(publishedManifest.publishConfig.registry, mock.baseUrl);
  assert.equal(publishedManifest.publishConfig.access, undefined);
  assert.equal(tarEntries.get('package/lib/工具.js').toString('utf8'), 'export const answer = 42;\n');
  assert.match(tarEntries.get('package/README.md').toString('utf8'), /Published directly/);

  const logsText = job.logs.map((line) => line.text).join('\n');
  assertSecretsAbsent(logsText, [ENV_TOKEN], 'direct publish logs');
  assert.equal((await fetch(`${baseUrl}api/jobs/${job.id}/download`)).status, 404);
  const item = (await historyItems()).find((entry) => entry.id === job.id);
  assert.equal(item.artifact, null);
  assertSecretsAbsent(item, [ENV_TOKEN], 'direct publish history item');
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('folder uploads over 500 files are accepted and packed without a file-count limit', { timeout: 120_000 }, async () => {
  mock.reset();
  const name = 'unlimited-files-demo';
  const version = '1.0.0';
  const files = [
    { path: 'package.json', content: { name, version, private: true, description: 'More than 500 files' } },
    ...Array.from({ length: 650 }, (_, index) => ({
      path: `src/group-${String(index % 13).padStart(2, '0')}/file-${String(index).padStart(3, '0')}.txt`,
      content: `folder upload fixture #${index}\n`
    }))
  ];

  const configResponse = await fetch(`${baseUrl}api/config`);
  assert.equal(configResponse.status, 200);
  const configPayload = await configResponse.json();
  assert.equal(Object.hasOwn(configPayload.limits, 'maxFiles'), false, 'file count limit should not be advertised');

  const submitted = await submit(files, baseConfig(name, version, {
    token: 'dry-run-token',
    dryRun: true,
    zip: { enabled: false, encryption: 'none', password: '' }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.fileCount, files.length);
  assert.equal(job.result.dryRun, true);
  assert.equal(job.result.published, false);
  assert.ok(job.result.packEntries >= files.length, `expected ${files.length} packed entries, got ${job.result.packEntries}`);
  assert.match(job.logs.map((line) => line.text).join('\n'), new RegExp(`任务已创建：${files.length} 个文件`));
  assert.equal(mock.state.puts, 0);
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('registry authentication failure: job fails with a friendly message and never leaks the token', { timeout: 120_000 }, async () => {
  mock.reset();
  const token = 'bad-token-super-secret-77';
  const name = '@demo/forbidden-kit';
  const version = '1.0.0';
  mock.failOnPut((req) => String(req.headers.authorization || '').includes(token), { status: 401, message: 'Unauthorized' });
  const files = [
    { path: 'package.json', content: { name, version, private: true } },
    { path: 'index.js', content: 'export default 1;\n' }
  ];
  const submitted = await submit(files, baseConfig(name, version, {
    token,
    access: 'restricted',
    zip: { enabled: false, encryption: 'none', password: '' }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'failed');
  assert.ok(job.error, 'failed job should include an error');
  assert.match(job.error, /认证失败|401|E401|Unauthorized/i);
  assert.equal(mock.state.puts, 1);
  assert.equal(mock.state.publishes.length, 0);
  assertSecretsAbsent(job, [token], 'failed job snapshot');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [token], 'history.json after failure');
  const item = (await historyItems()).find((entry) => entry.id === job.id);
  assert.equal(item.status, 'failed');
  assert.ok(item.error);
  assert.equal(item.artifact, null);
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('registry 404 on a new-package PUT is reported as E404 instead of a misleading 403', { timeout: 120_000 }, async () => {
  mock.reset();
  const token = 'not-found-secret-token-88';
  const name = '@demo/not-found-kit';
  const version = '1.0.0';
  mock.failOnPut(() => true, {
    status: 404,
    message: `Not Found - PUT ${mock.registryUrl}@demo%2fnot-found-kit - Not found\nThe requested resource '${name}@${version}' could not be found or you do not have permission to access it.`
  });
  const files = [
    { path: 'package.json', content: { name, version, private: true } },
    { path: 'index.js', content: 'export default 404;\n' }
  ];
  const submitted = await submit(files, baseConfig(name, version, {
    token,
    access: 'restricted',
    zip: { enabled: false, encryption: 'none', password: '' }
  }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'failed');
  assert.ok(job.error, 'failed job should include an error');
  assert.match(job.error, /E404/);
  assert.match(job.error, /404/);
  assert.doesNotMatch(job.error, /没有发布权限（403）|版本冲突（409）/);
  assert.equal(mock.state.puts, 1);
  assert.equal(mock.state.publishes.length, 0);
  assertSecretsAbsent(job, [token], 'E404 failed job snapshot');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [token], 'history.json after E404');
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('2FA browser challenge: OTP URL streams to the live job, approval resumes publish, and transient secrets never persist', { timeout: 120_000 }, async () => {
  mock.reset();
  const token = 'npm_web_2fa_secret_token_a81c';
  const webToken = 'web-otp-token-7291';
  mock.requireWebOtp({ webToken });
  const name = '@demo/web-2fa-kit';
  const version = '2.4.0';
  const files = [
    { path: 'package.json', content: { name, version, private: true } },
    { path: 'index.js', content: 'export const verified = true;\n' }
  ];
  const submitted = await submit(files, baseConfig(name, version, { token }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const jobId = submitted.body.jobId;
  const events = collectJobEvents(jobId);

  const pending = await waitForJobState(jobId, (job) => Boolean(job.auth && job.auth.state === 'pending'));
  assert.equal(pending.status, 'running', `expected a pending browser challenge, got: ${pending.error || pending.status}`);
  assert.equal(pending.auth.state, 'pending');
  assert.equal(pending.auth.url, `${mock.baseUrl}__auth/login`);
  assert.ok(pending.auth.openedAt, 'challenge should record when it appeared');
  assertSecretsAbsent(pending, [token, webToken], 'pending job snapshot');
  assert.match(pending.logs.map((line) => line.text).join('\n'), /双重验证/);

  await waitForCondition(() => events.state.text.includes('"auth":{"state":"pending"'), 6000, 'SSE pending challenge');
  assert.equal(events.state.status, 200);
  assert.match(events.state.contentType, /text\/event-stream/);

  // Opening the returned login URL is the user's approval action in this mock flow.
  assert.equal(mock.state.otp.approved, false);
  const login = await fetch(pending.auth.url);
  assert.equal(login.status, 200);
  assert.match(await login.text(), /Verified/);

  const job = await waitForJob(jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  await Promise.race([
    events.promise,
    sleep(5000).then(() => { throw new Error('SSE stream did not close after terminal status'); })
  ]);
  assert.match(events.state.text, /"status":"success"/);
  assert.match(events.state.text, /"auth":null/);
  assert.equal(job.auth, null, 'terminal snapshots must drop the challenge');
  assert.equal(job.result.published, true);
  assert.equal(job.result.zip, null);
  assert.equal(mock.state.publishes.length, 1);
  assert.equal(mock.state.publishes[0].authorization, `Bearer ${token}`);
  assert.equal(mock.state.publishes[0].otp, webToken, 'npm must retry the PUT with the one-time token issued by the browser flow');
  assert.equal(mock.state.otp.loginHits, 1);
  assert.ok(mock.state.otp.doneHits >= 1);
  assert.equal(mock.state.otp.attempts.length, 2);
  assert.equal(mock.state.otp.attempts[0].otp, '');
  assert.equal(mock.state.otp.attempts[1].otp, webToken);

  const logsText = job.logs.map((line) => line.text).join('\n');
  for (const secret of [token, webToken, pending.auth.url]) {
    assertSecretsAbsent(logsText, [secret], 'browser-2FA logs');
    assertSecretsAbsent(job.result, [secret], 'browser-2FA result');
    assertSecretsAbsent(job, [secret], 'terminal job snapshot');
  }
  const item = (await historyItems()).find((entry) => entry.id === job.id);
  assert.ok(item);
  assert.equal(item.auth, undefined);
  assert.equal(item.status, 'success');
  assertSecretsAbsent(item, [token, webToken, pending.auth.url], 'browser-2FA history item');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [token, webToken, pending.auth.url], 'history.json after browser-2FA publish');
  await assertTempDirsClean();
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('2FA authenticator code: formatted manual OTP is accepted, never logged or persisted, and invalid/stale codes fail clearly', { timeout: 120_000 }, async () => {
  mock.reset();
  const token = 'npm_manual_otp_secret_token_b42d';
  const code = '654321';
  const name = '@demo/manual-2fa-kit';
  const version = '1.5.0';
  const files = [
    { path: 'package.json', content: { name, version, private: true } },
    { path: 'index.js', content: 'export const manual = true;\n' }
  ];

  // Success with an authenticator code pasted with the common "123 456" spacing.
  mock.requireManualOtp(code);
  let submitted = await submit(files, baseConfig(name, version, { token, otp: '654 321' }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  let job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.auth, null);
  assert.equal(mock.state.publishes.length, 1);
  assert.equal(mock.state.publishes[0].otp, code, 'npm should receive the compact --otp value');
  assert.equal(mock.state.publishes[0].authorization, `Bearer ${token}`, 'OTP is sent separately from the long-lived bearer token');
  assert.equal(mock.state.otp.attempts.length, 1);
  const successText = JSON.stringify(job) + job.logs.map((line) => line.text).join('\n');
  assert.equal(successText.includes('654 321'), false);
  assert.equal(successText.includes('--otp'), false, 'OTP command-line arguments must be masked in logs');
  // The code digits can legitimately occur inside timestamps/random IDs, so check
  // structured outputs that must never echo the submitted code or OTP flag.
  assertSecretsAbsent(job.logs.map((line) => line.text).join('\n'), [token, code, '--otp'], 'manual-2FA logs');
  assertSecretsAbsent(job.result, [token, code], 'manual-2FA result');
  const diskAfterSuccess = fs.readFileSync(appConfig.historyFile, 'utf8');
  assertSecretsAbsent(diskAfterSuccess, [token, code, '--otp'], 'history.json after manual OTP success');
  let deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);

  // A wrong code yields a clear, actionable error and does not publish.
  mock.reset();
  const wrongCode = '918273';
  mock.requireManualOtp(code);
  submitted = await submit(files, baseConfig(name, version, { token, otp: wrongCode }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /验证码无效或已过期/);
  assert.equal(job.auth, null);
  assert.equal(mock.state.publishes.length, 0);
  assert.equal(mock.state.puts, 1);
  assert.equal(mock.state.otp.attempts.length, 1);
  assert.equal(mock.state.otp.attempts[0].otp, wrongCode);
  assertSecretsAbsent(job, [token, wrongCode], 'failed manual-OTP job');
  assertSecretsAbsent(job.logs.map((line) => line.text).join('\n'), [token, wrongCode], 'failed manual-OTP logs');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [token, wrongCode], 'history.json after failed manual OTP');
  deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);

  // A classic OTP-only registry without a browser endpoint asks the user for a code.
  mock.reset();
  mock.requireManualOtp(code);
  submitted = await submit(files, baseConfig(name, version, { token, otp: '' }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /浏览器验证入口/);
  assert.match(job.error, /验证器动态码/);
  assert.equal(job.auth, null, 'no browser prompt should be emitted when the registry did not offer one');
  assert.equal(mock.state.publishes.length, 0);
  assert.equal(mock.state.puts, 1);
  assert.equal(mock.state.otp.attempts.length, 1);
  assert.equal(mock.state.otp.attempts[0].otp, '');
  assertSecretsAbsent(job, [token, code], 'missing-OTP failed job');
  assertSecretsAbsent(fs.readFileSync(appConfig.historyFile, 'utf8'), [token, code], 'history.json after missing OTP');
  await assertTempDirsClean();
  deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('2FA is bypassed for Dry Run and malformed OTP input is rejected before creating a job', async () => {
  mock.reset();
  mock.requireWebOtp({ webToken: 'dry-run-otp-never-used' });
  const token = 'npm_dry_run_2fa_secret_token_c17e';
  const name = '@demo/dry-run-2fa-kit';
  const version = '1.0.0';
  const files = [
    { path: 'package.json', content: { name, version, private: true } },
    { path: 'index.js', content: 'export const dry = true;\n' }
  ];
  const submitted = await submit(files, baseConfig(name, version, { token, dryRun: true, otp: 'not-used-in-dry-run' }));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  const job = await waitForJob(submitted.body.jobId);
  assert.equal(job.status, 'success', `job failed: ${job.error}\n${(job.logs || []).map((line) => line.text).join('\n')}`);
  assert.equal(job.result.dryRun, true);
  assert.equal(job.result.published, false);
  assert.equal(job.auth, null);
  assert.equal(mock.state.publishes.length, 0);
  assert.equal(mock.state.otp.attempts.length, 0, 'Dry Run must not trigger or answer a 2FA challenge');
  const deleted = await fetch(`${baseUrl}api/history/${job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);

  const before = (await historyItems()).length;
  for (const bad of ['abc', '12345', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', '12 34 5!']) {
    const rejected = await submit(files, baseConfig(name, version, { token, otp: bad }));
    assert.equal(rejected.status, 400, `OTP should be rejected: ${bad}`);
    assert.equal(rejected.body.code, 'INVALID_OTP');
  }
  assert.equal((await historyItems()).length, before);
  await assertTempDirsClean();
});

test('request validation rejects unsafe paths, protected files and invalid publish options', async () => {
  mock.reset();
  const before = (await historyItems()).length;
  const goodManifest = { path: 'package.json', content: { name: 'validation-fixture', version: '1.0.0' } };

  const noFiles = await submit([], baseConfig('validation-fixture', '1.0.0'));
  assert.equal(noFiles.status, 400);
  assert.equal(noFiles.body.code, 'NO_FILES');

  const traversal = await submit([{ path: '../escape.txt', content: 'x' }], baseConfig('validation-fixture', '1.0.0'));
  assert.equal(traversal.status, 400);
  assert.equal(fs.existsSync(path.join(appConfig.dataDir, 'escape.txt')), false);

  const npmrc = await submit([goodManifest, { path: '.npmrc', content: '//registry.npmjs.org/:_authToken=leak' }], baseConfig('validation-fixture', '1.0.0'));
  assert.equal(npmrc.status, 400);

  const badName = await submit([goodManifest], baseConfig('Invalid Name!!', '1.0.0'));
  assert.equal(badName.status, 400);

  const badVersion = await submit([goodManifest], baseConfig('validation-fixture', 'not-semver'));
  assert.equal(badVersion.status, 400);

  const badRegistry = await submit([goodManifest], baseConfig('validation-fixture', '1.0.0', { registry: 'ftp://example.test/' }));
  assert.equal(badRegistry.status, 400);

  const unscopedRestricted = await submit([goodManifest], baseConfig('validation-fixture', '1.0.0', { access: 'restricted' }));
  assert.equal(unscopedRestricted.status, 400);

  const customNoPassword = await submit([goodManifest], baseConfig('validation-fixture', '1.0.0', {
    zip: { enabled: true, encryption: 'custom', password: '' }
  }));
  assert.equal(customNoPassword.status, 400);

  const malformedJson = await submit([{ path: 'package.json', content: '{not json' }], baseConfig('validation-fixture', '1.0.0'));
  assert.equal(malformedJson.status, 400);

  for (const bad of ['../escape.txt', '..\\escape.txt', 'C:\\Windows\\win.ini', '.npmrc', 'a/.npmrc', 'node_modules/pkg/index.js', './', '']) {
    assert.throws(() => sanitizeRelativePath(bad), `path should be rejected: ${JSON.stringify(bad)}`);
  }
  assert.equal(sanitizeRelativePath('src\\lib\\index.js'), 'src/lib/index.js');
  assert.equal(sanitizeRelativePath('./docs/说明.txt'), 'docs/说明.txt');
  // Leading slashes are normalized into relative paths; they never escape the job directory.
  assert.equal(sanitizeRelativePath('/etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeRelativePath('//server/share/file.txt'), 'server/share/file.txt');

  assert.equal(mock.state.puts, 0);
  assert.equal((await historyItems()).length, before);
  await sleep(100);
  await assertTempDirsClean();
});
