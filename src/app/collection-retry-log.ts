import type { DatabaseSync } from 'node:sqlite';
import type { Recovery } from '../collectors/daily-requests.js';
import { hash } from '../core/json.js';
import type { Collection } from './publication.js';

type Job = { issue: string; source: string; scope: string };
export type RetryRound = {
  started: number;
  before?: Recovery['paperSearchPages'];
  state?: Pick<Recovery, 'paperSearchPages' | 'pending'>;
  batch?: { coverage: Collection['coverage']; records: unknown[] };
  added?: number;
  error?: unknown;
};

// Scope and query labels can contain author names. Only retain opaque IDs,
// collector names, fixed reason codes and known endpoint paths.
const key = (value: string) => (/^[0-9a-f]{64}$/.test(value) ? value : hash(value)).slice(0, 16);
const sources = new Set(['papers', 'paper-rss', 'paper-updates', 'paper-topics', 'paper-metadata', 'paper-links',
  'paper-link-page', 'paper-authors', 'paper-authors-rss', 'paper-authors-openalex', 'paper-authors-openalex-id',
  'paper-authors-evidence', 'arxiv', 'github-release', 'github-release-tag', 'github-pr', 'gitcode-release', 'gitcode-pr',
  'official-feed', 'x', 'x-reply-context']);
const sourceName = (source: string) => sources.has(source) ? source : 'other';

function endpoint(cursor: string | null, error: string) {
  const url = URL.parse(cursor || error.match(/https?:\/\/[^\s)]+/)?.[0] || '');
  if (!url || !/^https?:$/.test(url.protocol)) return;
  const path = url.pathname.match(/^\/(?:api\/query|search(?:\/(?:advanced|issues))?|rss|abs|works|repos|api\/v5\/repos)(?=\/|$)/)?.[0];
  return url.hostname + (path ?? '');
}

function reason(text: string) {
  const status = text.match(/\bHTTP ([45]\d\d)\b/i);
  if (status) return 'HTTP ' + status[1];
  if (/cooldown|rate limit|限流|额度恢复|本次未发送请求/i.test(text)) return 'rate_limit';
  if (/timeout|timed out|time (budget|exhausted)|超时/i.test(text)) return 'timeout';
  if (/AbortError|aborted/i.test(text)) return 'aborted';
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(text)) return 'network';
  if (/header check|unexpected end of file|invalid (?:block|distance)/i.test(text)) return 'invalid_checkpoint';
  if (/AssertionError|SyntaxError|invalid response|parseable|lacked usable|Incomplete arXiv search page|缺少可解析/i.test(text)) return 'invalid_response';
  if (/RSS 批次不属于当期|RSS 返回空列表/.test(text)) return 'waiting_for_feed';
  if (/page budget|page limit|pagination/i.test(text)) return 'page_limit';
  return undefined;
}

// Called after the queue transaction. A diagnostic failure cannot reschedule
// completed work, swallow the original error or block a supplement notification.
export function logRetry(db: DatabaseSync, job: Job, round: RetryRound) {
  try {
    const coverage = round.batch?.coverage ?? [];
    const groups = coverage.flatMap(({ source, progress: p, cursor }) => p ? [{
      source: sourceName(source), group: key(p.group), before: round.before?.[p.group] ?? 0, page: p.page,
      next: p.done ? null : round.state?.paperSearchPages?.[p.group], done: p.done, stalled: p.stalled, fallback: p.fallback,
      switched: p.switched ?? false, endpoint: endpoint(cursor, ''),
    }] : []);
    const failures = new Map<string, { source: string; reason: string; endpoint?: string; group?: string; count: number }>();
    let failed = false;
    for (const row of coverage) {
      const message = row.error ?? '';
      const code = reason(message) ?? (row.status === 'failed' ? 'request_failed' : undefined);
      if (!code) continue;
      failed ||= code !== 'waiting_for_feed' && code !== 'page_limit';
      const item = { source: sourceName(row.source), reason: code, endpoint: endpoint(row.cursor, message),
        group: row.progress && key(row.progress.group) };
      const id = JSON.stringify(item);
      const prior = failures.get(id);
      if (prior) prior.count++;
      else failures.set(id, { ...item, count: 1 });
    }
    if ('error' in round) {
      const error = String(round.error);
      failures.set('exception', { source: sourceName(job.source), reason: reason(error) ?? 'exception',
        endpoint: endpoint(null, error), count: 1 });
    }
    const pending = 'error' in round ? 1 : round.state?.pending.length ?? 0;
    const advanced = round.added || groups.some(group => group.page > group.before);
    const outcome = 'error' in round ? 'exception' : !round.batch || round.added === undefined ? 'skipped'
      : failed ? (advanced ? 'partial' : 'failed') : !pending ? 'recovered' : advanced ? 'progress' : 'no_progress';
    const fallback = groups.some(group => group.fallback) || coverage.some(row => row.source === 'paper-updates'
      || (row.source === 'paper-metadata' && row.error?.includes('abstract page:')));
    const scope = job.scope === 'discovery' ? job.scope : (job.scope.startsWith('metadata:') ? 'metadata:' : '') + key(job.scope);
    const details = { groups: groups.slice(0, 100), failures: [...failures.values()].slice(0, 100),
      groupCount: groups.length, failureCount: failures.size };
    db.prepare('INSERT INTO collection_retry_log (issue,source,scope,started_at_utc,elapsed_ms,outcome,records,added,pending,fallback,details_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(job.issue, sourceName(job.source), scope, new Date(round.started).toISOString(),
        Math.max(0, Date.now() - round.started), outcome, round.batch?.records.length ?? 0, round.added ?? 0,
        pending, Number(fallback), JSON.stringify(details));
  } catch { /* Best effort only, including when the diagnostic table is unavailable. */ }
}
