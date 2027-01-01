import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { server, extraServers, listen } from '../server.js';
import { arrange } from '../public/layout.js';

const FILE = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
const MASTER = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio/en.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8?t=1\n';
const MEDIA = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\n../seg2.ts?x=1\n';
let lastRequest;

const origin = http.createServer((req, res) => {
  lastRequest = req;
  const path = req.url.split('?')[0];
  if (path === '/movie.mp4') {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': FILE.length }).end(FILE);
    const from = Number(range[1]);
    const to = range[2] ? Number(range[2]) : FILE.length - 1;
    return res.writeHead(206, {
      'Content-Type': 'video/mp4', 'Content-Length': to - from + 1, 'Content-Range': `bytes ${from}-${to}/${FILE.length}`,
    }).end(FILE.subarray(from, to + 1));
  }
  if (path === '/live') return res.writeHead(302, { Location: '/cdn/master.m3u8' }).end();
  if (path === '/cdn/master.m3u8') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(MASTER);
  if (path === '/cdn/low/index.m3u8') return res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(MEDIA));
  if (path === '/cdn/low/seg1.ts' || path === '/cdn/seg2.ts') return res.writeHead(200).end(FILE);
  if (path === '/page') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><p>hi');
  if (path === '/guarded.mp4' && req.headers.referer === 'https://site.example/') {
    return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(FILE);
  }
  res.writeHead(403).end('no');
});

let base, up;
before(async () => {
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  await listen(0, '127.0.0.1');
  up = `http://127.0.0.1:${origin.address().port}`;
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { for (const s of [origin, server, ...extraServers]) { s.close(); s.closeAllConnections(); } });

const add = async (url, referer) => {
  const res = await fetch(`${base}/api/streams`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, referer }),
  });
  return { status: res.status, ...(await res.json()) };
};
const uris = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));

test('relays a file, including seeking', async () => {
  const s = await add(`${up}/movie.mp4`);
  assert.equal(s.kind, 'file');
  const full = await fetch(base + s.mediaPath);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), FILE);
  const part = await fetch(base + s.mediaPath, { headers: { Range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/5000');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), FILE.subarray(100, 200));
  const head = await fetch(base + s.mediaPath, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '5000');
});

test('relays HLS without ever exposing the origin', async () => {
  const s = await add(`${up}/live`);
  assert.equal(s.kind, 'hls');
  const master = await (await fetch(base + s.mediaPath)).text();
  assert.ok(!master.includes(up));
  assert.match(master, /URI="\/s\/[^"]+en\.m3u8"/);

  const media = await (await fetch(`${base}${uris(master)[0]}?_HLS_msn=7`)).text();
  assert.equal(lastRequest.url, '/cdn/low/index.m3u8?t=1&_HLS_msn=7');
  assert.match(media, /URI="\/s\/[^"]+key\.bin"/);
  assert.equal(uris(media).length, 2);
  for (const uri of uris(media)) {
    const seg = await fetch(base + uri);
    assert.equal(seg.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(Buffer.from(await seg.arrayBuffer()), FILE);
  }
});

test('refuses URLs that were not in a playlist', async () => {
  const s = await add(`${up}/live`);
  const forged = Buffer.from(`${up}/movie.mp4`).toString('base64url');
  assert.equal((await fetch(`${base}/s/${s.id}/r/${'0'.repeat(24)}/${forged}/x.ts`)).status, 404);
});

test('sends the referer when given', async () => {
  assert.equal((await add(`${up}/guarded.mp4`)).status, 502);
  assert.equal((await add(`${up}/guarded.mp4`, 'https://site.example/')).status, 201);
});

test('explains links that cannot work', async () => {
  assert.match((await add(`${up}/page`)).error, /web page/);
  assert.match((await add('nonsense')).error, /not a valid link/);
  assert.match((await add('file:///etc/passwd')).error, /http/);
});

test('removing a stream stops it', async () => {
  const s = await add(`${up}/movie.mp4`);
  await fetch(`${base}/api/streams/${s.id}`, { method: 'DELETE' });
  assert.equal((await fetch(base + s.mediaPath)).status, 404);
});

test('serves the overview, and its videos on extra ports', async () => {
  const s = await add(`${up}/movie.mp4`);
  const { streams, mediaPorts } = await (await fetch(`${base}/api/streams`)).json();
  assert.ok(streams.some((other) => other.id === s.id));
  assert.equal(mediaPorts.length, 3);

  const page = await fetch(`${base}/overview`);
  assert.equal(page.status, 200);
  for (const port of mediaPorts) {
    assert.ok(page.headers.get('content-security-policy').includes(` http://127.0.0.1:${port}`));
    const file = await fetch(`http://127.0.0.1:${port}${s.mediaPath}`);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), FILE);
  }
});

test('arranges four videos as a 2x2 square that fills the window', () => {
  const square = [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]].map(([x, y]) => ({ x, y, w: 0.5, h: 0.5 }));
  assert.deepEqual(arrange(4, 'auto', 1920, 1000), square);
  assert.deepEqual(arrange(4, '2', 500, 1000), square);
});

test('keeps every layout inside the window without overlaps', () => {
  for (const layout of ['auto', '1', '2', '3', '4', 'large']) {
    for (let count = 0; count <= 17; count++) {
      const cells = arrange(count, layout, 1600, 900);
      assert.equal(cells.length, count);
      const e = 1e-9;
      cells.forEach((a, i) => {
        assert.ok(a.x >= -e && a.y >= -e && a.x + a.w <= 1 + e && a.y + a.h <= 1 + e, `${layout} ${count}`);
        for (const b of cells.slice(i + 1)) {
          const apart = a.x + a.w <= b.x + e || b.x + b.w <= a.x + e || a.y + a.h <= b.y + e || b.y + b.h <= a.y + e;
          assert.ok(apart, `${layout} ${count}`);
        }
      });
    }
  }
});
