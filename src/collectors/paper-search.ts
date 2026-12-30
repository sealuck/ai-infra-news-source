
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Collection, SourceRecord } from '../app/publication.js';
import { dailyPaperMatch, paperInterestHash, type PaperTracking } from '../app/paper-interests.js';
import { hash, writeJsonFile } from '../core/json.js';
import { sectionFor, type issueWindow } from '../core/time.js';
import { root } from '../db/connection.js';
import { plainText, readHtml, SourceHttpError } from './arxiv.js';
import { arxivApiQuery, arxivAtomPage, arxivSearchPhrases, arxivVersionRecord, arxivXmlField as field } from './arxiv-atom.js';
import { batches, verifyPaperVersions, type Announcement, type FailedLookup, type Origin, type PaperLookup } from './paper-metadata.js';
import { rssFirstVersion } from './arxiv-rss-record.js';
import { qualifiedSearchUrl, topicAtomUrl, topicSearchUrl } from './paper-topic-query.js';
import { scanCategoryUpdates } from './arxiv-updates.js';
import { arxivRssSchedule, expectedArxivRssDates } from './arxiv-schedule.js';
import { authorSearchIdentity, bindOpenAlexAuthors, bylineMatches, openAlexArxivCandidate, openAlexAuthorsPage,
  openAlexAuthorUrl, paperAuthors, signatureMatches, type AuthorProfile } from './paper-author-sources.js';

type Read = (url: string, signal?: AbortSignal) => Promise<string>;
type Window = ReturnType<typeof issueWindow>;
type Preview = { id: string; title: string; abstract: string; authors: string[]; day?: string; announceType?: string; categories?: string[] };
type LinkedRecords = { ready: Promise<unknown>; available: () => SourceRecord[] };
type SnapshotRow = Omit<Preview, 'authors'> & { authors?: string[] };
type RssSnapshot = { announced: string; url: string; rows: SnapshotRow[]; itemCount?: number };
export type PaperProgress = {
  feed?: { key: string; supplement: boolean; bylines: boolean };
  completedCategories?: string[];
  categoryPolicy?: string;
  groups?: Record<string, { stalled: number; fallback: boolean }>;
  linkPages?: string[];
};

async function savedRss(date: string): Promise<RssSnapshot | undefined> {
  try {
    const snapshot = JSON.parse(await readFile(join(root, 'var', 'paper-backtest', date + '.json'), 'utf8'));
    if (snapshot.url?.startsWith('https://rss.arxiv.org/rss/') && snapshot.announced?.slice(0, 10) === date
      && Array.isArray(snapshot.rows) && snapshot.rows.every((row: Preview) => typeof row?.id === 'string')) return snapshot;
  } catch { /* Missing, legacy or incomplete snapshot. */ }
  return undefined;
}

// A rolling feed cannot answer for an older issue. Legacy snapshots may
// lack bylines or a raw item count; preserve known truncation when present.
export function restoreRss(snapshot: RssSnapshot | undefined, categories: string[]) {
  const saved = snapshot?.url.split('/rss/')[1]?.split('+') ?? [];
  if (!snapshot || !categories.every(category => saved.includes(category))
    || !snapshot.rows.every(row => row.title && row.abstract)) return { announced: '', rows: [], itemCount: 0 };
  return { announced: snapshot.announced, itemCount: snapshot.itemCount ?? snapshot.rows.length,
    rows: snapshot.rows.map(row => ({ ...row, authors: row.authors ?? [] })) };
}

export function lowFirstVersions(count: number, history: number[]) {
  if (history.length < 3) return false;
  const median = [...history].sort((a, b) => a - b)[Math.floor(history.length / 2)];
  return median >= 30 && count * 3 < median;
}

async function unusualBatch(url: string, announced: string, rows: Preview[]) {
  const from = new Date(Date.parse(announced) - 14 * 86_400_000).toISOString();
  const first = (items: RssSnapshot['rows']) => items.filter(row => row.id.endsWith('v1')).length;
  const history: number[] = [];
  for (const date of expectedArxivRssDates({ from, until: announced }).reverse()) {
    if (date >= announced.slice(0, 10)) continue;
    const saved = await savedRss(date);
    if (saved?.url === url && saved.rows.length) history.push(first(saved.rows));
    if (history.length === 5) break;
  }
  return lowFirstVersions(first(rows), history);
}

type PaperSearch = { provider: 'topics' | 'qualified-topics'; scope: string; query: string }
  | { provider: 'arxiv'; scope: string; profiles: AuthorProfile[] }
  | { provider: 'openalex'; scope: string; profiles: AuthorProfile[]; filter: string };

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
    const announceType = field(item, 'arxiv:announce_type') || field(item, 'description').match(/Announce Type:\s*([\w-]+)/i)?.[1];
    const categories = [...item.matchAll(/<category\b[^>]*>([^<]+)<\/category>/gi)].map(m => m[1].trim());
    const authors = [...item.matchAll(/<dc:creator\b[^>]*>[\s\S]*?<\/dc:creator>/g)]
      .flatMap(([creator]) => field(creator, 'dc:creator').split(',').map(name => name.trim()).filter(Boolean));
    return id && abstract && title ? [{ id, title, abstract, announceType: announceType?.toLowerCase(), categories, authors }] : [];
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
  linkedRecords: LinkedRecords = { ready: Promise.resolve(), available: () => [] }, read: Read = readHtml,
  categories = ['cs.PL', 'cs.DC', 'cs.AR', 'cs.PF'], cacheMetadata = read === readHtml, readMetadata = read,
  reviewed?: (id: string, version: string) => boolean, deferPapers?: (reason?: 'pagination') => void, searchPages: Record<string, number> = {},
  retry?: { only?: PaperLookup[]; failed: (items: FailedLookup[]) => void; queued?: (id: string) => boolean;
    resume: boolean; progress: PaperProgress }) {
  const { interests } = tracking;
  const coverage: Collection['coverage'] = [];
  const records = new Map<string, { record: SourceRecord; origins: Origin[] }>();
  const candidates = new Map<string, { id: string; preview?: Preview; origins: Origin[] }>();
  const verified = new Map<string, SourceRecord>();
  const lower = new Date(Date.parse(window.until) - interests.retrieval.lookbackDays * 86_400_000).toISOString();
  const gaps = (source: string, scope: string, status: 'complete' | 'partial' | 'failed', cursor: string | null, error: string | null, note?: string) =>
    coverage.push({ source, scope, status, cursor, error, ...(note ? { note } : {}) });
  const match = (paper: Preview) => dailyPaperMatch(paper, interests);
  const announcements = new Map<string, Announcement>();
  const activeTopics = interests.topics.filter(topic => topic.enabled);
  const profiles = interests.channels.authors.enabled ? paperAuthors(tracking) : [];
  const matchByline = bylineMatches(profiles);
  function candidate(id: string, origin: Origin, preview?: Preview) {
    const key = id.replace(/v\d+$/, '');
    const versioned = /v\d+$/.test(id);
    if (versioned && reviewed?.(key, id.slice(key.length))) return;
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

  function consider(row: Preview, url: string) {
    const result = match(row);
    if (!result.eligible) return;
    if (interests.channels.topics.enabled) for (const scope of result.topics) {
      candidate(row.id, { channel: 'topics', scope, url }, row);
    }
    for (const profile of matchByline(row.authors)) {
      candidate(row.id, { channel: 'authors', scope: profile.name, url, evidence: 'byline' }, row);
    }
  }

  let earliestRequest = 0;
  const timeBudgetReached = new Error('Paper request time budget reached');
  const discoveryStart = Date.now();
  let stopSearchingAt = discoveryStart + 60_000;
  const paperCooldowns = new Map<string, SourceHttpError>();
  let openAlexCooldown: SourceHttpError | undefined;
  async function paced(url: string, deadline: number, timeoutMs: number, request = read) {
    const host = new URL(url).hostname;
    const cooldown = paperCooldowns.get(host);
    if (cooldown) throw new Error('等待 ' + host + ' 限流恢复，本次未发送请求');
    if (Math.max(Date.now(), earliestRequest) >= deadline) throw timeBudgetReached;
    await delay(Math.max(0, earliestRequest - Date.now()));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeBudgetReached;
    earliestRequest = Date.now() + interests.retrieval.requestIntervalMs;
    try { return await request(url, AbortSignal.timeout(Math.min(timeoutMs, remaining))); }
    catch (error) {
      if (error instanceof SourceHttpError && error.status === 429) paperCooldowns.set(host, error);
      throw error;
    }
  }
  async function readOpenAlex(url: string, deadline = stopSearchingAt) {
    if (openAlexCooldown) throw new Error('等待 OpenAlex 限流恢复，本次未发送请求');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeBudgetReached;
    try { return await read(url, AbortSignal.timeout(Math.min(6500, remaining))); }
    catch (error) {
      if (error instanceof SourceHttpError && error.status === 429) openAlexCooldown = error;
      throw error;
    }
  }
  if (retry?.only) {
    // A metadata job is independent of the rolling feed. Check today's
    // subscriptions again, but keep the original issue and exact versions.
    const remaining: PaperLookup[] = [];
    const links = interests.channels.links;
    for (const paper of retry.only) {
      const id = /^(\d{4}\.\d{4,5})(v[1-9]\d*)?$/.exec(paper.id);
      if (!interests.enabled || !id || (id[2] && reviewed?.(id[1], id[2]))) continue;
      const origins = paper.origins.filter(origin => {
        if (origin.channel === 'topics') return interests.channels.topics.enabled
          && activeTopics.some(topic => topic.id === origin.scope);
        if (origin.channel === 'authors') return profiles.some(profile => profile.name === origin.scope);
        if (!links.enabled || !links.maxPapers) return false;
        if (origin.scope === 'configured-paper') return links.paperIds.includes(paper.id);
        return (tracking.pages ?? links.pages).includes(origin.scope)
          || tracking.linkScopes.some(target => target.scope === origin.scope.toLowerCase());
      });
      if (!origins.length) continue;
      if (paper.announcement) announcements.set(paper.id, paper.announcement);
      remaining.push({ ...paper, origins });
    }
    return finish(remaining);
  }

  const progress = retry?.progress ?? {};
  const historical = retry?.resume && Date.now() >= Date.parse(window.until) + 86_400_000;
  const policy = paperInterestHash(interests);
  const resumingPages = Object.keys(progress.groups ?? {}).length > 0 ||
    Object.values(searchPages).some(next => next < interests.retrieval.maxPages);
  let useDatedTopicSearch = true;
  let usableAuthorFeed = false;
  const { dates: expectedDates, holiday } = arxivRssSchedule(window);
  if ((interests.channels.topics.enabled || profiles.length) && categories.length) {
    const rss = 'https://rss.arxiv.org/rss/' + categories.join('+');
    const feedKey = hash([window.issue, rss, policy, profiles.map(p => p.aliases)]);
    if (!expectedDates.length) {
      gaps('paper-rss', categories.join(','), 'complete', rss, null,
        (holiday ? 'arXiv 因假期调整公告时间，本期没有计划发布的 RSS。' : '本期处于 arXiv 周末公告间隔，跳过 RSS。') + (interests.channels.topics.enabled
          ? '按关键词跨分区回查近 ' + interests.retrieval.lookbackDays + ' 天。' : ''));
    } else {
      if (progress.feed?.key === feedKey) {
        useDatedTopicSearch = progress.feed.supplement;
        usableAuthorFeed = progress.feed.bylines;
        gaps('paper-rss', categories.join(','), useDatedTopicSearch ? 'partial' : 'complete', rss, null,
          useDatedTopicSearch ? '沿用本期 RSS 检查结果，继续按日期补查。' : '沿用本期已处理的 RSS 公告。');
      } else {
        try {
          const { announced, rows, itemCount } = historical
            ? restoreRss(await savedRss(expectedDates.at(-1)!), categories)
            : paperRss(await paced(rss, stopSearchingAt, 28_000));
          const currentBatch = announced > window.from && announced <= window.until;
          const unusuallySmall = cacheMetadata && currentBatch && rows.length > 0 && await unusualBatch(rss, announced, rows);
          if (currentBatch && rows.length && cacheMetadata && !historical) {
            try {
              writeJsonFile(join(root, 'var', 'paper-backtest', announced.slice(0, 10) + '.json'), {
                announced, url: rss, rows, itemCount,
              });
            } catch { /* An unavailable backtest cache must not stop paper collection. */ }
          }
          if (currentBatch) for (const row of rows) {
            if (row.announceType && announcements.get(row.id)?.type !== 'new')
              announcements.set(row.id, { announced, type: row.announceType, url: rss });
            consider(row, rss);
            if (candidates.has(row.id)) {
              const first = rssFirstVersion(row, announced, rss);
              if (first) verified.set(row.id, first);
            }
          }
          const coverageNote = historical && !currentBatch ? '本期没有可用的 RSS 快照，按日期补查'
            : !currentBatch ? 'RSS 批次不属于当期，已按日期补查'
            : !itemCount ? '当期 RSS 返回空列表，已按日期补查'
            : !rows.length ? '当期 RSS 记录缺少可解析的论文信息，已按日期补查'
            : itemCount >= 2000 ? 'RSS reached the 2000-item limit; retaining usable entries and supplementing with dated search'
            : rows.length < itemCount ? 'Some RSS entries lacked usable metadata; supplementing with dated search'
            : expectedDates.length > 1 ? 'The edition spans more than one scheduled RSS batch; supplementing with dated search'
            : unusuallySmall ? '当期 RSS 首版论文数低于近期同分区中位数的三分之一，按日期补查'
            : null;
          useDatedTopicSearch = coverageNote !== null;
          usableAuthorFeed = !useDatedTopicSearch && rows.every(row => row.authors.length > 0);
          if (historical || !useDatedTopicSearch || itemCount >= 2000)
            progress.feed = { key: feedKey, supplement: useDatedTopicSearch, bylines: usableAuthorFeed };
          const note = historical ? (currentBatch ? '复用历史 RSS 快照，共 ' + rows.length + ' 条。' : '已跳过滚动 RSS。')
            : '已读取当期 RSS，共 ' + rows.length + ' 条。';
          gaps('paper-rss', categories.join(','), useDatedTopicSearch ? 'partial' : 'complete', rss, coverageNote, note);
        } catch (error) { gaps('paper-rss', categories.join(','), 'failed', rss, String(error)); }
      }
      if (useDatedTopicSearch && ((interests.channels.topics.enabled && activeTopics.length) || profiles.length)) {
        // Even a successful API scan is not an announcement. Recheck the feed
        // later for delayed papers and cross-listings, using the original issue.
        if (!historical && progress.feed?.key !== feedKey) deferPapers?.();
        // Only an abnormal RSS batch needs the larger budget. Within the
        // 100 s discovery deadline, reserve 10 s for other searches and
        // another 10 s for linked pages even if paging takes the full 80 s.
        stopSearchingAt = discoveryStart + 90_000;
        const reuseScan = (historical || resumingPages || progress.feed?.key === feedKey)
          && (!progress.categoryPolicy || progress.categoryPolicy === policy);
        const completed = new Set(reuseScan ? progress.completedCategories : []);
        const missing = categories.filter(category => !completed.has(category));
        if (completed.size) gaps('paper-updates', [...completed].join(','), 'complete', null, null, '沿用本期已查完的分区。');
        if (missing.length) {
          const updates = await scanCategoryUpdates(missing, window.until,
            url => paced(url, discoveryStart + 80_000, 20_000), (paper, url) => {
              consider({ ...paper, day: (paper.updated ?? paper.submitted).slice(0, 10) }, url);
              if (!candidates.has(paper.id)) return;
              const record = arxivVersionRecord(paper);
              if (record) verified.set(paper.id, record);
            });
          if (!updates.error) {
            progress.completedCategories = [...new Set([...completed, ...missing])];
            progress.categoryPolicy = policy;
          }
          gaps('paper-updates', missing.join(','),
            updates.error ? (updates.pages ? 'partial' : 'failed') : 'complete', updates.cursor, updates.error,
            '按最后更新时间回查 48 小时，读取 ' + updates.pages + ' 页，窗口内 ' + updates.count + ' 个论文版本。');
        }
      }
    }
  }

  const quoted = (terms: string[]) => terms.map(term => '"' + term.replace(/"/g, ' ') + '"').join(' OR ');
  const topicTerms = new Map<string, { value: string; topics: Set<string> }>();
  const topicGroups: PaperSearch[] = [];
  if (interests.channels.topics.enabled && useDatedTopicSearch) {
    for (const topic of activeTopics) {
      // A generic keyword can fill a whole search page unless recall includes its context.
      if (topic.terms.length === 1 && /^[a-z]+$/i.test(topic.terms[0]) && topic.requiresAny?.length) {
        const query = arxivSearchPhrases(topic.terms) + ' AND ' + arxivSearchPhrases(topic.requiresAny);
        topicGroups.push({ provider: 'qualified-topics', scope: topic.id, query });
        continue;
      }
      for (const term of topic.terms) {
        const key = term.toLowerCase();
        const item = topicTerms.get(key) ?? { value: term, topics: new Set() };
        item.topics.add(topic.id);
        topicTerms.set(key, item);
      }
    }
  }
  const terms = [...topicTerms.values()];
  const parentTopics = new Set(activeTopics.filter(topic => activeTopics.some(child => child.id.startsWith(topic.id + '/')))
    .map(topic => topic.id));
  const broadTerms = new Set(terms.filter(term => [...term.topics].every(id => parentTopics.has(id))));
  const specificTerms = terms.filter(term => !broadTerms.has(term));
  // Parent-only terms get their own search pages, keeping generic hits from filling specific directions' result pages.
  const topicBatches = [...batches(specificTerms, 16), ...batches([...broadTerms], 16)];
  for (const [index, batch] of topicBatches.entries()) {
    const topics = [...new Set(batch.flatMap(term => [...term.topics]))];
    const scope = topics.join(', ') + (topicBatches.length > 1 ? ' · batch ' + (index + 1) : '');
    topicGroups.push({ provider: 'topics', scope, query: quoted(batch.map(term => term.value)) });
  }
  // Rotate large profiles so the same last queries aren't starved by timeouts.
  if (topicGroups.length > 5) {
    const offset = Math.floor(Date.parse(window.until) / 86_400_000) % topicGroups.length;
    topicGroups.push(...topicGroups.splice(0, offset));
  }
  let pagesRemaining = 14;
  const anchorProfiles = new Set<AuthorProfile>(profiles.filter(profile => !authorSearchIdentity(profile) && profile.anchorPaper));
  const anchors = [...new Set([...anchorProfiles].map(profile => profile.anchorPaper!))];
  const identityDeadline = Math.min(stopSearchingAt, Date.now() + 7000);
  for (const batch of batches(anchors, 50)) {
    if (openAlexCooldown || Date.now() >= identityDeadline || pagesRemaining <= 0) break;
    const url = openAlexAuthorUrl('doi:' + batch.map(id => 'https://doi.org/10.48550/arxiv.' + id).join('|'), 0, 50);
    pagesRemaining--;
    try { bindOpenAlexAuthors(profiles, openAlexAuthorsPage(await readOpenAlex(url, identityDeadline)).works); }
    catch (error) { gaps('paper-authors-openalex-id', batch.join(', '), 'failed', url, String(error)); }
  }

  const openAlexGroups: PaperSearch[] = [];
  for (const [field, known] of [['author.id', profiles.filter(profile => profile.openAlexId)],
    ['authorships.author.orcid', profiles.filter(profile => !profile.openAlexId && profile.orcid)]] as const) {
    for (const group of batches(known, 25)) {
      const values = [...new Set(group.map(profile => (profile.openAlexId ? '' : 'https://orcid.org/') + authorSearchIdentity(profile)))];
      openAlexGroups.push({ provider: 'openalex', profiles: group, scope: group.map(profile => profile.name).join(', '),
        filter: field + ':' + values.join('|') + ',has_arxiv:true,from_publication_date:' + lower.slice(0, 10)
          + ',to_publication_date:' + window.until.slice(0, 10) });
    }
  }

  const scheduledArxiv = new Set<AuthorProfile>();
  function arxivSearches(authors: AuthorProfile[]): PaperSearch[] {
    const additions = authors.filter(profile => !scheduledArxiv.has(profile));
    for (const profile of additions) scheduledArxiv.add(profile);
    return batches(additions, 5).map(group => ({ provider: 'arxiv', profiles: group, scope: group.map(profile => profile.name).join(', ') }));
  }
  const authorGroups = arxivSearches(profiles.filter(profile => openAlexCooldown ||
    !authorSearchIdentity(profile) && (!usableAuthorFeed || profile.configured)));
  const rssOnly = profiles.filter(profile => !authorSearchIdentity(profile) && !scheduledArxiv.has(profile));
  if (rssOnly.length) gaps('paper-authors-rss', rssOnly.map(profile => profile.name).join(', '), 'partial', null,
    '按已订阅的 RSS 板块匹配论文署名，板块以外的投稿未通过作者索引补查。');

  // Keep offsets for the full query identity. The old /search/ endpoint
  // ignored the dates, so those offsets cannot index the new result set.
  const searchPageSize = Math.min(interests.retrieval.pageSize, 50);
  const maxPages = interests.retrieval.maxPages;
  const previous = { ...searchPages };
  for (const key of Object.keys(searchPages)) delete searchPages[key];
  const startSearch = (search: PaperSearch) => {
    const key = hash([window.issue, lower, searchPageSize, maxPages, search,
      ...(search.provider === 'topics' ? ['advanced-date-v1'] : [])]);
    const next = previous[key] ?? 0;
    const saved = progress.groups?.[key];
    // Older checkpoints use maxPages as a completion marker. An unfinished
    // query has an explicit group state, even when its offset passes that mark.
    const complete = !saved && next >= maxPages;
    const topic = search.provider === 'topics' || search.provider === 'qualified-topics';
    const limit = topic ? next + maxPages : maxPages;
    return { ...search, key, topic, limit, start: next, page: next, complete, done: complete, retried: false,
      fallback: saved?.fallback ?? false, stalled: saved?.stalled ?? 0,
      incomplete: false, cursor: null as string | null, error: null as string | null };
  };
  const searches = Array.from({ length: Math.max(topicGroups.length, authorGroups.length, openAlexGroups.length) }, (_, index) =>
    [openAlexGroups[index], topicGroups[index], authorGroups[index]]).flat().filter(search => search !== undefined).map(startSearch);
  type Search = typeof searches[number];
  const isWeb = (search: Search) => search.provider === 'topics' ? !search.fallback :
    search.provider === 'qualified-topics' && search.fallback;
  const searchCooldown = (search: Search) => search.provider === 'openalex' ? openAlexCooldown
    : paperCooldowns.get(isWeb(search) ? 'arxiv.org' : 'export.arxiv.org');
  const pending = (search: Search) => !search.done && search.page < search.limit
    && !searchCooldown(search);
  paging: while (pagesRemaining > 0 && Date.now() < stopSearchingAt && searches.some(pending)) {
    for (const search of searches.filter(pending).sort((a, b) => a.stalled - b.stalled || a.page - b.page)) {
      if (pagesRemaining <= 0 || Date.now() >= stopSearchingAt) break;
      if (!pending(search)) continue;
      pagesRemaining--;
      try {
        let result: { total: number; size: number; entries: number };
        if (search.provider === 'openalex') {
          const url = openAlexAuthorUrl(search.filter, search.page, searchPageSize);
          search.cursor = url;
          const page = openAlexAuthorsPage(await readOpenAlex(url));
          result = { total: page.total, size: page.works.length, entries: page.works.length };
          for (const work of page.works) {
            const hit = openAlexArxivCandidate(work, search.profiles);
            if (!hit) { search.incomplete = true; continue; }
            if (!match(hit.row).eligible && hit.row.abstract) continue;
            for (const profile of hit.profiles) candidate(hit.row.id, { channel: 'authors', scope: profile.name, url: hit.url,
              evidence: 'openalex-author', authorId: authorSearchIdentity(profile),
              ...(anchorProfiles.has(profile) && { anchorPaper: profile.anchorPaper }) }, hit.row);
          }
        } else if (search.provider === 'arxiv') {
          const date = (value: string) => value.slice(0, 16).replace(/[^\d]/g, '');
          const names = [...new Set(search.profiles.flatMap(profile => profile.aliases))];
          const searchQuery = '(' + names.map(name => 'au:"' + name.replace(/["\\]/g, ' ') + '"').join(' OR ') + ')'
            + ' AND submittedDate:[' + date(lower) + ' TO ' + date(window.until) + ']';
          const url = arxivApiQuery({ search_query: searchQuery, sortBy: 'submittedDate', sortOrder: 'descending',
            start: String(search.page * searchPageSize), max_results: String(searchPageSize) });
          search.cursor = url;
          const page = arxivAtomPage(await paced(url, stopSearchingAt, 9000));
          result = { total: page.total, size: page.papers.length, entries: page.entries };
          for (const paper of page.papers) {
            if (!match(paper).eligible) continue;
            for (const profile of matchByline(paper.authors)) if (search.profiles.includes(profile)) {
              candidate(paper.id, { channel: 'authors', scope: profile.name, url, evidence: 'byline' },
                { ...paper, day: paper.submitted.slice(0, 10) });
            }
          }
        } else if (!isWeb(search)) {
          const url = topicAtomUrl(search.query, lower, window.until, search.page * searchPageSize, searchPageSize);
          search.cursor = url;
          const page = arxivAtomPage(await paced(url, stopSearchingAt, 9000));
          result = { total: page.total, size: page.papers.length, entries: page.entries };
          for (const row of page.papers) for (const scope of match(row).topics) {
            candidate(row.id, { channel: 'topics', scope, url }, { ...row, day: row.submitted.slice(0, 10) });
            const record = arxivVersionRecord(row);
            if (record && candidates.has(row.id) && !verified.has(row.id)) verified.set(row.id, record);
          }
        } else {
          const buildUrl = search.provider === 'topics' ? topicSearchUrl : qualifiedSearchUrl;
          const url = buildUrl(search.query, lower, window.until, search.page * searchPageSize, searchPageSize);
          search.cursor = url;
          const page = paperSearchPage(await paced(url, stopSearchingAt, 18_000));
          result = { total: page.total, size: page.rows.length, entries: page.size };
          for (const row of page.rows) {
            if (row.day && (row.day > window.until.slice(0, 10) || row.id.endsWith('v1') && row.day < lower.slice(0, 10))) continue;
            for (const scope of match(row).topics) {
              candidate(row.id, { channel: 'topics', scope, url }, row);
            }
          }
        }
        if (search.topic && result.size < result.entries)
          throw new Error('Incomplete arXiv search page, retrying at the same offset');
        search.page++;
        search.error = null;
        search.incomplete ||= result.size < result.entries;
        search.done = Number.isFinite(result.total) ? search.page * searchPageSize >= result.total : result.entries < searchPageSize;
      } catch (error) {
        // Pacing can consume the last seconds before a request is even sent.
        // Leave this page pending instead of treating the query as finished.
        if (error === timeBudgetReached) break paging;
        const canRetry = !search.retried && error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
        search.retried ||= canRetry;
        search.done = !canRetry;
        search.error = String(error);
        if (search.provider === 'openalex' && !canRetry) {
          const fallback = openAlexCooldown ? openAlexGroups.flatMap(group => group.provider === 'openalex' ? group.profiles : []) : search.profiles;
          searches.push(...arxivSearches(fallback).map(startSearch));
        }
      }
    }
  }
  const nextGroups: NonNullable<PaperProgress['groups']> = {};
  let morePages = false;
  for (const search of searches) {
    const cooldown = !search.done && searchCooldown(search);
    const finished = (!search.topic && search.page >= maxPages) || (search.done && !search.error);
    const stalled = !finished && search.page === search.start && search.error ? search.stalled + 1 :
      search.page !== search.start ? 0 : search.stalled;
    const switchSource = search.topic && stalled >= 2;
    // Web and Atom results are ordered independently. Restart just the
    // affected query on a switch; version evidence is deduplicated downstream.
    searchPages[search.key] = finished ? maxPages : switchSource ? 0 : search.page;
    if (!finished) {
      morePages = true;
      nextGroups[search.key] = switchSource ? { stalled: 0, fallback: !search.fallback } : { stalled, fallback: search.fallback };
    }
    const unfinished = cooldown ? 'Rate limit paused further searches'
      : Date.now() >= stopSearchingAt ? 'Search time exhausted; remaining time reserved for paper metadata'
      : 'Search page budget reached';
    const pageLimit = search.page >= search.limit && !search.done;
    const error = [search.error, search.incomplete ? 'Some search results lacked usable paper or author metadata' : null,
      pageLimit ? 'Search page limit reached' : search.done ? null : unfinished,
      search.provider === 'openalex' ? 'OpenAlex indexing and publication dates may lag arXiv announcements or revisions'
        : 'Dated search cannot guarantee discovery of all revisions or unannounced submissions'].filter(Boolean).join(' | ');
    const source = search.provider === 'arxiv' ? 'paper-authors'
      : search.provider === 'openalex' ? 'paper-authors-openalex' : 'paper-topics';
    if (search.complete) continue;
    coverage.push({ source, scope: search.scope, status: search.page ? 'partial' : 'failed', cursor: search.cursor, error,
      progress: { group: search.key, page: search.page, done: finished, stalled, fallback: search.fallback, switched: switchSource },
      ...(switchSource && { note: '连续两轮未推进，下一轮切换检索接口。' }) });
  }
  progress.groups = nextGroups;
  if (morePages) deferPapers?.('pagination');

  if (interests.channels.links.enabled) {
    const wait = new AbortController();
    try {
      const complete = await Promise.race([
        linkedRecords.ready.then(() => true),
        delay(Math.max(0, stopSearchingAt - Date.now()), false, { signal: wait.signal }),
      ]);
      if (!complete) gaps('paper-links', 'seed-sources', 'partial', null, 'Using linked sources received before the paper metadata deadline');
    } catch (error) {
      gaps('paper-links', 'seed-sources', 'failed', null, String(error));
    } finally {
      wait.abort();
    }
    const seeds = linkedRecords.available();
    const linked = new Map<string, Origin[]>();
    function link(id: string, scope: string, url: string) {
      const origins = linked.get(id) ?? [];
      origins.push({ channel: 'links', scope, url });
      linked.set(id, origins);
    }
    for (const id of interests.channels.links.paperIds) link(id, 'configured-paper', 'https://arxiv.org/abs/' + id);
    for (const record of seeds) {
      if (!tracking.linkScopes.some(scope => scope.source === record.source && scope.scope === record.scope.toLowerCase())) continue;
      for (const id of linkedArxivIds([record.payload.text, record.payload.body, record.payload.links].flat().join(' '))) link(id, record.scope, record.url);
    }
    const stopLinkPagesAt = Math.min(stopSearchingAt + 10_000, Date.now() + 8000);
    for (const page of tracking.pages ?? interests.channels.links.pages) {
      if (progress.linkPages?.includes(hash(page))) continue;
      const remaining = stopLinkPagesAt - Date.now();
      if (remaining <= 0) {
        gaps('paper-link-page', page, 'partial', null, 'Link page time exhausted; remaining time reserved for paper metadata');
        continue;
      }
      try {
        const hostname = new URL(page).hostname;
        const direct = hostname === 'arxiv.org' || hostname.endsWith('.arxiv.org');
        const html = direct ? await paced(page, stopLinkPagesAt, remaining) : await read(page, AbortSignal.timeout(remaining));
        for (const id of linkedArxivIds(html)) link(id, page, page);
        (progress.linkPages ??= []).push(hash(page));
        gaps('paper-link-page', page, 'complete', null, null);
      } catch (error) { gaps('paper-link-page', page, 'failed', page, String(error)); }
    }
    for (const [id, origins] of [...linked].slice(0, interests.channels.links.maxPapers)) for (const origin of origins) candidate(id, origin);
    if (linked.size > interests.channels.links.maxPapers) gaps('paper-links', 'configured-sources', 'partial', null, 'Linked paper budget reached: ' + linked.size);
  }

  const ranked = [...candidates.values()].map(item => {
    const authors = item.origins.filter(origin => origin.channel === 'authors');
    const configured = item.origins.some(origin => origin.scope === 'configured-paper');
    const relevance = item.preview ? match(item.preview).score : 0;
    const score = relevance + Number(configured || authors.length > 0) * 10
      + Number(item.preview?.day === window.from.slice(0, 10)) * 4
      + Number(item.origins.some(origin => origin.channel === 'links'));
    return { item, configured, score };
  }).sort((left, right) => right.score - left.score
    || (right.item.preview?.day ?? '').localeCompare(left.item.preview?.day ?? '') || right.item.id.localeCompare(left.item.id));
  const discoveryCoverage = new Set<string>();
  const representatives = ranked.filter(({ item }) => {
    const scopes = item.origins.filter(origin => origin.channel !== 'links').map(origin => origin.channel + ':' + origin.scope);
    const fillsGap = scopes.some(scope => !discoveryCoverage.has(scope));
    for (const scope of scopes) discoveryCoverage.add(scope);
    return fillsGap;
  });
  const shortlisted = [...new Set([...ranked.filter(entry => entry.configured), ...representatives, ...ranked])].map(entry => entry.item);
  return finish(shortlisted.filter(item => verified.has(item.id) || !retry?.queued?.(item.id))
    .map(({ id, origins }) => ({ id, origins, announcement: announcements.get(id) })));

  async function finish(shortlisted: PaperLookup[]) {
    const failures = await verifyPaperVersions(shortlisted, verified,
      url => paced(url, Number.POSITIVE_INFINITY, 12_000, readMetadata), cacheMetadata, coverage);
    if (failures.length) retry?.failed(failures);

    // A dated hit may have first appeared in an earlier RSS batch. Never infer
    // announcement time from a submission date, cross-listing or bare v1.
    const unresolvedDates = new Set([...verified.values()].filter(r => r.revisionKey === 'v1'
      && announcements.get(r.externalId + r.revisionKey)?.type !== 'new').map(r => r.externalId + r.revisionKey));
    if (cacheMetadata && unresolvedDates.size) for (const date of expectedArxivRssDates({ from: lower, until: window.until })) {
      const snapshot = await savedRss(date);
      if (!snapshot || snapshot.announced > window.until) continue;
      for (const row of snapshot.rows) if (row.announceType === 'new' && unresolvedDates.delete(row.id))
        announcements.set(row.id, { announced: snapshot.announced, type: 'new', url: snapshot.url });
      if (!unresolvedDates.size) break;
    }
    for (const item of shortlisted) {
      const paper = verified.get(item.id);
      if (!paper) continue;
      const time = paper.submitted;
      if (reviewed?.(paper.externalId, paper.revisionKey)) continue;
      const paperInterest = dailyPaperMatch({ title: String(paper.payload.title), abstract: String(paper.payload.abstract) }, interests);
      const announcement = announcements.get(paper.externalId + paper.revisionKey);
      const first = announcement?.type === 'new' && paper.revisionKey === 'v1'
        && (time?.precision === 'instant' ? time.utc <= announcement.announced : paper.payload.metadataSource === 'rss');
      if (!paperInterest.eligible) continue;
      if (time?.precision === 'instant') {
        if (sectionFor(time, window) === 'future' || (!first && time.utc < lower)) continue;
      } else if (!first) continue;
      const officialAuthors = Array.isArray(paper.payload.authors) ? paper.payload.authors.filter(name => typeof name === 'string') : [];
      const verifiedByline = matchByline(officialAuthors);
      const origins = item.origins.filter(origin => {
        if (origin.channel !== 'authors') return true;
        if (!origin.authorId) return [...verifiedByline].some(profile => profile.name === origin.scope);
        // An identity resolved via an anchor paper is not in the saved user
        // profile. Only reuse it if the same anchor and byline still match.
        return profiles.some(profile => {
          const identity = authorSearchIdentity(profile);
          return profile.name === origin.scope && signatureMatches(profile, officialAuthors)
            && (identity ? identity === origin.authorId : !!origin.anchorPaper && profile.anchorPaper === origin.anchorPaper);
        });
      });
      if (origins.length < item.origins.length) gaps('paper-authors-evidence', item.id, 'partial', paper.url,
        'arXiv 官方署名与发现来源不一致，未关联到该作者关注。');
      if (!origins.length) continue;
      const key = paper.externalId + paper.revisionKey;
      const known = records.get(key);
      if (known) known.origins.push(...origins);
      else records.set(key, { origins, record: { ...paper,
        published: first ? { precision: 'instant', utc: announcement.announced } : time ?? paper.published,
        payload: { ...paper.payload, ...(announcement && { rssAnnouncement: announcement }), windowBasis: first ? 'announcement' : 'submission',
        paperInterest: { hash: paperInterestHash(interests), ...paperInterest }, reviewDepth: 'brief' } } });
    }
    return { records: [...records.values()].map(({ record, origins }) => ({ ...record, payload: { ...record.payload,
      discoveredBy: [...new Map(origins.map(origin => [JSON.stringify(origin), origin])).values()] } })), coverage };
  }
}
