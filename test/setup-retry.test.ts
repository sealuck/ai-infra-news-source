import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retrySetupReader } from '../src/app/setup-request.js';
import { setupGitHubSearchReader, setupProjectAccounts } from '../src/app/setup-discovery.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { keywordDecision, reviewPassages } from '../src/app/setup-keyword-review.js';

test('setup retries only the failed lookup and does not report a recovered failure', async () => {
  const requests: string[] = [];
  const errors: string[] = [];
  const read = retrySetupReader(async url => {
    requests.push(url);
    if (url.endsWith('/retry') && requests.filter(x => x === url).length === 1) throw new SourceHttpError(503, url);
    return 'ok';
  }, { onFailure: issue => errors.push(issue) });
  const base = 'https://api.openalex.org/';
  assert.deepEqual(await Promise.all(['retry', 'done'].map(path => read(base + path))), ['ok', 'ok']);
  assert.deepEqual(requests.map(url => url.slice(base.length)), ['retry', 'done', 'retry']);
  assert.deepEqual(errors, []);
});

test('extended core quota wait never blocks search or other sources, and does not disclose query data', async () => {
  let count = 0;
  const failures: string[] = [];
  const read = retrySetupReader(async url => {
    count++;
    if (url.includes('/users/')) throw new SourceHttpError(403, url, '3600', undefined, true);
    return 'ok';
  }, { onFailure: reason => failures.push(reason) });
  await assert.rejects(read('https://api.github.com/users/example?token=private'));
  await assert.rejects(read('https://api.github.com/users/other'));
  assert.equal(count, 1);
  assert.equal(await read('https://api.github.com/search/repositories'), 'ok');
  assert.equal(await read('https://api.openalex.org/works'), 'ok');
  assert.match(failures[0], /限流.*未重试.*恢复额度/);
  assert.match(failures[1], /未发起请求/);
  assert(!failures.join('').includes('private'));
});

test('GitHub retries a short quota reset, stops after two retries and skips permanent errors', async () => {
  const failures: string[] = [];
  let count = 0;
  const read = setupGitHubSearchReader(async url => {
    count++;
    if (url.endsWith('gone')) throw new SourceHttpError(404, url);
    if (count === 1) throw new SourceHttpError(429, url, '0');
    throw new DOMException('timeout', 'TimeoutError');
  }, () => {}, issue => failures.push(issue));
  await assert.rejects(read('https://api.github.com/search/repositories'));
  assert.equal(count, 3);
  assert.match(failures[0], /超时.*重试 2 次/);
  await assert.rejects(read('https://api.github.com/search/gone'));
  assert.equal(count, 4);
  assert.match(failures[1], /404.*未重试/);
});

test('a missing social link and an unreachable social lookup differ', async () => {
  const projects = [{ repository: 'example/repo', project: 'demo' }];
  const check = (fail: boolean) => setupProjectAccounts(projects, async url => {
    if (url.endsWith('/users/example')) return '{"type":"User","login":"example"}';
    if (url.endsWith('/social_accounts') && fail) throw new SourceHttpError(503, url);
    return '[]';
  });
  assert.deepEqual((await check(false)).unavailable, []);
  assert.deepEqual((await check(true)).unavailable, ['example/repo']);
});

test('a review retry can cite its own evidence but never another paper or a background sentence', () => {
  const paper = { id: 'A', title: 'Tensor sharding at scale', abstract: 'Previous work uses tensor sharding. We introduce a new method.',
    submitted: null, authors: [], categories: [] };
  const evidence = reviewPassages(paper, ['tensor sharding'], []);
  const verify = (evidenceId: string) => keywordDecision(paper, { related: true, reason: 'ok', evidenceId }, ['tensor sharding'], [], evidence);
  assert.equal(verify('A#1')?.related, true);
  assert.equal(verify('B#1'), undefined);
  assert(!Object.values(evidence).some(text => text.startsWith('Previous work')));
});

test('review retries only offer eligible text and follow the technique introduced in the abstract', () => {
  const paper = { id: '2504.20490', title: 'Hetu v2: A General and Scalable Deep Learning System',
    abstract: 'We propose HSPMD within the Hetu v2 system. HSPMD extends SPMD to support asymmetric sharding. '
      + 'AnotherSystem implements a different optimization.', submitted: null, authors: [], categories: [] };
  const passages = reviewPassages(paper, ['tensor sharding'], []);
  assert(Object.values(passages).some(text => text.startsWith('HSPMD extends')));
  assert(!Object.values(passages).some(text => text.startsWith('AnotherSystem')));
  for (const evidenceId of Object.keys(passages)) {
    assert(keywordDecision(paper, { related: true, reason: 'technical contribution', evidenceId }, ['tensor sharding'], [], passages));
  }
});
