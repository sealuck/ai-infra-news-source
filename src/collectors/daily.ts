import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Collection, SourceRecord } from '../app/publication.js';
import { sectionFor, utcInstant, type issueWindow, type TimeEvidence } from '../core/time.js';
import { decodeHtml, discover, fetchPaper, plainText, readHtml, SourceHttpError } from './arxiv.js';
import { collectInterestPapers } from './paper-search.js';
import type { PaperTracking } from '../app/paper-interests.js';

type Window = ReturnType<typeof issueWindow>;
type Json = Record<string, unknown>;
type Read = (url: string) => Promise<string>;
type Coverage = Collection['coverage'][number];
type AddRecord = (record: SourceRecord) => void;

export interface Sources {
  repositories: string[];
  releaseRepositories?: string[];
  releaseUrls?: string[];
  paperCategories?: string[];
  githubAuthors?: string[];
  accounts: string[];
  mirrors: string[];
  categories: string[];
  paperAuthors: string[];
  feeds: { name: string; url: string }[];
  modelPublishers: string[];
  paperTracking?: PaperTracking;
}

function object(value: unknown): Json {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'Expected source object');
  return value as Json;
}

function asText(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function timestamp(value: unknown): TimeEvidence | null {
  const raw = asText(value).replace(/\s+(?:UTC|GMT)$/i, ' +0000');
  if (!raw) return null;
  try { return { precision: 'instant', utc: utcInstant(raw) }; }
  catch { return null; }
}

function sourceRecord(source: string, scope: string, externalId: string, url: string, published: TimeEvidence,
  payload: Json, revisionKey = '1'): SourceRecord {
  const link = new URL(url);
  assert(link.protocol === 'https:' && !link.username && !link.password, 'Invalid evidence link');
  return { source, scope, externalId, revisionKey, url: link.href, published, submitted: null, payload };
}

function readJson(read: Read, url: string): Promise<unknown> {
  return read(url).then(body => JSON.parse(body));
}

function grouped<T>(items: T[], size: number) {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

async function bounded<T>(items: T[], task: (item: T) => Promise<void>, concurrency = 4) {
  for (const group of grouped(items, concurrency)) await Promise.all(group.map(task));
}

function inWindow(time: TimeEvidence | null, window: Window): time is Extract<TimeEvidence, { precision: 'instant' }> {
  return time?.precision === 'instant' && sectionFor(time, window) === 'new';
}

export function parseMirror(html: string) {
  const posts = [...html.matchAll(/<div class="timeline-item[\s\S]*?(?=<div class="timeline-item|<div class="show-more|$)/g)].flatMap(([block]) => {
    const post = block.match(/class="tweet-link"[^>]*href="\/([A-Za-z0-9_]+)\/status\/(\d+)["#?]/);
    if (!post) return [];
    const value = Number((BigInt(post[2]) >> 22n) + 1288834974657n);
    if (!Number.isSafeInteger(value)) return [];
    return [{ author: post[1], id: post[2], instant: new Date(value).toISOString(),
      pinned: /pinned(?:-icon)?|Pinned Tweet/.test(block.split(/class="tweet-content/)[0]), repost: /retweet-header/.test(block),
      reply: /replying-to/.test(block), mirrorTime: block.match(/class="tweet-date"[\s\S]*?title="([^"]+)"/)?.[1] ?? null }];
  });
  const next = html.match(/<div class="show-more"[^>]*>\s*<a[^>]*href="([^"]*)cursor=[^"]*"/)?.[0].match(/href="([^"]+)"/)?.[1];
  return { posts, next: next ? decodeHtml(next) : null };
}

async function timeline(account: string, mirrors: string[], window: Window, read: Read, add: AddRecord) {
  assert(/^[a-zA-Z0-9_]{1,15}$/.test(account), 'Invalid handle');
  const failures: string[] = [];
  for (const mirror of mirrors) {
    const origin = new URL(mirror);
    assert(origin.protocol === 'https:', 'Expected HTTPS mirror');
    let cursor: string | null = new URL('/' + account, origin).href;
    const visited = new Set<string>();
    const ids = new Set<string>();
    let verified = 0;
    let verificationFailures = 0;
    try {
      while (cursor && visited.size < 5 && !visited.has(cursor)) {
        const page: string = cursor;
        visited.add(page);
        const { posts, next } = parseMirror(await read(page));
        assert(posts.length > 0, 'No parseable timeline');
        const owns = posts.filter(post => !post.repost && post.author.toLowerCase() === account.toLowerCase());
        await bounded(owns.filter(post => post.instant >= window.from && post.instant < window.until), async post => {
          if (ids.has(post.id)) return;
          ids.add(post.id);
          try {
            const verifyUrl = 'https://api.fxtwitter.com/' + post.author + '/status/' + post.id;
            const reply = object(await readJson(read, verifyUrl));
            const tweet = object(reply.tweet);
            const author = object(tweet.author);
            const handle = asText(author.screen_name);
            assert(typeof tweet.text === 'string', 'Missing verified post text');
            assert(asText(tweet.id) === post.id && handle.toLowerCase() === post.author.toLowerCase(), 'FxTwitter identity mismatch');
            assert(typeof tweet.created_timestamp === 'number' && Number.isFinite(tweet.created_timestamp), 'Missing FxTwitter timestamp');
            const published = timestamp(new Date(tweet.created_timestamp * 1000).toISOString());
            assert(inWindow(published, window) && published.utc.slice(0, 16) === post.instant.slice(0, 16), 'FxTwitter timestamp mismatch');
            add(sourceRecord('x', account, post.id, 'https://x.com/' + handle + '/status/' + post.id, published,
              { author: handle, name: author.name, text: tweet.text, raw_text: tweet.raw_text, urls: tweet.urls,
                reply: post.reply, quote: tweet.quote, media: tweet.media,
                mirrorPage: page, mirrorTime: post.mirrorTime, verifiedAt: new Date().toISOString(), verifyUrl }));
            verified++;
          } catch { verificationFailures++; }
        });
        if (owns.some(post => !post.pinned && post.instant < window.from)) {
          return verificationFailures ? { cursor: page, error: 'FxTwitter verification failed for ' + verificationFailures + ' posts' } : {};
        }
        const href: URL | null = next ? new URL(next, page) : null;
        cursor = href?.origin === origin.origin && href.pathname === '/' + account ? href.href : null;
      }
      failures.push(origin.hostname + ': timeline did not reach the cutoff');
    } catch (error) { failures.push(origin.hostname + ': ' + String(error)); }
    if (verified) return { cursor, error: failures.join(' · ') };
  }
  throw new Error(failures.join(' · '));
}

function xmlField(item: string, tag: string) {
  return item.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i'))?.[1];
}

function unbox(value = '') { return value.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1'); }

export async function scanDaily(sources: Sources, window: Window, limit: number, transport: Read = readHtml) {
  const records: SourceRecord[] = [];
  const coverage: Coverage[] = [];
  const started = performance.now();
  const deadline = AbortSignal.timeout(100_000);
  const requests: Record<string, number> = {};
  const retries: Record<string, number> = {};
  const cooldowns = new Map<string, { until: number; error: SourceHttpError }>();
  const read: Read = async url => {
    const host = new URL(url).hostname;
    let attempted = false;
    async function attempt() {
      if (deadline.aborted) throw new Error('Daily request time budget reached at ' + url);
      const cooldown = cooldowns.get(host);
      if (cooldown && cooldown.until > Date.now()) throw cooldown.error;
      attempted = true;
      requests[host] = (requests[host] ?? 0) + 1;
      try { return await (transport === readHtml ? readHtml(url, deadline) : transport(url)); }
      catch (error) {
        if (error instanceof SourceHttpError && (error.status === 429 || (error.status === 403 && error.retryAfterMs !== undefined))) {
          const wait = error.retryAfterMs ?? 3000;
          cooldowns.set(host, { until: Date.now() + wait, error });
        }
        throw error;
      }
    }
    try { return await attempt(); }
    catch (error) {
      if (!attempted || deadline.aborted) throw error;
      const pause = error instanceof SourceHttpError ? error.retryAfterMs ?? (error.status === 429 ? 3000 : 500) : 500;
      const wait = host.endsWith('arxiv.org') ? Math.max(pause, 3000) : pause;
      const transient = error instanceof SourceHttpError ? error.status === 429 || error.status >= 500
        : error instanceof Error && ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name);
      if (!transient || wait > 4000 || (retries[host] ?? 0) >= 2) throw error;
      retries[host] = (retries[host] ?? 0) + 1;
      await delay(wait);
      return attempt();
    }
  };
  const add: AddRecord = record => { records.push(record); };
  type Gap = { cursor?: string | null; error?: string };
  async function scan(source: string, scope: string, task: () => Promise<Gap | void>) {
    try {
      const result = await task();
      coverage.push({ source, scope, status: result?.error ? 'partial' : 'complete', cursor: result?.cursor ?? null, error: result?.error ?? null });
    } catch (error) {
      coverage.push({ source, scope, status: 'failed', cursor: null, error: String(error) });
    }
  }

  const api = 'https://api.github.com';
  function release(item: Json, repo: string, url: string) {
    const time = timestamp(item.published_at);
    if (!inWindow(time, window) || item.draft) return;
    const tag = asText(item.tag_name);
    assert(tag, 'Missing GitHub release tag');
    add(sourceRecord('github-release', repo, repo.toLowerCase() + '@' + tag, asText(item.html_url), time,
      { title: asText(item.name) || tag, author: object(item.author).login, body: item.body, prerelease: item.prerelease, api: url }));
  }
  const publications = bounded(sources.releaseRepositories ?? [], repo => scan('github-release', repo, async () => {
    const url = api + '/repos/' + repo + '/releases?per_page=30';
    const list = await readJson(read, url);
    assert(Array.isArray(list), 'Invalid GitHub release response');
    let lowerBound = list.length < 30;
    for (const item of list.map(object)) {
      const time = timestamp(item.published_at);
      if (time?.precision === 'instant' && time.utc < window.from) lowerBound = true;
      release(item, repo, url);
    }
    return lowerBound ? undefined : { cursor: url, error: 'Release list limit reached' };
  }));

  const highVolume: string[] = sources.repositories.filter(repo => repo === 'llvm/llvm-project');
  const searchGroups = [...highVolume.map(repo => [repo]), ...grouped(sources.repositories.filter(repo => !highVolume.includes(repo)), 5)];
  const searchMerges = (scope: string, qualifiers: string, accept: (repo: string, author: string) => boolean, advanced = false) => scan('github-pr', scope, async () => {
    const githubTime = (utc: string) => utc.slice(0, 19) + '+00:00';
    const date = githubTime(window.from) + '..' + githubTime(window.until);
    const query = qualifiers + ' is:pr is:merged merged:' + date;
    for (let page = 1; page <= 2; page++) {
      const url = api + '/search/issues?q=' + encodeURIComponent(query) + '&sort=updated&order=desc&per_page=100&page=' + page
        + (advanced ? '&advanced_search=true' : '');
      let data: Json;
      try { data = object(await readJson(read, url)); }
      catch (error) {
        if (page === 1) throw error;
        return { cursor: url, error: String(error) };
      }
      assert(Array.isArray(data.items) && typeof data.total_count === 'number', 'Invalid GitHub search response');
      let missingTimestamp = 0;
      for (const item of data.items.map(object)) {
        const link = asText(item.html_url);
        const identity = link.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i);
        if (!identity) continue;
        const author = asText((item.user as Json | null)?.login);
        if (!accept(identity[1], author)) continue;
        const time = timestamp(object(item.pull_request).merged_at);
        if (!time) missingTimestamp++;
        if (!inWindow(time, window)) continue;
        add(sourceRecord('github-pr', identity[1], identity[1].toLowerCase() + '#' + identity[2], link, time,
          { title: item.title, author, body: item.body, api: url }));
      }
      if (data.incomplete_results || missingTimestamp) return { cursor: url, error: 'GitHub supplied incomplete search results or missing merge timestamps' };
      if (data.total_count <= page * 100) return;
      if (page === 2) return { cursor: url, error: 'GitHub search page limit reached' };
    }
    return;
  });
  const merges = bounded(searchGroups, repos => searchMerges(repos.join(','), repos.map(repo => 'repo:' + repo).join(' '),
    repo => repos.some(value => value.toLowerCase() === repo.toLowerCase())), 2);
  const authorMerges = merges.then(() => bounded(grouped(sources.githubAuthors ?? [], 5), authors => {
    const byLogin = new Set(authors.map(author => author.toLowerCase()));
    const qualifiers = authors.map(author => 'author:' + author);
    return searchMerges('authors:' + authors.join(','), '(' + qualifiers.join(' OR ') + ')',
      (_repo, login) => byLogin.has(login.toLowerCase()), true);
  }, 2));

  const social = bounded(sources.accounts, account => scan('x', account, () => timeline(account, sources.mirrors, window, read, add)));

  const feeds = bounded(sources.feeds, feed => scan('official-feed', feed.name, async () => {
    const body = await read(feed.url);
    const items = [...body.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
    assert(items.length, 'No parseable feed entries');
    let lowerBound = false;
    for (const [, , entry] of items) {
      const published = timestamp(unbox(xmlField(entry, 'pubDate') ?? xmlField(entry, 'published') ?? xmlField(entry, 'dc:date')));
      if (published?.precision === 'instant' && published.utc < window.from) lowerBound = true;
      if (!inWindow(published, window)) continue;
      const link = unbox(xmlField(entry, 'link')) || entry.match(/<link\b[^>]*href="([^"]+)"/)?.[1] || '';
      const url = new URL(decodeHtml(link), feed.url).href;
      const description = unbox(xmlField(entry, 'description') ?? xmlField(entry, 'summary') ?? xmlField(entry, 'content:encoded'));
      const links = decodeHtml(description).match(/https:\/\/[^\s<>"')]+/g) ?? [];
      add(sourceRecord('official-feed', feed.name, url, url, published,
        { title: plainText(unbox(xmlField(entry, 'title'))), body: plainText(description), links, feed: feed.url }));
    }
    return lowerBound ? undefined : { cursor: feed.url, error: 'Feed did not reach the window start' };
  }));

  const releaseVerification = Promise.all([publications, social, feeds]).then(async () => {
    const exact = new Map<string, { repo: string; tag: string }>();
    for (const value of [...(sources.releaseUrls ?? []), ...records.flatMap(record =>
      ['x', 'official-feed'].includes(record.source)
        ? [record.payload.text, record.payload.links, JSON.stringify(record.payload.raw_text ?? '')].flat().map(String)
        : [])]) {
      for (const [, repo, tag] of value.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/tag\/([\w.%+~-]+)/gi)) {
        exact.set(repo.toLowerCase() + '@' + tag, { repo, tag });
      }
    }
    if (exact.size > 8) coverage.push({ source: 'github-release-tag', scope: 'discovery', status: 'partial', cursor: null,
      error: 'Release tag verification budget reached: ' + exact.size + ' discovered' });
    await bounded([...exact.entries()].slice(0, 8), async ([id, { repo, tag }]) => {
      if (records.some(record => record.source === 'github-release' && record.externalId === id)) return;
      const url = api + '/repos/' + repo + '/releases/tags/' + tag;
      await scan('github-release-tag', id, async () => {
        const item = object(await readJson(read, url));
        assert(encodeURIComponent(asText(item.tag_name)) === tag || asText(item.tag_name) === tag, 'Mismatched release tag');
        release(item, repo, url);
      });
    }, 2);
  });

  const models = bounded(sources.modelPublishers, author => scan('hf-model', author, async () => {
    const url = 'https://huggingface.co/api/models?author=' + encodeURIComponent(author) + '&sort=createdAt&direction=-1&limit=12';
    const rows = await readJson(read, url);
    assert(Array.isArray(rows), 'Invalid Hugging Face response');
    let lowerBound = rows.length < 12;
    for (const row of rows.map(object)) {
      const created = timestamp(row.createdAt);
      if (created?.precision === 'instant' && created.utc < window.from) lowerBound = true;
      const id = asText(row.id);
      if (!inWindow(created, window) || !id.toLowerCase().startsWith(author.toLowerCase() + '/')) continue;
      add(sourceRecord('hf-model', author, id.toLowerCase(), 'https://huggingface.co/' + id, { precision: 'unknown' },
        { title: id, repositoryCreatedAt: created.utc, pipeline: row.pipeline_tag, tags: row.tags, api: url }));
    }
    return lowerBound ? undefined : { cursor: url, error: 'Model repository page limit reached' };
  }));

  const papers = (async () => {
    if (sources.paperTracking) {
      const seeds = Promise.all([releaseVerification, merges, authorMerges]).then(() => records.filter(record => record.source !== 'arxiv'));
      const found = await collectInterestPapers(sources.paperTracking, window, seeds, read, limit, sources.paperCategories, transport === readHtml);
      records.push(...found.records);
      coverage.push(...found.coverage);
      return;
    }
    const ids = new Map<string, { id: string; announced?: string }>();
    for (const input of [
      ...sources.paperAuthors.map(name => ({ papers: [], categories: [], authors: [name], limit })),
      ...sources.categories.map(name => ({ papers: [], categories: [name], authors: [], limit })),
    ]) {
      const found = await discover(input, read);
      coverage.push(...found.coverage);
      for (const entry of found.selected) {
        const base = entry.id.replace(/v\d+$/, '');
        if (!ids.has(base) || (!ids.get(base)?.announced && entry.announced)) ids.set(base, entry);
      }
    }
    await bounded([...ids.values()], entry => scan('arxiv', entry.id.replace(/v\d+$/, ''), async () => {
      const paper = await fetchPaper(entry.id, entry.announced, read);
      const effective = paper.submitted ?? paper.published;
      if (sectionFor(effective, window) !== 'future') add({ ...paper, published: effective,
        payload: { ...paper.payload, announcementDate: entry.announced ?? null, windowBasis: paper.submitted ? 'submission' : 'announcement' } });
    }), 6);
  })();

  await Promise.all([releaseVerification, merges, authorMerges, models, papers]);
  return { records, coverage, metrics: { seconds: Math.round(performance.now() - started) / 1000, requests, retries } };
}

