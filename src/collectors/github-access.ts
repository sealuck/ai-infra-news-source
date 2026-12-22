import { execFile } from 'node:child_process';

// Opt-in only. Never prompt a scheduled job or log credential-helper output.
let login: Promise<string | undefined> | undefined;
let expires = 0;
export function githubToken() {
  const explicit = process.env.GITHUB_TOKEN?.trim();
  if (explicit || process.env.AI_NEWS_GITHUB_USE_GIT !== '1') return explicit;
  if (login && expires > Date.now()) return login;
  expires = Date.now() + 10 * 60_000;
  login = new Promise<string | undefined>(resolve => {
    const child = execFile('git', ['credential', 'fill'], {
      windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }, (error, stdout) => {
      const token = !error && /^password=([^\r\n]+)$/m.exec(stdout)?.[1];
      if (!token) {
        expires = Date.now() + 60_000;
        console.warn('GitHub 未取得本机 Git 授权，本次使用匿名额度。');
      }
      resolve(token || undefined);
    });
    child.stdin?.on('error', () => {}).end('protocol=https\nhost=github.com\n\n');
  });
  return login;
}

type Quota = { remaining: number; reset: number };
type Read = (url: string, budget?: AbortSignal) => Promise<string>;
export function githubBudget(read: Read) {
  let pending: Promise<void> | undefined;
  let nextCheck = 0;
  const quotas = new Map<string, Quota>();
  async function check() {
    nextCheck = Date.now() + 60_000;
    const data = JSON.parse(await read('https://api.github.com/rate_limit', AbortSignal.timeout(6000)));
    for (const name of ['core', 'search']) {
      const row = data.resources?.[name];
      if (Number.isSafeInteger(row?.remaining) && Number.isSafeInteger(row?.reset) && row.reset * 1000 > Date.now()) {
        quotas.set(name, { remaining: row.remaining, reset: row.reset * 1000 });
      }
    }
  }
  return async (name: 'core' | 'search') => {
    if (!pending && Date.now() >= nextCheck) {
      pending = check().catch(error => {
        // Network failures should not disable collection. A real throttle
        // from the preflight itself must be observed before any fan-out.
        if (error?.status !== 429 && !(error?.status === 403 && error.retryAfterMs !== undefined)) return;
        const reset = Date.now() + Math.max(60_000, error.retryAfterMs ?? 0);
        for (const resource of error.githubQuotaExhausted ? ['core'] : ['core', 'search']) {
          quotas.set(resource, { remaining: 0, reset });
        }
      }).finally(() => { pending = undefined; });
    }
    await pending;
    const quota = quotas.get(name);
    if (!quota || quota.reset <= Date.now()) return;
    if (quota.remaining <= 0) return quota.reset + 1000;
    quota.remaining--;
    return undefined;
  };
}
