import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { saveEntry } from '../src/app/entries.js';
import { importDigests } from '../src/app/import-digests.js';
import { projectTools } from '../src/app/project-agent-tools.js';
import { assistantEdition, listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { readJson } from '../src/core/json.js';
import { beijingDate, issueWindow } from '../src/core/time.js';
import { openDatabase, root } from '../src/db/connection.js';
import { navigationClient } from '../src/web/navigation.js';

function invoke(db: ReturnType<typeof openDatabase>) {
  const tools = projectTools(db);
  return async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find(item => item.name === name);
    assert(tool);
    const result = await tool.execute(name, args);
    const block = result.content[0];
    assert(block.type === 'text');
    return JSON.parse(block.text);
  };
}

test('local assistant searches effective archived titles and digests and reads bounded current details', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
  const original = listItems(db, 'pending', { keyword: 'KernelOPT', onlyPapers: true })
    .find(row => row.event_id === 'arxiv:2609.30059');
  assert(original);
  decide(db, { itemId: original.id, action: 'archive', expectedVersion: original.state_version, requestId: 'assistant-effective-entry',
    note: 'archive note stays private' });
  saveEntry(db, { eventId: original.event_id, revisionId: original.revision_id, version: 0, draft: {
    title: 'Lunarbenchmark kernel tuning study', topicId: original.topic_id, reasonToRead: 'Saved editorial reason.',
    sections: { digest: 'Current saved digest for this paper.', background: 'Current author background.',
      contributions: 'Current saved contribution.', reading: 'Reading details.' },
    entities: { author: ['First Editor'], organization: ['Recorded University'] },
    sources: [{ url: 'https://arxiv.org/abs/2609.30059?fixture=private-source-query', label: 'Original paper' }],
  } }, 'user');
  const call = invoke(db);
  const results = await call('search_entries', { view: 'archived', keyword: 'Lunarbenchmark', kind: 'paper' });
  assert.equal(results.total, 1);
  const [hit] = results.items;
  assert.equal(hit.title, 'Lunarbenchmark kernel tuning study');
  assert.equal(hit.excerpt, 'Current saved digest for this paper.');
  assert.equal(hit.publicationDate, original.date);
  assert.ok(hit.editions.length);
  const exact = await call('search_entries', { view: 'archived', keyword: 'https://arxiv.org/abs/2609.30059v1' });
  assert.equal(exact.items[0].revisionId, hit.revisionId);
  assert.equal(exact.requestedVersionAvailable, hit.version === 'v1');
  const result = await call('read_entry', { id: hit.id, revisionId: hit.revisionId, includeReading: true });
  assert.equal(result.entry.title, hit.title);
  assert.equal(result.entry.ref, hit.ref);
  assert.equal(result.entry.sections.background, 'Current author background.');
  assert.equal(result.entry.sections.contributions, 'Current saved contribution.');
  assert.equal(result.entry.reading, 'Reading details.');
  assert.deepEqual(result.entry.authors, ['First Editor']);
  assert.deepEqual(result.entry.affiliations, ['Recorded University']);
  assert.deepEqual(result.entry.sources, [{ url: 'https://arxiv.org/abs/2609.30059', label: 'Original paper' }]);
  assert.doesNotMatch(JSON.stringify(result), /archive note stays private|private-source-query/);
  assert.equal((await call('read_entry', { id: hit.id, revisionId: 'v99' })).status, 'not_found');
});

test('local assistant distinguishes absent and empty Beijing editions from no keyword matches', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const call = invoke(db);
  assert.equal((await call('search_entries', { view: 'current' })).status, 'no_edition');
  const today = beijingDate(new Date().toISOString());
  const yesterday = beijingDate(new Date(Date.now() - 86_400_000).toISOString());
  const addEdition = (issue: string) => {
    const window = issueWindow(issue);
    db.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?)').run(issue, 'fixture', issue, window.timeZone, window.from, window.until);
    db.prepare('INSERT INTO daily_report VALUES (?, ?, ?, ?)').run(issue, issue, window.timeZone, window.until);
  };
  addEdition(yesterday);
  db.prepare('INSERT INTO source_run VALUES (?, ?, ?, ?, ?, ?, ?)').run('arxiv-fixture', yesterday, 'arxiv', 'cs.PL', 'partial', null, null);
  const missing = await call('search_entries', { view: 'today', keyword: 'KernelOPT' });
  assert.equal(missing.status, 'no_today_edition');
  assert.equal(missing.scope.latestEdition.date, yesterday);
  assert.deepEqual(missing.scope.latestEdition.coverage, [{ source: 'arxiv', status: 'partial', scopes: 1 }]);
  addEdition(today);
  assert.equal(assistantEdition(db).today, today);
  assert.equal((await call('search_entries', { view: 'today' })).status, 'empty_edition');
  importDigests(db, readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json')));
  db.prepare('DELETE FROM daily_report_item WHERE report_id NOT IN (?, ?)').run(today, yesterday);
  db.prepare('DELETE FROM daily_report WHERE id NOT IN (?, ?)').run(today, yesterday);
  const [item] = listItems(db, 'pending', { keyword: 'KernelOPT', onlyPapers: true });
  assert(item);
  db.prepare('INSERT INTO daily_report_item VALUES (?, ?, ?, ?, ?)').run(today, item.event_id, item.revision_id, 1, 'recent');
  assert.equal((await call('search_entries', { view: 'today', keyword: 'unfindablenonsense' })).status, 'no_match');
  const tomorrow = beijingDate(new Date(Date.now() + 86_400_000).toISOString());
  addEdition(tomorrow);
  const current = await call('search_entries', { view: 'today' });
  assert.equal(current.status, 'ok');
  assert.equal(current.scope.selectedEdition.date, today);
  assert.equal(current.scope.latestEdition.date, tomorrow);
  assert.equal(current.items[0].publicationDate, item.date);
  assert.ok(current.items[0].editions.some((issue: { issue: string }) => issue.issue === today));
});

test('same-document navigation updates and removes the assistant context without replacing the form', async () => {
  const origin = 'http://127.0.0.1:4317';
  let destination: { querySelector: (selector: string) => unknown };
  let route: (event: unknown) => void;
  let context: unknown = null;
  const assistant = { action: '', elements: { question: { placeholder: '', value: 'draft message' } } };
  const masthead = { replaceWith() {} };
  const main = { replaceWith() {}, querySelector() { return null; }, focus() {} };
  const contextSelector = '.agent-heading .agent-context';
  function node(value: string) {
    return { value, replaceWith(next: unknown) { context = next; }, remove() { context = null; } };
  }
  const document = { body: {}, activeElement: { closest: () => assistant }, getElementById: () => ({ after(next: unknown) { context = next; } }),
    querySelector(selector: string) { return new Map<string, unknown>([
      ['.masthead', masthead], ['main', main], ['[data-agent-search]', assistant], [contextSelector, context],
    ]).get(selector); } };
  runInNewContext(navigationClient, {
    window: { navigation: {}, NavigationPrecommitController: function () {} }, document, URL,
    location: { origin, pathname: '/history' }, mountPage() {},
    navigation: { addEventListener(_name: string, listener: typeof route) { route = listener; } },
    DOMParser: class { parseFromString() { return destination; } },
    fetch: async () => ({ headers: new Headers(), text: async () => '' }),
  });
  async function change(path: string, contents: ReturnType<typeof node> | null) {
    const placeholder = path + ' hint';
    destination = { ...document, querySelector(selector) {
      if (selector === contextSelector) return contents;
      if (selector === '[data-agent-search]') return { getAttribute: () => path, elements: { question: { placeholder } } };
      return document.querySelector(selector);
    } };
    let options!: { precommitHandler: () => Promise<void>; handler: () => void };
    route({ destination: { url: origin + path }, canIntercept: true, downloadRequest: null, signal: new AbortController().signal,
      intercept(value: typeof options) { options = value; } });
    await options.precommitHandler();
    options.handler();
    assert.equal(assistant.action, path);
    assert.equal(assistant.elements.question.placeholder, placeholder);
    assert.equal(assistant.elements.question.value, 'draft message');
    assert.equal(context, contents);
  }
  await change('/inbox', node('最新一期'));
  await change('/history', node('历史范围'));
  await change('/configure', null);
});
