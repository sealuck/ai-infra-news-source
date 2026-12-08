import assert from 'node:assert/strict';
import { decodeHtml } from '../collectors/arxiv.js';
import { publicSourceUrl } from './public-feed.js';

type WebResult = { title: string; url: string; excerpt: string };

function plain(html: string) {
  return decodeHtml(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

function cleanResult(title: unknown, address: unknown, excerpt: unknown): WebResult[] {
  if (typeof title !== 'string' || typeof address !== 'string' || !publicSourceUrl(address)) return [];
  const url = new URL(address);
  if (url.port || url.href.length > 2000 || !plain(title)) return [];
  return [{ title: plain(title).slice(0, 240), url: url.href, excerpt: typeof excerpt === 'string' ? plain(excerpt).slice(0, 520) : '' }];
}

function duckDuckGoResults(html: string) {
  assert(!/id=["']challenge-form|class=["']anomaly-modal/i.test(html), '网页搜索服务要求人工验证。');
  return html.split(/<div\b[^>]*class=["'][^"']*\bweb-result\b/i).slice(1).flatMap(block => {
    const heading = /<a\b(?=[^>]*\bresult__a\b)[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!heading) return [];
    const address = URL.parse(decodeHtml(heading[1]), 'https://duckduckgo.com');
    const url = address?.hostname === 'duckduckgo.com' && address.pathname === '/l/'
      ? address.searchParams.get('uddg') : address?.href;
    const excerpt = /<a\b[^>]*\bresult__snippet\b[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1];
    return cleanResult(heading[2], url, excerpt);
  });
}

async function searchResponse(address: string, params: Record<string, string>, request: typeof fetch, headers: Record<string, string>) {
  const url = new URL(address);
  url.search = new URLSearchParams(params).toString();
  const response = await request(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  }).catch(() => { throw new Error('暂时无法连接网页搜索服务。'); });
  assert(response.ok, '网页搜索暂不可用（HTTP ' + response.status + '）。');
  const stream = response.body?.getReader();
  if (!stream) return '';
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      assert(bytes <= 1_000_000, '网页搜索返回的内容过大。');
      body += decoder.decode(value, { stream: true });
    }
  } finally { await stream.cancel().catch(() => undefined); }
}

async function publicIndexes(query: string, request: typeof fetch) {
  const wikiHost = /\p{Script=Han}/u.test(query) ? 'zh.wikipedia.org' : 'en.wikipedia.org';
  const headers = { Accept: 'application/json', 'User-Agent': 'AI-Infra-News (public source search)' };
  const [papers, encyclopedia] = await Promise.allSettled([
    searchResponse('https://api.crossref.org/works', {
      'query.bibliographic': query, rows: '4', select: 'title,URL,container-title',
    }, request, headers).then(body => {
      const items: { title?: string[]; URL?: string; 'container-title'?: string[] }[] = JSON.parse(body).message?.items ?? [];
      return items.flatMap(item => cleanResult(item.title?.[0], item.URL, item['container-title']?.[0]));
    }),
    searchResponse('https://' + wikiHost + '/w/rest.php/v1/search/page', { q: query, limit: '4' }, request, headers).then(body => {
      const pages: { key?: string; title?: string; excerpt?: string }[] = JSON.parse(body).pages ?? [];
      return pages.flatMap(page => page.key
        ? cleanResult(page.title, 'https://' + wikiHost + '/wiki/' + encodeURIComponent(page.key), page.excerpt) : []);
    }),
  ]);
  const items = [papers, encyclopedia].flatMap(result => result.status === 'fulfilled' ? result.value : []);
  assert(items.length || papers.status === 'fulfilled' || encyclopedia.status === 'fulfilled', '联网检索暂不可用。');
  return { items, scope: '公开论文索引和维基百科' };
}

export async function searchAssistantWeb(query: string, request = fetch, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const fetchPage: typeof fetch = signal ? (url, init) => request(url, { ...init,
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  }) : request;
  assert(query.length > 0 && query.length <= 300 && !/[\r\n]/.test(query), '请提供 300 字以内的公开检索关键词。');
  assert(!/(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]+|cfut_[A-Za-z0-9_]+)/.test(query),
    '请从检索关键词中移除凭据。');
  const token = process.env.BRAVE_SEARCH_API_KEY?.trim();
  let result;
  try {
    if (token) {
      const body = await searchResponse('https://api.search.brave.com/res/v1/web/search', { q: query, count: '8' }, fetchPage,
        { Accept: 'application/json', 'X-Subscription-Token': token });
      const entries: { title?: unknown; url?: unknown; description?: unknown }[] = JSON.parse(body).web?.results ?? [];
      result = { items: entries.flatMap(item => cleanResult(item.title, item.url, item.description)), scope: '网页搜索' };
    } else {
      const body = await searchResponse('https://html.duckduckgo.com/html/', { q: query }, fetchPage, { Accept: 'text/html' });
      result = { items: duckDuckGoResults(body), scope: '网页搜索' };
    }
  } catch {
    signal?.throwIfAborted();
    result = await publicIndexes(query, fetchPage);
  }
  signal?.throwIfAborted();
  const seen = new Set<string>();
  return { ...result, items: result.items.filter(item => !seen.has(item.url) && seen.add(item.url)).slice(0, 8) };
}
