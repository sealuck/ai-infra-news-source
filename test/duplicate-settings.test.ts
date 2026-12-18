import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readSetupDraft, saveSetupDraft, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { seedDatabase } from '../src/app/config.js';
import type { keywordHistory } from '../src/app/paper-backtest.js';
import { loadPaperInterests, matchPaperInterest, setupPaperTopic } from '../src/app/paper-interests.js';
import { trackedRepositories } from '../src/app/repository-tracking.js';
import { hash } from '../src/core/json.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

type SaveSettings = (tab: string, form: URLSearchParams | Record<string, string>) => Promise<Response>;

const verifiedHistory: typeof keywordHistory = async checks => ({ papers: new Map(checks.map(check => [check.label,
  [1, 2, 3].map(index => ({ id: '9901.1234' + index, title: [check.terms[0], check.context[0], 'sample', index].filter(Boolean).join(' '),
    abstract: 'We present a method.' }))])), incomplete: false });

async function withSettings(run: (db: DatabaseSync, save: SaveSettings) => Promise<void>, history = verifiedHistory) {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  const server = createReviewServer(db, 0, {
    enrichWatchAuthors: false, paperKeywordHistory: history,
    paperKeywordSample: { papers: [], rssDates: [], manifestDates: [], unavailable: 0 },
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await run(db, (tab, fields) => fetch(origin + '/configure?tab=' + tab, {
      method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(fields), redirect: 'manual',
    }));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
}

function savedKey(response: Response, key: string) {
  assert.equal(response.status, 303);
  return new URL(response.headers.get('location')!, 'http://localhost').searchParams.get(key)!;
}

test('paper settings reject equivalent names and rule sets while preserving different contexts', async () => {
  await withSettings(async (db, save) => {
    const terms = 'audit scheduler\naudit compiler';
    const direction = savedKey(await save('papers', { label: 'Register Audit', terms, requiresAny: 'instrumented model' }), 'direction');
    const sameName = await save('papers', { label: 'Ｒegister  audit', terms: 'different terms' });
    assert.equal(sameName.status, 400);
    assert.match(await sameName.text(), /已有同名方向/);

    const sameRule = await save('papers', {
      label: 'Equivalent Audit', terms: 'Audit Compiler\nＡUDIT  SCHEDULER', requiresAny: 'INSTRUMENTED  MODEL',
    });
    assert.equal(sameRule.status, 400);
    assert.match(await sameRule.text(), /相同关键词和语境词/);

    const other = savedKey(await save('papers', { label: 'Audit Context', terms, requiresAny: 'separate context' }), 'direction');
    const original = loadPaperInterests(db).topics.find(topic => topic.id === other)!;
    const edit = await save('papers', { id: other, version: hash(original), terms, requiresAny: 'instrumented model' });
    assert.equal(edit.status, 400);
    assert.deepEqual(loadPaperInterests(db).topics.find(topic => topic.id === other), original);

    const target = loadPaperInterests(db).topics.find(topic => topic.id === direction)!;
    assert.equal((await save('papers', { id: direction, version: hash(target), action: 'remove' })).status, 303);
    assert.equal(savedKey(await save('papers', { label: 'Ｒegister  audit', terms, requiresAny: 'instrumented model' }), 'direction'), direction);
  });
});

test('paper settings require distinct technical evidence for each new keyword before saving', async () => {
  let complete = false;
  await withSettings(async (db, save) => {
    const form = { label: 'GPU Agent Audit', terms: 'coding agent', requiresAny: 'kernels' };
    const refused = await save('papers', form);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /coding agent（2 篇）/);
    assert(!db.prepare('SELECT 1 FROM topic WHERE label = ?').get(form.label));
    complete = true;
    const saved = await save('papers', form);
    assert(savedKey(saved, 'direction'));
    assert.equal(savedKey(saved, 'verified'), '1');
  }, async () => ({ papers: new Map([['coding agent', [
    { id: '9901.12345v1', title: 'Layered coding agents for GPU kernels', abstract: 'We present a shared approach.' },
    { id: '9901.12345v2', title: 'Layered coding agents for GPU kernels', abstract: 'We present a shared approach.' },
    { id: 'W98765', title: 'Layered coding agents for GPU kernels', abstract: 'We present a shared approach.' },
    { id: '9901.12346v1', title: 'Learning a search schedule', abstract: 'We present coding agents for generating GPU kernels.' },
    { id: '9901.12347v1', title: 'Software experiments', abstract: 'Coding agents can write kernels. We present a dataset for documentation quality.' },
    ...(complete ? [{ id: '9901.12348v1', title: 'Coding agent search over kernels', abstract: 'We evaluate a trained scheduler.' }] : []),
  ]]]), incomplete: false }));
});

test('setup skips existing equivalent rules and preserves manual edits in separate groups of one direction', async () => {
  await withSettings(async (db, save) => {
    savedKey(await save('papers', { label: 'Single Mechanism', terms: 'standalone mechanism' }), 'direction');
    const apply = async (keyword: string) => {
      const snapshot = setupSnapshot(db);
      const interests = 'Expansion Audit';
      const selection = setupSelection(snapshot, new URLSearchParams({ interests }));
      const draftId = 'duplicate-check';
      saveSetupDraft(db, draftId, selection, { keywords: [{ term: keyword, aliases: [], validated: true, independent: 3 }],
        suggestedRepositories: [], discoveryCoverage: [] } as unknown as NonNullable<ReturnType<typeof readSetupDraft>>['analysis']);
      const response = await save('setup', { action: 'apply', version: snapshot.version, interests, keyword, setupDraft: draftId });
      assert.equal(response.status, 303);
    };
    const generatedTopics = () => setupSnapshot(db).extraTopics;
    await apply('Standalone Mechanism');
    assert.deepEqual(generatedTopics(), []);

    await apply('phase audit');
    const generated = generatedTopics()[0];
    assert.equal(savedKey(await save('papers', {
      id: generated.id, version: hash(generated), terms: 'edited phase', requiresAny: 'kept context',
    }), 'direction'), generated.id);
    await apply('phase audit');
    assert.deepEqual(generatedTopics().map(topic => topic.terms), [['edited phase'], ['phase audit']]);
    assert.deepEqual(generatedTopics()[0].requiresAny, ['kept context']);
    assert.deepEqual(db.prepare('SELECT label FROM topic WHERE parent_id = ? ORDER BY rowid').all(setupPaperTopic).map(row => row.label),
      ['Single Mechanism', 'Expansion Audit']);
    assert.equal(db.prepare('SELECT parent_id FROM topic WHERE id = ?').get(generatedTopics()[1].id)?.parent_id, generated.id);
  });
});

test('setup saves each scoped rule exactly and identifies it by both keywords and context', async () => {
  await withSettings(async (db, save) => {
    const agent = '内核开发 · 编程代理';
    const triton = '内核开发 · Triton';
    const terms = ['Ｋernel development ', 'multi-level kernel development'];
    const withRule = (term: string, ruleTerms: string[], requiresAny: string[], artifact?: 'accelerator-kernel') => ({ term,
      rule: { terms: ruleTerms, requiresAny, ...(artifact ? { artifact } : {}) }, aliases: ['example retrieval hint'], verifiedAliases: ['out-of-scope alias'],
      validated: true as const, independent: 3 });
    const draft = (id: string, keywords: ReturnType<typeof withRule>[]) => {
      const snapshot = setupSnapshot(db);
      const analysis = { keywords, suggestedRepositories: [], discoveryCoverage: [] };
      saveSetupDraft(db, id, setupSelection(snapshot), analysis as unknown as NonNullable<ReturnType<typeof readSetupDraft>>['analysis']);
    };
    const apply = (id: string, ...keywords: string[]) => save('setup', new URLSearchParams([
      ['action', 'apply'], ['version', setupSnapshot(db).version], ['setupDraft', id],
      ['keywordAliases', JSON.stringify([agent, 'extra alias'])], ['requiresAny', 'unverified context'],
      ...keywords.map((keyword): [string, string] => ['keyword', keyword]),
    ]));
    const rules = () => loadPaperInterests(db).topics.filter(topic => topic.id.startsWith(setupPaperTopic + '/'));

    draft('scoped', [withRule(agent, terms, ['coding agent', 'agentic workflow']), withRule(triton, terms, ['Triton'])]);
    assert.equal((await apply('scoped', agent, triton)).status, 303);
    const [agentRule, tritonRule] = rules();
    assert.deepEqual(agentRule.terms, ['Kernel development', 'multi-level kernel development']);
    assert.deepEqual(tritonRule.terms, agentRule.terms);
    assert.deepEqual(agentRule.requiresAny, ['coding agent', 'agentic workflow']);
    assert.deepEqual(tritonRule.requiresAny, ['Triton']);
    assert.notEqual(agentRule.id, tritonRule.id);

    draft('equivalent', [withRule(agent, [...terms].reverse(), ['AGENTIC WORKFLOW', 'Coding Agent'])]);
    assert.equal((await apply('equivalent', agent)).status, 303);
    assert.deepEqual(rules(), [agentRule, tritonRule]);

    draft('stale', [withRule(agent, terms, ['coding agent', 'agentic workflow'])]);
    assert.equal((await save('papers', { id: agentRule.id, version: hash(agentRule), action: 'remove' })).status, 303);
    assert.equal((await apply('stale', agent)).status, 303);
    assert.deepEqual(rules(), [{ ...agentRule, enabled: false }, tritonRule]);

    const kernelScope = 'Agent knowledge reuse for kernels';
    draft('artifact', [withRule(kernelScope, ['knowledge reuse'], ['agent'], 'accelerator-kernel')]);
    assert.equal((await apply('artifact', kernelScope)).status, 303);
    const scopedRule = rules().at(-1)!;
    assert.equal(scopedRule.artifact, 'accelerator-kernel');
    const tracking = loadPaperInterests(db);
    assert(matchPaperInterest({ title: 'Knowledge Reuse by GPU Kernel Agents', abstract: '' }, tracking).topics.includes(scopedRule.id));
    assert(!matchPaperInterest({ title: 'Knowledge Reuse by Organizational Agents', abstract: '' }, tracking).topics.includes(scopedRule.id));
  });
});

test('repository URL variants preserve the original key and repeated setup choices save once', async () => {
  await withSettings(async (db, save) => {
    const repository = 'AuditOrg/Example';
    const variant = 'https://github.com/auditorg/EXAMPLE.git/?tab=readme';
    assert.equal(savedKey(await save('repositories', { repository, enabled: '1' }), 'repository'), repository);
    assert.equal((await save('repositories', { repository: variant, enabled: '1' })).status, 400);
    const current = () => trackedRepositories(db, true).find(item => item.repository === repository)!;
    assert.equal(savedKey(await save('repositories', { repository: variant, version: current().version, note: 'Project notes', enabled: '1' }),
      'repository'), repository);
    assert.equal((await save('repositories', { repository: variant, version: current().version, action: 'remove' })).status, 303);
    assert.equal(current().removed, true);
    assert.equal(savedKey(await save('repositories', { repository: variant, enabled: '1' }), 'repository'), repository);
    assert.equal(current().note, 'Project notes');
    assert.equal(current().removed, false);

    const setup = await save('setup', new URLSearchParams([
      ['action', 'apply'], ['version', setupSnapshot(db).version], ['newRepository', 'AnotherOrg/Example'],
      ['newRepository', 'https://github.com/anotherorg/example.git'],
    ]));
    assert.equal(setup.status, 303);
    assert.deepEqual(trackedRepositories(db).filter(item => item.project.toLowerCase() === 'example').map(item => item.repository).sort(),
      ['AnotherOrg/Example', 'AuditOrg/Example']);
  });
});
