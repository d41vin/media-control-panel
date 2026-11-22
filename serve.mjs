// Minimal static file server for local testing (the extension's content
// scripts only run on http/https pages, so the fixture can't be file://).

import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const port = 8080;
const readableRoots = new Map([
  ['test', path.join(root, 'test')],
  ['extension', path.join(root, 'extension')],
]);
const loopbackHosts = new Set(['127.0.0.1', 'localhost']);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
};

function contained(base, file) {
  const rel = path.relative(base, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function hostStatus(rawHeaders) {
  const values = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'host') values.push(rawHeaders[i + 1]);
  }
  if (values.length !== 1) return 400;

  const value = values[0];
  // Parse exactly one ordinary HTTP authority. URL alone would accept and
  // normalize userinfo, alternate IP spellings, and unexpected authority text.
  if (!value || value.trim() !== value || /[\s\\/@#?%\[\]]/.test(value)) return 400;
  const authority = /^([^:]+)(?::([0-9]+))?$/.exec(value);
  if (!authority) return 400;

  let parsed;
  try {
    parsed = new URL(`http://${value}`);
  } catch {
    return 400;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'http:' || parsed.username || parsed.password ||
    parsed.pathname !== '/' || parsed.search || parsed.hash ||
    hostname !== authority[1].toLowerCase()
  ) return 400;

  if (!loopbackHosts.has(hostname)) return 403;
  if (authority[2] !== undefined && Number(authority[2]) !== port) return 403;
  // URL.port normalizes leading zeros and elides default ports, so compare the
  // explicitly supplied numeric port with the parsed result as well.
  if (authority[2] !== undefined && parsed.port !== String(Number(authority[2]))) return 400;
  return 200;
}

function deny(res, status, message) {
  res.writeHead(status);
  res.end(message);
}

createServer(async (req, res) => {
  const status = hostStatus(req.rawHeaders);
  if (status !== 200) {
    deny(res, status, status === 400 ? 'bad request' : 'forbidden');
    return;
  }

  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    const base = readableRoots.get(pathname.split('/')[1]);
    if (!base) {
      deny(res, 403, 'forbidden');
      return;
    }

    let file = path.join(root, pathname);
    // Check both the selected fixture tree and the repository root. A prefix
    // startsWith would admit sibling paths such as test-private or extension-2.
    if (!contained(base, file) || !contained(root, file)) {
      deny(res, 403, 'forbidden');
      return;
    }
    if (pathname.endsWith('/') || pathname.endsWith(path.sep)) file = path.join(file, 'index.html');

    // Resolve links before reading so a file inside an allowed lexical tree
    // cannot escape its resolved tree (or the resolved repository root).
    const [resolvedRoot, resolvedBase, resolvedFile] = await Promise.all([
      realpath(root),
      realpath(base),
      realpath(file),
    ]);
    if (!contained(resolvedRoot, resolvedBase) || !contained(resolvedBase, resolvedFile)) {
      deny(res, 403, 'forbidden');
      return;
    }

    const body = await readFile(resolvedFile);
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    deny(res, 404, 'not found');
  }
}).listen(port, '127.0.0.1', () =>
  console.log(`serving ${root} at http://localhost:${port}/test/media-page.html (loopback only)`),
);
