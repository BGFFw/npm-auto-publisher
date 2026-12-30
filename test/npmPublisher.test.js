import test from 'node:test';
import assert from 'node:assert/strict';
import { NpmCommandError, extractPackInfo, friendlyNpmError, parseNpmJson } from '../src/lib/npmPublisher.js';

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

test('friendlyNpmError points authenticator-code users to the renamed TOTP option', () => {
  const error = new NpmCommandError('npm publish failed', {
    stderr: 'npm error code EOTP\nnpm error This operation requires a one-time password.',
    code: 1
  });
  const message = friendlyNpmError(error);
  assert.match(message, /验证器动态码/);
  assert.match(message, /浏览器验证入口/);
});
