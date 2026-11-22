// Fixture-server security and compatibility regressions (no browser needed).
// The server is deliberately fixed to the shared test port; refuse to attach
// to an existing listener and stop only the child spawned by this runner.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8080;
const HOST = `127.0.0.1:${PORT}`;
const sentinelName = `serve-check-${process.pid}-${Date.now()}.txt`;
const sentinelPath = join(ROOT, sentinelName);
const sentinel = `ROOT SENTINEL ${process.pid} — NEVER SERVE THIS FILE`;
let checks = 0;

function passed(name) {
  checks++;
  console.log(`ok   ${name}`);
}

function assertFixturePortFree() {
  return new Promise((resolveCheck, reject) => {
    const socket = connect({ host: '127.0.0.1', port: PORT });
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else resolveCheck();
    };
    socket.once('connect', () => finish(new Error(
      `fixture port ${PORT} is occupied; refusing to attach to another server`,
    )));
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') finish();
      else finish(new Error(`cannot verify fixture port ${PORT}: ${error.code ?? error.message}`));
    });
    socket.setTimeout(2000, () => finish(new Error(`timed out checking fixture port ${PORT}`)));
  });
}

function get(pathname, host = HOST) {
  return new Promise((resolveGet, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: PORT,
      path: pathname,
      method: 'GET',
      setHost: false,
      headers: { Host: host, Connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolveGet({
          status: res.statusCode,
          contentType: res.headers['content-type'],
          body,
          text: body.toString('utf8'),
        });
      });
    });
    req.once('error', reject);
    req.end();
  });
}

function rawGet(target, hostLines = [`Host: ${HOST}`]) {
  const wire = `GET ${target} HTTP/1.1\r\n${hostLines.join('\r\n')}\r\nConnection: close\r\n\r\n`;
  return new Promise((resolveGet, reject) => {
    const socket = connect({ host: '127.0.0.1', port: PORT });
    let text = '';
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else {
        const match = /^HTTP\/1\.1 (\d{3})\b/.exec(text);
        if (!match) reject(new Error(`invalid HTTP response to ${target}`));
        else resolveGet({ status: Number(match[1]), text });
      }
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { text += chunk; });
    socket.once('end', () => finish());
    socket.once('error', (error) => finish(error));
    socket.setTimeout(5000, () => finish(new Error(`timed out requesting ${target}`)));
    socket.write(wire);
  });
}

async function denied(name, pending, statuses = [403]) {
  const response = await pending;
  assert(
    statuses.includes(response.status),
    `${name}: expected ${statuses.join('/')} response, got ${response.status}`,
  );
  assert(!response.text.includes(sentinel), `${name}: sentinel contents leaked`);
  assert(!response.text.includes(ROOT), `${name}: local path leaked`);
  if (response.body && statuses.length === 1) {
    const expected = { 400: 'bad request', 403: 'forbidden', 404: 'not found' }[response.status];
    if (expected) assert.equal(response.text, expected, `${name}: response must stay generic`);
  }
  passed(`${name} -> ${response.status}`);
}

async function main() {
  await assertFixturePortFree();
  await writeFile(sentinelPath, sentinel, { flag: 'wx' });

  const server = spawn(process.execPath, [join(ROOT, 'serve.mjs')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.setEncoding('utf8');
  server.stderr.setEncoding('utf8');
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });

  let rejectStartup;
  const startupFailure = new Promise((_, reject) => { rejectStartup = reject; });
  const exited = new Promise((resolveExit) => {
    server.once('exit', (code, signal) => {
      rejectStartup(new Error(
        `fixture server exited before readiness (code=${code}, signal=${signal}); ` +
        `${output.includes('EADDRINUSE') ? `fixture port ${PORT} is occupied` : `output: ${output}`}`,
      ));
      resolveExit({ code, signal });
    });
    server.once('error', rejectStartup);
  });

  const readyLine = `serving ${ROOT} at http://localhost:${PORT}/test/media-page.html (loopback only)`;
  let timer;
  let onReady;
  const readiness = new Promise((resolveReady, reject) => {
    onReady = () => {
      if (output.includes(readyLine)) resolveReady();
    };
    server.stdout.on('data', onReady);
    onReady();
    timer = setTimeout(() => reject(new Error(
      `fixture server did not become ready on port ${PORT}; output: ${output}`,
    )), 8000);
  });

  try {
    await Promise.race([readiness, startupFailure]);
    clearTimeout(timer);
    server.stdout.off('data', onReady);

    for (const host of ['127.0.0.1:8080', 'localhost:8080', 'LOCALHOST:8080', '127.0.0.1', 'LOCALHOST']) {
      const response = await get('/test/media-audio.html', host);
      assert.equal(response.status, 200, `valid Host ${host}`);
      assert.equal(response.contentType, 'text/html; charset=utf-8');
      assert.deepEqual(response.body, await readFile(join(ROOT, 'test', 'media-audio.html')));
      passed(`valid Host: ${host}`);
    }

    // Every repository fixture/runtime request discovered in README.md, test/
    // and the harness/e2e/verify-capture/screenshot rigs. Blob/data and remote
    // media URLs do not pass through this server. Packaged-archive root
    // fallbacks are not used by the repository fixture layout.
    const imports = [
      ['/test/media-page.html', 'text/html; charset=utf-8'],
      ['/test/media-audio.html', 'text/html; charset=utf-8'],
      ['/test/background-mock.html', 'text/html; charset=utf-8'],
      ['/test/background-restart.html', 'text/html; charset=utf-8'],
      ['/test/popup-mock.html', 'text/html; charset=utf-8'],
      ['/test/speed-suite.html', 'text/html; charset=utf-8'],
      ['/test/volume-sync.html', 'text/html; charset=utf-8'],
      ['/test/player-sync.html', 'text/html; charset=utf-8'],
      ['/test/frame-host.html', 'text/html; charset=utf-8'],
      ['/test/mock-chrome.js', 'text/javascript'],
      ['/test/media/tone.wav', 'audio/wav'],
      ['/extension/manifest.json', 'application/json'],
      ['/extension/popup.css', 'text/css'],
      ['/extension/popup.js', 'text/javascript'],
      ['/extension/background.js', 'text/javascript'],
      ['/extension/offscreen.js', 'text/javascript'],
      ['/extension/lib/page.js', 'text/javascript'],
      ['/extension/lib/adapters.js', 'text/javascript'],
      ['/extension/lib/manager.js', 'text/javascript'],
      ['/extension/lib/settings.js', 'text/javascript'],
      ['/extension/lib/speed.js', 'text/javascript'],
    ];
    for (const [pathname, contentType] of imports) {
      const response = await get(pathname);
      assert.equal(response.status, 200, pathname);
      assert.equal(response.contentType, contentType, pathname);
      assert.deepEqual(response.body, await readFile(join(ROOT, ...pathname.slice(1).split('/'))), pathname);
    }
    passed(`${imports.length} documented fixture/runtime imports retain MIME and bytes`);

    for (const host of [
      'example.test:8080',
      '127.0.0.2:8080',
      'evil-localhost:8080',
      'localhost.evil.test:8080',
      'localhost.:8080',
      'localhost:8081',
      '127.0.0.1:80',
    ]) {
      await denied(`unknown/wrong Host ${host}`, get('/test/media-audio.html', host));
    }
    for (const host of [
      '',
      'localhost:',
      'localhost:abc',
      'localhost:8080:9090',
      'localhost:8080/',
      'localhost:8080?x',
      'localhost:8080#x',
      '[::1]:8080',
      '127.1:8080',
      '2130706433:8080',
      'evil.test@localhost:8080',
      'localhost:8080@evil.test',
      'localhost@127.0.0.1:8080',
      'localhost:8080, example.test:8080',
    ]) {
      await denied(`malformed/userinfo Host ${JSON.stringify(host)}`, get('/test/media-audio.html', host), [400]);
    }

    for (const [name, headers] of [
      ['missing HTTP/1.1 Host', []],
      ['empty HTTP/1.1 Host', ['Host:']],
      ['duplicate valid Host fields', [`Host: ${HOST}`, `Host: ${HOST}`]],
      ['valid and hostile duplicate Host fields', [`Host: ${HOST}`, 'Host: example.test:8080']],
    ]) {
      await denied(name, rawGet('/test/media-audio.html', headers), [400]);
    }

    const forbiddenPaths = [
      '/README.md',
      '/plans/035-fixture-server-host-and-root-restriction.md',
      '/.git/config',
      '/package.json',
      '/serve.mjs',
      '/scripts/check.mjs',
      '/docs/DESIGN.md',
      '/test-sibling/media-page.html',
      '/testing/media-page.html',
      '/extension-evil/popup.js',
      '/extensions/popup.js',
      '/test/../README.md',
      '/test/%2e%2e/README.md',
      '/test/%2e%2e%2fREADME.md',
      '/test/..%2fREADME.md',
      '/test%2f..%2fREADME.md',
      '/test%5c..%5cREADME.md',
      '/%2e%2e%2fpackage.json',
      '/test%2f..%2f..%2fpackage.json',
      '/C:/Windows/win.ini',
      '/C%3A%5CWindows%5Cwin.ini',
      '//C:/Windows/win.ini',
      '/%5C%5Cserver%5Cshare%5Csecret.txt',
      'file:///C:/Windows/win.ini',
    ];
    for (const pathname of forbiddenPaths) {
      await denied(`forbidden path ${pathname}`, rawGet(pathname));
    }
    await denied(
      'portable encoded backslash traversal',
      rawGet('/test/%2e%2e%5cREADME.md'),
      [403, 404],
    );

    await denied('untracked root sentinel', get(`/${sentinelName}`));
    await denied('unknown Host cannot reach an allowed file', get('/extension/popup.js', 'example.test:8080'));
    console.log(`\nall ${checks} fixture-server checks passed`);
  } finally {
    clearTimeout(timer);
    server.stdout.off('data', onReady);
    if (server.pid !== undefined && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL');
      await exited;
    }
    await rm(sentinelPath, { force: true });
  }
}

await main();
