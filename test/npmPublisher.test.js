import test from 'node:test';
import assert from 'node:assert/strict';
import { NpmCommandError, extractPackInfo, friendlyNpmError, parseNpmJson, waitForPublishedVersion } from '../src/lib/npmPublisher.js';

function npmFailure(stderr) {
  return new NpmCommandError('npm publish failed', { stderr, code: 1 });
}

test('friendlyNpmError keeps npm E404 as 404 even when npm mentions permission in its explanation', () => {
  const error = npmFailure([
    'npm error code E404',
    "npm error 404 Not Found - PUT https://registry.npmjs.org/demo-kit - Not found",
    "npm error 404  The requested resource 'demo-kit@1.0.0' could not be found or you do not have permission to access it."
  ].join('\n'));
  const message = friendlyNpmError(error);
  assert.match(message, /404/);
  assert.match(message, /E404/);
  assert.match(message, /Read and write/);
  assert.doesNotMatch(message, /403|409|没有发布权限|版本冲突/);
});

test('friendlyNpmError keeps npm E409 as a version conflict even when npm mentions cannot publish over', () => {
  const error = npmFailure([
    'npm error code E409',
    "npm error 409 Conflict - PUT https://registry.npmjs.org/demo-kit - cannot publish over previously published version"
  ].join('\n'));
  const message = friendlyNpmError(error);
  assert.match(message, /版本冲突（409）/);
  assert.doesNotMatch(message, /403|404|没有发布权限/);
});

test('friendlyNpmError still reports real 403 responses as a permission problem', () => {
  const error = npmFailure([
    'npm error code E403',
    'npm error 403 403 Forbidden - PUT https://registry.npmjs.org/demo-kit - You do not have permission to publish this package.'
  ].join('\n'));
  const message = friendlyNpmError(error);
  assert.match(message, /没有发布权限（403）/);
  assert.doesNotMatch(message, /404|E404/);
});

test('extractPackInfo accepts npm <= 11 array output', () => {
  const output = JSON.stringify([{ id: 'demo@1.0.0', filename: 'demo-1.0.0.tgz', files: [{ path: 'package.json' }] }]);
  const info = extractPackInfo(parseNpmJson(output));
  assert.equal(info.id, 'demo@1.0.0');
  assert.equal(info.files.length, 1);
});

test('extractPackInfo accepts npm 12+ object-keyed output', () => {
  const output = JSON.stringify({
    demo: { id: 'demo@1.0.0', filename: 'demo-1.0.0.tgz', files: [{ path: 'package.json' }] }
  });
  const info = extractPackInfo(parseNpmJson(output));
  assert.equal(info.id, 'demo@1.0.0');
  assert.equal(info.filename, 'demo-1.0.0.tgz');
  assert.equal(info.files[0].path, 'package.json');
});

test('extractPackInfo returns null for malformed pack output', () => {
  assert.equal(extractPackInfo(parseNpmJson('not json')), null);
  assert.equal(extractPackInfo(parseNpmJson('{"demo":{"name":"demo"}}')), null);
});

test('waitForPublishedVersion retries until the target version appears in the registry', async () => {
  const calls = [];
  const responses = [
    new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }),
    new Response(JSON.stringify({ versions: { '0.0.0-stage': {} } }), { status: 200 }),
    new Response(JSON.stringify({ versions: { '0.0.0-stage': {}, '1.0.0': { name: 'demo' } }, 'dist-tags': { latest: '1.0.0' } }), { status: 200 })
  ];
  const result = await waitForPublishedVersion({
    registry: 'https://registry.example.com/',
    name: '@scope/demo',
    version: '1.0.0',
    token: 'npm_secret',
    timeoutMs: 1000,
    intervalMs: 1,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return responses.shift();
    }
  });
  assert.equal(result.verified, true);
  assert.equal(result.attempts, 3);
  assert.equal(calls[0].url, 'https://registry.example.com/@scope%2fdemo');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer npm_secret');
  assert.equal(calls.length, 3);
});

test('waitForPublishedVersion reports failure after the timeout when the version never appears', async () => {
  const result = await waitForPublishedVersion({
    registry: 'https://registry.example.com/',
    name: 'demo',
    version: '1.0.0',
    timeoutMs: 40,
    intervalMs: 5,
    fetchImpl: async () => new Response(JSON.stringify({ versions: { '0.0.0-stage': {} } }), { status: 200 })
  });
  assert.equal(result.verified, false);
  assert.equal(result.status, 200);
  assert.ok(result.attempts >= 2);
});

test('waitForPublishedVersion keeps retrying network errors and reports the last one', async () => {
  const result = await waitForPublishedVersion({
    registry: 'https://registry.example.com/',
    name: 'demo',
    version: '1.0.0',
    timeoutMs: 30,
    intervalMs: 5,
    fetchImpl: async () => { throw new Error('fetch failed'); }
  });
  assert.equal(result.verified, false);
  assert.equal(result.status, null);
  assert.match(result.error, /fetch failed/);
});

test('friendlyNpmError points authenticator-code users to the renamed TOTP option', () => {
  const error = new NpmCommandError('npm publish failed', {
    stderr: 'npm error code EOTP\nnpm error This operation requires a one-time password.',
    code: 1
  });
  const message = friendlyNpmError(error);
  assert.match(message, /验证器动态码/);
  assert.match(message, /浏览器验证入口/);
});
