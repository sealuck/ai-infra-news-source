import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { decodeHtml, plainText } from './arxiv.js';
import { publicSourceUrl } from '../app/public-feed.js';

const restricted = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) restricted.addSubnet(network, prefix);

export async function readManualSource(value: string, budget = AbortSignal.timeout(7000), redirects = 3): Promise<string> {
  const url = new URL(value);
  if (!publicSourceUrl(value) || url.port) throw new Error('需要公开 HTTPS 来源');
  let { address } = await lookup(url.hostname, { family: 4 });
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
  const result = await new Promise<{ redirect: string } | { html: string }>((resolve, reject) => {
    const request = get(url, {
      agent: false, family: 4, signal: budget,
      lookup: (_host, _options, callback) => callback(null, address, 4),
      headers: { 'User-Agent': 'AI Infra News (manual archive)', Accept: 'text/html, text/plain, application/json' },
    }, async response => {
      try {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location && redirects > 0) {
          response.destroy();
          return resolve({ redirect: new URL(response.headers.location, url).href });
        }
        if (status !== 200 || !/^(?:text\/(?:html|plain)|application\/json)\b/i.test(response.headers['content-type'] ?? '')) {
          response.destroy();
          return reject(new Error('网页正文不可读取（HTTP ' + status + '）'));
        }
        const chunks: Buffer[] = [];
        let remaining = 512_000;
        for await (const chunk of response) {
          const data = Buffer.from(chunk).subarray(0, remaining);
          chunks.push(data);
          remaining -= data.length;
          if (!remaining) break;
        }
        resolve({ html: Buffer.concat(chunks).toString('utf8') });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
  return 'redirect' in result ? readManualSource(result.redirect, budget, redirects - 1) : result.html;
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
