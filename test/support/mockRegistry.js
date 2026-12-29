import express from 'express';
import { pathToFileURL } from 'node:url';

/**
 * Minimal npm-compatible registry used by the automated tests and local demos.
 * It accepts publish PUT requests in memory and never talks to the public npm.
 */
export async function startMockRegistry({ port = 0, host = '127.0.0.1' } = {}) {
  const app = express();
  app.disable('x-powered-by');
  let baseUrl = '';
  const state = {
    requests: [],
    publishes: [],
    puts: 0,
    gets: 0,
    failRules: [],
    otp: null
  };

  app.get('/__state', (req, res) => {
    res.json({
      puts: state.puts,
      gets: state.gets,
      requests: state.requests,
      publishes: state.publishes.map((item) => ({
        name: item.name,
        version: item.version,
        metadata: item.metadata,
        tarballBase64: item.tarball.toString('base64'),
        authorization: item.authorization,
        url: item.url
      }))
    });
  });

  app.post('/__reset', (req, res) => {
    state.requests.length = 0;
    state.publishes.length = 0;
    state.puts = 0;
    state.gets = 0;
    state.failRules.length = 0;
    state.otp = null;
    res.json({ ok: true });
  });

  app.use(express.raw({ type: () => true, limit: '200mb' }));

  app.all('*splat', (req, res) => {
    const authorization = req.headers.authorization || '';
    const otpHeader = req.headers['npm-otp'] || '';

    if (req.method === 'GET' && req.path === '/__auth/login' && state.otp?.mode === 'web') {
      state.otp.loginHits += 1;
      state.otp.approved = true;
      res.status(200).type('html').send('<!doctype html><title>Mock npm verification</title><p>Verified. You can return to the publisher.</p>');
      return;
    }
    if (req.method === 'GET' && req.path === '/__auth/done' && state.otp?.mode === 'web') {
      state.otp.doneHits += 1;
      if (state.otp.approved) {
        res.status(200).json({ token: state.otp.webToken });
      } else {
        res.setHeader('Retry-After', '0.1');
        res.status(202).json({ error: 'Authorization is still pending' });
      }
      return;
    }

    if (req.method === 'GET') {
      state.gets += 1;
      state.requests.push({ method: 'GET', url: req.originalUrl, authorization });
      const rule = state.failRules.find((item) => item.method === 'GET' && item.match(req));
      if (rule) {
        res.status(rule.status).json({ error: rule.message || 'Registry failure' });
        return;
      }
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (req.method !== 'PUT') {
      state.requests.push({ method: req.method, url: req.originalUrl });
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    state.puts += 1;
    state.requests.push({ method: 'PUT', url: req.originalUrl, authorization, bytes: req.body?.length || 0 });

    if (state.otp) {
      state.otp.attempts.push({ authorization, otp: otpHeader });
      const expected = state.otp.mode === 'web' ? state.otp.webToken : state.otp.code;
      if (otpHeader !== expected) {
        res.setHeader('WWW-Authenticate', 'OTP');
        if (state.otp.mode === 'web' && !otpHeader) {
          res.status(401).json({
            error: 'This operation requires a one-time password.',
            authUrl: `${baseUrl}__auth/login`,
            doneUrl: `${baseUrl}__auth/done`
          });
        } else {
          res.status(401).json({ error: otpHeader ? 'one-time pass invalid' : 'This operation requires a one-time password.' });
        }
        return;
      }
    }

    const rule = state.failRules.find((item) => item.method === 'PUT' && item.match(req));
    if (rule) {
      res.status(rule.status).json({ error: rule.message || 'Registry failure' });
      return;
    }

    let metadata;
    try {
      metadata = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '{}'));
    } catch {
      res.status(400).json({ error: 'Invalid JSON publish document' });
      return;
    }
    const name = metadata.name || metadata._id;
    if (!name || !metadata['dist-tags'] || !metadata.versions) {
      res.status(400).json({ error: 'Invalid package document' });
      return;
    }
    const versions = Object.keys(metadata.versions);
    const version = versions[versions.length - 1];
    const versionDoc = metadata.versions[version];
    const attachment = metadata._attachments && Object.values(metadata._attachments)[0];
    if (!version || !versionDoc || !attachment || typeof attachment.data !== 'string') {
      res.status(400).json({ error: 'Missing tarball attachment' });
      return;
    }
    const tarball = Buffer.from(attachment.data, 'base64');
    state.publishes.push({
      name,
      version,
      metadata,
      versionDoc,
      tarball,
      authorization,
      otp: otpHeader,
      url: req.originalUrl
    });
    res.status(201).json({ ok: true, id: name, rev: `mock-${state.publishes.length}` });
  });

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(port, host);
    instance.once('listening', () => resolve(instance));
    instance.once('error', reject);
  });
  const address = server.address();
  baseUrl = `http://${host}:${address.port}/`;

  return {
    app,
    server,
    state,
    baseUrl,
    port: address.port,
    reset() {
      state.requests.length = 0;
      state.publishes.length = 0;
      state.puts = 0;
      state.gets = 0;
      state.failRules.length = 0;
      state.otp = null;
    },
    requireWebOtp({ webToken = 'web-otp-token-7291' } = {}) {
      state.otp = {
        mode: 'web',
        webToken,
        approved: false,
        loginHits: 0,
        doneHits: 0,
        attempts: []
      };
    },
    requireManualOtp(code = '654321') {
      state.otp = {
        mode: 'manual',
        code,
        attempts: []
      };
    },
    failOnPut(predicate, { status = 401, message = 'Unauthorized' } = {}) {
      state.failRules.push({ method: 'PUT', status, message, match: predicate });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.MOCK_REGISTRY_PORT || 4874);
  const registry = await startMockRegistry({ port });
  console.log(`[mock-registry] listening at ${registry.baseUrl}`);
}
