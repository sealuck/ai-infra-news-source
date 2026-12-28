import assert from 'node:assert/strict';
import { hash } from '../core/json.js';
import { dateOnly, utcInstant, type TimeEvidence } from '../core/time.js';
import type { Collection, SourceRecord } from '../app/publication.js';
import { validArxivCategory } from '../app/arxiv-categories.js';
import { githubToken } from './github-access.js';
import { pacedArxiv } from './arxiv-pacing.js';

const idPattern = /^(\d{4}\.\d{4,5})(v[1-9]\d*)?$/;
const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

export function decodeHtml(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const decimal = entity.startsWith('#');
    if (!decimal) return entities[entity] ?? full;
    const hex = entity[1].toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : full;
  });
}

export function plainText(html: string) {
  return decodeHtml(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export class SourceHttpError extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(readonly status: number, url: string, retryAfter: string | null = null, detail?: string,
    readonly githubQuotaExhausted = false) {
    super('HTTP ' + status + ' from ' + url + (detail ? ' (' + detail + ')' : ''));
    if (retryAfter === null) return;
    const value = retryAfter.trim();
    const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(wait)) this.retryAfterMs = Math.max(0, wait);
  }
}

export async function readHtml(url: string, budget?: AbortSignal) {
  const source = new URL(url);
  assert.equal(source.protocol, 'https:', 'Source URL must use HTTPS');
  const isPaperFeed = source.hostname === 'rss.arxiv.org' && source.pathname.startsWith('/rss/');
  const isPaperSearch = (source.hostname === 'arxiv.org' && /^\/(?:search|list)\//.test(source.pathname))
    || (source.hostname === 'export.arxiv.org' && source.searchParams.get('sortBy') === 'lastUpdatedDate');
  const timeout = AbortSignal.timeout(isPaperFeed ? 25_000 : isPaperSearch ? 20_000 : 12_000);
  const signal = budget ? AbortSignal.any([budget, timeout]) : timeout;
  if (isPaperFeed || isPaperSearch || source.hostname === 'export.arxiv.org') {
    return pacedArxiv(() => readSource(source, signal), signal);
  }
  return readSource(source, signal);
}

async function readSource(source: URL, signal: AbortSignal) {
  const url = source.href;
  const githubApi = source.origin === 'https://api.github.com'
    && (source.pathname === '/rate_limit' || source.pathname === '/search/issues' || source.pathname === '/search/repositories' || /^\/(?:repos|users|orgs)\//.test(source.pathname));
  const dailyApi = source.pathname === '/rate_limit' || source.pathname === '/search/issues'
    || /^\/repos\/[\w.-]+\/[\w.-]+(?:\/releases(?:\/tags\/[^/]+)?)?$/.test(source.pathname);
  const token = githubApi ? (dailyApi ? await githubToken() : process.env.GITHUB_TOKEN?.trim())
    : source.origin === 'https://api.openalex.org' ? process.env.OPENALEX_API_KEY?.trim() : undefined;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'ai-infra-news/0.2 (personal research digest)',
      ...(source.origin === 'https://pub.orcid.org' ? { Accept: 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(token ? { redirect: 'error' as const } : {}),
    signal,
  });
  if (!response.ok) {
    const headers = response.headers;
    const githubLimit = githubApi && (response.status === 403 || response.status === 429);
    const detail = githubLimit ? ['resource', 'limit', 'remaining', 'reset']
      .map(key => [key, headers?.get('x-ratelimit-' + key)])
      .filter(([, value]) => value != null).map(([key, value]) => key + '=' + value).join(', ') : undefined;
    const reset = headers?.get('x-ratelimit-reset');
    const resetAt = githubLimit && headers?.get('x-ratelimit-remaining') === '0' && reset && /^\d+$/.test(reset)
      ? new Date(Number(reset) * 1000) : null;
    const exhausted = Boolean(resetAt && Number.isFinite(resetAt.valueOf()));
    const retryAfter = headers?.get('Retry-After') ?? (exhausted ? resetAt!.toUTCString() : null);
    const error = new SourceHttpError(response.status, url, retryAfter, detail, exhausted);
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  return response.text();
}

function meta(html: string) {
  const values = new Map<string, string[]>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attributes = Object.fromEntries([...tag.matchAll(/([a-z_:][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
      .map(match => [match[1].toLowerCase(), decodeHtml(match[2] ?? match[3])]));
    const key = attributes.name ?? attributes.property;
    if (key && attributes.content) values.set(key, [...(values.get(key) ?? []), attributes.content]);
  }
  return values;
}

export function arxivAuthorKeywords(html: string) {
  const metadata = meta(html).get('citation_keywords') ?? [];
  const printed = html.match(/<(?:div|p)\b[^>]*class=["'][^"']*\bltx_keywords\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p)>/i)?.[1];
  return [...new Set([...metadata, ...(printed ? [plainText(printed).replace(/^keywords?\s*[:.—]?\s*/i, '')] : [])]
    .flatMap(text => text.split(/[,;·•]/)).map(term => term.trim().replace(/\.$/, '')).filter(Boolean))];
}

export function arxivId(id: string) {
  assert(idPattern.test(id), 'Unsupported arXiv identifier: ' + id);
  return id;
}

export function parseListing(html: string) {
  const heading = html.match(/Showing new listings for\s+([^<]+)</i)?.[1];
  const date = heading ? new Date(heading.trim() + ' UTC').toISOString().slice(0, 10) : undefined;
  const matches = [...html.matchAll(/href\s*=\s*["'](?:https:\/\/arxiv\.org)?\/abs\/(\d{4}\.\d{4,5}(?:v[1-9]\d*)?)(?=["'?#])/gi)];
  return { announcementDate: date, ids: [...new Set(matches.map(match => match[1]))] };
}

export function parsePaper(html: string, requestedId: string, announced?: string) {
  const data = meta(html);
  const requested = arxivId(requestedId).match(idPattern)!;
  const provided = data.get('citation_arxiv_id')?.[0]?.match(idPattern);
  const title = data.get('citation_title')?.[0]?.trim();
  const abstract = data.get('og:description')?.[0]?.trim();
  const creatorNames = data.get('citation_author');
  const authors = creatorNames?.map(name => {
    const [last, given] = name.split(', ', 2);
    return given ? given + ' ' + last : name;
  });
  const creators = creatorNames?.map(name => {
    const [lastName, firstName] = name.split(', ', 2);
    return firstName ? { creatorType: 'author', firstName, lastName } : { creatorType: 'author', name };
  });
  assert(title && abstract && authors?.length && provided?.[1] === requested[1]
    && (!requested[2] || !provided[2] || requested[2] === provided[2]), 'Incomplete or mismatched arXiv metadata: ' + requestedId);

  const historySection = html.split(/<div[^>]+class=["']submission-history["']/i)[1]?.split('</div>')[0] ?? '';
  const history = [...plainText(historySection).matchAll(/\[(v\d+)\]\s+([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+UTC)/g)]
    .map(match => ({ version: match[1], submittedAt: utcInstant(match[2]) }));
  const version = requested[2] ?? provided[2] ?? history.at(-1)?.version;
  assert(version, 'arXiv version could not be established for ' + requestedId);
  const submittedAt = history.find(entry => entry.version === version)?.submittedAt;
  const base = requested[1];
  const published: TimeEvidence = announced
    ? { precision: 'date', calendarDate: dateOnly(announced) } : { precision: 'unknown' };
  const submitted: TimeEvidence | null = submittedAt ? { precision: 'instant', utc: submittedAt } : null;
  const comment = plainText(html.match(/<td\b[^>]*class=["'][^"']*\bcomments\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? '');
  return {
    source: 'arxiv', scope: base, externalId: base, revisionKey: version,
    url: 'https://arxiv.org/abs/' + base + version, published, submitted,
    payload: { title, abstract, authors, creators, history, htmlUrl: 'https://arxiv.org/html/' + base + version,
      doi: data.get('citation_doi')?.[0] ?? null,
      ...(comment ? { comment } : {}) },
  } satisfies SourceRecord;
}

export async function fetchPaper(id: string, announced?: string, read = readHtml) {
  return parsePaper(await read('https://arxiv.org/abs/' + arxivId(id)), id, announced);
}

export interface DiscoveryInput {
  papers: string[];
  categories: string[];
  authors: string[];
  limit: number;
}

export async function discover(input: DiscoveryInput, read = readHtml) {
  const coverage: Collection['coverage'] = [];
  const requests = [
    ...input.categories.map(name => {
      assert(validArxivCategory(name), 'Invalid category: ' + name);
      return { name, url: 'https://arxiv.org/list/' + name + '/new', isCategory: true };
    }),
    ...input.authors.map(name => ({ name, url: 'https://arxiv.org/search/?searchtype=author&query=' + encodeURIComponent(name), isCategory: false })),
  ];
  const ids = new Map<string, { id: string; announced?: string }>();
  for (const value of input.papers) ids.set(arxivId(value).replace(/v\d+$/, ''), { id: value });

  // A bounded batch of listing reads. Paper and author evidence reads happen later.
  for (const request of requests) {
    try {
      const listing = parseListing(await read(request.url));
      assert(listing.ids.length && (!request.isCategory || listing.announcementDate), 'No usable papers found in listing');
      for (const id of listing.ids) {
        const base = id.replace(/v\d+$/, '');
        const existing = ids.get(base);
        if (!existing && ids.size < input.limit) ids.set(base, { id, announced: listing.announcementDate });
        // A listing typically links the latest version without a suffix.
        // Only attach its date to a pinned version when it names that version.
        else if (existing && (!/v\d+$/.test(existing.id) || id === existing.id)) existing.announced ??= listing.announcementDate;
      }
      coverage.push({ source: 'arxiv-list', scope: request.name, status: 'partial',
        cursor: listing.announcementDate ?? null, error: 'Read a single listing page with a candidate limit' });
    } catch (error) {
      coverage.push({ source: 'arxiv-list', scope: request.name, status: 'failed', cursor: null, error: String(error) });
    }
  }
  return { selected: [...ids.values()], coverage };
}

export function webEvidence(source: string, url: string, scope: string, payload: Record<string, unknown>): SourceRecord {
  return { source, scope, externalId: url, revisionKey: hash(payload), url, published: { precision: 'unknown' }, submitted: null, payload };
}
