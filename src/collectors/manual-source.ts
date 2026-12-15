import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { crc32 } from 'node:zlib';
import { decodeHtml, plainText } from './arxiv.js';
import { publicSourceUrl } from '../app/public-feed.js';

const restricted = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) restricted.addSubnet(network, prefix);

const pagePolicy = { name: '网页正文', types: ['text/html', 'text/plain', 'application/json'], limit: 512_000, truncate: true };
const imagePolicy = { name: '图片', types: ['image/png', 'image/jpeg', 'image/webp'], limit: 2_621_440, truncate: false };
const mime = (value: string) => value.split(';', 1)[0].trim().toLowerCase();
type SourceBytes = { bytes: Buffer; contentType: string };

async function readLimitedSource(value: string, budget: AbortSignal, redirects: number, policy: typeof pagePolicy): Promise<SourceBytes> {
  budget.throwIfAborted();
  const url = new URL(value);
  if (!publicSourceUrl(value) || url.port) throw new Error('需要公开 HTTPS 来源');
  let { address } = await lookup(url.hostname, { family: 4 });
  budget.throwIfAborted();
  if (/^198\.(?:18|19)\./.test(address)) {
    // Some VPNs synthesize addresses for public hosts. Resolve the public endpoint independently.
    const dns = new URL('https://dns.google/resolve');
    dns.search = new URLSearchParams({ name: url.hostname, type: 'A' }).toString();
    const reply = await fetch(dns, { signal: budget, redirect: 'error' });
    if (!reply.ok) throw new Error('无法校验 VPN 返回的地址');
    const result = await reply.json() as { Answer?: { type: number; data: string }[] };
    address = result.Answer?.find(answer => answer.type === 1 && isIPv4(answer.data) && !restricted.check(answer.data))?.data ?? '';
    if (!address) throw new Error('网页无法通过公网地址访问');
  }
  if (restricted.check(address)) throw new Error('网页无法通过公网地址访问');
  const result = await new Promise<{ redirect: string } | SourceBytes>((resolve, reject) => {
    const request = get(url, {
      agent: false, family: 4, signal: budget,
      lookup: (_host, _options, callback) => callback(null, address, 4),
      headers: { 'User-Agent': 'AI Infra News (manual archive)', Accept: policy.types.join(', ') },
    }, async response => {
      try {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location && redirects > 0) {
          response.destroy();
          return resolve({ redirect: new URL(response.headers.location, url).href });
        }
        const contentType = mime(response.headers['content-type'] ?? '');
        if (status !== 200 || !policy.types.includes(contentType)) {
          response.destroy();
          return reject(new Error(policy.name + '不可读取（HTTP ' + status + '）'));
        }
        if (!policy.truncate && Number(response.headers['content-length']) > policy.limit) {
          response.destroy();
          return reject(new Error(policy.name + '过大'));
        }
        const chunks: Buffer[] = [];
        let remaining = policy.limit;
        for await (const chunk of response) {
          if (!policy.truncate && chunk.length > remaining) throw new Error(policy.name + '过大');
          const data = Buffer.from(chunk).subarray(0, remaining);
          chunks.push(data);
          remaining -= data.length;
          if (!remaining && policy.truncate) break;
        }
        resolve({ bytes: Buffer.concat(chunks), contentType });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
  return 'redirect' in result ? readLimitedSource(result.redirect, budget, redirects - 1, policy) : result;
}

export async function readManualSource(value: string, budget = AbortSignal.timeout(7000), redirects = 3): Promise<string> {
  return (await readLimitedSource(value, budget, redirects, pagePolicy)).bytes.toString('utf8');
}

type Dimensions = { width: number; height: number };
type SourceImage = Dimensions & { bytes: Buffer; format: 'png' | 'jpg' | 'webp' };

// Inspect the container and frame headers without allocating decoded pixels.
function pngDimensions(data: Buffer): Dimensions | undefined {
  if (data.length < 57 || data.toString('hex', 0, 8) !== '89504e470d0a1a0a') return;
  let compressed = 0;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const tag = data.toString('latin1', offset + 4, offset + 8);
    const end = offset + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return;
    if (offset === 8) {
      if (tag !== 'IHDR' || size !== 13 || data[26] || data[27] || data[28] > 1) return;
      const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[data[25]]?.includes(data[24])) return;
    } else if (tag === 'IDAT') compressed += size;
    else if (tag === 'IEND') {
      if (compressed < 8 || size || end + 4 !== data.length) return;
      return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    } else if (['IHDR', 'acTL', 'fcTL', 'fdAT'].includes(tag)) return;
    offset = end + 4;
  }
  return;
}

function jpegDimensions(data: Buffer): Dimensions | undefined {
  if (data[0] !== 0xff || data[1] !== 0xd8) return;
  let frame: Dimensions | undefined;
  let scan = false;
  for (let offset = 2; offset < data.length;) {
    if (data[offset++] !== 0xff) return;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === 0xd9) return scan && offset === data.length ? frame : undefined;
    if (!marker || marker === 0xd8 || offset + 2 > data.length) return;
    const size = data.readUInt16BE(offset);
    if (size < 2 || offset + size > data.length) return;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || size < 11 || data[offset + 2] !== 8 || size !== 8 + 3 * data[offset + 7]) return;
      frame = { width: data.readUInt16BE(offset + 5), height: data.readUInt16BE(offset + 3) };
    }
    offset += size;
    if (marker !== 0xda) continue;
    if (!frame || size < 8 || size !== 6 + 2 * data[offset - size + 2]) return;
    // Progressive JPEG has multiple scans. Stuffed bytes and restart markers
    // inside a scan are not additional frames.
    scan = true;
    const start = offset;
    for (;;) {
      offset = data.indexOf(0xff, offset);
      if (offset < 0) return;
      const next = data[offset + 1];
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
      offset += 2;
    }
    if (offset === start) return;
  }
  return;
}

function webpDimensions(data: Buffer): Dimensions | undefined {
  if (data.length < 20 || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP'
    || data.readUInt32LE(4) !== data.length - 8) return;
  let canvas: Dimensions | undefined;
  let frame: Dimensions | undefined;
  for (let offset = 12; offset < data.length;) {
    if (offset + 8 > data.length) return;
    const tag = data.toString('latin1', offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > data.length || tag === 'ANIM' || tag === 'ANMF') return;
    if (tag === 'VP8X') {
      if (start !== 20 || size !== 10 || (data[start] & 0x02)) return;
      canvas = { width: 1 + data.readUIntLE(start + 4, 3), height: 1 + data.readUIntLE(start + 7, 3) };
    } else if (tag === 'VP8 ') {
      if (frame || size <= 10 || (data[start] & 1) || data.readUIntBE(start + 3, 3) !== 0x9d012a) return;
      frame = { width: data.readUInt16LE(start + 6) & 0x3fff, height: data.readUInt16LE(start + 8) & 0x3fff };
    } else if (tag === 'VP8L') {
      if (frame || size <= 5 || data[start] !== 0x2f || data[start + 4] >> 5) return;
      const bits = data.readUInt32LE(start + 1);
      frame = { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
  }
  if (canvas && (canvas.width !== frame?.width || canvas.height !== frame.height)) return;
  return frame;
}

export function inspectSourceImage(bytes: Buffer, contentType: string): SourceImage {
  if (bytes.length > imagePolicy.limit) throw new Error('图片过大');
  const type = mime(contentType);
  const format = type === 'image/png' ? 'png' : type === 'image/jpeg' ? 'jpg' : type === 'image/webp' ? 'webp' : undefined;
  if (!format) throw new Error('不支持的图片类型');
  const dimensions = { png: pngDimensions, jpg: jpegDimensions, webp: webpDimensions }[format](bytes);
  if (!dimensions) throw new Error('图片内容与静态图片格式不符');
  const { width, height } = dimensions;
  if (width < 320 || height < 130 || width > 8192 || height > 8192 || width * height > 20_000_000) {
    throw new Error('图片尺寸不符合要求');
  }
  return { bytes, format, width, height };
}

export async function readSourceImage(url: string, signal: AbortSignal): Promise<SourceImage> {
  const { bytes, contentType } = await readLimitedSource(url, signal, 3, imagePolicy);
  return inspectSourceImage(bytes, contentType);
}

export function manualPageEvidence(html: string) {
  const fields = new Map<string, string[]>();
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = Object.fromEntries([...tag[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .map(([, key, double, single]) => [key.toLowerCase(), decodeHtml(double ?? single)]));
    const key = (attrs.name || attrs.property)?.toLowerCase();
    if (key && attrs.content) fields.set(key, [...(fields.get(key) ?? []), attrs.content.trim()]);
  }
  const first = (...keys: string[]) => keys.map(key => fields.get(key)?.[0]).find(Boolean) ?? '';
  return {
    title: first('citation_title', 'og:title', 'twitter:title') || plainText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''),
    abstract: first('citation_abstract', 'dc.description', 'dcterms.abstract')
      || plainText(html.match(/<(?:div|section|p)\b[^>]*(?:id|class)=["'][^"']*\babstract\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|section|p)>/i)?.[1] ?? ''),
    authors: fields.get('citation_author') ?? [], doi: first('citation_doi'),
    date: first('citation_publication_date', 'citation_date', 'article:published_time').replaceAll('/', '-').slice(0, 10),
    text: [first('og:description', 'description'), plainText(html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2] ?? html)]
      .filter(Boolean).join('\n').slice(0, 8500),
  };
}
