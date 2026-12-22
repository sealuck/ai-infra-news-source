import { setTimeout as delay } from 'node:timers/promises';
import { SourceHttpError } from '../collectors/arxiv.js';

type Read = (url: string) => Promise<string>;
type Options = {
  signal?: AbortSignal;
  maxWait?: number;
  onQuota?: () => void;
  onFailure?: (message: string) => void;
};

function failure(error: unknown) {
  if (error instanceof SourceHttpError) {
    if (error.githubQuotaExhausted || error.status === 429 || (error.status === 403 && error.retryAfterMs !== undefined)) {
      return { reason: '接口限流（HTTP ' + error.status + '）', retry: true, quota: true };
    }
    return { reason: 'HTTP ' + error.status, retry: error.status === 408 || error.status >= 500 };
  }
  if (error instanceof Error && error.name === 'TimeoutError') return { reason: '请求超时', retry: true };
  if (error instanceof Error && error.name === 'AbortError') return { reason: '请求已取消', retry: false };
  return { reason: '连接失败', retry: error instanceof TypeError || (error instanceof Error && /timeout|network|ECONN/i.test(error.message)) };
}

// Readers are scoped to one stage. Share a quota reset only among requests
// consuming the same rate limit, never across GitHub search and core APIs.
export function retrySetupReader(read: Read, options: Options = {}): Read {
  const limits = new Map<string, { until: number; error: SourceHttpError }>();
  const maxWait = options.maxWait ?? 5_000;
  return async url => {
    const { hostname, pathname } = new URL(url);
    const bucket = hostname === 'api.github.com' && pathname.startsWith('/search/') ? 'GitHub 搜索'
      : hostname === 'api.github.com' ? 'GitHub 资料' : hostname;
    let attempts = 0;
    const started = Date.now();
    let backoff = 0;
    try {
      while (true) {
        options.signal?.throwIfAborted();
        const limit = limits.get(bucket);
        const wait = Math.max(backoff, (limit?.until ?? 0) - Date.now());
        if (wait > 0) {
          if (limit && Date.now() - started + wait > maxWait) throw limit.error;
          if (limit && limit.until > Date.now()) options.onQuota?.();
          await delay(wait, undefined, { signal: options.signal });
          backoff = 0;
          continue;
        }
        try {
          attempts++;
          return await read(url);
        } catch (error) {
          const { retry, quota } = failure(error);
          if (quota && error instanceof SourceHttpError && error.retryAfterMs !== undefined) {
            const until = Date.now() + error.retryAfterMs + 300;
            if (until > (limit?.until ?? 0)) limits.set(bucket, { until, error });
          }
          if (!retry || attempts >= 3 || options.signal?.aborted) throw error;
          backoff = Math.max(attempts * 350, error instanceof SourceHttpError ? error.retryAfterMs ?? 0 : 0);
          if (backoff > maxWait) throw error;
        }
      }
    } catch (error) {
      const limit = limits.get(bucket);
      const reason = options.signal?.aborted ? '本轮等待时间已用完' : failure(error).reason;
      const reset = limit && limit.until > Date.now() ? '，预计北京时间 '
        + new Date(limit.until + 8 * 3600_000).toISOString().slice(11, 19) + ' 恢复额度' : '';
      const action = attempts > 1 ? '已重试 ' + (attempts - 1) + ' 次' : attempts ? '未重试' : '未发起请求';
      options.onFailure?.(bucket + ' · ' + reason + '，' + action + reset);
      throw error;
    }
  };
}
