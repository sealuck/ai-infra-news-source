import { AsyncLocalStorage } from 'node:async_hooks';
import timers from 'node:timers/promises';
import { hash } from '../core/json.js';
import { SourceHttpError } from './arxiv.js';
import type { SourceRecord } from '../app/publication.js';

type Read = (url: string, signal?: AbortSignal) => Promise<string>;
export interface Interrupted {
  source: string;
  scope: string;
  due: number;
  pages: Record<string, string>;
}

export interface Recovery {
  cooldowns: Map<string, number>;
  pending: Interrupted[];
  pages?: Record<string, string>;
  seeds?: SourceRecord[];
  replies?: SourceRecord[];
  onlyGitcodePR?: boolean;
  signal?: AbortSignal;
}

type Attempt = Interrupted & { failures: Map<string, number>; bytes: number };

// Associate nested fetches (including fallbacks and pagination) with the
// configured scope that can be replayed, never with an arbitrary input URL.
export function dailyRequests(transport: Read, recovery: Recovery, deadline: AbortSignal) {
  const contexts = new AsyncLocalStorage<Attempt>();
  const requests: Record<string, number> = {};
  const retries: Record<string, number> = {};
  const { cooldowns, pending } = recovery;
  async function run<T>(source: string, scope: string, task: () => Promise<T>, complete: (result: T) => boolean) {
    const unit: Attempt = { source, scope, due: 0, pages: {}, failures: new Map(), bytes: 0 };
    const result = await contexts.run(unit, task);
    const index = pending.findIndex(x => x.source === source && x.scope === scope);
    if (complete(result)) {
      if (index >= 0) pending.splice(index, 1);
    } else if (unit.failures.size) {
      const due = Math.min(...unit.failures.values());
      const previous = index < 0 ? undefined : pending.splice(index, 1)[0];
      pending.push({ source, scope, due, pages: { ...recovery.pages, ...previous?.pages, ...unit.pages } });
    }
    return result;
  }

  async function request(url: string, budget?: AbortSignal, metadata = false) {
    const { hostname: host, pathname } = new URL(url);
    const quota = host === 'api.github.com' && pathname === '/search/issues' ? host + '/search' : host;
    const unit = contexts.getStore();
    const key = hash(url);
    const saved = recovery.pages?.[key];
    if (saved !== undefined) return saved;
    const signals = [metadata ? undefined : deadline, budget, recovery.signal].filter((s): s is AbortSignal => !!s);
    const signal = AbortSignal.any(signals);
    const failed = (at: number) => unit?.failures.set(key, at);
    async function attempt() {
      if (signal?.aborted) {
        failed(Date.now() + 60_000);
        throw new Error('Daily request time budget reached at ' + url);
      }
      requests[host] = (requests[host] ?? 0) + 1;
      const body = await transport(url, signal);
      unit?.failures.delete(key);
      // Only persist a bounded set of already successful pages on interruption.
      if (unit && (unit.bytes += Buffer.byteLength(body)) <= 16 * 1024 * 1024) unit.pages[key] = body;
      return body;
    }
    for (let n = 0; ; n++) {
      const until = cooldowns.get(quota);
      if (until && until > Date.now()) {
        failed(until);
        throw new SourceHttpError(429, url);
      }
      try { return await attempt(); }
      catch (error) {
        const http = error instanceof SourceHttpError ? error : undefined;
        if (http && (http.status === 429 || (http.status === 403 && http.retryAfterMs !== undefined))) {
          const until = Math.max(cooldowns.get(quota) ?? 0, Date.now() + Math.max(60_000, http.retryAfterMs ?? 0));
          cooldowns.set(quota, until);
          failed(until);
          throw error;
        }
        const temporary = http ? http.status === 408 || http.status >= 500
          : error instanceof Error && ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name);
        if (!temporary) throw error;
        const pause = Math.max(host.endsWith('arxiv.org') ? 3000 : 500 * 2 ** n, http?.retryAfterMs ?? 0);
        failed(Date.now() + Math.max(60_000, pause));
        // Long waits always belong to the durable queue. Keep short transient
        // retries bounded. Paper version lookup already handles its own retry.
        const github = host === 'api.github.com';
        if (metadata || signal?.aborted || n >= (github ? 2 : 1) || pause > 4000
          || (!github && (retries[host] ?? 0) >= 2)) throw error;
        retries[host] = (retries[host] ?? 0) + 1;
        await timers.setTimeout(pause, undefined, { signal });
      }
    }
  }
  return { run, requests, retries, read: (url: string, budget?: AbortSignal) => request(url, budget),
    readPaperMetadata: (url: string, budget?: AbortSignal) => request(url, budget, true) };
}
