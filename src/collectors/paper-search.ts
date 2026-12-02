
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Collection, SourceRecord } from '../app/publication.js';
import { matchPaperInterest, paperInterestHash, type PaperTracking } from '../app/paper-interests.js';
import { hash, writeJsonFile } from '../core/json.js';
import { sectionFor, type issueWindow } from '../core/time.js';
import { root } from '../db/connection.js';
import { decodeHtml, fetchPaper, parsePaper, plainText, readHtml, SourceHttpError } from './arxiv.js';

type Read = (url: string) => Promise<string>;
type Window = ReturnType<typeof issueWindow>;
type Origin = { channel: 'authors' | 'topics' | 'links'; scope: string; url: string };
type Preview = { id: string; title: string; abstract: string; authors: string[]; day?: string };

function field(xml: string, tag: string) {
  const raw = xml.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>'))?.[1] ?? '';
  return decodeHtml(raw.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1'));
}

export function linkedArxivIds(text: string) {
  return [...new Set([...text.matchAll(/https?:\/\/(?:www\.)?(?:arxiv\.org\/(?:abs|pdf|html)|papers\.cool\/arxiv)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?(?=[\s#?"'<>),.;\]}]|$)/gi)]
    .map(match => match[1]))];
}

export function paperRss(xml: string) {
  assert(/<rss\b/.test(xml), 'Expected arXiv RSS');
  const header = xml.split('<item')[0];
  const announced = new Date(field(header, 'pubDate')).toISOString();
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)];
  const rows = items.flatMap(([, item]): Preview[] => {
    const id = field(item, 'guid').match(/:(\d{4}\.\d{4,5}v\d+)$/i)?.[1];
    const abstract = field(item, 'description').split(/\bAbstract:\s*/, 2)[1]?.trim();
    const title = field(item, 'title');
    return id && abstract && title ? [{ id, title, abstract, authors: field(item, 'dc:creator').split(/,\s*/).filter(Boolean) }] : [];
  });
  return { announced, rows, itemCount: items.length };
}

export function paperSearchPage(html: string) {
  const heading = plainText(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '');
  const total = Number(heading.match(/\bof\s+([\d,]+)\s+results?/i)?.[1]?.replace(/,/g, '')
    ?? heading.match(/Showing\s+([\d,]+)\s+results?/i)?.[1]?.replace(/,/g, '') ?? NaN);
  const blocks = [...html.matchAll(/<li class="arxiv-result">([\s\S]*?)<\/li>/g)];
  const rows = blocks.flatMap(([, block]): Preview[] => {
    const id = block.match(/id="(\d{4}\.\d{4,5}v\d+)-abstract-full"/)?.[1];
    const title = plainText(block.match(/<p class="title\b[^"]*">([\s\S]*?)<\/p>/)?.[1] ?? '');
    const abstract = plainText(block.match(/<span class="abstract-full\b[^"]*"[^>]*>([\s\S]*?)<a class="is-size-7"/)?.[1] ?? '');
    const authors = [...(block.match(/<p class="authors">([\s\S]*?)<\/p>/)?.[1] ?? '').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)]
      .map(([, name]) => plainText(name));
    const date = block.match(/>Submitted<\/span>\s*([^;<]+?)(?:;|<)/)?.[1]?.trim();
    const parsed = date ? Date.parse(date + ' UTC') : NaN;
    return id && title && abstract ? [{ id, title, abstract, authors,
      ...(Number.isFinite(parsed) ? { day: new Date(parsed).toISOString().slice(0, 10) } : {}) }] : [];
  });
  const empty = /no results|Sorry, your query|showing 0 results/i.test(heading)
    || /Sorry, your query for[\s\S]{0,1500}produced no results\./i.test(html);
  assert(blocks.length || empty, 'No parseable official arXiv search results');
  return { total: empty ? 0 : total, size: blocks.length, rows };
}

export async function collectInterestPapers(tracking: PaperTracking, window: Window,
  linkedRecords: Promise<SourceRecord[]> = Promise.resolve([]), read: Read = readHtml,
  limit = tracking.interests.retrieval.pageSize, categories = ['cs.PL', 'cs.DC', 'cs.AR', 'cs.PF'],
  cacheMetadata = read === readHtml) {
  const { interests } = tracking;
  const coverage: Collection['coverage'] = [];
  const records: SourceRecord[] = [];
  const candidates = new Map<string, { id: string; preview?: Preview; origins: Origin[] }>();
  const lower = new Date(Date.parse(window.until) - interests.retrieval.lookbackDays * 86_400_000).toISOString();
  const gaps = (source: string, scope: string, status: 'complete' | 'partial' | 'failed', cursor: string | null, error: string | null) =>
    coverage.push({ source, scope, status, cursor, error });
  const match = (paper: Preview) => matchPaperInterest(paper, interests);
  function candidate(id: string, origin: Origin, preview?: Preview) {
    const key = id.replace(/v\d+$/, '');
    const versioned = /v\d+$/.test(id);
    // An unversioned mention can reuse a discovered version, explicit version mentions must stay distinct.
    const existing = [...candidates.values()].filter(item => item.id.replace(/v\d+$/, '') === key);
    const prior = candidates.get(id) ?? (versioned ? candidates.get(key) : existing.length === 1 ? existing[0] : undefined);
    if (prior) {
      if (versioned && prior.id === key) {
        candidates.delete(key);
        prior.id = id;
        candidates.set(id, prior);
      }
      prior.origins.push(origin);
      prior.preview ??= preview;
    } else candidates.set(id, { id, preview, origins: [origin] });
  }

  let earliestRequest = 0;
  const stopAt = Date.now() + 90_000;
  let paperCooldown: SourceHttpError | undefined;
  async function paced(url: string) {
    if (paperCooldown) throw paperCooldown;
    if (Math.max(Date.now(), earliestRequest) >= stopAt) throw new Error('Paper request time budget reached');
    await delay(Math.max(0, earliestRequest - Date.now()));
    earliestRequest = Date.now() + interests.retrieval.requestIntervalMs;
    try { return await read(url); }
    catch (error) {
      if (error instanceof SourceHttpError && error.status === 429) paperCooldown = error;
      throw error;
    }
  }
  let useDatedTopicSearch = true;
  if (interests.channels.topics.enabled && categories.length) {
    const rss = 'https://rss.arxiv.org/rss/' + categories.join('+');
    try {
      const { announced, rows, itemCount } = paperRss(await read(rss));
      const recentRss = rows.length > 0 && Math.abs(Date.parse(window.until) - Date.parse(announced)) < 36 * 3_600_000;
      const reachedFeedLimit = itemCount >= 2000;
      useDatedTopicSearch = !recentRss || reachedFeedLimit;
      if (recentRss) for (const row of rows) {
        const result = match(row);
        for (const scope of result.topics.filter(id => interests.topics.some(topic => topic.id === id && topic.discover !== false))) {
          candidate(row.id, { channel: 'topics', scope, url: rss }, row);
        }
      }
      const coverageNote = recentRss
        ? 'Latest announcement batch only; category scope and announcement timing do not cover the submission window'
        : 'RSS batch does not cover the requested edition; using dated search';
      gaps('paper-rss', categories.join(','), 'partial', rss, recentRss && reachedFeedLimit
        ? 'RSS reached the 2000-item limit; retaining usable entries and supplementing with dated search'
        : coverageNote);
    } catch (error) { gaps('paper-rss', categories.join(','), 'failed', rss, String(error)); }
  }

  const quoted = (terms: string[]) => terms.map(term => '"' + term.replace(/"/g, ' ') + '"').join(' OR ');
  const authorGroups: string[][] = [];
  if (interests.channels.authors.enabled) for (let i = 0; i < tracking.authors.length; i += 5) authorGroups.push(tracking.authors.slice(i, i + 5));
  const searches = [
    ...(interests.channels.topics.enabled && useDatedTopicSearch ? interests.topics.filter(topic => topic.enabled && topic.discover !== false)
      .map(topic => ({ channel: 'topics' as const, scope: topic.id, authors: [], query: quoted(topic.terms) })) : []),
    ...authorGroups.map(authors => ({ channel: 'authors' as const, scope: authors.join(', '), authors, query: '' })),
  ].map(search => ({ ...search, page: 0, done: false, cursor: null as string | null, error: null as string | null }));
  const searchPageSize = 50;
  let pagesRemaining = 14;
  for (let round = 0; round < interests.retrieval.maxPages && pagesRemaining > 0; round++) {
    for (const search of searches.filter(item => !item.done)) {
      if (pagesRemaining <= 0) break;
      pagesRemaining--;
      const url = new URL(search.channel === 'authors' ? 'https://arxiv.org/search/advanced' : 'https://arxiv.org/search/');
      const params = new URLSearchParams({
        abstracts: 'show', order: '-submitted_date', size: String(searchPageSize), start: String(search.page * searchPageSize),
        'date-filter_by': 'date_range', 'date-from_date': lower.slice(0, 10), 'date-to_date': window.until.slice(0, 10),
        'date-date_type': 'submitted_date' });
      if (search.channel === 'authors') {
        params.set('advanced', '');
        search.authors.forEach((author, index) => {
          const words = author.trim().split(/\s+/);
          const surname = words.pop();
          const name = !author.includes(',') && words.length ? surname + ', ' + words.join(' ') : author;
          params.set('terms-' + index + '-term', name);
          params.set('terms-' + index + '-field', 'author');
          params.set('terms-' + index + '-operator', index === 0 ? 'AND' : 'OR');
        });
      } else {
        params.set('searchtype', 'all');
        params.set('query', search.query);
      }
      url.search = params.toString();
      search.cursor = url.href;
      try {
        const result = paperSearchPage(await paced(url.href));
        search.page++;
        for (const row of result.rows) {
          if (row.day && (row.day > window.until.slice(0, 10) || row.id.endsWith('v1') && row.day < lower.slice(0, 10))) continue;
          const result = match(row);
          if (!result.eligible) continue;
          if (search.channel === 'topics') {
            if (result.topics.includes(search.scope)) candidate(row.id, { channel: 'topics', scope: search.scope, url: url.href }, row);
          } else {
            const names = new Set(row.authors.map(author => author.normalize('NFKC').toLowerCase()));
            for (const author of search.authors.filter(name => names.has(name.normalize('NFKC').toLowerCase()))) {
              candidate(row.id, { channel: 'authors', scope: author, url: url.href }, row);
            }
          }
        }
        if (result.rows.length < result.size) {
          search.error = 'Some search results lacked usable version or abstract metadata';
          search.done = true;
        }
        if (Number.isFinite(result.total) ? search.page * searchPageSize >= result.total : result.size < searchPageSize) search.done = true;
      } catch (error) {
        search.done = true;
        search.error = String(error);
      }
    }
  }
  for (const search of searches) {
    const error = [search.error, search.done ? null : 'Search page budget reached',
      'Dated search cannot guarantee discovery of all revisions or unannounced submissions'].filter(Boolean).join(' | ');
    gaps('paper-' + search.channel, search.scope, search.page ? 'partial' : 'failed', search.cursor, error);
  }

  if (interests.channels.links.enabled) {
    const seeds = await linkedRecords.catch(error => {
      gaps('paper-links', 'seed-sources', 'failed', null, String(error));
      return [];
    });
    const linked = new Map<string, Origin[]>();
    function link(id: string, scope: string, url: string) {
      const origins = linked.get(id) ?? [];
      origins.push({ channel: 'links', scope, url });
      linked.set(id, origins);
    }
    for (const id of interests.channels.links.paperIds) link(id, 'configured-paper', 'https://arxiv.org/abs/' + id);
    for (const record of seeds) {
      if (!tracking.linkScopes.some(scope => scope.source === record.source && scope.scope === record.scope.toLowerCase()
        || record.source === 'github-pr' && scope.source === 'github-pr-author' && scope.scope === String(record.payload.author ?? '').toLowerCase())) continue;
      for (const id of linkedArxivIds([record.payload.text, record.payload.body, record.payload.links].flat().join(' '))) link(id, record.scope, record.url);
    }
    await Promise.all((tracking.pages ?? interests.channels.links.pages).map(async page => {
      try {
        for (const id of linkedArxivIds(await read(page))) link(id, page, page);
        gaps('paper-link-page', page, 'complete', null, null);
      } catch (error) { gaps('paper-link-page', page, 'failed', page, String(error)); }
    }));
    for (const [id, origins] of [...linked].slice(0, interests.channels.links.maxPapers)) for (const origin of origins) candidate(id, origin);
    if (linked.size > interests.channels.links.maxPapers) gaps('paper-links', 'configured-sources', 'partial', null, 'Linked paper budget reached: ' + linked.size);
  }

  function priority(item: { preview?: Preview; origins: Origin[] }) {
    const direct = item.origins.some(origin => origin.scope === 'configured-paper' || origin.channel === 'authors');
    const topics = item.preview ? match(item.preview).topics : [];
    return Number(direct) * 10 + Number(item.preview?.day === window.from.slice(0, 10)) * 4
      + Number(topics.includes('compiler/mlir')) * 4 + Number(topics.some(topic => topic !== 'compiler')) * 2
      + Number(item.origins.some(origin => origin.channel === 'links'));
  }
  const shortlisted = [...candidates.values()].sort((left, right) => priority(right) - priority(left)
    || (right.preview?.day ?? '').localeCompare(left.preview?.day ?? '') || right.id.localeCompare(left.id));
  const metadataLimit = Math.min(limit, 18);
  if (shortlisted.length > metadataLimit) gaps('paper-metadata', 'shortlist', 'partial', null,
    'Metadata budget reached: ' + metadataLimit + '/' + shortlisted.length + '; omitted ' + shortlisted.slice(metadataLimit).map(item => item.id).join(', '));
  for (const item of shortlisted.slice(0, metadataLimit)) {
    try {
      const paper = await fetchPaper(item.id, undefined, async url => {
        if (!cacheMetadata) return paced(url);
        const file = join(root, 'var', 'paper-metadata-cache', hash(url) + '.json');
        try {
          const saved = JSON.parse(await readFile(file, 'utf8')) as { url: string; at: number; body: string };
          if (saved.url === url && (item.id.includes('v') || Date.now() - saved.at < interests.retrieval.cacheHours * 3_600_000)) return saved.body;
        } catch { /* Cache miss. */ }
        const base = item.id.replace(/v\d+$/, '');
        if (base !== item.id) {
          const fallbackUrl = 'https://arxiv.org/abs/' + base;
          try {
            const saved = JSON.parse(await readFile(join(root, 'var', 'paper-metadata-cache', hash(fallbackUrl) + '.json'), 'utf8')) as { url: string; body: string };
            if (saved.url === fallbackUrl && base + parsePaper(saved.body, base).revisionKey === item.id) return saved.body;
          } catch { /* A cached latest version can only be reused for the same version. */ }
        }
        const body = await paced(url);
        try {
          parsePaper(body, item.id);
          writeJsonFile(file, { url, at: Date.now(), body });
        } catch { /* Invalid pages are not cached. Collection remains usable if the cache is unwritable. */ }
        return body;
      });
      const time = paper.submitted;
      assert(time?.precision === 'instant', 'Missing precise submission timestamp');
      const paperInterest = matchPaperInterest({ title: String(paper.payload.title), abstract: String(paper.payload.abstract) }, interests);
      if (!paperInterest.eligible || sectionFor(time, window) === 'future' || time.utc < lower) continue;
      records.push({ ...paper, published: time, payload: { ...paper.payload, windowBasis: 'submission',
        discoveredBy: [...new Map(item.origins.map(origin => [JSON.stringify(origin), origin])).values()],
        paperInterest: { hash: paperInterestHash(interests), ...paperInterest }, reviewDepth: 'brief' } });
    } catch (error) {
      gaps('paper-metadata', item.id, 'failed', 'https://arxiv.org/abs/' + item.id, String(error));
    }
  }
  return { records, coverage };
}

