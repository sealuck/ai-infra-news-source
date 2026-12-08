import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { seedDatabase } from '../src/app/config.js';
import { configuredSources } from '../src/app/daily.js';
import { followAuthor } from '../src/app/project-actions.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

async function listen(server: ReturnType<typeof createReviewServer>) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const base = origin + '/api/agent-search';
  return {
    close: () => once(server.close(), 'close'),
    submit: (requestId: string, question: string) => fetch(base + '?scope=current', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ requestId, question }),
    }),
    change: (requestId: string, proposalId: string, originHeader = true) => fetch(base + '/change', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(originHeader ? { Origin: origin } : {}) },
      body: JSON.stringify({ requestId, proposalId, decision: 'confirm' }),
    }),
    stop: (requestId: string, question: string) => fetch(base + '/stop', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ requestId, pendingQuestion: question }),
    }),
    async turn(requestId: string) { return (await (await fetch(base + '?requestId=' + requestId)).json()).requested; },
  };
}

test('assistant confirms exactly once and keeps receipts and request IDs across a service restart', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'ai-infra-assistant-'));
  t.after(() => temp.remove());
  const name = join(temp.path, 'assistant.sqlite');
  const start = async () => {
    const db = openDatabase(name);
    seedDatabase(db);
    const service = await listen(createReviewServer(db, 0, { enrichWatchAuthors: false, projectAgent: async (_task, { onProposal }) => {
      executions++;
      const change = followAuthor(db, 'Fixture Author', '@confirm_fixture');
      onProposal?.({ ...change, kind: 'project-action', id: proposalId });
      throw new Error('模型没有生成最终回复。');
    } }));
    return { db, service, async close() { await service.close(); db.close(); } };
  };
  let executions = 0;
  const requestId = randomUUID();
  const proposalId = randomUUID();
  const request = '关注测试作者';
  const first = await start();
  try {
    assert.equal((await first.service.submit(requestId, request)).status, 202);
    assert.equal((await first.service.submit(requestId, request)).status, 202);
    const staged = await first.service.turn(requestId);
    assert.equal(executions, 1);
    assert.match(staged.error, /最终回复/);
    assert.equal(staged.proposals[0].state, 'pending');
    assert(!configuredSources(first.db).accounts.includes('confirm_fixture'));
    assert.equal((await first.service.change(requestId, proposalId, false)).status, 400);
    assert(!configuredSources(first.db).accounts.includes('confirm_fixture'));
    const confirmed = await (await first.service.change(requestId, proposalId)).json();
    assert.equal(confirmed.proposal.state, 'applied');
    assert.match(confirmed.proposal.href, /tab=watch/);
    assert(configuredSources(first.db).accounts.includes('confirm_fixture'));
    assert.deepEqual(await (await first.service.change(requestId, proposalId)).json(), confirmed);
  } finally { await first.close(); }

  const reopened = await start();
  try {
    assert.equal((await reopened.service.submit(requestId, request)).status, 202);
    const saved = await reopened.service.turn(requestId);
    assert.equal(saved.proposals[0].state, 'applied');
    assert.equal((await (await reopened.service.change(requestId, proposalId)).json()).proposal.state, 'applied');
    assert.equal(executions, 1);
    assert.deepEqual(configuredSources(reopened.db).accounts.filter(x => x === 'confirm_fixture'), ['confirm_fixture']);
  } finally { await reopened.close(); }
});

test('assistant stop reserves a pending request ID and a late submit cannot start it', async () => {
  const db = openDatabase(':memory:');
  let executions = 0;
  const service = await listen(createReviewServer(db, 0, { enrichWatchAuthors: false, projectAgent: async () => {
    executions++;
    return { answer: '任务运行了。' };
  } }));
  try {
    const pending = randomUUID();
    assert.equal((await service.stop(pending, '尚未收到回执')).status, 200);
    assert.equal((await service.submit(pending, '尚未收到回执')).status, 202);
    assert.equal((await service.turn(pending)).phase, 'stopped');
    assert.equal(executions, 0);
  } finally { await service.close(); db.close(); }
});

test('a restarted assistant marks interrupted work and expires unconfirmed proposals', async () => {
  const db = openDatabase(':memory:');
  const requestId = randomUUID();
  const proposalId = randomUUID();
  const first = await listen(createReviewServer(db, 0, { enrichWatchAuthors: false, projectAgent: async (_task, { signal, onProposal }) => {
    const change = followAuthor(db, 'Pending Fixture', '@pending_fixture');
    onProposal?.({ ...change, id: proposalId, kind: 'project-action' });
    await delay(5000, undefined, { signal });
    return { answer: '等待确认。' };
  } }));
  assert.equal((await first.submit(requestId, '添加测试作者')).status, 202);
  assert.equal((await first.turn(requestId)).proposals[0].state, 'pending');
  await first.close();
  const reopened = await listen(createReviewServer(db, 0, { enrichWatchAuthors: false, projectAgent: async () => ({ answer: '就绪' }) }));
  try {
    const saved = await reopened.turn(requestId);
    assert.match(saved.error, /已重启/);
    assert.equal(saved.proposals[0].state, 'expired');
    assert.equal((await (await reopened.change(requestId, proposalId)).json()).proposal.state, 'expired');
    assert(!configuredSources(db).accounts.includes('pending_fixture'));
  } finally { await reopened.close(); db.close(); }
});
