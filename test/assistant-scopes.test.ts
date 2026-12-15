import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { importDigests } from '../src/app/import-digests.js';
import { runProjectAgent } from '../src/app/project-agent.js';
import { projectTools, type AssistantEvidence, type PreviousAssistantResult } from '../src/app/project-agent-tools.js';
import { getEvent, listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

const first = '2026-12-01';
const latest = '2026-12-11';

function paper(num: number, issue: string, version = 'v1', author = 'Example Author', affiliation = 'Example University') {
  const externalId = '2611.' + (10000 + num);
  const published = { precision: 'instant', utc: issueWindow(first).from };
  return {
    eventId: 'arxiv:' + externalId, revisionKey: version, eventKind: 'paper', topicId: 'compiler/mlir',
    title: 'MLIR 编译器 ' + num + ' ' + version, reasonToRead: '编译器研究', targets: [],
    summary: { digest: 'MLIR 编译器研究 ' + num + ' ' + version, background: { affiliations: [affiliation] } },
    reports: [{ issue, section: issue === first ? 'new' : 'recent' }], references: [],
    primary: { source: 'arxiv', scope: 'cs.PL', externalId, revisionKey: version,
      url: 'https://arxiv.org/abs/' + externalId + version, published, submitted: published,
      payload: { title: 'MLIR Compiler ' + externalId, abstract: 'We introduce a new compiler for MLIR.', authors: [author] } },
  };
}

function tools(db: ReturnType<typeof openDatabase>, previous?: PreviousAssistantResult) {
  const evidence: AssistantEvidence = { local: new Map(), web: new Map() };
  const tools = projectTools(db, undefined, evidence, undefined, previous);
  const call = async (args: Record<string, unknown>, name = 'search_entries') => {
    const block = (await tools.find(tool => tool.name === name)!.execute(name, args)).content[0];
    assert.equal(block.type, 'text');
    assert(block.text.length <= 18000);
    return JSON.parse(block.text);
  };
  return { call, evidence };
}

function fixture(t: TestContext, entries: ReturnType<typeof paper>[]) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  importDigests(db, { schemaVersion: 1, id: 'assistant-scopes', source: 'test', entries });
  return { db, ...tools(db) };
}

test('an exact daily edition includes recent and archived rows, unlike publication dates and the personal inbox', async t => {
  const repeat = paper(1, first);
  repeat.reports.push({ issue: latest, section: 'recent' });
  const { db, call } = fixture(t, [repeat, paper(2, first), paper(3, latest)]);
  const revision = getEvent(db, repeat.eventId).revisions[0];
  decide(db, { itemId: revision.item_id, action: 'archive', expectedVersion: 0, requestId: 'scope-test' });
  const report = await call({ edition: first });
  assert.equal(report.scope.selectedEdition.date, first);
  assert.equal(report.total, 2);
  assert.deepEqual(report.items.map((row: { state: string }) => row.state), ['archived', 'pending']);
  assert.equal(report.items[0].section, 'new');
  const current = await call({ view: 'current' });
  assert.equal(current.total, 2);
  assert.equal(current.items[0].section, 'recent');
  assert.equal(current.items[0].ref, report.items[0].ref);
  const inbox = await call({ view: 'inbox' });
  assert.deepEqual(inbox.items.map((r: { id: string }) => r.id), listItems(db, 'current').map(x => x.event_id));
  assert.equal(inbox.total, 1);
  assert.equal((await call({ view: 'unarchived' })).total, 2);
  assert.equal((await call({ edition: first, view: 'unarchived' })).total, 1);
  assert.equal((await call({ from: latest, through: latest })).total, 0);
  assert.equal((await call({ edition: '2026-12-06' })).status, 'no_edition');
  await assert.rejects(call({ edition: '2026-12-41' }));
});

test('author and organization match the actual byline rather than names in other text', async t => {
  const article = paper(2, latest);
  article.summary.digest = 'Jane Doe 提及 Microsoft 的编译器。';
  const { call } = fixture(t, [paper(1, latest, 'v1', 'Jane Doe', 'Microsoft Research'), article,
    paper(3, latest, 'v1', 'Jane Doe', 'Another University')]);
  assert.equal((await call({ view: 'current', author: '  jane  doe ' })).total, 2);
  assert.equal((await call({ view: 'current', organization: '微软' })).total, 1);
  assert.equal((await call({ view: 'current', organization: 'Microsoft Research' })).total, 1);
  assert.equal((await call({ view: 'current', author: 'John Doe' })).total, 0);
  const found = await call({ author: 'Jane Doe', organization: 'Microsoft' });
  assert.equal(found.total, 1);
  assert.deepEqual(found.items[0].authors, ['Jane Doe']);
  assert.deepEqual(found.items[0].affiliations, ['Microsoft Research']);
});

test('two versions of the same paper have different evidence with version-specific sources', async t => {
  const { call, evidence } = fixture(t, [paper(1, first), paper(1, latest, 'v2')]);
  const old = (await call({ keyword: '2611.10001v1' })).items[0];
  const updated = (await call({ keyword: '2611.10001v2' })).items[0];
  assert.notEqual(old.ref, updated.ref);
  assert.equal(evidence.local.get(old.url)?.title, old.title);
  assert.equal(evidence.local.get(updated.url)?.title, updated.title);
  const { entry } = await call({ id: 'https://arxiv.org/html/2611.10001v1#S3' }, 'read_entry');
  assert.equal(entry.ref, old.ref);
  assert.equal(entry.sources[0].url, 'https://arxiv.org/abs/2611.10001v1');
  await assert.rejects(call({ id: '2611.10001v1', revisionId: updated.revisionId }, 'read_entry'), /版本/);
});

test('an early occurrence remains visible and an author beyond the first 24 can be verified', async t => {
  const item = paper(1, first);
  item.reports.push(...['02', '03', '04', '05', '06', '07'].map(day => ({ issue: '2026-12-' + day, section: 'recent' })));
  item.primary.payload.authors = Array.from({ length: 30 }, (_, i) => 'Author ' + i);
  const { call } = fixture(t, [item]);
  const match = await call({ author: 'Author 29', edition: first });
  const [row] = match.items;
  assert.equal(row.authorCount, 30);
  assert.ok(row.editions.some((edition: { issue: string }) => edition.issue === first));
  const { entry } = await call({ id: row.id, revisionId: row.revisionId }, 'read_entry');
  assert.equal(entry.nextBylineOffset, 24);
  const details = await call({ id: entry.id, revisionId: entry.revisionId, bylineOffset: entry.nextBylineOffset }, 'read_entry');
  assert.deepEqual([...entry.authors, ...details.entry.authors], item.primary.payload.authors);
  assert.equal(details.entry.ref, row.ref);
  assert.equal(details.entry.nextBylineOffset, null);
});

test('resuming rechecks the exact search, rejects stale cursors and never trusts an earlier excerpt', async t => {
  const { db, call, evidence } = fixture(t, Array.from({ length: 25 }, (_, index) => paper(index, first)));
  const page = await call({ edition: first, kind: 'paper', author: 'Example Author' });
  const previous = JSON.parse(JSON.stringify({ search: evidence.search, local: [...evidence.local.values()] }));
  previous.local[0].excerpt = 'untrusted content';
  const second = tools(db, previous);
  await assert.rejects(second.call({ cursor: page.nextCursor }), /翻页/);
  await assert.rejects(second.call({ resume: true, view: 'all' }), /只传/);
  const continued = await second.call({ resume: true });
  assert.equal(continued.offset, 12);
  assert.equal(continued.read, 24);
  assert.equal(continued.items[0].rank, 13);
  assert.equal((await second.call({ cursor: continued.nextCursor })).remaining, 0);
  assert.equal(second.evidence.search, undefined);
  const { entry } = await second.call({ id: 'previous:L1' }, 'read_entry');
  assert.equal(entry.id, page.items[0].id);
  assert.notEqual(entry.ref, 'L1');
  assert.doesNotMatch(JSON.stringify(entry), /untrusted/);
  await assert.rejects(call({ id: 'previous:L1' }, 'read_entry'), /上轮/);
  db.exec('DELETE FROM daily_report_item WHERE rank = 1');
  await assert.rejects(tools(db, previous).call({ resume: true }), /13 条未读/);
});

test('the workbench only forwards the immediately preceding saved turn to local search', async t => {
  const { db } = fixture(t, Array.from({ length: 13 }, (_, index) => paper(index, first)));
  const turns: (PreviousAssistantResult | undefined)[] = [];
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false, projectAgent: async (task, { previous }) => {
    turns.push(previous);
    assert.doesNotMatch(task, /fake-cursor|fingerprint|private citation/);
    if (turns.length >= 2) return { answer: '已完成' };
    const { call, evidence } = tools(db);
    await call({ edition: first });
    return { answer: '[L1]', search: evidence.search, local: [...evidence.local.values()].slice(0, 1) };
  } });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const api = origin + '/api/agent-search';
  try {
    for (const question of ['上一期', '继续', '其他']) {
      const requestId = randomUUID();
      const response = await fetch(api + '?scope=current', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ question, requestId, previous: { search: { fingerprint: 'fake-cursor' }, local: ['private citation'] } }),
      });
      assert.equal(response.status, 202);
      for (let i = 0; i < 50; i++) {
        const saved = (await (await fetch(api + '?requestId=' + requestId)).json()).requested;
        if (saved?.result) break;
        await delay(10);
      }
    }
    assert.equal(turns.length, 3);
    assert(!turns[0]);
    assert.equal(turns[1]?.search?.read, 12);
    assert.equal(turns[1]?.local?.[0].ref, 'L1');
    assert.equal(turns[2]?.search, undefined);
    assert.equal(turns[2]?.local, undefined);
  } finally {
    await once(server.close(), 'close');
  }
});

test('the assistant reports partial reads, removes unverified citations and continues with fresh references', async t => {
  const { db } = fixture(t, Array.from({ length: 13 }, (_, index) => paper(index, first)));
  const original = process.env;
  process.env = { ...original, AI_NEWS_LLM_PROVIDER: 'openai-compatible', AI_NEWS_LLM_MODEL: 'offline',
    AI_NEWS_LLM_BASE_URL: 'https://offline.invalid/v1', AI_NEWS_LLM_API_KEY_ENV: '', AI_NEWS_LLM_API_KEY: '' };
  t.after(() => { process.env = original; });
  const steps = [{ edition: first }, '首条 [L1]，另外 [L2, L12、L99，W5]。', { resume: true }, '下一条 [L1]。'];
  t.mock.method(globalThis, 'fetch', async (_input: string, init: RequestInit) => {
    const step = steps.shift();
    assert(step);
    const request = JSON.parse(String(init.body));
    if (typeof step !== 'string' && step.resume) assert.match(JSON.stringify(request.messages), /resume=true/);
    const text = typeof step === 'string';
    const delta = text ? { content: step } : { tool_calls: [{ index: 0, type: 'function', id: randomUUID(),
      function: { name: 'search_entries', arguments: JSON.stringify(step) } }] };
    const event = (delta: unknown, finish_reason: string | null) => 'data: '
      + JSON.stringify({ id: 'offline', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    return new Response(event({ role: 'assistant', ...delta }, null) + event({}, text ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const page = await runProjectAgent('第一页', db);
  assert.equal(page.search?.read, 12);
  assert.match(page.answer, /剩余 1 条/);
  assert.doesNotMatch(page.answer, /L99|W5/);
  assert.match(page.answer, /引用未核实/);
  assert.deepEqual(page.local?.map(item => item.id), ['arxiv:2611.10000', 'arxiv:2611.10001', 'arxiv:2611.10011']);
  const second = await runProjectAgent('继续', db, { previous: page });
  assert.equal(second.search, undefined);
  assert.equal(second.answer, '下一条 [L1]。');
  assert.deepEqual(second.local?.map(item => item.id), ['arxiv:2611.10012']);
  assert.equal(steps.length, 0);
});
