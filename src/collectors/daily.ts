import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Collection, SourceRecord } from '../app/publication.js';
import { sectionFor, utcInstant, type issueWindow, type TimeEvidence } from '../core/time.js';
import { decodeHtml, discover, fetchPaper, plainText, readHtml, SourceHttpError } from './arxiv.js';
import { collectInterestPapers } from './paper-search.js';
import type { PaperTracking } from '../app/paper-interests.js';
import { trackedRepository } from '../core/paper-code.js';
import { xPostContext, xReplyParent } from '../core/x-post.js';

type Window = ReturnType<typeof issueWindow>;
type Json = Record<string, unknown>;
type Read = (url: string, signal?: AbortSignal) => Promise<string>;
type Coverage = Collection['coverage'][number];
type AddRecord = (record: SourceRecord) => void;

export interface Sources {
  repositories: string[];
  releaseRepositories?: string[];
  gitcodeRepositories?: { repository: string; trackPullRequests: boolean }[];
  releaseUrls?: string[];
  paperCategories?: string[];
  accounts: string[];
  mirrors: string[];
  categories: string[];
  paperAuthors: string[];
  feeds: { name: string; url: string }[];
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

function postInstant(id: string) {
  assert(/^\d{1,20}$/.test(id), 'Invalid X post ID');
  const time = Number((BigInt(id) >> 22n) + 1288834974657n);
  return new Date(time).toISOString();
}

function verifiedXPost(tweet: Json, account: string, id: string, provenance: Json) {
  const author = object(tweet.author);
  const handle = asText(author.screen_name);
  assert(asText(tweet.id) === id && handle.toLowerCase() === account.toLowerCase(), 'FxTwitter identity mismatch');
  assert(typeof tweet.text === 'string', 'Missing verified post text');
  assert(typeof tweet.created_timestamp === 'number' && Number.isFinite(tweet.created_timestamp), 'Missing FxTwitter timestamp');
  const published = timestamp(new Date(tweet.created_timestamp * 1000).toISOString());
  assert(published?.precision === 'instant' && published.utc.slice(0, 19) === postInstant(id).slice(0, 19), 'FxTwitter timestamp mismatch');
  const context = xPostContext(tweet);
  const links = [...context.links, context.replyTo, context.quotedPost?.url]
    .filter((link): link is string => link !== undefined);
  return sourceRecord('x', account, id, 'https://x.com/' + handle + '/status/' + id, published,
    { author: handle, name: author.name, text: tweet.text, raw_text: tweet.raw_text, urls: tweet.urls, entities: tweet.entities, links,
      reply: Boolean(tweet.replying_to || tweet.replying_to_status) || tweet.reply === true || provenance.reply === true,
      replying_to: tweet.replying_to, replying_to_status: tweet.replying_to_status,
      quote: tweet.quote, media: tweet.media, verifiedAt: new Date().toISOString(), ...provenance });
}

export function parseMirror(html: string) {
  const posts = [...html.matchAll(/<div class="timeline-item[\s\S]*?(?=<div class="timeline-item|<div class="show-more|$)/g)].flatMap(([block]) => {
    const post = block.match(/class="tweet-link"[^>]*href="\/([A-Za-z0-9_]+)\/status\/(\d+)["#?]/);
    if (!post) return [];
    if (post[2].length > 20) return [];
    return [{ author: post[1], id: post[2], instant: postInstant(post[2]),
      pinned: /pinned(?:-icon)?|Pinned Tweet/.test(block.split(/class="tweet-content/)[0]), repost: /retweet-header/.test(block),
      reply: /replying-to/.test(block), mirrorTime: block.match(/class="tweet-date"[\s\S]*?title="([^"]+)"/)?.[1] ?? null }];
  });
  const next = html.match(/<div class="show-more"[^>]*>\s*<a[^>]*href="([^"]*)cursor=[^"]*"/)?.[0].match(/href="([^"]+)"/)?.[1];
  return { posts, next: next ? decodeHtml(next) : null };
}

interface TimelineProgress {
  verified: Set<string>;
  unresolved: Map<string, string>;
  receivedPage: boolean;
  primaryComplete: boolean;
  primaryCursor: string;
  pageSize: string;
  mirrorComplete: boolean;
  lastPage: string | null;
}

async function timeline(account: string, mirrors: string[], window: Window, read: Read, add: AddRecord,
  progress: TimelineProgress, retry = false) {
  assert(/^[a-zA-Z0-9_]{1,15}$/.test(account), 'Invalid handle');
  const owns = (handle: string) => handle.toLowerCase() === account.toLowerCase();
  const { verified, unresolved } = progress;
  const failures: string[] = [];
  const statuses = 'https://api.fxtwitter.com/2/profile/' + account + '/statuses';
  const maxPages = 5;

  function savePost(tweet: Json, id: string, provenance: Json) {
    const record = verifiedXPost(tweet, account, id, provenance);
    assert(inWindow(record.published, window), 'FxTwitter post outside the issue window');
    add(record);
    unresolved.delete(id);
    verified.add(id);
  }

  const attempted = new Set<string>();
  async function verifyPost(id: string, provenance: Json = {}) {
    if (verified.has(id) || attempted.has(id)) return;
    attempted.add(id);
    try {
      const verifyUrl = 'https://api.fxtwitter.com/' + account + '/status/' + id;
      const reply = object(await readJson(read, verifyUrl));
      savePost(object(reply.tweet), id, { ...provenance, verifyUrl });
    } catch (error) { unresolved.set(id, String(error)); }
  }

  if (retry) {
    await bounded([...unresolved.keys()], id => verifyPost(id), 2);
    if ((progress.primaryComplete || progress.mirrorComplete) && !unresolved.size) return;
  }

  if (!progress.primaryComplete) try {
    const cursors = new Set<string>();
    let cursor = progress.primaryCursor;
    async function readPage() {
      const url = new URL(statuses);
      url.search = new URLSearchParams({ count: progress.pageSize, with_replies: 'true', ...(cursor ? { cursor } : {}) }).toString();
      return { data: object(await readJson(read, url.href)), pageUrl: url.href };
    }
    for (let page = 0; page < maxPages && !cursors.has(cursor); page++) {
      cursors.add(cursor);
      let result: Awaited<ReturnType<typeof readPage>>;
      try { result = await readPage(); }
      catch (error) {
        const smaller = progress.pageSize === '50' ? '20' : retry && progress.pageSize === '20' ? '10' : null;
        if (cursor || !smaller || !(error instanceof SourceHttpError) || error.status !== 404) throw error;
        // An existing account can return an intermittent 404 on the larger replies timeline.
        progress.pageSize = smaller;
        try { result = await readPage(); }
        catch (retryError) { throw new Error(String(error) + ' · ' + String(retryError)); }
      }
      const { data, pageUrl } = result;
      assert(data.code === 200 && Array.isArray(data.results), 'Invalid FxTwitter timeline response');
      progress.receivedPage = true;
      progress.lastPage = pageUrl;
      const next = asText((data.cursor as Json | null)?.bottom);
      const times: string[] = [];
      for (const tweet of data.results.map(object)) {
        const id = asText(tweet.id);
        if (!/^\d{1,20}$/.test(id)) continue;
        const instant = postInstant(id);
        if (instant >= window.from && instant < window.until && !verified.has(id) && tweet.type === 'tombstone') {
          unresolved.set(id, 'FxTwitter timeline post unavailable');
        }
        if (tweet.reposted_by || !owns(asText((tweet.author as Json | null)?.screen_name))) continue;
        if (!tweet.pinned && !tweet.is_pinned) times.push(instant);
        if (instant < window.from || instant >= window.until || verified.has(id)) continue;
        try { savePost(tweet, id, { verifyUrl: pageUrl }); }
        catch (error) { unresolved.set(id, String(error)); }
      }
      // Require more than one old owned post so a pinned post cannot terminate the scan by itself.
      if (!next || (times.length >= 2 && times.slice(-2).every(time => time < window.from))) {
        progress.primaryComplete = true;
        break;
      }
      // A repeated cursor is a gap. Re-read from the start on the bounded retry.
      progress.primaryCursor = cursors.has(next) ? '' : next;
      cursor = next;
    }
    if (!progress.primaryComplete) failures.push('FxTwitter timeline did not reach the cutoff');
  } catch (error) { failures.push('FxTwitter timeline: ' + String(error)); }

  const mirrorFailures: string[] = [];
  async function readMirrorView(origin: URL, pathname: string) {
    let cursor: string | null = new URL(pathname, origin).href;
    const visited = new Set<string>();
    while (cursor && visited.size < maxPages && !visited.has(cursor)) {
      const page: string = cursor;
      visited.add(page);
      const { posts, next } = parseMirror(await read(page));
      assert(posts.length > 0, 'No parseable timeline');
      progress.receivedPage = true;
      const ownPosts = posts.filter(post => !post.repost && owns(post.author));
      await bounded(ownPosts.filter(post => post.instant >= window.from && post.instant < window.until),
        post => verifyPost(post.id, { mirrorPage: page, mirrorTime: post.mirrorTime, ...(post.reply && { reply: true }) }));
      if (ownPosts.some(post => !post.pinned && post.instant < window.from)) {
        progress.lastPage = page;
        return true;
      }
      const href: URL | null = next ? new URL(next, page) : null;
      cursor = href?.origin === origin.origin && href.pathname === pathname ? href.href : null;
    }
    return false;
  }
  for (const mirror of progress.mirrorComplete ? [] : mirrors) {
    const origin = new URL(mirror);
    assert(origin.protocol === 'https:', 'Expected HTTPS mirror');
    for (const pathname of ['/' + account + '/with_replies', '/' + account]) {
      try {
        if (await readMirrorView(origin, pathname)) {
          if (pathname.endsWith('/with_replies')) progress.mirrorComplete = true;
          break;
        }
        mirrorFailures.push(origin.hostname + pathname + ': timeline did not reach the cutoff');
      } catch (error) { mirrorFailures.push(origin.hostname + pathname + ': ' + String(error)); }
    }
    if (progress.mirrorComplete) break;
  }
  if (progress.primaryComplete || progress.mirrorComplete) failures.length = 0;
  else failures.push(...mirrorFailures);
  if (unresolved.size) failures.push('Unverified X posts: ' + [...unresolved].sort().map(([id, error]) => id + ' (' + error + ')').join(', '));
  if (!progress.receivedPage) throw new Error(failures.join(' · '));
  return failures.length ? { cursor: progress.lastPage, error: failures.join(' · ') } : {};
}

function xmlField(item: string, tag: string) {
  return item.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i'))?.[1];
}

function unbox(value = '') { return value.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1'); }

export async function scanDaily(sources: Sources, window: Window, limit: number, transport: Read = readHtml) {
  const records: SourceRecord[] = [];
  const coverage: Coverage[] = [];
  const started = performance.now();
  const timeBudget = 100_000;
  const deadline = AbortSignal.timeout(timeBudget);
  const requests: Record<string, number> = {};
  const retries: Record<string, number> = {};
  const cooldowns = new Map<string, { until: number; error: SourceHttpError }>();
  async function readSource(url: string, budget?: AbortSignal, sharedDeadline?: AbortSignal, waitForCooldown = false) {
    const address = new URL(url);
    const host = address.hostname;
    const signal = sharedDeadline && budget ? AbortSignal.any([sharedDeadline, budget]) : budget ?? sharedDeadline;
    // Search and repository APIs have independent GitHub quotas.
    const githubSearch = host === 'api.github.com' && address.pathname === '/search/issues';
    const quota = githubSearch ? host + '/search' : host;
    let attempted = false;
    async function attempt() {
      if (sharedDeadline?.aborted) throw new Error('Daily request time budget reached at ' + url);
      budget?.throwIfAborted();
      let cooldown = cooldowns.get(quota);
      while (cooldown && cooldown.until > Date.now()) {
        const remaining = cooldown.until - Date.now();
        if (!waitForCooldown || performance.now() - started + remaining >= timeBudget) throw cooldown.error;
        await delay(remaining, undefined, { signal });
        cooldown = cooldowns.get(quota);
      }
      attempted = true;
      requests[host] = (requests[host] ?? 0) + 1;
      try { return await transport(url, signal); }
      catch (error) {
        if (error instanceof SourceHttpError && (error.status === 429 || (error.status === 403 && error.retryAfterMs !== undefined))) {
          const wait = (error.retryAfterMs ?? 3000) + (error.githubQuotaExhausted ? 250 : 0);
          cooldowns.set(quota, { until: Date.now() + wait, error });
        }
        throw error;
      }
    }
    try { return await attempt(); }
    catch (error) {
      // Paper metadata manages its own timeout retries across sequential batches.
      if (!sharedDeadline) throw error;
      if (host === 'api.github.com' && error instanceof SourceHttpError && error.githubQuotaExhausted && !signal?.aborted) {
        const wait = Math.max(0, (cooldowns.get(quota)?.until ?? Date.now()) - Date.now()) + 25;
        if (performance.now() - started + wait + 1000 >= timeBudget) throw error;
        if (attempted) retries[host] = (retries[host] ?? 0) + 1;
        await delay(wait, undefined, { signal });
        return attempt();
      }
      if (!attempted || signal?.aborted) throw error;
      const pause = error instanceof SourceHttpError ? error.retryAfterMs ?? (error.status === 429 ? 3000 : 500) : 500;
      const wait = host.endsWith('arxiv.org') ? Math.max(pause, 3000) : pause;
      const transient = error instanceof SourceHttpError ? error.status === 429 || error.status >= 500
        : error instanceof Error && ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name);
      if (!transient || wait > 4000 || (retries[host] ?? 0) >= 2) throw error;
      retries[host] = (retries[host] ?? 0) + 1;
      await delay(wait, undefined, { signal });
      return attempt();
    }
  }
  const read: Read = (url, budget) => readSource(url, budget, deadline);
  const readPaperMetadata: Read = (url, budget) => readSource(url, budget);
  const add: AddRecord = record => { records.push(record); };
  type Gap = { cursor?: string | null; error?: string };
  async function capture(source: string, scope: string, task: () => Promise<Gap | void>): Promise<Coverage> {
    try {
      const result = await task();
      return { source, scope, status: result?.error ? 'partial' : 'complete', cursor: result?.cursor ?? null, error: result?.error ?? null };
    } catch (error) {
      return { source, scope, status: 'failed', cursor: null, error: String(error) };
    }
  }
  async function scan(source: string, scope: string, task: () => Promise<Gap | void>) {
    coverage.push(await capture(source, scope, task));
  }

  const gitcode = bounded(sources.gitcodeRepositories ?? [], async ({ repository, trackPullRequests }) => {
    const repo = trackedRepository(repository);
    const scope = repo?.key.toLowerCase() ?? repository;
    async function list(kind: 'releases' | 'pulls') {
      const isRelease = kind === 'releases';
      const source = isRelease ? 'gitcode-release' : 'gitcode-pr';
      await scan(source, scope, async () => {
        assert(repo?.provider === 'gitcode', 'Invalid GitCode repository');
        const query = new URLSearchParams({ per_page: '30' });
        if (!isRelease) {
          query.set('state', 'merged');
          query.set('since', window.from);
          query.set('sort', 'updated');
        }
        let cursor = '';
        for (let page = 1; page <= 5; page++) {
          query.set('page', String(page));
          cursor = 'https://api.gitcode.com/api/v5/repos/' + repo.fullName + '/' + kind + '?' + query;
          let items: Json[];
          try {
            const data = await readJson(read, cursor);
            assert(Array.isArray(data), 'Invalid GitCode ' + kind + ' response');
            items = data.map(object);
          } catch (error) {
            if (page === 1) throw error;
            return { cursor, error: String(error) };
          }
          for (const item of items) {
            const time = timestamp(isRelease ? item.published_at ?? item.created_at : item.merged_at);
            if (!inWindow(time, window) || item.draft || (isRelease && item.prerelease)) continue;
            const key = isRelease ? asText(item.tag_name) : String(item.number ?? '');
            if (!key || (!isRelease && !/^\d+$/.test(key))) continue;
            const url = repo.url + (isRelease ? '/releases/tag/' + encodeURIComponent(key) : '/merge_requests/' + key);
            const author = (isRelease ? item.author : item.user) as Json | undefined;
            add(sourceRecord(source, scope, scope + (isRelease ? '@' : '#') + key, url, time, {
              title: asText(isRelease ? item.name : item.title) || key, author: asText(author?.login), body: item.body,
            }));
          }
          if (items.length < 30) return;
        }
        return { cursor, error: 'GitCode pagination reached the request limit' };
      });
    }
    await Promise.all([list('releases'), ...(trackPullRequests ? [list('pulls')] : [])]);
  });

  const api = 'https://api.github.com';
  function release(item: Json, repo: string, url: string, explicit = false) {
    const time = timestamp(item.published_at);
    if (!inWindow(time, window) || item.draft || (!explicit && item.prerelease)) return;
    const tag = asText(item.tag_name);
    assert(tag, 'Missing GitHub release tag');
    add(sourceRecord('github-release', repo, repo.toLowerCase() + '@' + tag, asText(item.html_url), time,
      { title: asText(item.name) || tag, author: asText((item.author as Json | null)?.login), body: item.body, prerelease: item.prerelease, api: url }));
  }
  const publications = bounded(sources.releaseRepositories ?? [], repo => scan('github-release', repo, async () => {
    const base = api + '/repos/' + repo + '/releases?per_page=30';
    let url = base;
    for (let page = 1; page <= 5; page++) {
      url = page === 1 ? base : base + '&page=' + page;
      let items: Json[];
      try {
        const list = await readJson(read, url);
        assert(Array.isArray(list), 'Invalid GitHub release response');
        items = list.map(object);
      } catch (error) {
        if (page === 1) throw error;
        return { cursor: url, error: String(error) };
      }
      for (const item of items) release(item, repo, url);
      const tail = [...items].reverse().find(item => !item.draft && item.published_at);
      const published = timestamp(tail?.published_at);
      if (items.length < 30 || (published?.precision === 'instant' && published.utc < window.from)) return;
    }
    return { cursor: url, error: 'Release pagination did not reach the cutoff' };
  }));

  const highVolume: string[] = sources.repositories.filter(repo => repo === 'llvm/llvm-project');
  const searchGroups = [...highVolume.map(repo => [repo]), ...grouped(sources.repositories.filter(repo => !highVolume.includes(repo)), 5)];
  const merges = bounded(searchGroups, repos => scan('github-pr', repos.join(','), async () => {
    const allowed = new Set(repos.map(repo => repo.toLowerCase()));
    const qualifiers = repos.map(repo => 'repo:' + repo).join(' ');
    const githubTime = (ms: number) => new Date(ms).toISOString().slice(0, 19) + '+00:00';
    const seen = new Set<string>();
    const seenRepositories = new Set<string>();
    let pagesRead = 0;
    let lastUrl = '';
    const gaps: string[] = [];
    const ranges = [{ from: Date.parse(window.from), until: Date.parse(window.until) }];
    while (ranges.length) {
      const range = ranges.shift()!;
      const date = githubTime(range.from) + '..' + githubTime(range.until - 1000);
      const from = new Date(range.from).toISOString();
      const until = new Date(range.until).toISOString();
      const query = qualifiers + ' is:pr is:merged merged:' + date;
      const rangeIds = new Set<string>();
      let incomplete = false;
      for (let page = 1; page <= 10; page++) {
        lastUrl = api + '/search/issues?q=' + encodeURIComponent(query) + '&sort=created&order=asc&per_page=100&page=' + page;
        let data: Json;
        try {
          data = object(await readJson(read, lastUrl));
          assert(Array.isArray(data.items) && typeof data.total_count === 'number', 'Invalid GitHub search response');
        } catch (error) {
          if (!pagesRead) throw error;
          return { cursor: lastUrl, error: [...gaps, 'GitHub search stopped after ' + seen.size + ' PRs: ' + String(error)].join(' · ') };
        }
        pagesRead++;
        incomplete ||= data.incomplete_results === true;
        for (const item of (data.items as unknown[]).map(object)) {
          const link = asText(item.html_url);
          const identity = link.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i);
          if (!identity || !allowed.has(identity[1].toLowerCase())) continue;
          const time = timestamp((item.pull_request as Json | null)?.merged_at);
          if (!inWindow(time, window) || time.utc < from || time.utc >= until) continue;
          const id = identity[1].toLowerCase() + '#' + identity[2];
          rangeIds.add(id);
          if (seen.has(id)) continue;
          seen.add(id);
          seenRepositories.add(identity[1].toLowerCase());
          add(sourceRecord('github-pr', identity[1], id, link, time,
            { title: item.title, author: asText((item.user as Json | null)?.login), body: item.body, api: lastUrl }));
        }
        if (page === 1 && data.total_count > 1000 && range.until - range.from > 1000) {
          const middle = range.from + Math.floor((range.until - range.from) / 2000) * 1000;
          ranges.unshift({ from: range.from, until: middle }, { from: middle, until: range.until });
          break;
        }
        if (data.total_count <= page * 100 || page === 10) {
          if (incomplete || rangeIds.size !== data.total_count) {
            gaps.push(date + ': verified ' + rangeIds.size + '/' + data.total_count + ' PRs'
              + (incomplete ? ' (GitHub marked results incomplete)' : ''));
          }
          break;
        }
      }
    }
    if (repos.length > 1) {
      // A successful grouped search can silently omit repositories that GitHub cannot search.
      await bounded(repos.filter(repo => !seenRepositories.has(repo.toLowerCase())), async repo => {
        const url = api + '/repos/' + repo;
        try {
          const metadata = object(await readJson(read, url));
          const name = asText(metadata.full_name);
          assert(name.toLowerCase() === repo.toLowerCase(), 'Unexpected repository identity: ' + (name || 'missing name'));
        } catch (error) {
          gaps.push(repo + ' repository availability unverified: ' + String(error));
        }
      }, 2);
    }
    return gaps.length ? { cursor: lastUrl, error: 'GitHub search coverage: ' + gaps.join(' · ') } : undefined;
  }), 2);

  const social = (async () => {
    if (!sources.accounts.length) return;
    const firstPass = AbortSignal.timeout(65_000);
    const unfinished = new Map<string, { row: Coverage; progress: TimelineProgress }>();
    await bounded(sources.accounts, async account => {
      const progress: TimelineProgress = {
        verified: new Set(), unresolved: new Map(), receivedPage: false, primaryComplete: false,
        primaryCursor: '', pageSize: '50', mirrorComplete: false, lastPage: null,
      };
      const row = await capture('x', account, () => timeline(account, sources.mirrors, window,
        url => read(url, firstPass), add, progress));
      if (row.status === 'complete') coverage.push(row);
      else unfinished.set(account, { row, progress });
    });
    await bounded(sources.accounts.filter(account => unfinished.has(account)), async account => {
      const { row, progress } = unfinished.get(account)!;
      if (deadline.aborted) {
        coverage.push(row);
        return;
      }
      const retry = await capture('x', account, () => timeline(account, sources.mirrors, window,
        url => readSource(url, undefined, deadline, true), add, progress, true));
      coverage.push(retry.error ? { ...retry, error: 'X account retry: ' + retry.error } : retry);
    }, 2);

    // The issue window applies to the reply, never to the post it responds to.
    // Snapshot the timeline records so a fetched parent doesn't start a crawl.
    const posts = records.filter(record => record.source === 'x');
    async function readPost(author: string, id: string) {
      const verifyUrl = 'https://api.fxtwitter.com/' + author + '/status/' + id;
      const response = object(await readJson(read, verifyUrl));
      return verifiedXPost(object(response.tweet), author, id, { verifyUrl });
    }
    // A timeline can flag a reply without returning its target. Try the
    // individual status before declaring a gap; never infer it from mentions.
    const incomplete = posts.filter(post => post.payload.reply && !xReplyParent(post.payload));
    await bounded(incomplete, post => scan('x-reply-context', post.scope + '/status/' + post.externalId, async () => {
      if (!asText(post.payload.verifyUrl).endsWith('/status/' + post.externalId)) {
        const detail = await readPost(post.scope, post.externalId);
        if (xReplyParent(detail.payload)) post.payload = detail.payload;
      }
      assert(xReplyParent(post.payload), 'Missing direct reply target for ' + post.url);
    }), 3);
    const known = new Set(posts.map(post => post.externalId));
    const parents = new Map<string, NonNullable<ReturnType<typeof xReplyParent>>>();
    for (const post of posts) {
      const parent = xReplyParent(post.payload);
      if (!parent) continue;
      if (postInstant(parent.id) >= postInstant(post.externalId)) {
        coverage.push({ source: 'x-reply-context', scope: post.scope + '/status/' + post.externalId, status: 'failed',
          cursor: null, error: 'Reply target must predate the reply: ' + parent.url });
        continue;
      }
      if (!known.has(parent.id)) parents.set(parent.id, parent);
    }
    await bounded([...parents.values()], parent => scan('x-reply-context', parent.author + '/status/' + parent.id, async () => {
      add(await readPost(parent.author, parent.id));
    }), 3);
  })();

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
    const exact = new Map<string, { repo: string; tag: string; explicit: boolean }>();
    const explicitLinks = new Set(sources.releaseUrls ?? []);
    for (const value of [...explicitLinks, ...records.flatMap(record =>
      ['x', 'official-feed'].includes(record.source)
        ? [record.payload.text, record.payload.links, JSON.stringify(record.payload.raw_text ?? '')].flat().map(String)
        : [])]) {
      for (const [, repo, tag] of value.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/tag\/([\w.%+~-]+)/gi)) {
        const id = repo.toLowerCase() + '@' + tag;
        exact.set(id, { repo, tag, explicit: exact.get(id)?.explicit === true || explicitLinks.has(value) });
      }
    }
    if (exact.size > 8) coverage.push({ source: 'github-release-tag', scope: 'discovery', status: 'partial', cursor: null,
      error: 'Release tag verification budget reached: ' + exact.size + ' discovered' });
    await bounded([...exact.entries()].slice(0, 8), async ([id, { repo, tag, explicit }]) => {
      if (records.some(record => record.source === 'github-release' && record.externalId === id)) return;
      const url = api + '/repos/' + repo + '/releases/tags/' + tag;
      await scan('github-release-tag', id, async () => {
        const item = object(await readJson(read, url));
        assert(encodeURIComponent(asText(item.tag_name)) === tag || asText(item.tag_name) === tag, 'Mismatched release tag');
        release(item, repo, url, explicit);
      });
    }, 2);
  });

  const papers = (async () => {
    if (sources.paperTracking) {
      const seeds = {
        ready: Promise.all([releaseVerification, merges, gitcode]),
        available: () => records.filter(record => record.source !== 'arxiv'),
      };
      const found = await collectInterestPapers(sources.paperTracking, window, seeds, read, sources.paperCategories,
        transport === readHtml, readPaperMetadata);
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

  await Promise.all([releaseVerification, merges, gitcode, papers]);
  return { records, coverage, metrics: { seconds: Math.round(performance.now() - started) / 1000, requests, retries } };
}

