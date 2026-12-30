import test from 'node:test';
import assert from 'node:assert/strict';
import { listAccountPackages, unpublishPackage, waitForPackageGone } from '../src/lib/packageAdmin.js';
import { HttpError } from '../src/lib/errors.js';

test('listAccountPackages resolves whoami and returns packages maintained by the token account', async () => {
  const calls = [];
  const result = await listAccountPackages({
    registry: 'https://registry.example.com/',
    token: 'npm_secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/-/whoami')) {
        return new Response(JSON.stringify({ username: 'alice' }), { status: 200 });
      }
      if (url.includes('/-/v1/search')) {
        return new Response(JSON.stringify({
          total: 2,
          objects: [
            { package: { name: '@alice/b', version: '1.0.0', description: 'B', date: '2026-01-01T00:00:00.000Z', publisher: { username: 'alice' }, maintainers: [{ username: 'alice' }] } },
            { package: { name: 'alice-a', version: '2.0.0', description: 'A', date: '2026-01-02T00:00:00.000Z', publisher: { username: 'alice' }, maintainers: [{ username: 'alice' }] } }
          ]
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }
  });
  assert.equal(result.username, 'alice');
  assert.deepEqual(result.items.map((item) => item.name), ['@alice/b', 'alice-a']);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer npm_secret');
  assert.match(calls[1].url, /text=maintainer%3Aalice/);
});

test('unpublishPackage reads _rev and deletes the whole package', async () => {
  const calls = [];
  const result = await unpublishPackage({
    registry: 'https://registry.example.com/',
    token: 'npm_secret',
    name: '@scope/demo',
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method || 'GET', options });
      if (!options.method || options.method === 'GET') {
        return new Response(JSON.stringify({ _rev: '3-abc', versions: { '1.0.0': {} } }), { status: 200 });
      }
      if (options.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('{}', { status: 405 });
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.name, '@scope/demo');
  assert.deepEqual(result.versions, ['1.0.0']);
  assert.equal(calls[0].url, 'https://registry.example.com/@scope%2fdemo?write=true');
  assert.equal(calls[1].url, 'https://registry.example.com/@scope%2fdemo/-rev/3-abc');
  assert.equal(calls[1].method, 'DELETE');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer npm_secret');
});

test('unpublishPackage treats a missing package as already deleted', async () => {
  const result = await unpublishPackage({
    registry: 'https://registry.example.com/',
    token: 'npm_secret',
    name: 'gone-package',
    fetchImpl: async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
  });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyAbsent, true);
});

test('unpublishPackage surfaces auth and OTP failures as friendly errors', async () => {
  await assert.rejects(
    unpublishPackage({
      registry: 'https://registry.example.com/',
      token: 'bad',
      name: 'demo',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    }),
    (error) => error instanceof HttpError && error.code === 'REGISTRY_AUTH_FAILED'
  );
  await assert.rejects(
    unpublishPackage({
      registry: 'https://registry.example.com/',
      token: 'npm_secret',
      name: 'demo',
      fetchImpl: async (url, options) => {
        if (!options.method) return new Response(JSON.stringify({ _rev: '1-a', versions: {} }), { status: 200 });
        return new Response(JSON.stringify({ code: 'EOTP', error: 'This operation requires a one-time password.' }), { status: 401 });
      }
    }),
    (error) => error instanceof HttpError && error.code === 'REGISTRY_OTP_REQUIRED'
  );
});

test('unpublishPackage explains that bypass-2FA granular tokens cannot unpublish', async () => {
  await assert.rejects(
    unpublishPackage({
      registry: 'https://registry.example.com/',
      token: 'npm_secret',
      name: 'demo',
      fetchImpl: async (url, options) => {
        if (!options.method) return new Response(JSON.stringify({ _rev: '1-a', versions: {} }), { status: 200 });
        return new Response(JSON.stringify({
          error: 'Granular access tokens that bypass two-factor authentication may not perform this action. For more info, visit: https://gh.io/npm-gat-bypass2fa-deprecation'
        }), { status: 403 });
      }
    }),
    (error) => error instanceof HttpError && error.code === 'UNPUBLISH_TOKEN_NOT_ALLOWED' && /bypass 2FA/.test(error.message)
  );
});

test('waitForPackageGone polls until the package returns 404', async () => {
  const responses = [200, 200, 404];
  let calls = 0;
  const result = await waitForPackageGone({
    registry: 'https://registry.example.com/',
    name: '@scope/demo',
    token: 'npm_secret',
    timeoutMs: 1000,
    intervalMs: 1,
    fetchImpl: async () => {
      calls += 1;
      return new Response('{}', { status: responses.shift() });
    }
  });
  assert.equal(result.gone, true);
  assert.equal(result.status, 404);
  assert.equal(calls, 3);
});

test('waitForPackageGone reports not gone after timeout when the package still exists', async () => {
  const result = await waitForPackageGone({
    registry: 'https://registry.example.com/',
    name: 'demo',
    timeoutMs: 25,
    intervalMs: 5,
    fetchImpl: async () => new Response('{}', { status: 200 })
  });
  assert.equal(result.gone, false);
  assert.equal(result.status, 200);
});

test('listAccountPackages requires a token', async () => {
  await assert.rejects(
    listAccountPackages({ registry: 'https://registry.example.com/', token: '' }),
    (error) => error instanceof HttpError && error.code === 'TOKEN_REQUIRED'
  );
});
