import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { inspectSourceImage, readManualSource, readSourceImage } from '../src/collectors/manual-source.js';

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function png(width = 320, height = 130, extra = Buffer.alloc(0)) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), extra,
    chunk('IDAT', deflateSync(Buffer.alloc(321 * 130))), chunk('IEND', Buffer.alloc(0))]);
}

// A constant grayscale JPEG, 40 x 17 blocks with one-bit zero DC and EOB codes.
const jpg = Buffer.concat([
  Buffer.from('ffd8ffdb004300', 'hex'), Buffer.alloc(64, 1), Buffer.from('ffc0000b080082014001011100', 'hex'),
  Buffer.from('ffc400260001', 'hex'), Buffer.alloc(16), Buffer.from('1001', 'hex'), Buffer.alloc(16),
  Buffer.from('ffda0008010100003f00', 'hex'), Buffer.alloc(170), Buffer.from('ffd9', 'hex'),
]);

function webp(...chunks: [string, Buffer][]) {
  const riff = Buffer.alloc(12);
  riff.write('RIFF');
  riff.write('WEBP', 8);
  const bytes = Buffer.concat([riff, ...chunks.map(([tag, data]) => {
    const frame = Buffer.alloc(8 + data.length + (data.length % 2));
    frame.write(tag);
    frame.writeUInt32LE(data.length, 4);
    data.copy(frame, 8);
    return frame;
  })]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

const lossless = Buffer.from('2f000000000710fd8ffe0722a2ff01', 'hex');
lossless.writeUInt32LE(319 + (129 << 14), 1);
const canvas = Buffer.from('000000003f0100810000', 'hex');

test('source images require consistent static PNG, JPEG and WebP containers and media types', () => {
  const lossy = Buffer.from('1001009d012a4001820000000000', 'hex');
  for (const [bytes, type, format] of [
    [png(), 'image/png', 'png'], [jpg, 'IMAGE/JPEG; charset=binary', 'jpg'],
    [webp(['VP8L', lossless]), 'image/webp', 'webp'], [webp(['VP8X', canvas], ['VP8 ', lossy]), 'image/webp', 'webp'],
  ] as const) {
    assert.deepEqual(inspectSourceImage(bytes, type), { bytes, format, width: 320, height: 130 });
    assert.throws(() => inspectSourceImage(bytes.subarray(0, -1), type));
    assert.throws(() => inspectSourceImage(bytes, format === 'jpg' ? 'image/png' : 'image/jpeg'));
    assert.throws(() => inspectSourceImage(Buffer.from('<html>'), type));
  }
  assert.throws(() => inspectSourceImage(png(), 'image/svg+xml'));
  assert.throws(() => inspectSourceImage(png(320, 130, chunk('acTL', Buffer.alloc(8))), 'image/png'));
  assert.throws(() => inspectSourceImage(Buffer.concat([jpg, jpg]), 'image/jpeg'));
  const animated = Buffer.from(canvas);
  animated[0] = 2;
  assert.throws(() => inspectSourceImage(webp(['VP8X', animated], ['VP8L', lossless]), 'image/webp'));
  assert.throws(() => inspectSourceImage(webp(['VP8L', lossless], ['ANMF', Buffer.alloc(16)]), 'image/webp'));
  const mismatch = Buffer.from(canvas);
  mismatch[4] = 55;
  assert.throws(() => inspectSourceImage(webp(['VP8X', mismatch], ['VP8L', lossless]), 'image/webp'));
});

test('source image byte and pixel limits reject undersized and oversized inputs', () => {
  for (const [width, height] of [[319, 130], [320, 129], [8193, 130], [320, 8193], [5001, 4000]]) {
    assert.throws(() => inspectSourceImage(png(width, height), 'image/png'), /尺寸/);
  }
  assert.throws(() => inspectSourceImage(Buffer.alloc(2_621_441), 'image/png'), /过大/);
});

test('limited source reads validate redirects, pin public DNS and never truncate images', async t => {
  const hosts: string[] = [];
  t.mock.method(dns, 'lookup', async (host: string) => {
    hosts.push(host);
    return { address: host === 'private.example.org' ? '192.168.1.1' : '1.1.1.1', family: 4 };
  });
  t.mock.method(https, 'get', (url: URL, options: { lookup: Function }, respond: Function) => {
    options.lookup(url.hostname, {}, (_: null, ip: string) => assert.equal(ip, '1.1.1.1'));
    const route = url.pathname;
    const redirects = new Map([['/redirect', 'https://private.example.org/image'], ['/loop', '/loop'], ['/start', '/image']]);
    const location = redirects.get(route);
    const headers = { location, 'content-type': route === '/page' ? 'text/html; charset=utf-8' : 'image/png',
      'content-length': route === '/large' ? '2621441' : undefined };
    const body = route === '/page' ? [Buffer.alloc(520_000, 65)] : route === '/stream'
      ? [Buffer.alloc(2_621_440), Buffer.alloc(1)] : [png()];
    respond(Object.assign(Readable.from(body), { statusCode: location ? 302 : 200, headers }));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const signal = new AbortController().signal;
  const read = (path: string) => readSourceImage('https://public.example.org/' + path, signal);
  await assert.rejects(readSourceImage('https://public.example.org/image', AbortSignal.abort()), { name: 'AbortError' });
  for (const url of ['http://example.org/a', 'https://user@example.org/a', 'https://127.0.0.1/a', 'https://example.org:8443/a']) {
    await assert.rejects(readSourceImage(url, signal), /HTTPS/);
  }
  assert.equal(hosts.length, 0);
  await assert.rejects(read('redirect'), /公网/);
  assert.deepEqual(hosts, ['public.example.org', 'private.example.org']);
  await assert.rejects(read('loop'), /302/);
  await assert.rejects(read('page'), /不可读取/);
  await assert.rejects(read('large'), /过大/);
  await assert.rejects(read('stream'), /过大/);
  assert.deepEqual((await read('start')).bytes, png());
  assert.equal((await readManualSource('https://public.example.org/page')).length, 512_000);
});
