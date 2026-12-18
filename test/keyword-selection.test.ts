import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { setupKeywordChoice, setupSelection, setupSnapshot, type analyzeSetup } from '../src/app/collection-setup.js';
import { compareKeywordGroups } from '../src/app/keyword-comparison.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { previousCalendarMonth } from '../src/collectors/arxiv-setup.js';
import { openDatabase } from '../src/db/connection.js';
import { collectionSetupClient, collectionSetupForm } from '../src/web/collection-setup.js';

function review() {
  const db = openDatabase(':memory:');
  const snapshot = setupSnapshot(db);
  db.close();
  const keywords = ['vector fusion', 'pipeline lowering', 'tensor tiling', 'sparse layout'].map((word, index) => {
    const term = index === 1 ? 'Scheduling' : 'Optimization';
    return { term, directions: [term], rule: { terms: [word], requiresAny: [] }, aliases: [], verifiedAliases: [],
      fromInput: false, fromInterest: true, authorProvided: false, samples: 0, rss: 0, historical: 3, archive: 0,
      archiveIncomplete: false, independent: 3, reviewed: 3, compared: 3, validated: true };
  });
  const analysis: Awaited<ReturnType<typeof analyzeSetup>> = {
    keywords, month: previousCalendarMonth(new Date('2026-12-12')), checked: [], warnings: [], searchTerms: [],
    suggestedCategories: [], sampleCategories: [], verifiedCategories: [], queryTerms: [], currentFeed: null,
    historical: undefined, suggestedRepositories: [], socialAccounts: [], discoveryCoverage: [], relatedPapers: [],
    paperScores: {}, indexedCount: 0, indexedPaperIds: [], relatedWorks: [], sourceRelevanceVerified: true,
    archiveCoverage: [], archiveRequests: 0, archivePaperIds: [], rssDates: [],
  };
  const paper = (id: string, title: string) => ({ id, title, abstract: 'Do not embed sample abstracts.' });
  const sample = [
    paper('2611.12340v1', 'Vector fusion and pipeline lowering with tensor tiling'),
    paper('2611.12341v1', 'Vector fusion with tensor tiling'),
    paper('2611.12342v1', 'Adaptive pipeline lowering'),
    { ...paper('2611.12343v1', 'Computational chemistry on accelerators'), abstract: 'One example uses a sparse layout.' },
  ];
  const archive = [paper('2609.12343v1', 'Vector fusion for transformers')];
  const comparison = compareKeywordGroups({ ...loadPaperInterests(), topics: [] }, sample, keywords, [], archive);
  const html = collectionSetupForm(snapshot, setupSelection(snapshot), analysis, undefined, 'draft', comparison);
  return { html, comparison, keys: keywords.map(setupKeywordChoice) };
}

test('keyword suggestions explain each default and show only nonzero archive matches', () => {
  const { html, comparison } = review();
  for (const { reason } of comparison.choices) assert(html.includes(reason), reason);
  assert.equal(html.match(/命中已归档论文 1 篇/g)?.length, 1);
  assert.match(html, /另核对 1 篇已归档论文/);
  assert.doesNotMatch(html, /命中已归档论文 0 篇|Do not embed sample abstracts|新增数可能重叠/);
});

test('pending social suggestions and repositories follow their selected keywords without enabling paused accounts', () => {
  const input = (name: string, value: string, key: string, links: string[], initial: boolean) => ({
    name, value, dataset: { setupChoice: key, setupKeywords: links.length ? JSON.stringify(links) : undefined },
    defaultChecked: initial, checked: initial,
  });
  const first = input('keyword', 'mega', '', [], false);
  const second = input('keyword', 'evolution', '', [], true);
  const pending = input('newAuthor', 'A', 'pending:a', ['mega'], true);
  const shared = input('newRepository', 'org/project', 'repository:org/project', ['mega','evolution'], true);
  const paused = input('author', 'B', 'paused:account:b', ['mega'], false);
  const choices = [first, second, pending, shared, paused];
  const setup = {
    elements: { namedItem: () => ({ value: 'draft' }) },
    querySelector: (selector: string) => selector === '.setup-status' ? { dataset: {} } : null,
    querySelectorAll: () => choices,
  };
  let change!: (event: { target: typeof first }) => void;
  runInNewContext(collectionSetupClient, {
    document: { querySelectorAll: () => [setup] },
    onPage: (_node: unknown, event: string, handler: typeof change) => { if (event === 'change') change = handler; },
  });
  const toggle = (target: typeof first) => { target.checked = !target.checked; change({ target }); };
  assert(!pending.checked && shared.checked);
  toggle(first);
  assert(pending.checked && shared.checked && !paused.checked);
  toggle(first);
  assert(!pending.checked && shared.checked);
  toggle(second);
  assert(!shared.checked);
  toggle(first);
  assert(shared.checked && pending.checked);
});

test('keyword totals count the selected union after changes, refresh and clearing the last checkbox', () => {
  const { html, keys } = review();
  let saved = '';
  const sessionStorage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  function render(draft = 'draft') {
    const versions = html.match(/data-setup-versions="([^"]+)"/)?.[1];
    assert(versions);
    const summary = { dataset: { setupVersions: versions.replaceAll('&quot;', '"') }, textContent: '' };
    const inputs = [...html.matchAll(/<input type="checkbox" name="keyword" value="([^"]+)"( checked)?>/g)]
      .map(([, value, checked]) => ({ name: 'keyword', value, dataset: {}, defaultChecked: !!checked, checked: !!checked }));
    assert.equal(inputs.length, 4);
    const setup = {
      elements: { namedItem: () => ({ value: draft }) },
      querySelector: (selector: string) => selector === '.setup-status' ? { dataset: {} } : summary,
      querySelectorAll: () => inputs,
    };
    let change!: (event: { target: typeof inputs[number] }) => void;
    runInNewContext(collectionSetupClient, {
      document: { querySelectorAll: () => [setup] }, sessionStorage,
      onPage: (_node: unknown, event: string, handler: typeof change) => { if (event === 'change') change = handler; },
    });
    return { summary, toggle(index: number) {
      const target = inputs.find(input => input.value === keys[index])!;
      target.checked = !target.checked;
      change({ target });
      return summary.textContent;
    } };
  }
  const first = render();
  assert.match(first.summary.textContent, /已选 2 组.*新增 3 个论文版本.*1 次重复命中/);
  assert.match(first.toggle(3), /已选 3 组.*新增 4 个论文版本.*1 次重复命中/);
  first.toggle(3);
  assert.match(first.toggle(2), /已选 3 组.*新增 3 个论文版本.*3 次重复命中/);
  const refreshed = render();
  assert.equal(refreshed.summary.textContent, first.summary.textContent);
  assert.match(refreshed.toggle(1), /已选 2 组.*新增 2 个论文版本.*2 次重复命中/);
  assert.match(refreshed.toggle(0), /已选 1 组.*新增 2 个论文版本/);
  assert.doesNotMatch(refreshed.summary.textContent, /重复命中/);
  assert.equal(refreshed.toggle(2), '未选择关键词组');
  assert.equal(render().summary.textContent, '未选择关键词组');
  assert.match(render('different-draft').summary.textContent, /已选 2 组.*新增 3 个论文版本/);
});
