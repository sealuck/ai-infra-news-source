import type { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';
import { beijingDate, issueWindow } from '../core/time.js';
import { xReplyParent } from '../core/x-post.js';
import { transaction } from '../db/connection.js';
import { scanDaily, type Sources } from '../collectors/daily.js';
import type { Recovery, Interrupted } from '../collectors/daily-requests.js';
import { readHtml } from '../collectors/arxiv.js';
import { recordId, type SourceRecord } from './publication.js';
import { reviewedPaper } from './paper-decisions.js';
import { logRetry, type RetryRound } from './collection-retry-log.js';

const minute = 60_000;
type Batch = Awaited<ReturnType<typeof scanDaily>>;
type Job = { issue: string; source: string; scope: string; attempts: number; checkpoint: Uint8Array };
type Checkpoint = { pages: Interrupted['pages']; seeds?: SourceRecord[]; paperSearchPages?: Recovery['paperSearchPages'];
  paperProgress?: Recovery['paperProgress'];
  metadata?: Interrupted['metadata'] };

function readCheckpoint(data: Uint8Array): Checkpoint {
  return JSON.parse(inflateSync(data).toString()) as Checkpoint;
}

export function recoveryState(db: DatabaseSync): Recovery {
  const rows = db.prepare('SELECT quota, until_ms FROM collection_cooldown WHERE until_ms > ?').all(Date.now());
  return { cooldowns: new Map(rows.map(row => [String(row.quota), Number(row.until_ms)])), pending: [] };
}

function replySeeds(records: SourceRecord[], scope: string) {
  return records.filter(r => {
    if (r.source !== 'x') return false;
    const parent = xReplyParent(r.payload);
    return (r.scope + '/status/' + r.externalId).toLowerCase() === scope.toLowerCase()
      || (parent && (parent.author + '/status/' + parent.id).toLowerCase() === scope.toLowerCase());
  });
}

function save(db: DatabaseSync, issue: string, state: Recovery, batch: Batch, job?: Job) {
  db.prepare('DELETE FROM collection_cooldown WHERE until_ms <= ?').run(Date.now());
  const cool = db.prepare('INSERT INTO collection_cooldown VALUES (?, ?) ON CONFLICT(quota) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)');
  for (const [key, until] of state.cooldowns) if (until > Date.now()) cool.run(key, until);
  const put = db.prepare(`INSERT INTO collection_retry(issue, source, scope, due, attempts, checkpoint) VALUES(?,?,?,?,?,?)
    ON CONFLICT(issue,source,scope) DO UPDATE SET due=max(due,excluded.due),
    attempts=max(attempts,excluded.attempts), checkpoint=excluded.checkpoint`);
  for (const task of state.pending) {
    // A successful page advance is ordinary work, not another failed attempt.
    const attempts = !task.continuation && job && task.source === job.source && task.scope === job.scope ? job.attempts + 1 : 0;
    const quota = task.source === 'github-pr' ? 'api.github.com/search' : 'api.github.com';
    const waitingForGitHub = task.source.startsWith('github-') && state.cooldowns.get(quota) === task.due;
    const due = waitingForGitHub ? task.due : Math.max(task.due, Date.now() + minute * Math.min(60, 2 ** attempts));
    const discovery = task.source === 'papers' && task.scope === 'discovery';
    const seeds = discovery ? state.seeds ?? batch.records.filter(r => r.source !== 'arxiv')
      : task.source === 'x-reply-context' ? replySeeds(batch.records, task.scope) : undefined;
    const paperSearchPages = discovery ? state.paperSearchPages : undefined;
    const paperProgress = discovery ? state.paperProgress : undefined;
    const checkpoint = deflateSync(JSON.stringify({ pages: task.pages, seeds, paperSearchPages, paperProgress, metadata: task.metadata }), { level: 1 });
    put.run(issue, task.source, task.scope, due, attempts, checkpoint);
  }
  if (!job && !state.pending.length) return 0;
  let added = 0;
  const seen = db.prepare('INSERT OR IGNORE INTO collection_retry_seen VALUES (?,?)');
  const found = db.prepare('INSERT OR IGNORE INTO collection_supplement VALUES (?,?,?)');
  const linked = db.prepare('SELECT 1 FROM revision_evidence WHERE source_record_id=? LIMIT 1');
  for (const record of batch.records) {
    const alias = recordId(record);
    const fresh = seen.run(issue, alias).changes;
    if (!job || (!fresh && !state.replies?.length) || linked.get(alias)) continue;
    // The reply is a search seed. A failed final lookup did not recover it.
    if (job.source === 'x-reply-context' && batch.coverage.some(c => c.source === job.source && c.status !== 'complete')) continue;
    if (state.pending.some(t => t.source === 'x-reply-context' && replySeeds([record], t.scope).length)) continue;
    if (found.run(alias, issue, JSON.stringify(record)).changes) added++;
  }
  db.prepare('DELETE FROM collection_retry_seen WHERE issue=? AND NOT EXISTS (SELECT 1 FROM collection_retry WHERE issue=?)').run(issue, issue);
  return added;
}

function includes(values: string[] | undefined, value: string) {
  return values?.some(item => item.toLowerCase() === value.toLowerCase());
}

// Rebuild only the interrupted scope, using settings read at retry time.
// In particular, never re-enable a removed repo or a disabled PR search.
function select(job: Job, current: Sources, state: Recovery, checkpoint: Checkpoint) {
  const { source, scope } = job;
  const input: Sources = { accounts: [], mirrors: [], repositories: [], feeds: [], categories: [], paperAuthors: [] };
  switch (source) {
    case 'github-release':
      if (!includes(current.releaseRepositories, scope)) return;
      input.releaseRepositories = [scope];
      break;
    case 'github-pr':
      input.repositories = scope.split(',').filter(repo => includes(current.repositories, repo));
      if (!input.repositories.length) return;
      break;
    case 'github-release-tag': {
      const [repo, tag] = scope.split('@');
      if (!tag || !includes(current.releaseRepositories, repo)) return;
      input.releaseUrls = ['https://github.com/' + repo + '/releases/tag/' + tag];
      break;
    }
    case 'gitcode-release':
    case 'gitcode-pr': {
      const repo = current.gitcodeRepositories?.find(r => r.repository.toLowerCase() === scope);
      const pr = source === 'gitcode-pr';
      if (!repo || (pr && !repo.trackPullRequests)) return;
      input.gitcodeRepositories = [{ repository: repo.repository, trackPullRequests: pr }];
      state.onlyGitcodePR = pr;
      break;
    }
    case 'x':
      if (!includes(current.accounts, scope)) return;
      input.accounts = [scope];
      input.mirrors = current.mirrors;
      break;
    case 'x-reply-context':
      state.replyAttempts = job.attempts + 1;
      state.replies = checkpoint.seeds?.filter(r => includes(current.accounts, r.scope));
      if (!state.replies?.length) return;
      break;
    case 'official-feed':
      input.feeds = current.feeds.filter(feed => feed.name === scope);
      if (!input.feeds.length) return;
      break;
    case 'papers':
      if (scope.startsWith('metadata:')) {
        if (!current.paperTracking || !checkpoint.metadata?.length) return;
        state.metadataJob = { scope, items: checkpoint.metadata };
      }
      state.paperSearchPages = checkpoint.paperSearchPages;
      state.paperProgress = checkpoint.paperProgress ?? {};
      input.paperTracking = current.paperTracking;
      input.paperCategories = current.paperCategories;
      input.categories = current.categories;
      input.paperAuthors = current.paperAuthors;
      state.seeds = checkpoint.seeds;
      break;
    default: return;
  }
  return input;
}

function stillEnabled(r: SourceRecord, current: Sources) {
  if (r.source === 'github-pr') return includes(current.repositories, r.scope);
  if (r.source === 'github-release') return includes(current.releaseRepositories, r.scope);
  if (r.source.startsWith('gitcode-')) return current.gitcodeRepositories?.some(repo =>
    repo.repository.toLowerCase() === r.scope.toLowerCase() && (r.source !== 'gitcode-pr' || repo.trackPullRequests));
  if (r.source === 'official-feed') return current.feeds.some(feed => feed.name === r.scope);
  if (r.source === 'x') return includes(current.accounts, r.scope);
  return r.source === 'arxiv';
}

export function retryNotice(db: DatabaseSync) {
  const rows = db.prepare(`SELECT kind AS source, paper_issue, count(*) n, min(max(due,lease_until)) at_ms FROM (
    SELECT CASE WHEN source='papers' AND scope LIKE 'metadata:%' THEN 'paper-metadata' ELSE source END kind,
      CASE WHEN source='papers' THEN issue END paper_issue, due,lease_until FROM collection_retry
    ) GROUP BY kind,paper_issue`).all();
  if (!rows.length) return '';
  const names: Record<string,string> = { papers: '论文检索', 'paper-metadata': '论文版本核验', 'official-feed': '官方博客', x: 'X', 'x-reply-context': 'X 原帖',
    'github-release': 'GitHub Release', 'github-pr': 'GitHub PR', 'github-release-tag': 'GitHub 版本',
    'gitcode-release': 'GitCode Release', 'gitcode-pr': 'GitCode PR' };
  // A single paper job covers multiple queries, pages and possibly many papers.
  const labels = rows.map(row => row.paper_issue ? row.paper_issue + ' 的' + names[String(row.source)]
    : (names[String(row.source)] ?? row.source) + ' ' + row.n + ' 项').join('、');
  const due = Math.min(...rows.map(row => Number(row.at_ms)));
  const when = due <= Date.now() ? '即将' : '预计北京时间 ' + new Date(due + 8 * 3600_000).toISOString().slice(5,16).replace('T',' ') + ' ';
  if (rows.length === 1 && rows[0].source === 'paper-metadata') {
    return rows[0].paper_issue + ' 的部分论文版本和时间尚未核实，' + when + '自动重试。已核实的论文照常评审。';
  }
  if (rows.length === 1 && rows[0].source === 'papers') {
    return labels + '尚未完成，' + when + '自动继续检索。新找到的论文将优先在当期评审，跨日后转入下一期。';
  }
  return labels + '尚未完成，' + when + '自动重试。补回后优先在当期评审，跨日后转入下一期。';
}

export function finishCollection(db: DatabaseSync, issue: string, current: Sources, batch: Batch, state: Recovery, includeSupplements = true) {
  transaction(db, () => save(db, issue, state, batch));
  if (includeSupplements) appendSupplements(db, issue, current, batch);
  const notice = retryNotice(db);
  if (!notice) return '';
  // One failed batch produces a coverage row for each unresolved paper.
  // Count the response once, even if the request contained twenty IDs.
  const gaps = [...new Map(batch.coverage.map((row, index) =>
    [row.source === 'paper-metadata' && row.cursor ? row.cursor : index, row.error ?? ''])).values()];
  const limited = gaps.filter(text => /HTTP 429\b|HTTP 403\b.*remaining=0/.test(text)).length;
  const deferred = gaps.filter(text => text.includes('本次未发送请求')).length;
  const rss = batch.coverage.find(row => row.source === 'paper-rss' && row.error?.startsWith('当期 RSS'));
  const details = [limited && limited + ' 项收到限流响应', deferred && deferred + ' 项因限流暂停请求', rss?.error]
    .filter(Boolean).join('，');
  return details ? details + '。' + notice : notice;
}

export function appendSupplements(db: DatabaseSync, issue: string, current: Sources,
  batch: Pick<Batch, 'records' | 'coverage'>, recovery = false) {
  const seen = new Set(batch.records.map(recordId));
  const reviewed = current.paperTracking && reviewedPaper(db, current.paperTracking.interests, issue);
  const rows = db.prepare(`SELECT alias, issue, record_json FROM collection_supplement WHERE issue ${recovery ? '=' : '<'} ?
    AND NOT EXISTS (SELECT 1 FROM revision_evidence WHERE source_record_id=alias) ORDER BY issue,alias`).all(issue);
  const extras = rows.map(row => JSON.parse(String(row.record_json)) as SourceRecord);
  const parents = new Set([...batch.records, ...extras].filter(r => r.source === 'x' && includes(current.accounts, r.scope))
    .map(r => xReplyParent(r.payload)?.id));
  for (const record of extras) {
    if (seen.has(recordId(record))) continue;
    if (record.source === 'arxiv' && reviewed?.(record.externalId, record.revisionKey)) continue;
    if (stillEnabled(record, current) || (record.source === 'x' && parents.has(record.externalId))) batch.records.push(record);
  }
  const count = batch.records.filter(r => !seen.has(recordId(r))).length;
  if (count > 0) batch.coverage.push({ source: 'supplement', scope: issue, status: 'complete', cursor: null, error: null,
    note: (recovery ? '当期' : '前期') + '补采获得 ' + count + ' 条候选，按原始发布时间评审。' });
  return count;
}

// Consume only evidence that actually reached a completed editorial decision.
// A failed publish, a preview or a second worker cannot lose pending records.
export function acknowledgeSupplements(db: DatabaseSync, issue: string, aliases: string[], recovery = false) {
  db.prepare(`DELETE FROM collection_supplement WHERE issue ${recovery ? '<=' : '<'} ? AND alias IN (SELECT value FROM json_each(?))`)
    .run(issue, JSON.stringify(aliases));
}

export async function retryDue(db: DatabaseSync, sources: () => Sources, transport = readHtml, signal?: AbortSignal,
  onSupplement?: (issue: string) => void) {
  const now = Date.now();
  if (!db.prepare('SELECT 1 FROM collection_retry WHERE due<=? AND lease_until<=? LIMIT 1').get(now, now)) return;
  const lease = now + 5 * minute;
  const jobs = transaction(db, () => db.prepare(`UPDATE collection_retry SET lease_until=? WHERE rowid IN
    (SELECT rowid FROM collection_retry WHERE due<=? AND lease_until<=? ORDER BY due LIMIT 4)
    RETURNING *`).all(lease, now, now) as unknown as Job[]);
  if (!jobs.length) return;
  let settings: Sources, cooldowns: Recovery['cooldowns'];
  try {
    settings = sources();
    cooldowns = recoveryState(db).cooldowns;
  } catch (error) {
    for (const job of jobs) logRetry(db, job, { started: now, error });
    throw error;
  }
  await Promise.allSettled(jobs.map(async job => {
    const key = [job.issue, job.source, job.scope, lease] as const;
    const round: RetryRound = { started: Date.now() };
    try {
      const checkpoint = readCheckpoint(job.checkpoint);
      // Discovery mutates its page map as it advances.
      round.before = { ...checkpoint.paperSearchPages };
      const state: Recovery = { cooldowns, pending: [], pages: checkpoint.pages, signal };
      round.state = state;
      const input = select(job, settings, state, checkpoint);
      // A previous issue may resume after a newer edition already reviewed
      // the same version under the same policy.
      if (input?.paperTracking) state.reviewed = reviewedPaper(db, input.paperTracking.interests, beijingDate(new Date(now).toISOString()));
      if (input?.paperTracking && !state.metadataJob) {
        // Jobs created before category progress was checkpointed still have
        // the issue's successful scans in the original publication record.
        if (!checkpoint.paperProgress && Date.now() >= Date.parse(issueWindow(job.issue).until) + 86_400_000) {
          const prior = db.prepare(`SELECT DISTINCT s.scope_key FROM source_run s JOIN run r ON s.run_id=r.id
            WHERE r.issue_date=? AND s.source='paper-updates' AND s.status='complete'`).all(job.issue);
          state.paperProgress = { completedCategories: prior.flatMap(row => String(row.scope_key).split(',')) };
        }
        // Discovery may itself be resuming a delayed feed or a page. Do not
        // bypass the retry delay for IDs owned by another job in this issue.
        const others = db.prepare("SELECT checkpoint FROM collection_retry WHERE issue=? AND source='papers' AND scope LIKE 'metadata:%'").all(job.issue);
        state.queuedPaperIds = new Set(others.flatMap(row =>
          readCheckpoint(row.checkpoint as Uint8Array).metadata?.map(item => item.id) ?? []));
      }
      const batch = input && await scanDaily(input, issueWindow(job.issue), 50, transport, state);
      round.batch = batch;
      if (signal?.aborted) throw signal.reason;
      round.added = transaction(db, () => {
        const removed = db.prepare('DELETE FROM collection_retry WHERE issue=? AND source=? AND scope=? AND lease_until=?').run(...key);
        if (!removed.changes) return undefined;
        if (batch) return save(db, job.issue, state, batch, job);
        db.prepare('DELETE FROM collection_retry_seen WHERE issue=? AND NOT EXISTS (SELECT 1 FROM collection_retry WHERE issue=?)')
          .run(job.issue, job.issue);
        return 0;
      });
    } catch (error) {
      round.error = error;
      db.prepare('UPDATE collection_retry SET lease_until=0, due=? WHERE issue=? AND source=? AND scope=? AND lease_until=?')
        .run(Date.now() + (signal?.aborted ? 0 : 5 * minute), ...key);
      if (!signal?.aborted) console.warn('自动补采失败，稍后重试', job.source, job.issue);
      return;
    } finally {
      logRetry(db, job, round);
    }
    // Wake the reviewer after this commit, without waiting for slower sources.
    if (round.added && onSupplement) {
      try { await onSupplement(job.issue); }
      catch { console.warn('补采已保存，未能通知评审任务', job.issue); }
    }
  }));
}
