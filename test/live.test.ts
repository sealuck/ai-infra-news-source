import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { configuredSources, createDailyManifest, publishDaily, registerDailyCandidates, reviewDaily } from '../src/app/daily.js';
import { assessDailyWithLlm, editorialEvidence, llmBackend, llmSettings, requestLlmJson } from '../src/app/llm-assessment.js';
import { modelEnvironment, prepareModelPreference, saveModelPreference } from '../src/app/model-preference.js';
import { backtestKeyword, entryLabels, followAuthor, renameLabel } from '../src/app/project-actions.js';
import { projectTools, type PendingAssistantProposal } from '../src/app/project-agent-tools.js';
import { publicFeed, publicSourceUrl } from '../src/app/public-feed.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { seedDatabase } from '../src/app/config.js';
import { changeLabel, listLabels } from '../src/app/entries.js';
import { loadPaperInterests, matchPaperInterest, paperInterestHash } from '../src/app/paper-interests.js';
import { trackedRepositories } from '../src/app/repository-tracking.js';
import { editableWatchTargets, saveWatchTarget } from '../src/app/watch-settings.js';
import { approvedWatchIdentities, listWatchProposals } from '../src/app/watch-proposals.js';
import { finishCollection, recoveryState, retryDue, retryNotice } from '../src/app/collection-retry.js';
import { scanDaily } from '../src/collectors/daily.js';
import { issueWindow } from '../src/core/time.js';
import { collectPapers, getManifest, publishPapers } from '../src/app/live.js';
import { importDigests } from '../src/app/import-digests.js';
import { previewKimi } from '../src/app/kimi-preview.js';
import { enrichPaperReadings, readPaperReading } from '../src/app/paper-reading.js';
import { abstractPairs } from '../src/web/workspace.js';
import { parseListing, parsePaper, SourceHttpError } from '../src/collectors/arxiv.js';
import { openDatabase, root } from '../src/db/connection.js';
import { hash, readJson } from '../src/core/json.js';
import { createReviewServer } from '../src/web/server.js';
import { settingsPage } from '../src/web/settings.js';
import { analyzeSetup, setupSnapshot } from '../src/app/collection-setup.js';
import { displaySources, trimSourceFooters } from '../src/web/source-links.js';
import { groupNews, screenNews } from '../src/app/news-policy.js';
import { newsTitle } from '../src/core/news-title.js';
import { displayDigest } from '../src/core/news-digest.js';
import { listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { saveRecords, type SourceRecord } from '../src/app/publication.js';

const issue = '2026-11-23';
const id = '2611.25636';
const paperAlias = 'paper:' + id + 'v1';
const createPaper = (id: string, title: string, people: string[]) => [
  '<meta name="citation_arxiv_id" content="' + id + '">',
  '<meta name="citation_title" content="' + title + '">',
  '<meta property="og:description" content="PIM compilation for &lt;devices&gt;.">',
  ...people.map(name => '<meta name="citation_author" content="' + name + '">'),
  '<div class="submission-history"><strong>[v1]</strong> Thu, 19 Nov 2026 07:23:03 UTC (1 MB)</div>',
].join('\n');

test('collection setup retains its unapplied analysis across tabs and restarts, and applies only the selected additions', async t => {
  const temporary = mkdtempDisposableSync(join(tmpdir(), 'ai-infra-setup-draft-'));
  t.after(() => temporary.remove());
  const path = join(temporary.path, 'workbench.sqlite');
  let db = openDatabase(path);
  seedDatabase(db);
  const version = setupSnapshot(db).version;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let server = createReviewServer(db, 0, { setupAnalysis: async (snapshot, selection, _model, _read, _now, sources) => {
    sources?.onProgress?.('正在测试后台分析');
    await gate;
    const date = new Date('2026-12-06T00:00:00Z');
    const rows = Array.from({ length: 4 }, (_, index) => ({ id: '2611.1000' + (index + 1) + 'v1',
      title: 'Tensor sharding for training system ' + (index + 1), abstract: 'We propose tensor sharding for distributed training.' }));
    return analyzeSetup(snapshot, selection, async instructions => instructions.startsWith('Verify recent') ? {
      decisionsByKeyword: { 'tensor sharding': Object.fromEntries(rows.map(row => [row.id,
        { related: true, reason: 'Evaluates sharding', evidence: row.title }])) },
    } : { categories: ['cs.DC'], interestKeywords: ['tensor sharding'] }, async input => {
      const url = new URL(input);
      if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Sat, 05 Dec 2026 00:00:00 GMT</pubDate></channel></rss>';
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    }, date, { savedRss: () => ({ batches: [{ date: '2026-11-26', rows }], unavailable: 0 }) });
  } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    let origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const response = await fetch(origin + '/configure?tab=setup', { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ action: 'analyze', version, interests: 'tensor sharding' }) });
    assert.equal(response.status, 303);
    const progress = new URL(response.headers.get('location')!, origin);
    const status = origin + '/api/settings/setup/status?job=' + progress.searchParams.get('job');
    assert.match(await (await fetch(progress)).text(), /data-setup-job=/);
    assert.equal((await fetch(origin + '/configure?tab=repositories')).status, 200);
    assert.equal((await (await fetch(status)).json()).status, 'running');
    const working = await (await fetch(origin + '/configure?tab=setup')).text();
    assert.match(working, /<button name="action" value="analyze" type="submit" disabled>分析中<\/button>/);
    assert.doesNotMatch(working, /正在测试后台分析|可以切换标签页/);
    finish();
    for (let i = 0; i < 50 && (await (await fetch(status)).json()).status === 'running'; i++) await delay(20);
    assert.equal((await (await fetch(status)).json()).status, 'complete');
    const completed = await (await fetch(origin + '/configure?tab=setup')).text();
    assert.match(completed, /采集建议/);
    const draftId = completed.match(/name="setupDraft" value="([^"]+)"/)?.[1];
    assert(draftId);
    assert.equal(setupSnapshot(db).version, version);

    await once(server.close(), 'close');
    db.close();
    db = openDatabase(path);
    server = createReviewServer(db, 0).listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await fetch(origin + '/configure?tab=papers');
    const restored = await (await fetch(origin + '/configure?tab=setup')).text();
    assert.match(restored, /采集建议/);
    assert.match(restored, />tensor sharding<\/textarea>/);
    assert(restored.includes('name="setupDraft" value="' + draftId + '"'));
    const before = configuredSources(db);
    const apply = new URLSearchParams({ action: 'apply', setupDraft: draftId, version, interests: 'tensor sharding', keyword: 'tensor sharding' });
    const submit = (body: URLSearchParams) => fetch(origin + '/configure?tab=setup', { method: 'POST', redirect: 'manual', body });
    const invalid = new URLSearchParams(apply);
    invalid.set('newAuthor', 'missing account');
    assert.equal((await submit(invalid)).status, 400);
    assert.match(await (await fetch(origin + '/configure?tab=setup')).text(), /采集建议/);
    assert.equal((await submit(apply)).status, 303);
    const after = configuredSources(db);
    assert.deepEqual(after.releaseRepositories, before.releaseRepositories);
    assert.deepEqual(after.accounts, before.accounts);
    assert.deepEqual(after.paperCategories, before.paperCategories);
    assert(after.paperTracking?.interests.topics.some(topic => topic.terms.includes('tensor sharding')));
    assert.doesNotMatch(await (await fetch(origin + '/configure?tab=setup')).text(), /采集建议/);
  } finally {
    finish();
    if (server.listening) await once(server.close(), 'close');
    db.close();
  }
});

test('the local assistant shares accepted requests across pages without resubmitting them', async () => {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  const server = createReviewServer(db, 0, { projectAgent: async () => ({ answer: '未找到直接相关条目。' }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const endpoint = origin + '/api/agent-search';
    const requestId = '5193d42e-1b25-47ff-8120-27cf62dc9c46';
    const request = { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '查询测试数据', requestId }) };
    assert.equal((await fetch(endpoint + '?scope=archived', request)).status, 202);
    assert.match(await (await fetch(origin + '/configure')).text(), /popover="manual"[^>]*aria-labelledby="news-assistant-title"/);
    const snapshot = await (await fetch(endpoint)).json();
    assert.deepEqual(snapshot.turns, [{
      id: requestId, question: '查询测试数据', result: { answer: '未找到直接相关条目。' },
    }]);
    assert.equal((await fetch(endpoint + '?scope=history', request)).status, 202);
    assert.deepEqual(await (await fetch(endpoint + '?since=' + snapshot.version)).json(), { version: snapshot.version });
  } finally {
    server.close();
    await once(server, 'close');
    db.close();
  }
});

test('the local workbench forwards free-form tasks to the configured project agent', async () => {
  const db = openDatabase(':memory:');
  const tasks: unknown[] = [];
  const server = createReviewServer(db, 0, { projectAgent: async task => { tasks.push(JSON.parse(task)); return { answer: '已完成' }; } })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    for (const question of ['看看日报收集脚本里哪里可以改善', 'https://arxiv.org/abs/2505.23819']) {
      const response = await fetch(base + '/api/agent-search?scope=archived', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ question }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { answer: '已完成' });
      assert.deepEqual(tasks.at(-1), { question, view: 'archived', filters: '', history: [] });
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('the assistant publishes live updates and stops only the requested active turn', async () => {
  const db = openDatabase(':memory:');
  let executions = 0;
  const server = createReviewServer(db, 0, { projectAgent: async (_task, { signal, onUpdate }) => {
    if (++executions > 1) return { answer: '继续完成' };
    onUpdate?.({ type: 'model' });
    onUpdate?.({ type: 'tool', id: 'search', label: '检索本地资讯', state: 'running' });
    onUpdate?.({ type: 'tool', id: 'search', label: '检索本地资讯', state: 'done', summary: '找到 2 条' });
    onUpdate?.({ type: 'text', delta: '已找到结果' });
    await delay(2000, undefined, { signal });
    return { answer: '已完成' };
  } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/agent-search';
    const first = '5193d42e-1b25-47ff-8120-27cf62dc9c46';
    const second = '5193d42e-1b25-47ff-8120-27cf62dc9c47';
    const post = (path: string, requestId: string) => fetch(url + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, question: '查库' }) });
    const snapshot = async () => (await fetch(url)).json();
    assert.equal((await post('?scope=archived', first)).status, 202);
    const pending = (await snapshot()).turns[0];
    assert.equal(pending.phase, 'writing');
    assert.equal(pending.partial, '已找到结果');
    assert.deepEqual(pending.tools, [{ type: 'tool', id: 'search', label: '检索本地资讯', state: 'done', summary: '找到 2 条' }]);
    assert.equal((await post('/stop', second)).status, 404);
    assert.equal((await post('?scope=archived', second)).status, 409);
    assert.equal((await post('/stop', first)).status, 200);
    const stopped = (await snapshot()).turns[0];
    assert.equal(stopped.phase, 'stopped');
    assert.equal(stopped.result, undefined);
    assert.equal(stopped.partial, '已找到结果');
    assert.equal((await post('/stop', first)).status, 200);
    assert.equal((await post('?scope=history', second)).status, 202);
    assert.equal((await snapshot()).turns.at(-1).result.answer, '继续完成');
    assert.equal(executions, 2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('the ordinary project assistant exposes news tools without a development terminal', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const proposals: PendingAssistantProposal[] = [];
    const tools = projectTools(db, undefined, undefined, proposal => proposals.push(proposal));
    assert.deepEqual(tools.map(tool => tool.name), ['search_entries', 'read_entry', 'search_web', 'compare_paper_keywords', 'project_action', 'prepare_archive', 'apply_archive']);
    const operation = tools.find(tool => tool.name === 'project_action')!;
    const args = { action: 'follow-author', input: { name: 'Ordinary Mode', handle: 'ordinary_mode' } };
    await operation.execute('preview', args);
    assert(!configuredSources(db).accounts.includes('ordinary_mode'));
    await operation.execute('apply', { ...args, apply: true });
    assert(!configuredSources(db).accounts.includes('ordinary_mode'));
    assert.equal(proposals.length, 1);
    proposals[0].confirm();
    assert(configuredSources(db).accounts.includes('ordinary_mode'));
  } finally {
    db.close();
  }
});

test('project actions preserve preview, author deduplication, and stale label protection', () => {
  const db = openDatabase(':memory:');
  const window = issueWindow(issue);
  const records: SourceRecord[] = ['1001', '1002'].map(externalId => ({
    source: 'x', scope: 'fixture', externalId, revisionKey: '1',
    url: 'https://x.com/fixture/status/' + externalId, published: { precision: 'instant', utc: window.from },
    submitted: null, payload: { title: 'Compiler fixture ' + externalId },
  }));
  const manifest = createDailyManifest(window, { records, coverage: [] });
  publishDaily(db, manifest, { schemaVersion: 1, manifestHash: manifest.manifestHash,
    entries: manifest.collection.records.map(({ alias, record }) => ({
      primary: alias, eventKind: 'technical_update', topicId: 'compiler',
      title: '编译器测试 ' + record.externalId, reasonToRead: '测试', summary: { digest: '测试' },
    })),
  });
  try {
    const follow = followAuthor(db, 'Alice Example', '@alice_fixture');
    assert(!configuredSources(db).accounts.includes('alice_fixture'));
    assert.match(follow.details[0].text, /Alice Example · @alice_fixture/);
    assert.match(follow.confirm(), /tab=watch/);
    assert(configuredSources(db).accounts.includes('alice_fixture'));
    assert.throws(() => follow.confirm(), /已在关注名单/);

    const tag = entryLabels(db, '编译器测试 1001', 'add', ['formal verification']);
    assert.deepEqual(listLabels(db, 'x:1001'), []);
    assert.equal(tag.confirm(), '/events/x%3A1001');
    assert.deepEqual(listLabels(db, 'x:1001'), ['formal verification']);
    changeLabel(db, { eventId: 'x:1002', action: 'add', label: 'verification' });
    const merge = renameLabel(db, 'formal verification', 'verification');
    assert(merge.details.some(detail => /影响 1 条资讯/.test(detail.text)));
    changeLabel(db, { eventId: 'x:1002', action: 'add', label: 'formal verification' });
    assert.throws(() => merge.confirm(), /已变化/);
    renameLabel(db, 'formal verification', 'verification').confirm();
    assert.deepEqual(listLabels(db, 'x:1001'), ['verification']);
    assert.deepEqual(listLabels(db, 'x:1002'), ['verification']);
    entryLabels(db, '/events/x%3A1002', 'remove', ['verification']).confirm();
    assert.deepEqual(listLabels(db, 'x:1002'), []);
  } finally {
    db.close();
  }
});

test('project keyword action previews differences and rejects stale policy writes', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const window = issueWindow('2099-01-01');
    registerDailyCandidates(db, createDailyManifest(window, { coverage: [], records: [{
      source: 'arxiv', scope: 'test', externalId: '9901.12345', revisionKey: 'v1', url: 'https://arxiv.org/abs/9901.12345v1',
      submitted: null, published: { precision: 'instant', utc: window.from },
      payload: { title: 'Backtest Probe for Spatial Workloads', abstract: 'We propose a placement strategy.' },
    }] }));
    const policy = paperInterestHash(loadPaperInterests(db));
    const additional = ['Tiled kernels', 'Loop transformations'].map((title, index) => ({
      id: '9901.1234' + (index + 6) + 'v1', title: 'Backtest Probe for ' + title, abstract: 'We propose a placement strategy.',
    }));
    const unsupported = await backtestKeyword(db, 'backtest probe', 'compiler/mlir', {
      history: async () => ({ papers: new Map(), incomplete: false }),
    });
    assert.equal(unsupported.applicable, false);
    assert.throws(() => unsupported.confirm(), /关键词验证未通过/);
    const options = { history: async () => ({ papers: new Map([['backtest probe', additional]]), incomplete: false }) };
    const draft = await backtestKeyword(db, 'backtest probe', 'compiler/mlir', options);
    const stale = await backtestKeyword(db, 'backtest probe', 'compiler/mlir', options);
    assert.equal(draft.title, '论文关键词回测');
    assert(draft.details.some(line => line.href === 'https://arxiv.org/abs/9901.12345v1'));
    assert.equal(paperInterestHash(loadPaperInterests(db)), policy);
    assert.match(draft.confirm(), /direction=compiler%2Fmlir/);
    assert(loadPaperInterests(db).topics.find(topic => topic.id === 'compiler/mlir')?.terms.includes('backtest probe'));
    assert.throws(() => stale.confirm(), /论文规则已变化/);
    await assert.rejects(() => backtestKeyword(db, 'tensor layout', 'compiler/layout'), /已经在/);
  } finally {
    db.close();
  }
});

test('abstract paragraphs alternate without guessing across mismatched sentence counts', () => {
  const english = 'The compiler lowers tensors. The back end allocates rows. The evaluation uses a simulator.';
  assert.deepEqual(abstractPairs(english, '编译器降低张量。后端分配行。\n\n评估使用模拟器。'), [
    { english: 'The compiler lowers tensors. The back end allocates rows.', chinese: '编译器降低张量。后端分配行。' },
    { english: 'The evaluation uses a simulator.', chinese: '评估使用模拟器。' },
  ]);
  assert.deepEqual(abstractPairs(english, '编译和分配。\n\n用模拟评估。'), []);
});

test('reading sources show descriptive titles and omit the internal digest index', () => {
  const entry = { id: 'github-pr:apache/tvm#21005', title: 'Apache TVM 提交与缓存' };
  const raw = [
    { url: 'https://example.invalid/internal-digest', label: '原日报汇总（11 月 17–23 日）' },
    { url: 'https://github.com/apache/tvm/pull/21005', label: '#21005' },
    { url: 'https://github.com/apache/tvm/pull/21007', label: '#21007' },
  ];
  assert.deepEqual(displaySources(raw, entry), [
    { url: raw[1].url, label: 'Apache TVM #21005 · WebGPU 非阻塞提交' },
    { url: raw[2].url, label: 'Apache TVM #21007 · KV 缓存增量检查点' },
  ]);
  const pulls = [
    { url: 'https://github.com/vllm-project/vllm/pull/71973', label: '持久化 FlyDSL 解码与校验' },
    { url: 'https://github.com/vllm-project/vllm/pull/71992#issuecomment-10', label: '上游合入记录' },
    { url: 'https://github.com/vllm-project/vllm/pull/71876', label: 'vLLM PR #71876 的窄矩阵乘优化' },
    { url: 'https://github.com/llvm/llvm-project/pull/248659', label: '上游合入记录' },
    { url: 'https://github.com/example/tool/pull/42', label: '验证与 #40 的交互' },
  ];
  const evidence = [{ url: pulls[1].url.split('#')[0], title: '[Perf][ROCm] Avoid Triton JIT during serving' }];
  assert.deepEqual(displaySources(pulls, { ...entry, evidence }).map(source => source.label), [
    'vLLM #71973 · 持久化 FlyDSL 解码与校验',
    'vLLM #71992 · Avoid Triton JIT during serving',
    'vLLM #71876 · 窄矩阵乘优化',
    'LLVM #248659',
    'example/tool #42 · 验证与 #40 的交互',
  ]);
  const article = { url: 'https://www.cerebras.ai/blog/high-level-code-wafer-scale-performance', label: '发布原文' };
  const sdk = { url: 'https://labs.cerebras.ai/getting-started/', label: 'Labs SDK' };
  assert.equal(displaySources([article], { id: 'cerebras', title: 'Tungsten' })[0].label, 'Cerebras · Tungsten 与 Aviary 介绍');
  assert.equal(trimSourceFooters('可以用模拟器。 发布原文 · Labs SDK', [article, sdk]), '可以用模拟器。');
  assert.equal(trimSourceFooters('Labs SDK 提供模拟器。', [sdk]), 'Labs SDK 提供模拟器。');
  const legacy = ['S7', 'S8'].map(section => ({ url: 'https://arxiv.org/html/2611.30446v1#' + section, label: '核验材料' }));
  assert.deepEqual(displaySources(legacy, entry).map(source => source.label), ['arXiv 2611.30446v1 · S7', 'arXiv 2611.30446v1 · S8']);
});

test('arXiv parsing retains publication precision, author names, version and submission instant', () => {
  const listing = parseListing("<h3>Showing new listings for Friday, 20 November 2026</h3><a href='/abs/2611.25636'>Paper</a>");
  assert.deepEqual(listing, { announcementDate: '2026-11-20', ids: [id] });
  const html = createPaper(id, 'Tenon &amp; test', ['Zhang, Niansong', 'Guo, Shiran']);
  const paper = parsePaper(html, id, listing.announcementDate);
  assert.deepEqual(paper.payload.authors, ['Niansong Zhang', 'Shiran Guo']);
  assert.equal(paper.payload.title, 'Tenon & test');
  assert.equal(paper.payload.abstract, 'PIM compilation for <devices>.');
  assert.deepEqual(paper.submitted, { precision: 'instant', utc: '2026-11-19T07:23:03.000Z' });
  assert.deepEqual(paper.published, { precision: 'date', calendarDate: '2026-11-20' });
  assert.throws(() => parsePaper(html, '2611.25637'), /mismatched/);
});

test('paper imports get a versioned reading page and brief releases stay in the feed', async context => {
  const network = globalThis.fetch;
  const requests: string[] = [];
  const interrupted = 'https://arxiv.org/html/2611.23848v1';
  let available = false;
  const kimiRequests: string[] = [];
  context.mock.method(globalThis, 'fetch', async (input: string | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return network(url, options);
    if (url.startsWith('https://api.openalex.org/')) {
      return new URL(url).searchParams.has('search') ? Response.json({ results: [] }) : new Response(null, { status: 404 });
    }
    if (url.startsWith('https://papers.cool/')) {
      const method = options?.method ?? 'GET';
      kimiRequests.push(method + ' ' + url);
      if (url.endsWith('2611.15130') && method === 'GET') return new Response('', { status: 404 });
      if (url.endsWith('2611.22280')) return new Response('', { status: 429 });
      return new Response('<p class="faq-q"><strong>Q1</strong>: 解决什么问题？</p><div class="faq-a">Cross-target layout.</div>'
        + '<p class="faq-q"><strong>Q3</strong>: 如何解决？</p><div class="faq-a">Global constraints.<script>unsafeMarkup()</script></div>'
        + '<p class="faq-q"><strong>Q7</strong>: External chat</p><div class="faq-a">Excluded promotion.</div>');
    }
    assert.match(url, /^https:\/\/arxiv\.org\/(abs|html)\//);
    requests.push(url);
    const match = /\/(abs|html)\/(\d+\.\d+)v\d+$/.exec(url)!;
    if (match[1] === 'abs') return new Response(createPaper(match[2], 'Official paper title', ['Ma, Likai']));
    if (url === interrupted && !available) return new Response('Temporary failure', { status: 503 });
    return new Response('<article class="ltx_document"><div class="ltx_authors"><span class="ltx_creator ltx_role_author">'
      + '<span class="ltx_personname">Likai Ma</span><span class="ltx_affiliation_institution">Peking University</span></span></div>'
      + '<div class="ltx_abstract">Abstract</div><section id="S7" class="ltx_section"><h2>7 Evaluation</h2></section></article>');
  });
  const db = openDatabase(':memory:');
  importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
  const eventId = 'github-release:nvidia/tensorrt@v11.5';
  const analysis = db.prepare("UPDATE event_revision SET summary_json = json_set(summary_json, '$.approach', ?) WHERE event_id = ?")
    .run('独立的实现分析，仅用于验证详情入口的类型判断。', eventId);
  assert(Number(analysis.changes) > 0);
  const server = createReviewServer(db, 0).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const url = origin + '/events/' + encodeURIComponent(eventId);
    const paperPath = '/events/arxiv%3A2611.13741';
    const paper = await fetch(origin + paperPath);
    assert.equal(paper.status, 200);
    const initialPaper = await paper.text();
    assert.match(initialPaper, /正在补充本版本/);
    const batches = await Promise.all([enrichPaperReadings(db), enrichPaperReadings(db)]);
    assert.equal(batches.flat().filter(row => row.available).length, 13);
    const retry = batches.flat().find(row => row.retry && row.eventId === 'arxiv:2611.23848');
    assert.ok(retry);
    assert.equal(requests.length, new Set(requests).size);
    assert(requests.includes('https://arxiv.org/html/2609.30059v3'));
    assert.deepEqual(await enrichPaperReadings(db), []);
    const previousRequests = requests.length;
    db.prepare("UPDATE paper_reading SET retry_after_utc = '2000-01-01T00:00:00Z' WHERE revision_id = ?").run(retry.revisionId);
    available = true;
    const [recovered] = await enrichPaperReadings(db);
    assert.equal(recovered.eventId, retry.eventId);
    assert.equal(recovered.available, true);
    assert.equal(readPaperReading(db, retry.revisionId)?.delayed, false);
    assert.deepEqual(requests.slice(previousRequests), [interrupted]);
    const enriched = await (await fetch(origin + paperPath)).text();
    assert.match(enriched, /<h1>Arknife，/);
    assert.match(enriched, /<dl class="paper-credits detail-credits">[\s\S]*?<dt>作者<\/dt>[\s\S]*?<dt>机构<\/dt>/);
    assert.match(enriched, /<dt>作者<\/dt><dd>[^<]*Likai Ma/);
    assert.match(enriched, /<dt>机构<\/dt><dd>Peking University<\/dd>/);
    assert.doesNotMatch(enriched, /查看原文作者与机构对应|原文章节/);
    assert.match(enriched, /<div class="section-text" lang="en">/);
    assert.doesNotMatch(enriched, /英文原文|>arXiv v1<\/a>/);
    assert.match(enriched, /Official paper title/);
    assert.doesNotMatch(enriched, /https:\/\/arxiv\.org\/html\/2611\.13741v1#S7/);
    const preview = await previewKimi(db, '2611.13741v1');
    assert.equal(preview.status, 'ready');
    assert.equal(preview.source, 'https://papers.cool/arxiv/2611.13741');
    assert.deepEqual(preview.answers.map(item => item.number), [1, 3]);
    assert.deepEqual(await previewKimi(db, '2611.13741v1'), preview);
    const withPreview = await (await fetch(origin + paperPath)).text();
    assert.match(withPreview, /class="paper-actions"><a href="https:\/\/papers\.cool\/arxiv\/2611\.13741"[^>]*>Kimi 预读<\/a>/);
    assert.doesNotMatch(withPreview, /预读与原文核验|已取得 Kimi 问答/);
    assert.doesNotMatch(withPreview, /unsafeMarkup|Excluded promotion|Cross-target layout|Global constraints/);
    assert.equal((await previewKimi(db, '2611.15130v1')).status, 'ready');
    assert.equal((await previewKimi(db, '2611.22280v1')).status, 'unavailable');
    assert.equal((await previewKimi(db, '2611.23848v1')).status, 'pending');
    assert.deepEqual(kimiRequests.map(request => request.split(' ')[0]), ['GET', 'GET', 'POST', 'GET']);
    const oldLink = await fetch(url, { redirect: 'manual' });
    assert.equal(oldLink.status, 302);
    const target = oldLink.headers.get('location')!;
    assert.match(target, /^\/history#review-/);
    const [, anchor] = target.split('#');
    const history = '/history?from=2026-11-17&through=2026-11-23&keyword=TensorRT';
    const html = await (await fetch(origin + history)).text();
    assert(html.includes('id="' + anchor + '"'));
    assert.match(html, /<h2>TensorRT 11\.5[^<]+<\/h2><div class="feed-title-actions"><button[^>]+data-single-review>归档/);
    assert(!html.includes(encodeURIComponent(eventId)));
    assert.match(html, /<form class="tag-picker label-picker" data-label-add>/);
    assert.match(html, /<div class="tag-picker-options" role="group" aria-label="已有标签" data-label-checklist>/);
    assert.doesNotMatch(html, /<datalist/);
    assert.doesNotMatch(html, /编辑条目信息/);
    const papers = await (await fetch(origin + '/history?from=2026-11-17&through=2026-11-23&kind=paper')).text();
    assert.match(papers, /<option value="paper" selected>论文<\/option>/);
    assert(!papers.includes('TensorRT 11.5'));
    assert(papers.includes(paperPath));
    const labelled = await fetch(origin + '/api/entries/labels?choices', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId, action: 'add', label: 'CUDA 版本' }),
    });
    assert.deepEqual(await labelled.json(), { labels: ['CUDA 版本'], choices: ['CUDA 版本'] });
    const filtered = await (await fetch(origin + history + '&label=' + encodeURIComponent('CUDA 版本'))).text();
    assert.match(filtered, /class="chip label-text">CUDA 版本<\/span><button[^>]*data-remove-label="CUDA 版本"[^>]*>×/);
    assert.match(filtered, /<template id="available-labels" data-labels="\[&quot;CUDA 版本&quot;\]">/);
    const multi = await fetch(origin + '/api/entries/labels?choices', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId, action: 'add', labels: ['CUDA 版本', '可移植性', 'CUDA 版本'] }),
    });
    assert.equal(multi.status, 200);
    assert.deepEqual((await multi.json()).labels, ['CUDA 版本', '可移植性']);
    assert.match(html, /给所选加标签/);
    assert.match(html, /type="button" class="batch-count" aria-expanded="true" aria-controls="batch-selection"/);
    assert.match(html, /<ul id="batch-selection" aria-label="已选资讯">/);
    const batchRows = listItems(db, 'pending').filter(item => item.event_id === eventId || item.event_id === 'arxiv:2611.13741');
    assert.equal(batchRows.length, 2);
    const batch = (itemIds: string[]) => fetch(origin + '/api/entries/labels/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemIds, labels: ['待精读', '代码生成', '代码生成'] }),
    });
    assert.equal((await batch([batchRows[0].id, 'missing'])).status, 400);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entry_label WHERE label = '待精读'").get()?.n, 0);
    const applied = await (await batch(batchRows.map(item => item.id))).json();
    assert.equal(applied.items.length, 2);
    assert(applied.items.every((item: { labels: string[] }) => item.labels.includes('待精读') && item.labels.includes('代码生成')));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('live contracts and local review page preserve evidence, topic and archival state', async context => {
  const sources = new Map([
    ['https://arxiv.org/abs/' + id, createPaper(id, 'Tenon &lt;PIM&gt;', ['Zhang, Niansong', 'Guo, Shiran'])],
    ['https://arxiv.org/html/' + id + 'v1', '<div>Niansong Zhang · Cornell University</div><div class="ltx_abstract">Abstract</div>'],
    ['https://www.zzzdavid.tech/', '<h1>Niansong Zhang</h1><p>Cornell University</p>'],
    ['https://zhang.ece.cornell.edu/index.html', '<h2>Niansong Zhang</h2>'],
    ['https://arxiv.org/abs/2404.04815', createPaper('2404.04815', 'Allo', ['Chen, Hongzheng', 'Zhang, Niansong'])],
    ['https://arxiv.org/html/2404.04815', '<p>Niansong Zhang · Equal contribution</p><div class="ltx_abstract">Abstract</div>'],
  ]);
  const network = globalThis.fetch;
  const requests: string[] = [];
  let releaseFullText!: () => void;
  const fullTextWait = new Promise<void>(resolve => { releaseFullText = resolve; });
  context.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return network(url, options);
    requests.push(url);
    if (url === 'https://arxiv.org/html/' + id + 'v1') await fullTextWait;
    const html = sources.get(url);
    return new Response(html ?? 'unknown', { status: html ? 200 : 404 });
  });
  const db = openDatabase(':memory:');
  try {
    const collection = await collectPapers(db, issue, { papers: [id], categories: [], authors: [], limit: 1 });
    assert.equal(collection.candidateCount, 1);
    const manifest = getManifest(db, issue);
    assert.deepEqual(manifest.candidates[0].affiliations, []);
    assert.deepEqual(manifest.candidates[0].confirmedBackground, []);
    assert.deepEqual(requests, ['https://arxiv.org/abs/' + id]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM review_item').get()?.count, 0);
    const assessment = { schemaVersion: 1, runId: manifest.runId, manifestHash: manifest.manifestHash, decisions: [{
      paper: paperAlias, kind: 'new_event', draft: {
        topicId: 'compiler/lowering', reasonToRead: 'PIM compiler', evidence: [paperAlias],
        summary: { problem: 'Retargeting', contributions: ['Layout'], results: [],
          approach: 'A linear layout algebra', authorBackground: 'Manually checked lab context',
          reading: 'Primary text needed for simulation details',
          researchLinks: [{ label: 'Lab profile', url: 'https://www.zzzdavid.tech/' }] },
      },
    }] };
    assert.throws(() => publishPapers(db, issue, { ...assessment, manifestHash: 'older' }), /current manifest/);
    assert.throws(() => publishPapers(db, issue, { ...assessment, decisions: [] }), /every candidate/);
    const forged = structuredClone(assessment);
    forged.decisions[0].draft.evidence = ['invented'];
    assert.throws(() => publishPapers(db, issue, forged), /Invalid evidence references/);
    assert.equal(publishPapers(db, issue, assessment).items.length, 1);
    assert.equal(publishPapers(db, issue, assessment).items.length, 1);
    const server = createReviewServer(db, 0);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const filter = '?topicId=compiler%2Flowering&organization=cornell';
      const topicOnly = '?topicId=compiler%2Flowering';
      const page = await (await fetch(origin + '/inbox' + topicOnly)).text();
      assert.match(page, /<h1 class="visually-hidden">当日资讯<\/h1>/);
      assert.match(page, /<a href="\/history\?topicId=compiler%2Flowering">历史资讯<\/a>/);
      assert.doesNotMatch(page, /value="skip"/);
      const history = await (await fetch(origin + '/history')).text();
      assert.match(history, /<h1 class="visually-hidden">历史资讯<\/h1>/);
      assert.match(history, /name="months"[^>]+value="3"/);
      const changedWindow = await fetch(origin + '/history?months=6');
      assert.match(await changedWindow.text(), /name="months"[^>]+value="6"/);
      const cookie = changedWindow.headers.get('set-cookie')?.split(';')[0];
      assert.equal(cookie, 'history_months=6');
      const remembered = await (await fetch(origin + '/history', { headers: { Cookie: cookie } })).text();
      assert.match(remembered, /name="months"[^>]+value="6"/);
      assert.match(page, /Tenon &lt;PIM&gt;/);
      assert.match(page, /class="feed-detail"[^>]+href="\/events\/arxiv%3A2611\.25636\?topicId=compiler%2Flowering"/);
      assert.match(page, /data-domain="compiler">异构后端与 lowering<\/span>/);
      assert.match(page, /<dt>作者<\/dt><dd>Niansong Zhang、Shiran Guo<\/dd>/);
      assert.match(page, /class="feed-text">[\s\S]*?Retargeting[\s\S]*?<p>Layout<\/p>[\s\S]*?A linear layout algebra/);
      assert.match(page, /class="feed-sources">[\s\S]*?https:\/\/arxiv.org\/abs\/2611.25636/);
      assert.match(page, /归档所选/);
      assert.equal((page.match(/>Niansong Zhang<\/option>/g) ?? []).length, 1);
      const href = '/events/arxiv%3A' + id;
      const article = await (await fetch(origin + href)).text();
      assert.doesNotMatch(article, /编辑条目信息/);
      assert.match(article, /<div class="page-title"><h1>Tenon &lt;PIM&gt;<\/h1><form[^>]+data-review="detail">[^]*?value="archive"/);
      assert.equal((article.match(/data-review="detail"/g) ?? []).length, 1);
      assert.match(article, /Manually checked lab context/);
      assert.match(article, /class="paper-takeaway">[\s\S]*?<\/section><section class="entry-section" data-section="background">[\s\S]*?class="paper-attribution"[\s\S]*?<\/section><section class="entry-section" data-section="problem">/);
      assert.doesNotMatch(article, /Primary text needed for simulation details/);
      assert.match(article, /<link rel="stylesheet" href="\/assets\/katex\/katex\.min\.css">/);
      assert.doesNotMatch(page, /\/assets\/katex\//);
      const assets = [
        ['katex.min.css', 'text/css'],
        ['katex.min.js', 'text/javascript'],
        ['contrib/auto-render.min.js', 'text/javascript'],
        ['fonts/KaTeX_Main-Regular.woff2', 'font/woff2'],
      ];
      for (const [path, type] of assets) {
        const asset = await fetch(origin + '/assets/katex/' + path);
        assert.equal(asset.status, 200);
        assert.equal(asset.headers.get('content-type'), type);
        assert((await asset.arrayBuffer()).byteLength > 0);
      }
      assert.equal((await fetch(origin + '/assets/katex/contrib/../package.json')).status, 404);
      assert.match(article, /<section class="entry-section" data-section="background">[\s\S]*?编辑本节[\s\S]*?<form class="section-editor" data-entry-form="section" hidden>/);
      assert.match(article, /<nav class="entry-outline"[^>]+><details open><summary>论文评读<\/summary>/);
      assert.match(article, /<details class="section-menu"><summary aria-label="作者与研究背景操作"/);
      assert.match(article, /<aside class="comments comment-drawer" aria-label="评论" hidden>/);
      assert.equal(requests.length, 1);
      const [item] = await (await fetch(origin + '/api/inbox' + topicOnly)).json();
      const options = { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ itemId: item.id, action: 'archive', expectedVersion: 0, requestId: 'test-http' }] }) };
      const crossOrigin = await fetch(origin + '/api/review/decisions', {
        ...options, headers: { ...options.headers, Origin: 'https://other.example' },
      });
      assert.equal(crossOrigin.status, 403);
      const first = await (await fetch(origin + '/api/review/decisions', { ...options, signal: AbortSignal.timeout(2000) })).json();
      assert(first.items[0].ok);
      const eventUrl = origin + '/api/events/' + encodeURIComponent('arxiv:' + id);
      const snapshot = async () => (await (await fetch(eventUrl)).json()).revisions[0].snapshot;
      assert.equal((await snapshot()).verification, 'queued');
      assert.equal((await (await fetch(origin + '/api/archive' + topicOnly)).json()).length, 1);
      assert.deepEqual(await (await fetch(origin + '/api/inbox' + topicOnly)).json(), []);
      assert.match(await (await fetch(origin + href)).text(), /正在后台核验/);
      releaseFullText();
      let verified = await snapshot();
      for (let attempt = 0; verified.verification === 'queued' && attempt < 80; attempt++) {
        await delay(10);
        verified = await snapshot();
      }
      assert.equal(verified.verification, 'complete');
      assert(requests.includes('https://arxiv.org/html/' + id + 'v1'));
      const verifiedCount = requests.length;
      assert.deepEqual(await (await fetch(origin + '/api/review/decisions', options)).json(), first);
      assert.equal(requests.length, verifiedCount);
      assert.deepEqual(await (await fetch(origin + '/api/inbox' + topicOnly)).json(), []);
      const archiveFeed = await (await fetch(origin + '/archive' + filter)).text();
      assert.match(archiveFeed, /Tenon &lt;PIM&gt;/);
      assert.match(archiveFeed, /<dt>机构<\/dt><dd>Cornell University<\/dd>/);
      const archived = await (await fetch(origin + href)).text();
      assert.match(archived, /<div class="page-title"><h1>Tenon &lt;PIM&gt;<\/h1><form[^>]+data-review="detail">[^]*?value="restore"/);
      assert.match(archived, /论文简报 · 已归档/);
      assert.match(archived, /Cornell University[\s\S]+共同一作/);
      assert.match(archived, /Manually checked lab context/);
      assert.match(archived, /<h3 id="[^"]+-sources">相关资料<\/h3>/);

      const Script = (await import('node:vm')).Script;
      const appScript = await (await fetch(origin + '/app.js')).text();
      assert.doesNotThrow(() => new Script(appScript));
      const entry = { eventId: 'arxiv:' + id, revisionId: item.revision_id };
      const post = (route: string, data: unknown) => fetch(origin + '/api/entries/' + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
      const edit = { ...entry, version: 0, draft: {
        title: 'Tenon edited', topicId: 'compiler/lowering/pim', reasonToRead: 'Tested against the vendor baseline',
        sections: { background: 'Verified Cornell study', digest: '作者背景：旧作者背景待核实。\n编译器支持跨后端的布局优化。', results: '1.2x in simulation' },
        sources: [{ label: 'Primary', url: 'https://arxiv.org/abs/' + id }],
        entities: { author: ['Niansong Zhang', 'NIANSONG ZHANG'], organization: ['Cornell University', 'HKUST'] },
      } };
      assert.deepEqual(await (await post('edit', edit)).json(), { version: 1 });
      assert.equal((await post('edit', edit)).status, 400);
      const partial = { ...entry, version: 1, section: 'background', content: '  Revised Cornell profile\n\nAuthor evidence $2^r$  ' };
      assert.deepEqual(await (await post('section', partial)).json(), { version: 2, content: partial.content.trim() });
      assert.equal((await post('section', partial)).status, 400);
      assert.equal((await post('section', { ...partial, version: 2, section: 'title' })).status, 400);
      const evidenceUrl = 'https://arxiv.org/html/' + id + 'v1#S5';
      const reading = 'The baseline excludes prefill. [Figure & setup](' + evidenceUrl + ') <script>markup</script> [unsafe](javascript:alert)';
      const savedReading = await (await post('section', { ...partial, version: 2, section: 'reading', content: reading })).json();
      const evidenceLink = '<a href="' + evidenceUrl + '" rel="noreferrer">Figure &amp; setup</a>';
      assert.equal(savedReading.version, 3);
      assert.equal(savedReading.content, reading);
      assert(savedReading.html.includes(evidenceLink));
      assert(!savedReading.html.includes('<script>markup</script>'));
      assert(!savedReading.html.includes('href="javascript:'));
      const addedComment = await (await post('comments', { ...entry, section: 'results', quote: '1.2x', body: 'Check comparator' })).json();
      assert.equal(addedComment.section, 'results');
      assert.equal(addedComment.quote, '1.2x');
      assert.equal(addedComment.body, 'Check comparator');
      assert.match(addedComment.created_at_utc, /Z$/);
      const toggle = { eventId: entry.eventId, action: 'add' };
      await post('labels', { ...toggle, label: 'PIM' });
      assert.deepEqual(await (await post('labels', { ...toggle, label: 'ｐｉｍ' })).json(), { labels: ['PIM'] });
      const editedPage = await (await fetch(origin + href)).text();
      assert.match(editedPage, /Tenon edited[\s\S]+<p>Revised Cornell profile<\/p><p>Author evidence \$2\^r\$<\/p>[\s\S]+1\.2x in simulation[\s\S]+Check comparator/);
      assert(editedPage.includes(evidenceLink));
      assert.match(editedPage, /<blockquote>1\.2x<\/blockquote>/);
      assert.match(editedPage, /<article class="comment" data-comment-section="results"><strong>实验结果与边界<\/strong>/);
      const search = '?topicId=compiler%2Flowering%2Fpim&organization=cornell&label=pim&keyword=teonn';
      assert.equal((await (await fetch(origin + '/api/archive' + search)).json()).length, 1);
      assert.deepEqual(await (await fetch(origin + '/api/archive' + search + '&label=missing')).json(), []);
      const filtered = await (await fetch(origin + '/archive' + search)).text();
      assert.match(filtered, /Revised Cornell profile/);
      assert.match(filtered, /编译器支持跨后端的布局优化/);
      assert.doesNotMatch(filtered, /旧作者背景待核实/);
      assert.match(filtered, /<input type="hidden" name="topicId" value="compiler\/lowering\/pim">/);
      assert.match(filtered, /<summary[^>]+title="编译器 \/ 异构后端与 lowering \/ 近存与存内计算"/);
      assert.match(filtered, /value="PIM" checked/);
      await post('labels', { ...toggle, action: 'remove', label: 'pim' });
      assert.deepEqual(await (await fetch(origin + '/api/archive' + search)).json(), []);
      assert.equal((await (await fetch(origin + '/api/archive?topicId=compiler')).json()).length, 1);
      assert.equal((await (await fetch(origin + '/api/events/' + encodeURIComponent(entry.eventId))).json()).revisions[0].title, 'Tenon <PIM>');
      await post('labels', { ...toggle, label: 'PIM' });
      const archiveList = await (await fetch(origin + '/archive')).text();
      assert.match(archiveList, /取消归档[\s\S]+删除所选/);
      assert.match(archiveList, /<ul id="batch-selection"/);
      const review = async (...items: Record<string, unknown>[]) => (await (await fetch(origin + '/api/review/decisions', {
        ...options, body: JSON.stringify({ items }),
      })).json()).items;
      const restore = { itemId: item.id, action: 'restore', expectedVersion: 1, requestId: 'restore' };
      const [restored, invalidDelete] = await review(restore, { ...restore, action: 'delete', requestId: 'stale-delete' });
      assert.equal(restored.state, 'pending');
      assert.equal(invalidDelete.ok, false);
      assert.deepEqual((await review(restore))[0], restored);
      assert.deepEqual(await (await fetch(origin + '/api/archive')).json(), []);
      assert.equal((await (await fetch(origin + '/api/inbox')).json())[0].title, 'Tenon edited');
      assert.match(await (await fetch(origin + href)).text(), /Check comparator/);
      const before = requests.length;
      assert.equal((await review({ ...restore, action: 'archive', expectedVersion: 2, requestId: 'archive-again' }))[0].state, 'archived');
      assert.equal((await snapshot()).verification, 'complete');
      assert.equal(requests.length, before);
      const remove = { ...restore, action: 'delete', expectedVersion: 3, requestId: 'delete' };
      const [deleted] = await review(remove);
      assert.equal(deleted.state, 'deleted');
      assert.deepEqual((await review(remove))[0], deleted);
      assert.deepEqual(await (await fetch(origin + '/api/archive')).json(), []);
      assert.deepEqual(await (await fetch(origin + '/api/inbox')).json(), []);
      assert.equal((await fetch(origin + href)).status, 404);
      assert.equal((await fetch(eventUrl)).status, 404);
      assert.equal((await post('comments', { ...entry, section: 'results', body: 'Late comment' })).status, 400);
      for (const table of ['archive_entry', 'entry_edit', 'entry_comment', 'entry_label']) {
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ' + table).get()?.count, 0);
      }
    } finally {
      releaseFullText();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    db.close();
  }
});

test('fixed daily collection filters the cutoff and only publishes assessed manifest evidence', async () => {
  const window = issueWindow('2026-11-24');
  const github = 'https://github.com/example/compiler';
  const published = (n: number, utc: string, prerelease = false) => ({
    tag_name: 'v' + n, published_at: utc, html_url: github + '/releases/tag/v' + n, name: 'Compiler v' + n, author: { login: 'author' },
    prerelease,
  });
  const read = async (url: string) => {
    if (url.includes('/search/')) return JSON.stringify({ total_count: 0, incomplete_results: false, items: [] });
    const page = new URL(url).searchParams.get('page');
    return JSON.stringify(page === '2' ? [published(2, window.from), published(1, '2026-11-22T12:00:00.000Z')]
      : [published(3, window.until), ...Array.from({ length: 29 }, (_, index) => published(4 + index, window.from, true))]);
  };
  const captured = await scanDaily({
    repositories: ['example/compiler'], releaseRepositories: ['example/compiler'], accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, read);
  const manifest = createDailyManifest(window, captured);
  assert.deepEqual(manifest.collection.records.map(item => item.record.externalId), ['example/compiler@v2']);
  assert.equal(captured.metrics.requests['api.github.com'], 3);
  const index = reviewDaily(manifest, 10, 'compiler');
  const [candidate] = index.sources['github-release'].candidates;
  const assessment = { schemaVersion: 1, manifestHash: index.manifestHash, entries: [{
    primary: candidate.alias, eventKind: 'release', topicId: 'compiler', title: '编译器 v2 发布',
    reasonToRead: 'A new graph lowering path', summary: { digest: '这个版本新增图级 lowering 路径。' },
  }] };
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => publishDaily(db, manifest, { ...assessment, manifestHash: 'invalid' }), /current daily manifest/);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, entries: [{ ...assessment.entries[0], references: ['missing'] }] }),
      /Unknown or out-of-window reference/);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, policyHash: 'old-policy' }), /policy is outdated/);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, entries: [{ ...assessment.entries[0], title: 'Compiler v2' }] }), /Chinese explanation/);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, entries: [{ ...assessment.entries[0], summary: { digest: '<details>编译器原文</details>' } }] }), /processed prose/);
    assert.equal(publishDaily(db, manifest, assessment).linked, 1);
    assert.equal(publishDaily(db, manifest, assessment).linked, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM daily_report_item').get()?.count, 1);
  } finally { db.close(); }
});

test('release-only repositories defer a long GitHub reset without blocking or enabling PR sources', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-18T05:42:00Z') });
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    db.exec('UPDATE tracked_repository SET track_pull_requests = 0');
    const { repositories, releaseRepositories } = configuredSources(db);
    assert.deepEqual(repositories, []);
    const calls: string[] = [];
    let checks = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === 'https://api.github.com/rate_limit') {
        checks++;
        return Response.json({resources:{core:{remaining:60,reset:Date.now()/1000+3600}}});
      }
      calls.push(url);
      if (calls.length === 1) return new Response(null, { status: 403, headers: {
        'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.now() / 1000 + 460),
      } });
      return Response.json([]);
    });
    const input = { repositories, releaseRepositories, accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [] };
    const state = recoveryState(db);
    const start = Date.now();
    const result = await scanDaily(input, issueWindow('2026-12-18'), 1, undefined, state);
    assert.equal(Date.now(), start);
    assert.match(finishCollection(db, '2026-12-18', input, result, state), /GitHub Release/);
    const initial = calls.length;
    t.mock.timers.tick(459_999);
    await retryDue(db, () => input);
    assert.equal(calls.length, initial);
    t.mock.timers.tick(1000);
    for (let i = 0; i < 10 && retryNotice(db); i++) await retryDue(db, () => input);
    assert.equal(retryNotice(db), '');
    assert.equal(checks, 2);
    assert.deepEqual([...calls].sort(), [...releaseRepositories!.map(r => 'https://api.github.com/repos/' + r + '/releases?per_page=30'),
      calls[0]].sort());
    assert.equal(result.metrics.retries['api.github.com'] ?? 0, 0);
  } finally { db.close(); }
});

test('GitHub retries temporary failures per page and stops on permanent errors or exhausted retries', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const calls = new Map<string, number>();
  const capture = scanDaily({ repositories: [], releaseRepositories: ['a/timeout', 'b/outage', 'c/missing'],
    accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [] }, issueWindow('2026-12-18'), 1,
    async url => {
      const repo = new URL(url).pathname.split('/')[3];
      const count = (calls.get(repo) ?? 0) + 1;
      calls.set(repo, count);
      if (repo === 'missing') throw new SourceHttpError(404, url);
      if (repo === 'outage') throw new SourceHttpError(503, url);
      if (count === 1) throw new DOMException('timeout', 'TimeoutError');
      return '[]';
    });
  for (const ms of [500, 1000]) {
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(ms);
  }
  const result = await capture;
  assert.deepEqual(Object.fromEntries(calls), { timeout: 2, outage: 3, missing: 1 });
  assert.equal(result.metrics.retries['api.github.com'], 3);
  assert.deepEqual(result.coverage.filter(x => x.status === 'failed').map(x => x.scope).sort(), ['b/outage', 'c/missing']);
});

test('daily publication checks current PR permissions without blocking release references', () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const window = issueWindow('2026-12-18');
    const scope = 'llvm/llvm-project';
    const pr: SourceRecord = { source: 'github-pr', scope, externalId: scope + '#10', revisionKey: '1',
      url: 'https://github.com/LLVM/llvm-project/pull/10', published: { precision: 'instant', utc: window.from },
      submitted: null, payload: { title: 'Add MLIR GPU lowering support' } };
    const release = { ...pr, source: 'github-release', externalId: scope + '@v2', url: 'https://github.com/' + scope + '/releases/tag/v2' };
    const manifest = createDailyManifest(window, { coverage: [], records: [pr, release] });
    const alias = (source: string) => manifest.collection.records.find(r => r.record.source === source)!.alias;
    const entry = { primary: alias('github-pr'), eventKind: 'technical_update', topicId: 'compiler',
      title: '新增 GPU 编译路径', reasonToRead: '新增编译路径', summary: { digest: '新增图 lowering。' } };
    const assessment = { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: [entry] };
    db.prepare('UPDATE tracked_repository SET track_pull_requests = 0 WHERE repository = ?').run(scope);
    assert.throws(() => publishDaily(db, manifest, assessment), /Release \+ PR/);
    assert.equal(db.prepare('SELECT count(*) n FROM daily_report_item').get()!.n, 0);
    assert.equal(publishDaily(db, manifest, { ...assessment, entries: [{ ...entry, eventKind: 'release',
      primary: alias('github-release'), references: [alias('github-pr')] }] }).linked, 1);
    db.prepare('UPDATE tracked_repository SET track_pull_requests = 1, enabled = 0 WHERE repository = ?').run(scope);
    assert.throws(() => publishDaily(db, manifest, assessment), /Release \+ PR/);
    db.prepare('UPDATE tracked_repository SET enabled = 1 WHERE repository = ?').run(scope);
    const next = createDailyManifest(window, { coverage: [], records: [pr] });
    assert.equal(publishDaily(db, next, { ...assessment, manifestHash: next.manifestHash }).linked, 1);
  } finally { db.close(); }
});

test('daily collection checks announced tags without a release sweep and preserves PRs after rate limits', async () => {
  const window = issueWindow('2026-11-24');
  const repo = 'example/compiler';
  const release = 'https://github.com/' + repo + '/releases/tag/v2.0.0';
  const feed = 'https://example.com/feed.xml';
  const calls: string[] = [];
  const captured = await scanDaily({
    repositories: [repo], accounts: [], mirrors: [], categories: [], paperAuthors: [],
    feeds: [{ name: 'Example', url: feed }],
  }, window, 1, async url => {
    calls.push(url);
    if (url === feed) return '<rss><item><pubDate>' + window.from + '</pubDate><title>Announcing version 2</title>'
      + '<description><![CDATA[<a href="' + release + '">Release notes</a>]]></description></item></rss>';
    if (url.includes('/releases/tags/')) return JSON.stringify({ tag_name: 'v2.0.0', name: 'Version 2',
      published_at: window.from, html_url: release, author: { login: 'example' },
      body: 'https://github.com/' + repo + '/pull/71' });
    const query = new URL(url);
    assert.match(query.searchParams.get('q')!, /merged:2026-11-23T01:00:00\+00:00/);
    if (query.searchParams.get('page') === '2') throw new SourceHttpError(429, url, '7200');
    return JSON.stringify({ total_count: 101, items: [{ title: 'Introduce GPU graph lowering', user: { login: 'example' },
      html_url: 'https://github.com/' + repo + '/pull/71', pull_request: { merged_at: window.from } }] });
  });
  assert.equal(calls.filter(url => url.includes('/releases?')).length, 0);
  assert.equal(calls.filter(url => url.includes('/releases/tags/')).length, 1);
  assert.equal(captured.metrics.requests['api.github.com'], 3);
  assert.equal(captured.coverage.find(row => row.source === 'github-pr')?.status, 'partial');
  assert.equal(captured.coverage.find(row => row.source === 'github-release-tag')?.status, 'complete');
  assert(captured.records.some(record => record.externalId === repo + '#71'));
  const verified = await scanDaily({
    repositories: [], accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [{ name: 'Example', url: feed }],
  }, window, 1, async url => url === feed
    ? '<rss><item><pubDate>' + window.from + '</pubDate><title>Version 2</title><description>' + release + '</description></item></rss>'
    : JSON.stringify({ tag_name: 'v2.0.0', published_at: window.from, html_url: release, author: { login: 'example' } }));
  assert.equal(verified.metrics.requests['api.github.com'], 1);
  const review = reviewDaily(createDailyManifest(window, verified), 10);
  assert.equal(review.eventGroups[0].length, 2);
});

test('GitHub retries just the missing third page in the background and delivers it to the next issue', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T05:41:00Z') });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const state = recoveryState(db);
  const window = issueWindow('2026-12-05');
  const repo = 'llvm/llvm-project';
  const pages: number[] = [];
  let quotaExceeded = false;
  const input = { repositories: [repo, 'example/runtime'], accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [] };
  const transport = async (url: string) => {
    const { searchParams } = new URL(url);
    const page = Number(searchParams.get('page'));
    assert.match(searchParams.get('q')!, /2026-12-05T04:59:59\+00:00$/);
    const llvm = searchParams.get('q')!.includes(repo);
    if (llvm) {
      pages.push(page);
      if (page === 3 && !quotaExceeded) {
        quotaExceeded = true;
        throw new SourceHttpError(403, url, '0', 'resource=search, remaining=0', true);
      }
    }
    const total = llvm ? 201 : 1;
    const items = Array.from({ length: Math.min(total - (page - 1) * 100, 100) }, (_, i) => ({
      title: llvm ? 'Add MLIR lowering ' + ((page - 1) * 100 + i) : 'Add runtime support',
      html_url: 'https://github.com/' + (llvm ? repo : 'example/runtime') + '/pull/' + ((page - 1) * 100 + i + 1),
      pull_request: { merged_at: window.from },
    }));
    return JSON.stringify({ total_count: total, incomplete_results: false, items });
  };
  const captured = await scanDaily(input, window, 1, transport, state);
  finishCollection(db, window.issue, input, captured, state);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(captured.records.length, 201);
  assert(captured.coverage.some(row => row.status === 'partial'));
  t.mock.timers.tick(61_000);
  await retryDue(db, () => input, transport);
  assert.deepEqual(pages, [1, 2, 3, 3]);
  const next: typeof captured = { records: [], coverage: [], metrics: captured.metrics };
  finishCollection(db, '2026-12-06', input, next, recoveryState(db));
  assert.deepEqual(next.records.map(r => r.externalId), ['llvm/llvm-project#201']);
  const source = reviewDaily(createDailyManifest(window, captured), 2).sources['github-pr'];
  assert.deepEqual(new Set(source.candidates.map(row => row.scope)), new Set([repo, 'example/runtime']));
  assert.equal(source.scopes?.find(row => row.scope === repo)?.total, 200);
});

test('an inaccessible repository omitted by GitHub grouped search is reported as a coverage gap', async () => {
  const window = issueWindow('2026-12-05');
  const captured = await scanDaily({
    repositories: ['example/active', 'example/quiet', 'example/unavailable'],
    accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    const path = new URL(url).pathname;
    if (path === '/repos/example/quiet') return JSON.stringify({ full_name: 'example/quiet' });
    if (path === '/repos/example/unavailable') throw new SourceHttpError(404, url, null);
    assert.equal(path, '/search/issues');
    return JSON.stringify({ total_count: 1, incomplete_results: false, items: [{
      title: 'Add compiler lowering', html_url: 'https://github.com/example/active/pull/1',
      pull_request: { merged_at: window.from },
    }] });
  });
  assert.deepEqual(captured.records.map(row => row.externalId), ['example/active#1']);
  assert.equal(captured.coverage[0].status, 'partial');
  assert.match(captured.coverage[0].error!, /example\/unavailable.*404/);
  assert.doesNotMatch(captured.coverage[0].error!, /example\/quiet/);
});

test('X merges a paginated replies timeline with mirrors and audits unverified post IDs', async () => {
  const window = issueWindow('2026-12-05');
  const snowflake = (time: number) => ((BigInt(time) - 1288834974657n) << 22n).toString();
  const start = Date.parse(window.from);
  const old = snowflake(start - 1000);
  const reply = snowflake(start + 1000);
  const mirrorOnly = snowflake(start + 2000);
  const unavailable = snowflake(start + 3000);
  const calls: string[] = [];
  const status = (id: string, time: number, extra = {}) => ({
    type: 'status', id, text: 'Compiler update', created_timestamp: time / 1000, author: { screen_name: 'example' }, ...extra,
  });
  const captured = await scanDaily({
    repositories: [], accounts: ['example'], mirrors: ['https://mirror.test'], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    calls.push(url);
    const address = new URL(url);
    if (address.pathname.endsWith('/statuses')) {
      assert.equal(address.searchParams.get('with_replies'), 'true');
      if (address.searchParams.get('count') === '50') throw new SourceHttpError(404, url, null);
      return JSON.stringify(address.searchParams.has('cursor')
        ? { code: 200, results: [status(reply, start + 1000, { replying_to: { url: 'https://x.com/example/status/17' } })], cursor: { bottom: null } }
        : { code: 200, results: [status(old, start - 1000, { pinned: true })], cursor: { bottom: 'next' } });
    }
    if (address.hostname === 'mirror.test') {
      return [reply, mirrorOnly, unavailable, old].map(id => '<div class="timeline-item"><a class="tweet-link" href="/example/status/' + id + '"></a></div>').join('');
    }
    if (address.pathname.endsWith('/status/17')) throw new SourceHttpError(404, url, null);
    if (address.pathname.endsWith('/' + mirrorOnly)) return JSON.stringify({ tweet: status(mirrorOnly, start + 2000) });
    assert(address.pathname.endsWith('/' + unavailable));
    throw new SourceHttpError(404, url, null);
  });
  assert.deepEqual(captured.records.map(record => record.externalId).sort(), [reply, mirrorOnly].sort());
  assert.equal(captured.records.find(record => record.externalId === reply)?.payload.reply, true);
  assert.deepEqual(captured.records.find(record => record.externalId === reply)?.payload.links, ['https://x.com/example/status/17']);
  assert(calls.includes('https://mirror.test/example/with_replies'));
  assert(!calls.some(url => url.endsWith('/' + reply)));
  assert.equal(captured.coverage[0].status, 'partial');
  assert.match(captured.coverage[0].error!, new RegExp(unavailable + '.*404'));
  assert.equal(calls.filter(url => url.endsWith('/' + unavailable)).length, 2);
  assert.equal(calls.filter(url => url.endsWith('/status/17')).length, 1);
  const gap = captured.coverage.find(item => item.source === 'x-reply-context');
  assert.equal(gap?.status, 'failed');
  assert.match(gap?.error ?? '', /404/);
});

test('daily X sends an older original and its replies to the same review batch regardless of age', async t => {
  const window = issueWindow('2026-12-13');
  const start = Date.parse(window.from);
  const status = (screen_name: string, seconds: number, text: string, parent?: string) => {
    const instant = start + seconds * 1000;
    return { id: ((BigInt(instant) - 1288834974657n) << 22n).toString(),
      created_timestamp: instant / 1000, author: { screen_name }, text, replying_to: parent && { url: parent } };
  };
  const age = 400 * 86_400;
  const ancestor = status('another', -age - 1, 'Earlier note');
  const parent = status('developer', -age, 'New deployment uses a local accelerator for model training.',
    'https://x.com/another/status/' + ancestor.id);
  const parentUrl = 'https://x.com/developer/status/' + parent.id;
  const replies = [status('vendor', 1, 'Congrats!', parentUrl),
    { ...status('vendor', 2, '👏'), replying_to: 'developer', replying_to_status: parent.id }];
  const calls: string[] = [];
  const batch = await scanDaily({
    repositories: [], accounts: ['vendor'], mirrors: [], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    if (url.includes('/profile/')) return JSON.stringify({ code: 200, results: replies });
    calls.push(url);
    assert.equal(url, 'https://api.fxtwitter.com/developer/status/' + parent.id);
    return JSON.stringify({ tweet: parent });
  });
  assert.equal(calls.length, 1);
  const original = batch.records.find(record => record.externalId === parent.id)!;
  assert.equal(original.scope, 'developer');
  assert.equal(original.payload.author, 'developer');
  assert.deepEqual(original.published, { precision: 'instant', utc: new Date(start - age * 1000).toISOString() });
  assert.equal(editorialEvidence('reply', batch.records[0]).replyTo, parentUrl);
  const manifest = createDailyManifest(window, batch);
  const review = reviewDaily(manifest, null);
  assert.equal(review.sources.x.total, 3);
  assert.deepEqual(review.eventGroups.map(group => group.length), [3]);
  assert.equal(batch.coverage.find(item => item.source === 'x-reply-context')?.status, 'complete');
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture-model', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:8080/v1/',
    AI_NEWS_LLM_MAX_CANDIDATES: '1' });
  const result = await assessDailyWithLlm(db, manifest, options, async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const { candidates } = JSON.parse(messages[1].content) as { candidates: ReturnType<typeof editorialEvidence>[] };
    const evidence = candidates.find(row => row.url === parentUrl);
    assert.equal(evidence?.author, 'developer');
    assert.equal(evidence?.evidence, parent.text);
    assert.deepEqual(evidence?.published, original.published);
    assert.equal(candidates.filter(row => row.replyTo === parentUrl).length, 2);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ entries: [],
      xExclusions: [{alias:evidence.alias,reason:'原帖没有说明加速器的实现或测试条件。'}] }) } }] });
  });
  assert.equal(result.sent, 3);
  assert('xReviews' in result.assessment);
  assert.equal(result.assessment.xReviews?.length, 3);
  assert(result.assessment.xReviews?.every(row => row.outcome === 'excluded' && row.reason.includes('加速器')));
});

test('X verifies the embedded parent on a 404, rejects another author and queues a bounded retry', async () => {
  const window = issueWindow('2026-12-13');
  const epoch = Date.parse(window.from);
  const id = (s:number) => ((BigInt(epoch+s*1000)-1288834974657n)<<22n).toString();
  const parent = 'https://x.com/researcher/status/'+id(-1);
  const sources = {repositories:[],accounts:['reader'],mirrors:[],categories:[],paperAuthors:[],feeds:[]};
  async function collect(handle:string, attempts=0) {
    const state = {cooldowns:new Map(),pending:[] as {source:string;scope:string;due:number;pages:Record<string,string>}[],replyAttempts:attempts};
    const batch = await scanDaily(sources,window,1,async url=>{
      if (url.includes('/profile/')) return JSON.stringify({code:200,results:[{id:id(1),created_timestamp:epoch/1000+1,
        text:'Congrats!',author:{screen_name:'reader'},replying_to:{url:parent}}]});
      if (url.includes('oembed?')) return JSON.stringify({url:parent,author_url:'https://twitter.com/'+handle,
        html:'<blockquote class="twitter-tweet"><p lang="en">New GPU compiler</p></blockquote>'});
      throw new SourceHttpError(404,url);
    },state);
    return {posts:batch.records,pending:state.pending};
  }
  const success=await collect('researcher');
  assert.equal(success.posts.find(p=>p.url===parent)?.payload.text,'New GPU compiler');
  assert.equal(success.pending.length,0);
  const missing=await collect('unrelated');
  assert.equal(missing.posts.length,1);
  assert.equal(missing.pending[0].scope,'researcher/status/'+id(-1));
  assert.equal((await collect('unrelated',3)).pending.length,0);
});

test('X recovers a missing reply target from status details and reports unresolved replies without guessing', async () => {
  const window = issueWindow('2026-12-13');
  const post = (offset: number, author: string, text: string) => {
    const ms = Date.parse(window.from) + offset * 1000;
    return { id: ((BigInt(ms) - 1288834974657n) << 22n).toString(), created_timestamp: ms / 1000,
      author: { screen_name: author }, text };
  };
  const parent = post(-30 * 86_400, 'researcher', 'GPU kernel speedup');
  const comment = { ...post(1, 'vendor', 'What was the batch size?'), reply: true };
  const missing = { ...post(2, 'vendor', '@another Congrats!'), reply: true };
  const reads: string[] = [];
  const batch = await scanDaily({
    repositories: [], accounts: ['vendor'], mirrors: [], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    if (url.includes('/profile/')) return JSON.stringify({ code: 200, results: [comment, missing] });
    reads.push(url);
    if (url.endsWith('/' + comment.id)) return JSON.stringify({ tweet: {
      ...comment, replying_to: { screen_name: 'researcher', status: parent.id },
    } });
    if (url.endsWith('/' + missing.id)) return JSON.stringify({ tweet: missing });
    return JSON.stringify({ tweet: parent });
  });
  assert.equal(reads.length, 3);
  assert(reads.includes('https://api.fxtwitter.com/researcher/status/' + parent.id));
  const detail = editorialEvidence('reply', batch.records.find(r => r.externalId === comment.id)!);
  assert.equal(detail.replyTo, 'https://x.com/researcher/status/' + parent.id);
  assert.deepEqual(detail.linkedContent, []);
  const review = reviewDaily(createDailyManifest(window, batch), null);
  assert.deepEqual(review.eventGroups.map(group => group.length).sort(), [1, 2]);
  assert.deepEqual(review.gaps.map(gap => [gap.source, gap.scope]), [['x-reply-context', 'vendor/status/' + missing.id]]);
});

test('daily X retries failed accounts and resumes partial timelines without duplicating verified posts', async () => {
  const window = issueWindow('2026-12-05');
  const start = Date.parse(window.from);
  const status = (account: string, seconds: number) => {
    const millis = start + seconds * 1000;
    return {
      id: ((BigInt(millis) - 1288834974657n) << 22n).toString(),
      text: 'Compiler update', created_timestamp: millis / 1000, author: { screen_name: account },
    };
  };
  const attempts = new Map<string, number>();
  const batch = await scanDaily({
    repositories: [], accounts: ['failed', 'partial', 'complete'], mirrors: ['https://mirror.test'],
    categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    const address = new URL(url);
    const account = address.pathname.split('/')[3];
    const cursor = address.searchParams.get('cursor');
    const key = [address.hostname, address.pathname, address.searchParams.get('count'), cursor].join(' ');
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    if (address.hostname === 'mirror.test') throw new SourceHttpError(404, url);
    if (account === 'failed' && address.searchParams.get('count') !== '10') {
      throw new SourceHttpError(404, url);
    }
    if (account === 'partial' && cursor && attempt === 1) throw new SourceHttpError(404, url);
    const next = account === 'partial' && !cursor ? 'next' : null;
    const results = account === 'complete' ? [] : [status(account, cursor ? 2 : 1)];
    return JSON.stringify({ code: 200, results, cursor: { bottom: next } });
  });
  assert.deepEqual(batch.coverage.map(item => [item.scope, item.status]).sort(), [
    ['complete', 'complete'], ['failed', 'complete'], ['partial', 'complete'],
  ]);
  assert.equal(attempts.get('api.fxtwitter.com /2/profile/complete/statuses 50 '), 1);
  assert.equal(attempts.get('api.fxtwitter.com /2/profile/failed/statuses 20 '), 2);
  assert.equal(attempts.get('api.fxtwitter.com /2/profile/failed/statuses 10 '), 1);
  assert.equal(attempts.get('api.fxtwitter.com /2/profile/partial/statuses 50 '), 1);
  assert.equal(attempts.get('api.fxtwitter.com /2/profile/partial/statuses 50 next'), 2);
  assert.deepEqual(batch.records.map(record => record.scope).sort(), ['failed', 'partial', 'partial']);
  assert.equal(new Set(batch.records.map(record => record.externalId + '/' + record.scope)).size, 3);
});

test('daily X preserves a quote and linked article through publication', async () => {
  const window = issueWindow('2026-12-10');
  const createdAt = new Date(Date.parse(window.from) + 1000);
  const id = ((BigInt(createdAt.valueOf()) - 1288834974657n) << 22n).toString();
  const blog = 'https://developer.nvidia.com/blog/example/';
  const batch = await scanDaily({
    repositories: [], accounts: ['researcher'], mirrors: [], categories: [], paperAuthors: [], feeds: [],
  }, window, 1, async url => {
    const address = new URL(url);
    assert.equal(address.pathname, '/2/profile/researcher/statuses');
    assert.equal(address.searchParams.get('with_replies'), 'true');
    return JSON.stringify({
      code: 200,
      results: [{ id, author: { screen_name: 'researcher' }, created_timestamp: createdAt.valueOf() / 1000,
        text: 'The gain applies only to repeated prefixes.',
        quote: { id: '42', author: { screen_name: 'NVIDIA' }, text: 'Our new KV cache benchmark.',
          urls: [{ url: 'https://t.co/example', expanded_url: blog }] } }],
    });
  });
  assert(batch.coverage.every(row => row.status === 'complete'));
  assert.equal(batch.records.length, 1);
  const record = batch.records[0];
  const evidence = editorialEvidence('fixture', record);
  assert.equal(evidence.evidence, 'The gain applies only to repeated prefixes.');
  assert.deepEqual(evidence.quotedPost, { url: 'https://x.com/NVIDIA/status/42', author: 'NVIDIA',
    text: 'Our new KV cache benchmark.', links: [blog] });
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const manifest = createDailyManifest(window, batch);
    publishDaily(db, manifest, { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [{
      primary: manifest.collection.records[0].alias, eventKind: 'technical_update', topicId: 'compiler',
      title: '研究者解释 KV 缓存基准的适用条件', reasonToRead: '澄清实验条件',
      summary: { digest: '研究者引用 NVIDIA 的 KV 缓存基准，指出收益依赖重复前缀。' },
    }] });
    assert.deepEqual(publicFeed(db, window.issue, window.issue).editions[0].items[0].sources, [
      { url: record.url, label: '作者评论 · @researcher' },
      { url: 'https://x.com/NVIDIA/status/42', label: '引用原帖 · @NVIDIA' },
      { url: blog, label: '引用文章 · developer.nvidia.com' },
    ]);
  } finally { db.close(); }
});

test('daily arXiv RSS retries a temporary response within a separate request timeout', async t => {
  const window = issueWindow('2026-11-24');
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  const timeout = t.mock.method(AbortSignal, 'timeout');
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://rss.arxiv.org/rss/cs.PL');
    attempts++;
    if (attempts === 1) return new Response(null, { status: 503, headers: { 'Retry-After': '3' } });
    return new Response('<rss><channel><pubDate>' + window.until + '</pubDate>'
      + '<item><guid>oai:arXiv.org:2611.10001v1</guid><title>Unrelated paper</title>'
      + '<description>Abstract: This study examines rainfall.</description></item></channel></rss>');
  });
  const captured = await scanDaily({
    repositories: [], accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [],
    paperCategories: ['cs.PL'], paperTracking: { interests, authors: [], linkScopes: [] },
  }, window, 1);
  assert.equal(captured.metrics.requests['rss.arxiv.org'], 2);
  assert.equal(captured.metrics.retries['rss.arxiv.org'], 1);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [100_000, 28_000, 25_000, 25_000]);
  const rss = captured.coverage.find(row => row.source === 'paper-rss')!;
  assert.equal(rss.status, 'complete');
  assert.equal(rss.error, null);
  assert.match(rss.note!, /当期 RSS，共 1 条/);
});

test('archiving proposes a verified X author and web approval adds it to daily collection', async () => {
  const window = issueWindow('2026-11-24');
  const source: SourceRecord = {
    source: 'x', scope: 'review_fixture', externalId: '1234', revisionKey: '1',
    url: 'https://x.com/review_fixture/status/1234', published: { precision: 'instant', utc: window.from },
    submitted: null, payload: { title: 'Introduce GPU graph lowering', author: 'review_fixture', name: 'review-fixture-author', verifiedAt: window.from },
  };
  const manifest = createDailyManifest(window, { records: [source], coverage: [] });
  const db = openDatabase(':memory:');
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false });
  try {
    publishDaily(db, manifest, { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [{
      primary: manifest.collection.records[0].alias, eventKind: 'technical_update', topicId: 'compiler',
      title: '编译器支持 GPU 图 lowering', reasonToRead: '新增编译路径', summary: { digest: '新增图 lowering。' },
    }] });
    const request = { itemId: listItems(db, 'pending')[0].id, action: 'archive' as const, expectedVersion: 0, requestId: 'watch-test' };
    decide(db, request);
    decide(db, request);
    const pending = listWatchProposals(db).filter(row => row.name === 'review-fixture-author');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].url, source.url);
    assert.deepEqual(approvedWatchIdentities(db), []);

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/watchlist';
    const legacy = await fetch(endpoint, { redirect: 'manual' });
    assert.equal(legacy.status, 302);
    assert.equal(legacy.headers.get('location'), '/configure?tab=watch&view=candidates');
    const page = await fetch(endpoint);
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    const watchHtml = await page.text();
    assert.match(watchHtml, /review-fixture-author/);
    assert.match(watchHtml, /aria-current="page">待审核/);
    assert.doesNotMatch(watchHtml, /<a href="\/watchlist">/);
    const card = watchHtml.match(new RegExp('<article id="candidate-' + pending[0].id + '"[\\s\\S]*?<\\/article>'))?.[0];
    assert(card);
    assert.match(card, /归档资讯 · <a href="https:\/\/x\.com\/review_fixture\/status\/1234"[^>]*>编译器支持 GPU 图 lowering<\/a>/);
    assert.doesNotMatch(card, /查看依据|X 动态|arXiv 论文|name="x"|name="existingTarget"|candidate-author-position/);
    const submit = (origin: string) => fetch(endpoint, { method: 'POST', headers: { Origin: origin },
      body: new URLSearchParams({ id: pending[0].id, action: 'approve' }), redirect: 'manual' });
    assert.equal((await submit('null')).status, 403);
    assert.equal((await submit('https://example.com')).status, 403);
    assert.deepEqual(approvedWatchIdentities(db), []);
    const approved = await submit(new URL(endpoint).origin);
    assert.equal(approved.status, 303);
    assert.equal(approved.headers.get('location'), '/configure?tab=watch&view=candidates&reviewed=approve');
    assert(db.prepare('SELECT 1 FROM watch_author_enrichment WHERE target_id = ?').get('watch:' + pending[0].id));
    const updatedWatch = await (await fetch(endpoint)).text();
    const [followed, awaitingReview] = updatedWatch.split('<div data-watch-panel="candidates">');
    assert.match(followed, /data-watch-panel="following" hidden>[\s\S]*review-fixture-author/);
    assert.match(followed, /资讯原文 <a href="https:\/\/x\.com\/review_fixture\/status\/1234"[^>]*>编译器支持 GPU 图 lowering<\/a>/);
    assert(awaitingReview);
    assert.doesNotMatch(awaitingReview, /review-fixture-author/);
    const sources = configuredSources(db);
    assert(sources.accounts.includes('review_fixture'));
    assert.doesNotMatch(updatedWatch, /name="github-user"/);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('daily PR collection ignores author searches in saved collection settings', async () => {
  const window = issueWindow('2026-12-04');
  const sources = {
    repositories: ['example/compiler'], githubAuthors: ['legacy-user'], accounts: [], mirrors: [],
    feeds: [], paperCategories: [], paperAuthors: [], categories: [],
  };
  const requests: string[] = [];
  const result = await scanDaily(sources, window, 1, async url => {
    requests.push(new URL(url).searchParams.get('q') ?? '');
    return JSON.stringify({ total_count: 1, items: [{
      html_url: 'https://github.com/example/compiler/pull/17', title: 'New compiler feature',
      user: { login: 'another-user' }, pull_request: { merged_at: window.from },
    }] });
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^repo:example\/compiler is:pr is:merged/);
  assert.equal(result.records[0].externalId, 'example/compiler#17');
  assert.equal(result.records[0].payload.author, 'another-user');
});

test('repository settings collect stable Releases by default and opt into PRs independently of authors', async () => {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  const server = createReviewServer(db, 0);
  const repo = 'vllm-project/vllm';
  try {
    db.prepare(`UPDATE watch_target SET tracking_enabled = 0 WHERE id IN (
      SELECT target_id FROM watch_identifier WHERE namespace = 'github-repo' AND value = ?
    )`).run(repo);
    assert.deepEqual(configuredSources(db).repositories.sort(), ['llvm/llvm-project', 'triton-lang/triton', repo]);
    assert(configuredSources(db).releaseRepositories?.includes(repo));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const endpoint = origin + '/configure?tab=repositories';
    const html = await (await fetch(endpoint)).text();
    assert.match(html, /<strong>vLLM<\/strong><span class="repository-badges"><span class="category-badge" data-domain="runtime" data-tracking-tag-key="inference">推理引擎<\/span>/);
    assert.match(html, /href="https:\/\/github.com\/vllm-project\/vllm"/);
    assert.doesNotMatch(html, /<input name="project"/);
    const add = await fetch(endpoint, {
      method: 'POST', headers: { Origin: origin }, redirect: 'manual',
      body: new URLSearchParams([['category', 'inference'], ['category', 'kernel'],
        ['repository', 'https://github.com/example/engine.git'], ['enabled', 'on'],
        ['customCategory', '分布式训练'], ['note', '跟踪多机调度实现']]),
    });
    assert.equal(add.status, 303);
    assert(configuredSources(db).releaseRepositories?.includes('example/engine'));
    assert(!configuredSources(db).repositories.includes('example/engine'));
    const view = await (await fetch(new URL(add.headers.get('location')!, origin))).text();
    assert.match(view, /<strong>engine<\/strong><span class="repository-badges"><span[^>]+>推理引擎<\/span><span[^>]+>算子与内核<\/span>/);
    assert.match(view, /分布式训练/);
    assert.match(view, /跟踪多机调度实现/);
    assert.equal(configuredSources(db).releaseRepositories?.filter(item => item === 'example/engine').length, 1);
    const scope = view.match(/<details id="repository-example\/engine"[\s\S]*?<\/textarea><div class="settings-save">[\s\S]*?role="radiogroup" aria-label="采集范围">([\s\S]*?)<\/div>/)?.[1];
    assert(scope);
    assert.match(scope, /name="trackPullRequests" value="0" checked><span>仅 Release<\/span>/);
    assert.match(scope, /name="trackPullRequests" value="1"><span>Release \+ PR<\/span>/);
    const version = /name="repository" value="example\/engine"><input type="hidden" name="version" value="([^"]+)"/.exec(view)?.[1];
    assert(version);
    const removedTag = await fetch(origin + '/api/settings/tracking-tags/remove', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'repositories', id: 'example/engine', version, category: 'kernel' }),
    });
    assert.equal(removedTag.status, 200);
    const { version: updatedVersion } = await removedTag.json() as { version: string };
    const updatedRepo = trackedRepositories(db).find(item => item.repository === 'example/engine');
    assert.deepEqual(updatedRepo?.categories, ['inference', '分布式训练']);
    assert.equal(updatedRepo?.note, '跟踪多机调度实现');
    assert.equal(updatedRepo?.enabled, true);
    assert.notEqual(updatedVersion, version);
    const tagAdd = await fetch(origin + '/api/settings/tracking-tags/add', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'repositories', id: 'example/engine', version: updatedVersion, values: ['编译器', '回归标签', '编译器'] }),
    });
    assert.equal(tagAdd.status, 200);
    const afterAdd = await tagAdd.json() as { version: string; added: string[]; badges: string };
    assert.deepEqual(afterAdd.added, ['compiler', '回归标签']);
    assert.match(afterAdd.badges, /data-tracking-tag-key="compiler">编译器/);
    assert.deepEqual(trackedRepositories(db).find(item => item.repository === 'example/engine')?.categories,
      ['inference', '分布式训练', 'compiler', '回归标签']);
    const selectPrs = await fetch(endpoint, {
      method: 'POST', headers: { Origin: origin }, redirect: 'manual',
      body: new URLSearchParams({ repository: 'example/engine', version: afterAdd.version, enabled: '1', trackPullRequests: '1' }),
    });
    assert.equal(selectPrs.status, 303);
    assert(configuredSources(db).repositories.includes('example/engine'));
    assert(configuredSources(db).releaseRepositories?.includes('example/engine'));
    const selectedVersion = trackedRepositories(db).find(item => item.repository === 'example/engine')!.version;
    const pause = await fetch(endpoint, {
      method: 'POST', headers: { Origin: origin }, redirect: 'manual',
      body: new URLSearchParams({ id: 'example/engine', version: selectedVersion, category: 'inference', repository: 'example/engine' }),
    });
    assert.equal(pause.status, 303);
    assert(!configuredSources(db).repositories.includes('example/engine'));
    assert(!configuredSources(db).releaseRepositories?.includes('example/engine'));
    assert(configuredSources(db).repositories.includes(repo));
    const paused = await (await fetch(new URL(pause.headers.get('location')!, origin))).text();
    const pausedVersion = /name="repository" value="example\/engine"><input type="hidden" name="version" value="([^"]+)"/.exec(paused)?.[1];
    assert(pausedVersion);
    const remove = await fetch(endpoint, {
      method: 'POST', headers: { Origin: origin }, redirect: 'manual',
      body: new URLSearchParams({ action: 'remove', repository: 'example/engine', version: pausedVersion }),
    });
    assert.equal(remove.status, 303);
    assert.doesNotMatch(await (await fetch(endpoint)).text(), /example\/engine/);
    assert(!configuredSources(db).repositories.includes('example/engine'));
    assert(!configuredSources(db).releaseRepositories?.includes('example/engine'));
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('watch notes show a named citation once and keep it after a note edit', () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const id = 'woosuk-kwon';
    const notes = ['个人主页 https://woosuk.me/', '另一篇论文 https://arxiv.org/abs/2412.05496'];
    db.prepare(`INSERT INTO watch_target_setting (target_id, note, arxiv_name, arxiv_paper_id)
      VALUES (?, ?, 'Woosuk Kwon', '2309.06180')`)
      .run(id, [...notes, 'PagedAttention 论文 https://arxiv.org/html/2309.06180v1'].join('\n'));
    db.prepare("INSERT INTO watch_identifier VALUES ('website', ?, ?, ?)").run('https://woosuk.me/', id, 'https://x.com/woosuk_k');
    const render = () => settingsPage(db, new URLSearchParams({ tab: 'watch', q: 'Woosuk Kwon' }));
    const expectedLink = /href="https:\/\/arxiv\.org\/abs\/2309\.06180"[^>]*>PagedAttention 原论文<\/a>/g;
    const page = render();
    assert.equal([...page.matchAll(expectedLink)].length, 1);
    assert.doesNotMatch(page, /arxiv\.org\/html\/2309\.06180v1|论文原文 <a/);
    assert.doesNotMatch(page, /href="https:\/\/woosuk\.me\/"/);
    for (const line of notes) assert(page.includes(line));

    const draft = new URLSearchParams({ id, note: [...notes,
      'PagedAttention 论文：https://arxiv.org/abs/2309.06180',
      '[PagedAttention 论文](https://arxiv.org/pdf/2309.06180v1.pdf)',
      '复现时使用 https://arxiv.org/abs/2309.06180，已有记录。'].join('\n') });
    const draftPage = settingsPage(db, new URLSearchParams({ tab: 'watch', q: 'Woosuk Kwon' }), draft, '请检查输入。');
    const draftDisplay = /name="note"[^>]*>([^<]*复现时使用[^<]*)<\/textarea>/.exec(draftPage)?.[1] ?? '';
    assert.match(draftDisplay, /复现时使用\s*，已有记录。/);
    assert.doesNotMatch(draftDisplay, /2309\.06180/);

    const target = editableWatchTargets(db).find(row => row.id === id)!;
    saveWatchTarget(db, new URLSearchParams({ id, version: target.version, enabled: 'on', note: [notes[1], '新增说明'].join('\n') }));
    const edited = render();
    assert.equal([...edited.matchAll(expectedLink)].length, 1);
    assert.match(edited, /href="https:\/\/woosuk\.me\/"[^>]*>个人主页<\/a>/);
    assert.match(edited, /新增说明<\/textarea>/);
  } finally {
    db.close();
  }
});

test('collection settings drive the daily source list, topic review, and publication', async () => {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  const support = ['operations', 'layouts', 'memory'].map((suffix, index) => ({
    id: '2611.1150' + index + 'v1', title: 'Fixture Mapping for Tensor ' + suffix, abstract: 'We present a mapping method.',
  }));
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false,
    paperKeywordHistory: async checks => ({ papers: new Map(checks.map(check => [check.label,
      support.map(paper => ({ ...paper, title: check.terms[0] + ' for LLVM: ' + paper.title }))])), incomplete: false }) });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const settings = origin + '/configure?tab=';
    const save = (tab: string, fields: Record<string, string>) => fetch(settings + tab, {
      method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(fields), redirect: 'manual',
    });
    const watchPage = await (await fetch(settings + 'watch')).text();
    assert.match(watchPage, /Niansong Zhang/);
    assert.match(watchPage, /name="x"/);
    assert.match(watchPage, /name="arxivEnabled"/);
    assert.match(watchPage, /<select name="kind"><option value="person">作者<\/option><option value="organization">组织<\/option><\/select>/);
    const niansongSummary = watchPage.match(/id="watch-niansong-zhang"[^>]*><summary>([\s\S]*?)<\/summary>/)?.[1] ?? '';
    assert.match(niansongSummary, /<small>[^<]*ORCID 0000-0002-2850-0176/);
    assert.doesNotMatch(niansongSummary, /OpenAlex/);
    assert.doesNotMatch(niansongSummary, /X 动态|arXiv 论文/);
    assert.doesNotMatch(watchPage, /name="(?:openAlexId|arxivAliases)"/);
    assert.equal((await save('watch', { name: 'Unverified Author', kind: 'person', watchChannels: '1', arxivEnabled: '1' })).status, 400);
    const paperSettings = await (await fetch(settings + 'papers')).text();
    assert.match(paperSettings, /张量布局与布局代数/);
    assert.doesNotMatch(paperSettings, /查找并匹配论文|仅匹配已找到的论文|启用方向|按此方向找新论文|保存关键词/);
    const compiler = loadPaperInterests(db).topics.find(topic => topic.id === 'compiler')!;
    const { id: _id, ...compilerRules } = compiler;
    db.prepare('INSERT INTO paper_topic_setting VALUES (?, ?)').run(compiler.id, JSON.stringify({ ...compilerRules, discover: false }));
    const legacyCompiler = loadPaperInterests(db).topics.find(topic => topic.id === compiler.id)!;
    assert.equal(legacyCompiler.enabled, true);
    assert(!('discover' in legacyCompiler));
    const removedDirection = await save('papers', { action: 'remove', id: compiler.id, version: hash(legacyCompiler) });
    assert.equal(removedDirection.status, 303);
    assert.match(removedDirection.headers.get('location')!, /tab=papers&removed=1$/);
    seedDatabase(db);
    const afterDirectionRemoval = await (await fetch(origin + removedDirection.headers.get('location'))).text();
    assert.doesNotMatch(afterDirectionRemoval, /id="paper-compiler"/);
    assert.match(afterDirectionRemoval, /已删除方向/);
    assert.equal(configuredSources(db).paperTracking!.interests.topics.find(topic => topic.id === 'compiler')?.enabled, false);
    assert.equal((await save('papers', { id: compiler.id, version: hash(legacyCompiler), terms: 'compiler' })).status, 400);
    const restoredDirection = await save('papers', { label: '编译器', terms: compiler.terms.join('\n') });
    assert.equal(restoredDirection.status, 303);
    assert.match(restoredDirection.headers.get('location')!, /direction=compiler&verified=1/);
    assert.equal((await save('watch', { name: 'Collection Fixture', kind: 'organization', enabled: 'on', x: '@fixture_watch', 'arxiv-author': 'Test Researcher', note: '关注编译研究', customCategory: 'PyTorch, Apache TVM' })).status, 303);
    const added = editableWatchTargets(db).find(item => item.name === 'Collection Fixture');
    assert(added);
    assert.equal(added.kind, 'organization');
    assert.equal(added.source, '手动添加');
    assert.equal(added.note, '关注编译研究');
    assert.deepEqual(added.categories, ['PyTorch', 'Apache TVM']);
    const savedWatch = await (await fetch(settings + 'watch&q=fixture_watch')).text();
    assert.match(savedWatch, /tracking-origin-manual"><svg[^]*?<\/svg>手动添加<\/span><strong>Collection Fixture<\/strong>/);
    assert.match(savedWatch, /data-remove-tracking-tag aria-label="移除项目标签 PyTorch"/);
    const removeTag = (category: string) => fetch(origin + '/api/settings/tracking-tags/remove', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'watch', id: added.id, version: added.version, category }),
    });
    const removedTag = await removeTag('PyTorch');
    assert.equal(removedTag.status, 200);
    const { version: updatedVersion } = await removedTag.json() as { version: string };
    assert.equal((await removeTag('Apache TVM')).status, 400);
    const updatedTarget = editableWatchTargets(db).find(item => item.id === added.id);
    assert.deepEqual(updatedTarget?.categories, ['Apache TVM']);
    assert.equal(updatedTarget?.note, '关注编译研究');
    const tagAdd = await fetch(origin + '/api/settings/tracking-tags/add', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'watch', id: added.id, version: updatedVersion, values: ['LLVM / MLIR', 'apache tvm'] }),
    });
    assert.equal(tagAdd.status, 200);
    const afterAdd = await tagAdd.json() as { version: string; added: string[] };
    assert.deepEqual(afterAdd.added, ['LLVM / MLIR']);
    assert.deepEqual(editableWatchTargets(db).find(item => item.id === added.id)?.categories, ['Apache TVM', 'LLVM / MLIR']);
    assert(configuredSources(db).accounts.includes('fixture_watch'));
    assert(!configuredSources(db).paperTracking?.authors.includes('Test Researcher'));
    assert.equal((await save('watch', { name: 'Duplicate Fixture', kind: 'person', enabled: 'on', x: 'FIXTURE_WATCH' })).status, 400);
    assert(!editableWatchTargets(db).some(row => row.name === 'Duplicate Fixture'));
    assert.equal((await save('watch', { action: 'remove', id: added.id, version: afterAdd.version })).status, 303);
    assert(!configuredSources(db).accounts.includes('fixture_watch'));
    assert(!configuredSources(db).paperTracking?.authors.includes('Test Researcher'));
    assert(!editableWatchTargets(db).some(row => row.id === added.id));
    assert.equal((await save('watch', { name: 'Collection Fixture', kind: 'organization', enabled: 'on', x: 'fixture_watch' })).status, 303);
    assert(editableWatchTargets(db).some(row => row.id === added.id && row.note === '关注编译研究'));
    const restored = editableWatchTargets(db).find(row => row.id === added.id)!;
    assert.equal((await save('watch', { id: restored.id, version: restored.version, enabled: 'on', x: 'fixture_watch', customCategory: '' })).status, 303);
    assert.deepEqual(editableWatchTargets(db).find(row => row.id === added.id)?.categories, []);
    const niansong = editableWatchTargets(db).find(row => row.id === 'niansong-zhang')!;
    assert(configuredSources(db).paperTracking?.authors.includes('Niansong Zhang'));
    assert.equal((await save('watch', { id: niansong.id, version: niansong.version, x: '', 'arxiv-author': 'Different Name' })).status, 303);
    seedDatabase(db);
    assert.deepEqual(editableWatchTargets(db).find(row => row.id === niansong.id)?.identities.map(item => item.namespace), ['arxiv-author']);
    assert.equal(editableWatchTargets(db).find(row => row.id === niansong.id)?.identities[0].value, 'Niansong Zhang');
    assert(!configuredSources(db).paperTracking?.authors.includes('Niansong Zhang'));
    assert(!configuredSources(db).paperTracking?.pages?.includes('https://www.zzzdavid.tech/'));

    const oldPolicy = loadPaperInterests(db);
    const savedDirection = await save('papers', { label: '测试方向', terms: 'fixture mapping\nFixture Mapping', requiresAny: 'tensor' });
    assert.equal(savedDirection.status, 303);
    const directionPage = await (await fetch(origin + savedDirection.headers.get('location'))).text();
    assert.match(directionPage, /name="paper-editor" open><summary>[^]*?<strong>测试方向<\/strong>/);
    assert.match(directionPage, /<textarea class="paper-terms" name="terms" required rows="2" placeholder=" ">fixture mapping/i);
    assert.match(directionPage, /<button type="submit">保存<\/button>/);
    assert.match(directionPage, /name="action" value="remove"[^>]*data-confirm-remove="[^"]+">删除<\/button>/);
    const policy = configuredSources(db).paperTracking!.interests;
    const topic = policy.topics.find(row => row.id.startsWith('research-interests/custom-'))!;
    assert.equal(db.prepare('SELECT parent_id FROM topic WHERE id = ?').get(topic.id)?.parent_id, 'research-interests');
    assert.equal(topic.terms.length, 1);
    assert.notEqual(paperInterestHash(policy), paperInterestHash(oldPolicy));
    const title = 'Fixture Mapping for Tensor Operations';
    assert(!matchPaperInterest({ title, abstract: '' }, oldPolicy).eligible);
    assert(matchPaperInterest({ title, abstract: '' }, policy).eligible);
    assert.match(await (await fetch(settings + 'papers')).text(), /测试方向/);
    const window = issueWindow('2026-11-24');
    const fixtureIds = ['2611.15000', '2611.15001'];
    const manifest = createDailyManifest(window, { coverage: [], records: fixtureIds.map((id, index) => ({ source: 'arxiv', scope: id,
      externalId: id, revisionKey: 'v1', url: 'https://arxiv.org/abs/' + id + 'v1', published: { precision: 'instant', utc: window.from },
      submitted: null, payload: { title: index === 0 ? title : 'Fixture Mapping for Parallel Tensor Operations', abstract: '',
        authors: index === 0 ? ['Fixture Author', 'Fixture Earlier Coauthor'] : ['Fixture Author', 'Fixture Coauthor'] },
    })) });
    const review = reviewDaily(manifest, 10, undefined, policy);
    assert.equal(review.sources.arxiv.total, 2);
    publishDaily(db, manifest, { schemaVersion: 1, manifestHash: manifest.manifestHash, paperPolicyHash: review.paperPolicy.hash,
      entries: manifest.collection.records.map((row, index) => ({ primary: row.alias, eventKind: 'paper', topicId: topic.id,
        title: index === 0 ? '张量映射测试' : '并行张量映射测试', reasonToRead: '验证论文设置', summary: { digest: '验证论文收录。' } })) });
    assert.equal(listItems(db, 'current', { topic: topic.id }).length, 2);
    const paper = listItems(db, 'pending').find(item => item.event_id === 'arxiv:2611.15000')!;
    decide(db, { itemId: paper.id, action: 'archive', expectedVersion: 0, requestId: 'follow-fixture-author' });
    const candidate = listWatchProposals(db).find(item => item.name === 'Fixture Author')!;
    const reviewCandidate = (id: string, action: 'approve' | 'skip') => fetch(origin + '/watchlist', {
      method: 'POST', headers: { Origin: origin }, redirect: 'manual', body: new URLSearchParams({ id, action }),
    });
    assert.equal((await reviewCandidate(candidate.id, 'approve')).status, 303);
    assert(configuredSources(db).paperTracking?.authors.includes(candidate.name));
    const authorPage = await (await fetch(settings + 'watch&q=Fixture+Author')).text();
    const followedAuthors = authorPage.split('<div data-watch-panel="candidates"')[0];
    assert.match(followedAuthors, /<strong>Fixture Author<\/strong><\/summary>/);
    assert.match(followedAuthors, /name="arxivEnabled" value="1" checked>arXiv 论文/);
    const author = editableWatchTargets(db).find(item => item.name === candidate.name)!;
    assert(db.prepare('SELECT 1 FROM watch_author_enrichment WHERE target_id = ?').get(author.id));
    assert.equal((await save('watch', { name: 'Manually Followed Author', kind: 'person', enabled: '1', x: 'manual_author', organization: '' })).status, 303);
    const manualAuthor = editableWatchTargets(db).find(item => item.name === 'Manually Followed Author')!;
    assert(db.prepare('SELECT 1 FROM watch_author_enrichment WHERE target_id = ?').get(manualAuthor.id));
    assert.equal(db.prepare('SELECT organization FROM watch_target_setting WHERE target_id = ?').get(manualAuthor.id)?.organization, null);
    const edit = (version: string, channels: Record<string, string>) => save('watch', {
      id: author.id, version, watchChannels: '1', ...channels,
    });
    assert.equal((await edit(author.version, { enabled: '1', arxivEnabled: '1', x: 'fixture_author', arxivAliases: 'Fixture A. Author' })).status, 303);
    assert(configuredSources(db).accounts.includes('fixture_author'));
    assert(configuredSources(db).paperTracking?.authorProfiles?.some(profile => profile.name === candidate.name
      && profile.aliases.includes('Fixture A. Author')));
    const followed = editableWatchTargets(db).find(item => item.id === author.id)!;
    assert.equal((await edit(followed.version, { enabled: '1', x: 'fixture_author' })).status, 303);
    assert(configuredSources(db).accounts.includes('fixture_author'));
    assert(!configuredSources(db).paperTracking?.authors.includes(candidate.name));
    const xOnly = editableWatchTargets(db).find(item => item.id === author.id)!;
    const clear = await edit(xOnly.version, { x: '' });
    assert.equal(clear.status, 303);
    assert(!clear.headers.get('location')?.includes('view=candidates'));
    assert(!configuredSources(db).accounts.includes('fixture_author'));
    const pausedPage = await (await fetch(origin + clear.headers.get('location'))).text();
    assert.match(pausedPage, /<strong>Fixture Author<\/strong><small>已暂停<\/small>/);
    const secondPaper = listItems(db, 'pending').find(item => item.event_id === 'arxiv:2611.15001')!;
    decide(db, { itemId: secondPaper.id, action: 'archive', expectedVersion: 0, requestId: 'link-fixture-author' });
    const original = manifest.collection.records.find(({ record }) => record.externalId === fixtureIds[1])!.record;
    const revised = { ...original, revisionKey: 'v2', url: 'https://arxiv.org/abs/' + fixtureIds[1] + 'v2',
      payload: { ...original.payload, authors: ['Fixture Coauthor', 'Fixture Author'] } };
    const runId = String(db.prepare('SELECT run_id FROM daily_report').get()!.run_id);
    saveRecords(db, runId, { ...manifest.collection, records: [{ alias: 'revised-paper', record: revised }] });
    const proposals = listWatchProposals(db);
    const secondCandidate = proposals.find(item => item.name === candidate.name)!;
    const coauthor = proposals.find(item => item.name === 'Fixture Coauthor')!;
    const earlier = proposals.find(item => item.name === 'Fixture Earlier Coauthor')!;
    assert.deepEqual(proposals.slice(0, 3).map(item => item.id), [secondCandidate.id, coauthor.id, earlier.id]);
    assert.equal(secondCandidate.paperAuthorPosition, 1);
    assert.equal(coauthor.paperAuthorPosition, 2);
    const reviewPage = await (await fetch(settings + 'watch&view=candidates&q=Fixture')).text();
    assert.deepEqual(Array.from(reviewPage.matchAll(/<article id="candidate-([a-f0-9]+)"/g), match => match[1]),
      [secondCandidate.id, coauthor.id, earlier.id]);
    const candidateCard = (id: string) => reviewPage.match(new RegExp('<article id="candidate-' + id + '"[\\s\\S]*?<\\/article>'))?.[0];
    const card = candidateCard(secondCandidate.id);
    assert(card);
    assert.match(card, /归档论文 · <a href="(?:\/events\/arxiv%3A2611\.15001|https:\/\/arxiv\.org\/abs\/2611\.15001(?:v1)?)"[^>]*>[^<]+<\/a>/);
    assert.match(card, /candidate-author-position muted">第 1 作者/);
    assert.match(candidateCard(coauthor.id) ?? '', /candidate-author-position muted">第 2 作者/);
    assert.doesNotMatch(card, /查看依据|name="existingTarget"|name="x"|name="arxivEnabled"/);
    assert.equal((await reviewCandidate(secondCandidate.id, 'approve')).status, 303);
    const sameNames = editableWatchTargets(db).filter(item => item.name === candidate.name);
    assert.equal(sameNames.length, 2);
    assert.equal(sameNames.find(item => item.id === author.id)?.arxivEnabled, false);
    assert(sameNames.some(item => item.id !== author.id && item.arxivPaper === fixtureIds[1] && item.arxivEnabled));
    assert(configuredSources(db).paperTracking?.authors.includes(candidate.name));
    assert.equal((await reviewCandidate(coauthor.id, 'skip')).status, 303);
    assert(!listWatchProposals(db).some(item => item.id === coauthor.id));
    assert(!configuredSources(db).paperTracking?.authors.includes(coauthor.name));
    assert.equal((await save('papers', { action: 'remove', id: topic.id, version: hash(topic) })).status, 303);
    assert(!matchPaperInterest({ title, abstract: '' }, configuredSources(db).paperTracking!.interests).eligible);
    assert(listItems(db, 'archived').some(item => item.event_id === paper.event_id));
    assert.equal((await fetch(origin + '/events/' + encodeURIComponent('arxiv:' + fixtureIds[1]))).status, 200);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('news policy rejects maintenance even when editorial text disguises it as a release', () => {
  const make = (source: string, title: string, body = ''): SourceRecord => ({
    source, scope: 'example/compiler', externalId: title, revisionKey: '1',
    url: 'https://github.com/example/compiler/pull/1',
    published: { precision: 'instant', utc: '2026-11-23T22:00:00.000Z' }, submitted: null, payload: { title, body },
  });
  for (const [source, title] of [
    ['github-release', 'b12658'],
    ['github-pr', 'Replace the "gpu" shorthand in xla_test with explicit backend lists'],
    ['github-pr', '[jax] Fix checkify with shard_map under set_mesh'],
    ['github-pr', 'Integrate LLVM at llvm/llvm-project@741cf1'],
    ['github-pr', '[CUDA][clang] Remove parenthesized #pragma unroll warning'],
  ]) assert.equal(screenNews(make(source, title)).eligible, false, title);
  assert.equal(screenNews(make('github-pr', 'Fix GEMM throughput regression', 'Benchmark latency improves from 240 us to 120 us')).eligible, true);
  assert.equal(screenNews(make('github-pr', 'Enable Mosaic compiler pipelining for Pallas')).eligible, true);
  const routine = make('github-release', 'b12658');
  const manifest = createDailyManifest(issueWindow('2026-11-24'), { records: [routine], coverage: [] });
  const review = reviewDaily(manifest, 10);
  assert.equal(review.filtered[0].rule, 'automated-build');
  assert.deepEqual(review.sources, {});
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => publishDaily(db, manifest, { schemaVersion: 1, manifestHash: review.manifestHash, entries: [{
      primary: manifest.collection.records[0].alias, eventKind: 'release', topicId: 'compiler',
      title: '重大编译器发布', reasonToRead: '中文包装不能绕过规则', summary: { digest: '这是非常重要的发布' },
    }] }), /excluded by news policy: automated-build/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM daily_report_item').get()?.count, 0);
  } finally { db.close(); }
});

test('event linking groups explicit cross-source evidence and preserves distinct repository events', () => {
  const record = (url: string, text = ''): SourceRecord => ({
    source: 'x', scope: 'author', externalId: url, revisionKey: '1', url,
    published: { precision: 'instant', utc: '2026-11-23T22:00:00.000Z' }, submitted: null, payload: { text },
  });
  const rows = [
    { alias: 'paper', record: record('https://arxiv.org/abs/2611.27765v1') },
    { alias: 'post', record: record('https://x.com/author/status/123', 'Weave paper https://arxiv.org/pdf/2611.27765v1.pdf') },
    { alias: 'pr1', record: record('https://github.com/Example/Compiler/pull/1') },
    { alias: 'pr2', record: record('https://github.com/example/compiler/pull/2') },
    { alias: 'unrelated', record: record('https://x.com/author/status/456', 'Our code: https://github.com/example/compiler') },
  ];
  assert.deepEqual(groupNews(rows), [['paper', 'post'], ['pr1'], ['pr2'], ['unrelated']]);
});

test('legacy title metadata is removed without deleting versions or meaningful subtitles', () => {
  assert.equal(newsTitle('TensorLean｜哥伦比亚大学、CertiK｜11 月 20 日 22:33:34 作者发帖'), 'TensorLean');
  assert.equal(newsTitle('KernelOPT v3｜Red Hat PyTorch 团队｜11 月 19 日 19:59:44 提交修订'), 'KernelOPT v3');
  assert.equal(newsTitle('Bottom-Up FPGA Reconfigurable Accelerator Overlay Generation｜KAUST｜11 月 19 日 07:41:17 提交 v1'), 'Bottom-Up FPGA Reconfigurable Accelerator Overlay Generation');
  assert.equal(newsTitle('论文｜XM-Sparse：把 KV cache 和索引一起卸载'), 'XM-Sparse：把 KV cache 和索引一起卸载');
  assert.equal(newsTitle('论文：Arknife，统一数据布局', 'paper'), 'Arknife，统一数据布局');
  assert.equal(newsTitle('【论文】论文｜从论文到真实系统', 'paper'), '从论文到真实系统');
  assert.equal(newsTitle('论文设计中的约束', 'paper'), '论文设计中的约束');
  assert.equal(newsTitle('论文：社区活动', 'release'), '论文：社区活动');
  assert.equal(newsTitle('编译器｜布局代数与流水线'), '编译器｜布局代数与流水线');
  assert.equal(newsTitle('编译器｜布局代数与流水线｜11 月 20 日提交'), '编译器｜布局代数与流水线');
  assert.equal(newsTitle('Compiler｜scheduling｜11 月 20 日提交'), 'Compiler｜scheduling');
  assert.equal(newsTitle(newsTitle('KernelOPT v3｜Red Hat 团队｜11 月 19 日提交修订')), 'KernelOPT v3');
});

test('card digest removes a duplicated timestamp and keeps descriptive sequences', () => {
  const published = { precision: 'instant', utc: '2026-11-30T21:04:32Z' } as const;
  assert.equal(displayDigest('12 月 1 日 05:04:32 发布。Helion 新增后端。', published), 'Helion 新增后端。');
  assert.equal(displayDigest('12 月 1 日 05:04:31 发布。Helion 新增后端。', published), '12 月 1 日 05:04:31 发布。Helion 新增后端。');
  const sequence = '12 月 1 日 05:04:32 合入调度，05:11:00 合入调优选项。';
  assert.equal(displayDigest(sequence, published), '合入调度，合入调优选项。');
  assert.equal(displayDigest('12 月 1 日 05:04:32–08:42:19，aditvenk 合入一组改动。算子耗时为 16.22 μs。', published),
    'aditvenk 合入一组改动。算子耗时为 16.22 μs。');
  const unknown = { precision: 'unknown' } as const;
  assert.equal(displayDigest('提交：11 月 13 日 21:19:59｜Koç University＋fal\n\n将通信与计算共同优化。', unknown, 'paper', ['Koç University', 'fal']), '将通信与计算共同优化。');
  assert.equal(displayDigest('首次提交于 11 月 10 日 16:42:17。通过统一布局代数求解。', unknown, 'paper'), '通过统一布局代数求解。');
  assert.equal(displayDigest('11 月 20 日 23:55:34 提交 v1。方法调整了布局。', unknown, 'paper'), '方法调整了布局。');
  assert.equal(displayDigest('11 月 20 日 23:55:34 提交｜改变了算子调度。', unknown, 'paper'), '改变了算子调度。');
});

test('a configured LLM creates an assessment for the existing publishing pipeline', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    db.exec(`INSERT INTO tracked_repository(repository, project, category, enabled, track_pull_requests)
      VALUES ('example/compiler', 'Example Compiler', 'compiler', 1, 1)`);
    const window = issueWindow('2026-11-24');
    const source: SourceRecord = { source: 'github-pr', scope: 'example/compiler', externalId: 'example/compiler#71', revisionKey: '1',
      url: 'https://github.com/example/compiler/pull/71', submitted: null, published: { precision: 'instant', utc: window.from },
      payload: { title: 'Introduce GPU graph lowering', body: 'Adds a GPU path', internalProperty: 'must not be sent' } };
    const manifest = createDailyManifest(window, { records: [source], coverage: [] });
    const alias = manifest.collection.records[0].alias;
    const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture-model', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:8080/v1/', AI_NEWS_LLM_API_KEY: 'fixture-token' });
    const entry = { primary: alias, eventKind: 'technical_update', topicId: 'compiler', title: '编译器支持 GPU 图 lowering',
      reasonToRead: '新增编译路径', summary: { digest: '新增 GPU 图 lowering 路径。' } };
    const model = await assessDailyWithLlm(db, manifest, options, async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:8080/v1/chat/completions');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
      assert.equal(init?.redirect, 'error');
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.model, 'fixture-model');
      assert.equal(payload.tools, undefined);
      assert.equal(payload.response_format.type, 'json_object');
      assert.doesNotMatch(String(init?.body), /fixture-token|must not be sent/);
      const data = JSON.parse(payload.messages[1].content);
      assert(data.entriesSchema);
      assert.equal(data.candidates[0].evidence, 'Adds a GPU path');
      return Response.json({ choices: [{ message: { content: JSON.stringify({ entries: [entry] }) } }] });
    });
    assert.equal(model.sent, 1);
    assert.equal(listItems(db, 'pending').length, 0);
    assert.equal(model.detailed, 1);
    await assert.rejects(assessDailyWithLlm(db, manifest, options, async () => Response.json({ choices: [{
      message: { content: JSON.stringify({ entries: [{ ...entry, primary: 'invented' }] }) },
    }] })), /未提供的证据/);
    assert.equal(publishDaily(db, manifest, model.assessment).created, 1);
  } finally { db.close(); }
});

test('LLM daily assessment evaluates all evidence across batches and preserves linked X posts', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const window = issueWindow('2026-12-10');
    const post = (index: number, links: string[] = []): SourceRecord => ({
      source: 'x', scope: 'researcher', externalId: String(index), revisionKey: '1',
      url: 'https://x.com/researcher/status/' + index, submitted: null, published: { precision: 'instant', utc: window.from },
      payload: { text: 'GPU serving technical update ' + index, author: 'researcher', links },
    });
    const manifest = createDailyManifest(window, {
      records: [...Array.from({ length: 24 }, (_, index) => post(index + 1)), post(25, [post(24).url])], coverage: [],
    });
    const { alias: root } = manifest.collection.records.find(item => item.record.externalId === '24')!;
    const { alias: reply } = manifest.collection.records.find(item => item.record.externalId === '25')!;
    const seen = new Set<string>();
    let selected = 0;
    const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture-model', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:8080/v1/' });
    const model = await assessDailyWithLlm(db, manifest, options, async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      const data = JSON.parse(payload.messages[1].content) as {
        selected: unknown[]; candidates: { alias: string; evidence: string }[]; eventGroups: string[][];
      };
      assert(data.candidates.length <= options.batchSize);
      assert.equal(data.selected.length, selected);
      for (const candidate of data.candidates) {
        assert.match(candidate.evidence, /GPU serving technical update/);
        assert(!seen.has(candidate.alias));
        seen.add(candidate.alias);
      }
      if (data.candidates.some(candidate => candidate.alias === root || candidate.alias === reply)) {
        assert(data.eventGroups.some(group => group.includes(root) && group.includes(reply)));
      }
      const entries = data.candidates.filter(candidate => candidate.alias !== reply).map(candidate => ({
        primary: candidate.alias, references: candidate.alias === root ? [reply] : [], eventKind: 'technical_update',
        topicId: 'compiler', title: '研究者分享 GPU 推理实现进展', reasonToRead: '介绍实现细节', summary: { digest: '补充实现细节。' },
      }));
      selected += entries.length;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ entries }) } }] });
    });
    assert.equal(model.sent, 25);
    assert.equal(model.detailed, 25);
    assert.equal(seen.size, 25);
    assert.equal(model.assessment.entries.length, 24);
    assert.equal(publishDaily(db, manifest, model.assessment).created, 24);
  } finally { db.close(); }
});

test('model providers keep Codex as the default and route named API credentials to the selected endpoint', async () => {
  assert.equal(llmBackend({}), 'codex');
  assert.equal(llmBackend({ AI_NEWS_LLM_PROVIDER: 'codex', AI_NEWS_LLM_MODEL: 'unused' }), 'codex');
  assert.equal(llmBackend({ AI_NEWS_LLM_MODEL: 'legacy' }), 'openai-compatible');
  assert.throws(() => llmSettings({ AI_NEWS_LLM_PROVIDER: 'deepseek' }), /API key/);
  const deepseek = llmSettings({ AI_NEWS_LLM_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'test-key',
    AI_NEWS_LLM_BASE_URL: 'https://example.invalid' });
  const other = llmSettings({ AI_NEWS_LLM_PROVIDER: 'openai-compatible', AI_NEWS_LLM_MODEL: 'provider-model',
    AI_NEWS_LLM_BASE_URL: 'https://example.invalid/coding/v1', AI_NEWS_LLM_API_KEY_ENV: 'PLAN_KEY', PLAN_KEY: 'plan-key' });
  const messages = [{ role: 'user' as const, content: 'Return JSON.' }];
  for (const [options, url, model, key, thinking] of [
    [deepseek, 'https://api.deepseek.com/chat/completions', 'deepseek-flash', 'test-key', { type: 'disabled' }],
    [other, 'https://example.invalid/coding/v1/chat/completions', 'provider-model', 'plan-key', undefined],
  ] as const) {
    await requestLlmJson(options, messages, async (target, init) => {
      assert.equal(String(target), url);
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + key);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, model);
      assert.deepEqual(body.thinking, thinking);
      return Response.json({ choices: [{ message: { content: '{}' } }] });
    });
  }
});

test('model settings retain existing keys across provider switches without reusing them at another URL', async t => {
  const temporary = mkdtempDisposableSync(join(tmpdir(), 'ai-infra-model-'));
  t.after(() => temporary.remove());
  const path = join(temporary.path, 'review.sqlite');
  writeFileSync(path + '.model-settings.json', JSON.stringify({
    provider: 'deepseek', baseUrl: '', model: 'deepseek-flash', apiKey: 'deepseek-fixture-key', jsonMode: 'prompt',
  }));
  const configure = (provider: string, fields: Record<string, string> = {}) => {
    const { value, env } = prepareModelPreference(path, new URLSearchParams({ provider, ...fields }));
    saveModelPreference(path, value);
    return env;
  };
  configure('codex');
  assert.equal(llmBackend(modelEnvironment(path)), 'codex');
  const firstPlan = { baseUrl: 'https://fixture.invalid/coding/v1', model: 'plan-model', apiKey: 'plan-fixture-key' };
  configure('openai-compatible', firstPlan);
  assert.equal(llmSettings(configure('deepseek')).apiKey, 'deepseek-fixture-key');
  assert.equal(llmSettings(configure('openai-compatible', { baseUrl: firstPlan.baseUrl + '/', model: 'another-model' })).apiKey, 'plan-fixture-key');
  const secondPlan = { baseUrl: 'https://fixture.invalid/another/v1', model: 'plan-model' };
  assert.equal(llmSettings(configure('openai-compatible', secondPlan)).apiKey, '');
  configure('openai-compatible', { ...secondPlan, apiKey: 'second-fixture-key' });
  assert.equal(llmSettings(configure('openai-compatible', { baseUrl: firstPlan.baseUrl, model: 'plan-model' })).apiKey, 'plan-fixture-key');
  const db = openDatabase(path);
  const server = createReviewServer(db, 0).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/configure?tab=model';
    const page = await (await fetch(url)).text();
    assert.match(page, /data-model-profiles=/);
    assert.match(page, /model-summary" title="Pi \+ [^"]+">兼容 API · plan-model<\/span>/);
    assert.doesNotMatch(page, /deepseek-fixture-key|plan-fixture-key|second-fixture-key/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('public feed exports selected editions without private review state or private links', () => {
  const db = openDatabase(':memory:');
  try {
    importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
    const feed = publicFeed(db, '2026-11-23', '2026-11-23');
    assert.equal(feed.schemaVersion, 1);
    assert.deepEqual(feed.editions.map(edition => edition.date), ['2026-11-23']);
    assert.equal(feed.editions[0].items.length, 13);
    const item = listItems(db, 'pending')[0];
    decide(db, { itemId: item.id, action: 'archive', expectedVersion: item.state_version, requestId: 'public-feed', note: '私有备注' });
    assert.deepEqual(publicFeed(db, '2026-11-23', '2026-11-23'), feed);
    assert.doesNotMatch(JSON.stringify(feed), /internal-digest|example\.invalid|私有备注|state_version/);
    assert.equal(publicSourceUrl('https://arxiv.org/abs/1234.56789?token=private'), 'https://arxiv.org/abs/1234.56789');
    assert.equal(publicSourceUrl('https://www.youtube.com/watch?v=GIpgBajB4m8&token=private'), 'https://www.youtube.com/watch?v=GIpgBajB4m8');
    assert.equal(publicSourceUrl('https://www.youtube.com/watch'), null);
    assert.equal(publicSourceUrl('https://example.org/watch?v=GIpgBajB4m8'), 'https://example.org/watch');
    assert.equal(publicSourceUrl('https://chatgpt.com/space/private-sample'), null);
    assert.equal(publicSourceUrl('https://127.0.0.1/info'), null);
  } finally { db.close(); }
});

test('public preview reuses the reading views without exposing workbench state', async () => {
  const temporary = mkdtempDisposableSync(join(tmpdir(), 'ai-infra-public-'));
  const path = join(temporary.path, 'review.sqlite');
  const source = openDatabase(path);
  try {
    importDigests(source, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
    const paper = listItems(source, 'current', { onlyPapers: true })[0];
    decide(source, { itemId: paper.id, action: 'archive', expectedVersion: paper.state_version, requestId: 'public-preview', note: '私有归档备注' });
    changeLabel(source, { eventId: paper.event_id, action: 'add', labels: ['编译验证', 'GPU & MLIR'] });
    const snapshot = publicSnapshot(path, '2026-11-16', '2026-11-23');
    const server = createReviewServer(snapshot, 0, { readOnly: true });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const index = await (await fetch(origin + '/inbox')).text();
      assert.equal((index.match(/class="card feed-entry read-only-entry"/g) ?? []).length, 13);
      assert.match(index, /href="\/archive">已归档</);
      assert.doesNotMatch(index, /href="\/configure"|data-single-review>|<div class="entry-labels|编译验证/);
      const archive = await (await fetch(origin + '/archive?kind=paper')).text();
      assert.match(archive, /class="card feed-entry read-only-entry"/);
      assert.match(archive, /<section class="tag-filter"[^>]*><h2[^>]*>按标签<\/h2>[\s\S]*?<\/section><details class="filter-more">/);
      assert(archive.includes('/events/' + encodeURIComponent(paper.event_id)));
      assert.doesNotMatch(archive, /私有归档备注|data-single-review>|data-label-entry=|data-remove-label=|取消归档|id="batch-selection"/);
      const firstLabel = /data-archive-label="编译验证" href="([^"]+)"/.exec(archive)?.[1];
      assert(firstLabel);
      const firstSelection = await (await fetch(origin + firstLabel.replaceAll('&amp;', '&'))).text();
      const nextLabel = /data-archive-label="GPU &amp; MLIR" href="([^"]+)"/.exec(firstSelection)?.[1];
      assert(nextLabel);
      const stacked = new URL(nextLabel.replaceAll('&amp;', '&'), origin);
      assert.deepEqual(stacked.searchParams.getAll('label'), ['编译验证', 'GPU & MLIR']);
      assert.equal(stacked.searchParams.get('kind'), 'paper');
      assert.equal(stacked.searchParams.get('filterPanel'), null);
      const selectedArchive = await (await fetch(stacked)).text();
      assert.match(selectedArchive, /<input type="checkbox" name="label" value="编译验证" checked>/);
      assert.match(selectedArchive, /<input type="checkbox" name="label" value="GPU &amp; MLIR" checked>/);
      assert(selectedArchive.includes('/events/' + encodeURIComponent(paper.event_id)));
      stacked.searchParams.append('label', '无此标签');
      const noMatches = await (await fetch(stacked)).text();
      assert.match(noMatches, /当前筛选条件下没有条目/);
      const detail = await (await fetch(origin + '/events/' + encodeURIComponent(paper.event_id))).text();
      assert.match(detail, /<main class="detail-page">[\s\S]*?>原文摘要</);
      assert.match(detail, /<span class="chip label-text">编译验证<\/span>/);
      assert.doesNotMatch(detail, /私有归档备注|data-entry-form=|data-label-entry=|data-remove-label=|<details class="section-menu"|<aside class="comments/);
      assert.equal((await fetch(origin + '/configure')).status, 404);
      assert.equal((await fetch(origin + '/api/entries/edit', { method: 'POST' })).status, 405);
      for (const action of ['labels', 'comments']) {
        assert.equal((await fetch(origin + '/api/entries/' + action, { method: 'POST' })).status, 405);
      }
      const historyIds = (html: string) => [...html.matchAll(/class="card feed-entry read-only-entry" id="review-([^"]+)"/g)].map(match => match[1]);
      const history = await (await fetch(origin + '/history')).text();
      const first = historyIds(history);
      assert.equal(first.length, 24);
      const next = /href="([^"]+)" data-history-next/.exec(history)?.[1];
      assert(next);
      const fragment = new URL(next.replaceAll('&amp;', '&'), origin);
      fragment.pathname = '/api/history/page';
      const second = await (await fetch(fragment)).json() as { html: string; total: number };
      const appended = historyIds(second.html);
      assert(appended.length > 0 && appended.length <= 24);
      assert.equal(new Set([...first, ...appended]).size, first.length + appended.length);
      assert(second.total >= first.length + appended.length);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      snapshot.close();
    }
  } finally {
    source.close();
    temporary.remove();
  }
});

test('history fragments preserve filters and page order when the previous boundary is archived', async () => {
  const db = openDatabase(':memory:');
  const server = createReviewServer(db, 0);
  try {
    importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const filters = '?kind=other&from=2026-11-16&through=2026-11-23&months=4';
    const expected = await (await fetch(origin + '/api/history' + filters)).json() as ReturnType<typeof listItems>;
    assert(expected.length > 24);
    const html = await (await fetch(origin + '/history' + filters)).text();
    const ids = (markup: string) => [...markup.matchAll(/id="review-([a-f0-9]+)" data-review-row/g)].map(match => match[1]);
    assert.deepEqual(ids(html), expected.slice(0, 24).map(row => row.id));
    const nextLink = html.match(/href="([^"]+)" data-history-next/)?.[1]?.replaceAll('&amp;', '&');
    assert(nextLink);
    const next = new URL(nextLink, origin);
    assert.equal(next.searchParams.get('kind'), 'other');
    assert.equal(next.searchParams.get('months'), '4');
    const boundary = expected[23];
    decide(db, { itemId: boundary.id, action: 'archive', expectedVersion: boundary.state_version, requestId: 'history-page-boundary' });
    next.pathname = '/api/history/page';
    const fragment = await (await fetch(next)).json() as { html: string; total: number };
    assert.equal(fragment.total, expected.length - 1);
    assert.deepEqual(ids(fragment.html), expected.slice(24, 48).map(row => row.id));
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test('review tabs and detail navigation retain the same explicit filters', async () => {
  const db = openDatabase(':memory:');
  importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
  const server = createReviewServer(db, 0);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const query = '?keyword=Arknife&kind=paper&topicId=compiler&label=待读&label=编译';
    const paths = ['/inbox', '/history', '/archive', '/inbox'];
    const htmlQuery = new URL(origin + query).search.replaceAll('&', '&amp;');
    let path = paths[0] + query;
    for (const next of paths.slice(1)) {
      const html = await (await fetch(origin + path)).text();
      assert(html.includes('name="keyword" value="Arknife"'));
      assert(html.includes('<option value="paper" selected>'));
      assert(html.includes('name="topicId" value="compiler"'));
      assert(html.includes('href="' + next + htmlQuery + '"'));
      path = next + query;
    }
    const detail = await (await fetch(origin + '/events/arxiv%3A2611.13741' + query)).text();
    assert(detail.includes('href="/history' + htmlQuery + '"'));
    const preserved = await (await fetch(origin + '/archive?project=helion&filterPanel=closed&labelPanel=open&months=12')).text();
    assert(preserved.includes('<details class="filter-more">'));
    assert(preserved.includes('href="/history?project=helion&amp;filterPanel=closed&amp;labelPanel=open&amp;months=12"'));
    assert(preserved.includes('name="months" value="12"'));
    const historyDefault = await (await fetch(origin + '/history', { headers: { Cookie: 'history_months=12' } })).text();
    assert(historyDefault.includes('<details class="filter-more">'));
    assert(historyDefault.includes('<input type="hidden" name="months" value="12">'));
    assert(!historyDefault.includes('回溯月数'));
    const archive = await (await fetch(origin + '/archive')).text();
    assert(!archive.includes('<option value="helion">Helion</option>'));
    const emptyProject = await (await fetch(origin + '/archive?project=helion')).text();
    assert(emptyProject.includes('已归档中没有 Helion 条目'));
    assert(emptyProject.includes('href="/inbox?project=helion"') && emptyProject.includes('href="/history?project=helion"'));
    const [helion] = listItems(db, 'pending', { project: 'helion' });
    assert(helion);
    decide(db, { itemId: helion.id, action: 'archive', expectedVersion: helion.state_version, requestId: 'archive-helion-facet' });
    const archivedProject = await (await fetch(origin + '/archive?project=helion')).text();
    assert(archivedProject.includes('<option value="helion" selected>Helion</option>'));
    assert(archivedProject.includes('id="review-' + helion.id + '"'));
  } finally {
    server.close();
    await once(server, 'close');
    db.close();
  }
});

test('the project agent searches archived papers by ID and excludes private notes', async () => {
  const db = openDatabase(':memory:');
  try {
    importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
    const archived = listItems(db, 'pending', { keyword: 'KernelOPT', onlyPapers: true }).find(item => item.event_id === 'arxiv:2609.30059');
    assert(archived);
    decide(db, { itemId: archived.id, action: 'archive', expectedVersion: archived.state_version, requestId: 'agent-search-fixture',
      note: 'private fixture note' });
    const search = projectTools(db).find(tool => tool.name === 'search_entries')!;
    const reply = await search.execute('local', { view: 'archived', keyword: '2609.30059v1', kind: 'paper' });
    const block = reply.content[0];
    assert(block.type === 'text');
    const local = JSON.parse(block.text);
    assert.equal(local.total, 1);
    assert.equal(local.items[0]?.url, '/events/arxiv%3A2609.30059');
    assert(!block.text.includes('private fixture note'));
  } finally {
    db.close();
  }
});

test('archive searches follow archive insertion time, including re-archives and ties', () => {
  const db = openDatabase(':memory:');
  try {
    importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
    const candidates = listItems(db, 'pending', { onlyOther: true }).filter(item => typeof item.date === 'string');
    const [newerPublication] = candidates;
    const olderPublication = candidates.find(item => String(item.date) < String(newerPublication.date));
    assert(olderPublication);
    db.prepare('UPDATE event_revision SET title = ? WHERE id = ?').run('sampleword 最新资讯', newerPublication.revision_id);
    db.prepare('UPDATE event_revision SET reason_to_read = ? WHERE id = ?').run('sampleword 早期资讯', olderPublication.revision_id);
    const at = (day: number) => '2026-11-' + day + 'T10:00:00.000Z';
    decide(db, { itemId: newerPublication.id, action: 'archive', requestId: 'first', expectedVersion: 0 }, at(24));
    decide(db, { itemId: olderPublication.id, action: 'archive', requestId: 'second', expectedVersion: 0 }, at(25));
    const ordered = () => listItems(db, 'archived', { keyword: 'sampleword' }).map(item => [item.id, item.archived_at]);
    assert.deepEqual(ordered(), [[olderPublication.id, at(25)], [newerPublication.id, at(24)]]);
    decide(db, { itemId: newerPublication.id, action: 'restore', requestId: 'restore', expectedVersion: 1 }, at(25));
    decide(db, { itemId: newerPublication.id, action: 'archive', requestId: 'rearchive', expectedVersion: 2 }, at(25));
    assert.deepEqual(ordered(), [[newerPublication.id, at(25)], [olderPublication.id, at(25)]]);
  } finally {
    db.close();
  }
});

