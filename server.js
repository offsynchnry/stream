// Restreams video URLs to the local network. Viewers only ever talk to this
// server; it is the only machine that contacts the original site.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const EXTRA_MEDIA_PORTS = 3;
const UPSTREAM_TIMEOUT_MS = 20_000;
const MAX_PLAYLIST_BYTES = 10 * 1024 * 1024;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MEDIA_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg', '.ts': 'video/mp2t', '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.m4s': 'video/iso.segment',
};

class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- upstream

// Anyone on the network can submit URLs, so don't let them use this server to
// reach services that only listen on this machine.
const blocked = new net.BlockList();
if (!process.env.ALLOW_LOOPBACK) {
  blocked.addSubnet('127.0.0.0', 8);
  blocked.addSubnet('0.0.0.0', 8);
  blocked.addSubnet('169.254.0.0', 16);
  blocked.addAddress('::1', 'ipv6');
  blocked.addAddress('::', 'ipv6');
  blocked.addSubnet('fe80::', 10, 'ipv6');
}
const isBlocked = (ip) => blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
const blockedError = () => new UserError('That address points at this computer, which is not allowed.', 403);

function safeLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.some((a) => isBlocked(a.address))) return callback(blockedError());
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function requestOnce(url, headers, signal) {
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && isBlocked(literal)) throw blockedError();
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    client.get(url, { headers, signal, lookup: safeLookup }, resolve).on('error', reject);
  });
}

// Reads the first chunk of a stream and puts it back.
function peek(stream) {
  return new Promise((resolve, reject) => {
    const done = (fn, value) => {
      stream.off('readable', onReadable).off('end', onEnd).off('error', onError);
      fn(value);
    };
    const onReadable = () => {
      const chunk = stream.read();
      if (chunk === null) return;
      stream.unshift(chunk);
      done(resolve, chunk);
    };
    const onEnd = () => done(resolve, Buffer.alloc(0));
    const onError = (err) => done(reject, err);
    stream.on('readable', onReadable).on('end', onEnd).on('error', onError);
  });
}

// Opens a URL, following redirects. The timeout covers only the time until the
// first bytes arrive: a paused player legitimately stalls the body for minutes.
async function openUpstream(href, referer, extraHeaders = {}) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    let url = new URL(href);
    for (let hop = 0; hop < 10; hop++) {
      const headers = { 'User-Agent': USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity', ...extraHeaders };
      if (referer) {
        headers.Referer = referer;
        headers.Origin = new URL(referer).origin;
      }
      const body = await requestOnce(url, headers, abort.signal);
      if ([301, 302, 303, 307, 308].includes(body.statusCode) && body.headers.location) {
        body.resume();
        url = new URL(body.headers.location, url);
        if (!/^https?:$/.test(url.protocol)) throw new UserError('The link redirects to an unsupported address.', 502);
        continue;
      }
      const head = await peek(body);
      return { body, head, url, status: body.statusCode, type: (body.headers['content-type'] ?? '').toLowerCase() };
    }
    throw new UserError('The link redirects too many times.', 502);
  } catch (err) {
    if (err instanceof UserError) throw err;
    if (abort.signal.aborted) throw new UserError('The video site took too long to answer.', 504);
    throw new UserError(`Could not reach the video site (${err.code ?? err.message}).`, 502);
  } finally {
    clearTimeout(timer);
  }
}

const extensionOf = (url) => path.posix.extname(url.pathname).toLowerCase();

function isPlaylist({ head, type, url, status }) {
  if (status >= 400) return false;
  return /^\s*#EXTM3U/.test(head.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, ''))
    || type.includes('mpegurl') || extensionOf(url) === '.m3u8';
}

// ----------------------------------------------------------------- streams

const streams = new Map();
const secret = randomBytes(32);

const safeName = (url, fallback) => {
  let name = path.posix.basename(url.pathname);
  try { name = decodeURIComponent(name); } catch { /* keep the raw name */ }
  return name.replace(/[^\w.-]+/g, '_').slice(-80) || fallback;
};

export async function addStream({ url: input, referer = '' }) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new UserError('That is not a valid link.'); }
  if (!/^https?:$/.test(url.protocol)) throw new UserError('Only http:// and https:// links are supported.');
  referer = String(referer ?? '').trim();
  if (referer && !/^https?:\/\//.test(referer)) throw new UserError('The referer must be a full http(s) link.');
  if (referer && !URL.canParse(referer)) throw new UserError('The referer is not a valid link.');

  for (const s of streams.values()) if (s.url === url.href && s.referer === referer) return s;

  const probe = await openUpstream(url.href, referer);
  probe.body.on('error', () => {}).destroy();
  if (probe.status >= 400) {
    throw new UserError(`The video site refused the link (HTTP ${probe.status}). It may have expired or need a referer.`, 502);
  }

  const start = probe.head.subarray(0, 1024).toString('latin1');
  let kind;
  if (isPlaylist(probe)) kind = 'hls';
  else if (/<MPD[\s>]/.test(start) || probe.type.includes('dash+xml')) {
    throw new UserError('This is a DASH (.mpd) stream, which is not supported. Look for an .m3u8 or .mp4 link.', 415);
  } else if (probe.type.includes('html') || /^\s*<(!doctype html|html)/i.test(start)) {
    throw new UserError('This link is a web page, not a video. Use the direct .mp4 or .m3u8 link.', 415);
  } else if (/^(video|audio)\/|octet-stream|application\/(mp4|ogg)/.test(probe.type)
    || extensionOf(url) in MEDIA_TYPES || extensionOf(probe.url) in MEDIA_TYPES) kind = 'file';
  else throw new UserError(`This link is not a video (it is "${probe.type || 'unknown'}").`, 415);

  const id = randomBytes(4).toString('hex');
  const name = safeName(url, 'video');
  const stream = { id, url: url.href, referer, kind, name, host: url.host };
  streams.set(id, stream);
  return stream;
}

const mediaPath = (s) => `/s/${s.id}/${s.kind === 'hls' ? 'index.m3u8' : s.name}`;
const describe = (s) => ({
  id: s.id, kind: s.kind, name: s.name, host: s.host, watchPath: `/watch/${s.id}`, mediaPath: mediaPath(s),
});

// Playlist entries become signed local paths, so the server only fetches URLs
// that really came from the stream's own playlists.
const sign = (stream, href) => createHmac('sha256', secret).update(`${stream.id} ${href}`).digest('hex').slice(0, 24);
const resourcePath = (stream, url) =>
  `/s/${stream.id}/r/${sign(stream, url.href)}/${Buffer.from(url.href).toString('base64url')}/${safeName(url, 'segment')}`;

export function rewritePlaylist(text, base, stream) {
  const local = (uri) => {
    if (!URL.canParse(uri, base)) return uri;
    const url = new URL(uri, base);
    return /^https?:$/.test(url.protocol) ? resourcePath(stream, url) : uri;
  };
  return text.split(/\r?\n/).map((line) => {
    const entry = line.trim();
    if (!entry) return line;
    if (!entry.startsWith('#')) return local(entry);
    return line.replace(/URI="([^"]*)"/g, (_, uri) => `URI="${local(uri)}"`);
  }).join('\n');
}

async function readPlaylist({ body }) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_PLAYLIST_BYTES) throw new UserError('The playlist is too large.', 502);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const limit = { maxOutputLength: MAX_PLAYLIST_BYTES };
  switch (body.headers['content-encoding']) {
    case 'gzip': return zlib.gunzipSync(raw, limit).toString('utf8');
    case 'deflate': return zlib.inflateSync(raw, limit).toString('utf8');
    case 'br': return zlib.brotliDecompressSync(raw, limit).toString('utf8');
    default: return raw.toString('utf8');
  }
}

async function relay(req, res, stream, href, query) {
  // Low-latency HLS players add _HLS_* parameters that the origin must see.
  const target = new URL(href);
  for (const [key, value] of query) if (key.startsWith('_HLS_')) target.searchParams.set(key, value);

  const forwarded = {};
  for (const name of ['range', 'if-range']) if (req.headers[name]) forwarded[name] = req.headers[name];

  const upstream = await openUpstream(target.href, stream.referer, forwarded);
  const { body, url, status } = upstream;
  body.on('error', () => {});
  if (res.destroyed) return body.destroy();
  res.on('close', () => body.destroy());

  // Upstream content must never run as a page on this server's origin.
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' };

  if (isPlaylist(upstream)) {
    const text = rewritePlaylist(await readPlaylist(upstream), url, stream);
    res.writeHead(200, {
      ...headers, 'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store',
    });
    return res.end(text);
  }

  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-encoding', 'last-modified', 'etag']) {
    if (body.headers[name]) headers[name] = body.headers[name];
  }
  if (!upstream.type || /octet-stream|text\/plain/.test(upstream.type)) {
    headers['content-type'] = MEDIA_TYPES[extensionOf(url)] ?? 'application/octet-stream';
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || upstream.head.length === 0) return res.end();
  await pipeline(body, res);
}

// ------------------------------------------------------------------ server

const page = (file, type) => ({ file: path.join(ROOT, file), type });
const STATIC = {
  '/': page('public/index.html', 'text/html; charset=utf-8'),
  '/app.js': page('public/app.js', 'text/javascript; charset=utf-8'),
  '/watch.js': page('public/watch.js', 'text/javascript; charset=utf-8'),
  '/overview': page('public/overview.html', 'text/html; charset=utf-8'),
  '/overview.js': page('public/overview.js', 'text/javascript; charset=utf-8'),
  '/player.js': page('public/player.js', 'text/javascript; charset=utf-8'),
  '/layout.js': page('public/layout.js', 'text/javascript; charset=utf-8'),
  '/style.css': page('public/style.css', 'text/css; charset=utf-8'),
  '/hls.js': page('node_modules/hls.js/dist/hls.min.js', 'text/javascript; charset=utf-8'),
};
const WATCH = page('public/watch.html', 'text/html; charset=utf-8');

// Makes the browser itself refuse to contact anything but this server.
function pageCsp(req) {
  const host = /^[\w.-]+/.exec(req.headers.host ?? '')?.[0];
  const media = host ? mediaPorts().map((port) => ` http://${host}:${port}`).join('') : '';
  return `default-src 'self'; media-src 'self' blob:${media}; worker-src 'self' blob:; img-src 'self' data:`;
}

async function sendFile(req, res, { file, type }) {
  const data = await readFile(file);
  res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': pageCsp(req), 'Cache-Control': 'no-cache' });
  res.end(data);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  // Requiring JSON stops other websites from submitting links via plain forms.
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new UserError('Expected JSON.', 415);
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 64 * 1024) throw new UserError('Request too large.', 413);
  }
  let value;
  try { value = JSON.parse(text); } catch { throw new UserError('Invalid JSON.'); }
  if (value === null || typeof value !== 'object') throw new UserError('Invalid JSON.');
  return value;
}

function findStream(id) {
  const stream = streams.get(id);
  if (!stream) throw new UserError('This stream no longer exists.', 404);
  return stream;
}

async function handle(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'http://local');
  const reading = req.method === 'GET' || req.method === 'HEAD';
  const [, root, id, ...rest] = pathname.split('/');

  if (reading && Object.hasOwn(STATIC, pathname)) return sendFile(req, res, STATIC[pathname]);
  if (reading && root === 'watch' && id) return sendFile(req, res, WATCH);

  if (root === 'api' && id === 'streams') {
    if (reading && !rest.length) {
      return sendJson(res, 200, {
        lanOrigin: lanOrigins()[0] ?? null, mediaPorts: mediaPorts(), streams: [...streams.values()].map(describe),
      });
    }
    if (reading) return sendJson(res, 200, describe(findStream(rest[0])));
    if (req.method === 'POST' && !rest.length) return sendJson(res, 201, describe(await addStream(await readJson(req))));
    if (req.method === 'DELETE' && rest[0]) {
      streams.delete(rest[0]);
      return sendJson(res, 200, {});
    }
  }

  if (reading && root === 's' && id) {
    const stream = findStream(id);
    if (rest[0] !== 'r') return relay(req, res, stream, stream.url, searchParams);
    const href = Buffer.from(rest[2] ?? '', 'base64url').toString('utf8');
    if (rest[1] !== sign(stream, href)) throw new UserError('Unknown stream part.', 404);
    return relay(req, res, stream, href, searchParams);
  }
  throw new UserError('Not found.', 404);
}

const createServer = () => http.createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent || res.destroyed) return res.destroy(); // viewer left, or upstream dropped mid-file
    if (!(err instanceof UserError)) console.error(err);
    sendJson(res, err.status ?? 500, { error: err instanceof UserError ? err.message : 'Something went wrong on the server.' });
  });
});

export const server = createServer();

// Browsers open at most 6 connections per address, which a wall of video files
// uses up. The same server on a few more ports (picked by the system) avoids that.
export const extraServers = Array.from({ length: EXTRA_MEDIA_PORTS }, createServer);
const mediaPorts = () => extraServers.filter((s) => s.listening).map((s) => s.address().port);

export async function listen(port, host) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  await Promise.all(extraServers.map((s) => new Promise((resolve) => {
    s.once('error', resolve).listen(0, host, resolve); // optional, so carry on without it
  })));
}

function lanOrigins() {
  const port = server.address()?.port ?? PORT;
  return Object.entries(os.networkInterfaces())
    .flatMap(([name, list]) => list.map((a) => ({ name, ...a })))
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    // Real network cards first, VPN and virtual adapters last.
    .sort((a, b) => /^(utun|tun|tap|bridge|docker|veth|vmnet)/.test(a.name) - /^(utun|tun|tap|bridge|docker|veth|vmnet)/.test(b.name))
    .map((a) => `http://${a.address}:${port}`);
}

async function main() {
  try {
    // IPv4 only: home routers often leave IPv6 devices reachable from the internet.
    await listen(PORT, '0.0.0.0');
  } catch (err) {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use. Try: PORT=${PORT + 1} npm start`
      : err.message);
    process.exit(1);
  }
  const origins = lanOrigins();
  console.log('Restreamer is running. Open this on any device in your network:\n');
  for (const origin of origins) console.log(`  ${origin}`);
  if (!origins.length) console.log(`  http://localhost:${PORT} (no network connection found)`);

  console.log(`\nAll videos on one page: ${origins[0] ?? `http://localhost:${PORT}`}/overview`);

  const [url, referer] = process.argv.slice(2);
  if (url) {
    try {
      const stream = await addStream({ url, referer });
      console.log(`\nWatch:      ${origins[0] ?? `http://localhost:${PORT}`}/watch/${stream.id}`);
      console.log(`VLC / TV:   ${origins[0] ?? `http://localhost:${PORT}`}${mediaPath(stream)}`);
    } catch (err) {
      console.error(`\nCould not add that link: ${err.message}`);
    }
  }
  console.log('\nPress Ctrl+C to stop.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
