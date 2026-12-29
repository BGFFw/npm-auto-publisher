'use strict';

/**
 * Preloaded into the npm CLI by npmPublisher.js when a publish needs an
 * interactive two-factor challenge.
 *
 * npm only runs its EOTP browser flow when stdin/stdout look like a TTY. The
 * publisher owns both pipes, so this bridge pretends they are a TTY, replaces
 * npm's browser opener with a structured event for the web console, and turns
 * npm's terminal OTP prompt into a clear error when the registry has no
 * browser-login endpoint. No login URL is ever written to a log file here.
 */

const fs = require('node:fs');
const path = require('node:path');

const npmDir = process.env.NPM_PUBLISHER_NPM_DIR;
const marker = process.env.NPM_PUBLISHER_AUTH_MARKER;

if (!npmDir || !marker || !/^__NPM_PUBLISHER_AUTH_[a-f0-9]{24}__$/.test(marker)) {
  throw new Error('npm auth bridge was started without valid runtime configuration');
}

delete process.env.NPM_PUBLISHER_NPM_DIR;
delete process.env.NPM_PUBLISHER_AUTH_MARKER;

const openUrlPath = path.join(npmDir, 'lib', 'utils', 'open-url.js');
const readUserInfoPath = path.join(npmDir, 'lib', 'utils', 'read-user-info.js');
if (!fs.existsSync(openUrlPath) || !fs.existsSync(readUserInfoPath)) {
  throw new Error('npm auth bridge could not locate the installed npm CLI internals');
}

function emitAuthEvent(url, title) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return;
  const payload = JSON.stringify({
    type: 'npm-web-auth',
    url: parsed.href,
    title: typeof title === 'string' ? title.slice(0, 120) : ''
  });
  // Keep the event on its own line so npm's normal stdout remains parseable.
  process.stdout.write(`\n${marker}${payload}\n`);
}

// npm's otplease() chooses the browser/authenticator flow based on these.
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, enumerable: true });
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true, enumerable: true });

const openUrl = require(openUrlPath);
openUrl.createOpener = (npm, title) => async (url) => {
  emitAuthEvent(url, title);
};

const read = require(readUserInfoPath);
read.otp = async () => {
  const error = new Error('NPM_PUBLISHER_OTP_REQUIRED: This registry did not offer browser verification. Enter a one-time password in the publisher form and try again.');
  error.code = 'EOTP';
  throw error;
};
