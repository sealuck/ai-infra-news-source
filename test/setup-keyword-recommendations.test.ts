import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { analyzeSetup, applySetup, saveSetupDraft, setupKeywordChoice, setupModel, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { paperDirections } from '../src/app/paper-interests.js';
import { seedDatabase } from '../src/app/config.js';
import { setupComparison } from '../src/app/keyword-comparison.js';
import { collectionSetupForm } from '../src/web/collection-setup.js';
import { keywordReviewBatches } from '../src/app/setup-keyword-review.js';
import { openDatabase } from '../src/db/connection.js';
import type { SetupPaper } from '../src/collectors/arxiv-setup.js';

const paper = (id: string, title: string, abstract = ''): SetupPaper =>
  ({id, title, abstract, authors: [], categories: ['cs.PL'], submitted: null});
type Search = { term: string; topic: string; rule?: { keyword: string }; candidateIds: string[]; references: { title: string }[] };
type Options = {
  interests?: string; references?: SetupPaper[]; normalization: object; recent?: SetupPaper[]; archive?: SetupPaper[];
  review?: (item: SetupPaper, search: Search) => string | false;
};

async function recommend(t: TestContext, options: Options) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const snapshot = setupSnapshot(db);
  const references = options.references ?? [];
  const queries: string[] = [];
  const queryGroups: string[][] = [];
  const prompts: string[] = [];
  const reviews: { paper: SetupPaper; search: Search }[] = [];
  const selection = setupSelection(snapshot, new URLSearchParams({
    interests: options.interests ?? '', examples: references.map(p => p.id).join('\n'),
  }));
  const result = await analyzeSetup(snapshot, selection, async (instructions, input) => {
    prompts.push(instructions);
    if (instructions.startsWith('Normalize')) return options.normalization;
    if (instructions.startsWith('Verify ')) {
      const { papers, searches } = input as { papers: SetupPaper[]; searches: Search[] };
      return { decisionsByKeyword: Object.fromEntries(searches.map(search => [search.term,
        Object.fromEntries(search.candidateIds.map(id => {
          const item = papers.find(p => p.id === id)!;
          reviews.push({ paper: item, search });
          const evidence = options.review?.(item, search) ?? item.title;
          return [id, { related: !!evidence, evidence, reason: 'Controlled decision' }];
        })),
      ])) };
    }
    return { repositories: [], works: [], authors: [] };
  }, async address => {
    const url = new URL(address);
    if (url.searchParams.has('id_list')) return '<feed><opensearch:totalResults>' + references.length
      + '</opensearch:totalResults>' + references.map(p => '<entry><id>https://arxiv.org/abs/' + p.id
        + '</id><published>2026-11-01T01:00:00Z</published><title>' + p.title + '</title><summary>' + p.abstract
        + '</summary><category term="cs.PL"/></entry>').join('') + '</feed>';
    if (url.hostname === 'export.arxiv.org') return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    if (url.hostname === 'api.github.com') return '{"items":[]}';
    if (url.hostname === 'api.openalex.org') return '{"results":[]}';
    return '<html></html>';
  }, new Date('2026-12-12T05:00:00Z'), {
    savedRss: () => ({ batches: [{ date: '2026-12-10', rows: options.recent ?? [] }], unavailable: 0 }),
    onlineIndex: async (terms, context) => {
      queries.push(terms[0]);
      queryGroups.push([...terms, ...context ?? []]);
      return options.archive ?? [];
    },
    web: async () => ({items: [], scope: 'test'}),
  });
  return { result, queries, reviews, db, snapshot, selection, queryGroups, prompts };
}

test('cancelling a setup model call before dispatch preserves the abort reason', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const error = new Error('cancelled before dispatch');
  await assert.rejects(setupModel(db, AbortSignal.abort(error))('Review', {}), reason => reason === error);
});

test('one Chinese interest yields separately verified keyword/context pairs with one linked project scope', async t => {
  const input = 'GPU 算子生成与演化';
  const term = 'GPU kernel optimization';
  const { result, reviews, db, snapshot, selection, queryGroups, prompts } = await recommend(t, {
    interests: input, normalization: { interestKeywords: [term], interestTopics: { [input]: {
      term, aliases: ['code generation'], rules: [
        { keyword: 'kernel evolution', requiresAny: ['CUDA', 'Ascend'] },
        { keyword: 'coding agent', requiresAny: ['kernel'] },
        { keyword: 'kernel', requiresAny: ['coding-agent'] },
        { keyword: 'coding agents', requiresAny: ['kernels'] },
        { keyword: 'memory reuse', requiresAny: ['kernel'] },
      ],
    } } },
    archive: ['A', 'B', 'C'].flatMap(s => [
      paper('cuda-' + s, 'CUDA kernel evolution ' + s), paper('ascend-' + s, 'Ascend kernel evolution ' + s),
      paper('agent-' + s, 'Coding agents for GPU kernels ' + s),
      paper('alias-' + s, 'Code generation for GPU kernels ' + s),
      ...(s === 'C' ? [] : [paper('rare-' + s, 'Memory reuse for GPU kernels ' + s)]),
    ]),
  });
  assert.equal(prompts.filter(prompt => prompt.startsWith('Normalize')).length, 1);
  assert.deepEqual(queryGroups.sort(), [['coding agent', 'kernel'], ['kernel evolution', 'Ascend'],
    ['kernel evolution', 'CUDA'], ['memory reuse', 'kernel']].sort());
  assert(!reviews.some(({paper}) => paper.id.startsWith('alias-')));
  assert.equal(result.keywords.length, 3);
  assert.equal(result.discoveryCoverage.length, 1);
  assert.equal(result.discoveryCoverage[0].keyword, term);
  assert.deepEqual(result.queryTerms, [term]);
  for (const item of result.keywords) {
    assert.equal(item.term, term);
    assert.equal(item.independent, 3);
    assert.equal(item.compared, 4);
    assert(item.supportPapers?.every(p => p.id.startsWith(
      item.rule.terms[0] === 'coding agent' ? 'agent-' : item.rule.requiresAny[0].toLowerCase() + '-')));
  }
  saveSetupDraft(db, 'multiple-interest-rules', selection, result);
  const form = new URLSearchParams({version: snapshot.version, setupDraft: 'multiple-interest-rules'});
  for (const item of result.keywords) form.append('keyword', setupKeywordChoice(item));
  applySetup(db, form);
  assert.equal(paperDirections(db).find(group => group.label === term)?.rules.length, 3);
});

test('English inputs sharing one direction retain complementary rules within a bounded query budget', async t => {
  const inputs = ['tensor parallelism', 'tensor partitioning'];
  const term = 'tensor placement';
  const { result, queryGroups } = await recommend(t, {
    interests: inputs.join(', '), normalization: { interestTopics: {
      [inputs[0]]: { term, rules: ['sharding', 'pipelining', 'scheduling', 'blocking', 'tiling'].map(keyword =>
        ({keyword, requiresAny: ['tensor']})) },
      [inputs[1]]: { term, rules: [{keyword: 'partitioning', requiresAny: ['tensor']}] },
    } },
    archive: ['A', 'B', 'C'].flatMap(s => [
      paper('sharding-' + s, 'Tensor sharding ' + s), paper('partition-' + s, 'Tensor partitioning ' + s),
    ]),
  });
  assert.equal(queryGroups.length, 4);
  assert.deepEqual(result.keywords.map(item => item.rule.terms[0]).sort(), ['partitioning', 'sharding']);
  assert.deepEqual(result.discoveryCoverage.map(item => item.keyword), [term]);
});

test('unsupported generic plans do not silently change to a topic label or retrieval alias', async t => {
  const term = 'operator generation';
  const { result, queries } = await recommend(t, {
    interests: term, normalization: { interestKeywords: [term], interestTopics: { [term]: {
      term, aliases: ['kernel'], rules: [{keyword: 'kernel', requiresAny: []}, {keyword: 'agent', requiresAny: []},
        {keyword: 'kernel', requiresAny: ['NPU']}, {keyword: 'GPU', requiresAny: ['kernel']},
        {keyword: 'GPU-kernels', requiresAny: []}, {keyword: 'agent', requiresAny: ['agents']}],
    } } },
    archive: ['A', 'B', 'C'].map(s => paper(s, 'Operator generation for a kernel ' + s)),
  });
  assert.deepEqual(queries, []);
  assert.deepEqual(result.keywords, []);
  assert.equal(result.discoveryCoverage.length, 1);
});

test('each keyword choice shows its own independent sources, with old drafts marked as replayed samples', async t => {
  const term = 'lunar optimization';
  const { result, db, snapshot, selection } = await recommend(t, {
    interests: term, normalization: { interestKeywords: [term] },
    archive: [1, 2, 3].map(n => paper('9901.1000' + n + 'v1', 'Lunar optimization for platform ' + n)),
  });
  assert.equal(result.keywords[0].supportPapers?.length, 3);
  const render = () => collectionSetupForm(snapshot, selection, result, undefined, 'draft', setupComparison(db, result, 'draft'));
  const current = render();
  assert.match(current, /查看论文依据/);
  assert.equal(current.match(/评审通过 · /g)?.length, 3);
  delete result.keywords[0].supportPapers;
  result.relatedPapers.push(paper('9901.10004v1', 'An unrelated study'));
  const previous = render();
  assert.equal(previous.match(/旧草稿命中样本 · /g)?.length, 3);
  assert.doesNotMatch(previous, /评审通过 · /);
});

test('a user interest and a reference topic with the same label retain their own keyword groups and evidence', async t => {
  const topic = 'kernel optimization';
  const reference = paper('2610.21001v1', 'Coding agents for kernel optimization', 'We present coding agents that develop kernels.');
  const { result, queries, reviews } = await recommend(t, {
    interests: topic, references: [reference],
    normalization: {
      interestKeywords: [topic], interestTopics: { [topic]: { term: topic, rule: { keyword: 'kernel tuning', requiresAny: [] } } },
      referenceTopics: { [reference.id]: [{ term: topic, role: 'problem', evidence: [reference.title],
        rules: [{ keyword: 'coding agent', requiresAny: ['kernel'] }] }] },
    },
    archive: ['A', 'B', 'C'].flatMap(suffix => [
      { ...paper('tuning-' + suffix, 'Kernel tuning on platform ' + suffix), authors: ['Niansong Zhang'] },
      { ...paper('agent-' + suffix, 'Coding agents for kernels on platform ' + suffix), authors: ['Tianqi Chen'] },
    ]),
  });
  assert.deepEqual(queries.sort(), ['coding agent', 'kernel tuning']);
  assert.deepEqual(result.keywords.map(k => k.rule.terms[0]).sort(), ['coding agent', 'kernel tuning']);
  assert(reviews.every(({paper, search}) => paper.id.startsWith('tuning-') ? !search.references.length : search.references.length === 1));
  assert.deepEqual(result.socialAccounts.find(item => item.name === 'Niansong Zhang')?.clueIds, ['interest']);
  assert.deepEqual(result.socialAccounts.find(item => item.name === 'Tianqi Chen')?.clueIds, [reference.id]);
});

test('identical terms on different technical objects cannot erase the accelerator constraint', async t => {
  const references = [
    paper('2610.21001v1', 'Knowledge reuse in an agent for GPU kernels'),
    paper('2610.21002v1', 'Knowledge reuse in an agent for planning'),
  ];
  const topic = 'agent memory';
  const { result, reviews } = await recommend(t, {
    references,
    normalization: { referenceTopics: Object.fromEntries(references.map(ref => [ref.id,
      [{ term: topic, role: 'problem', evidence: [ref.title], rules: [{ keyword: 'knowledge reuse', requiresAny: ['agent'] }] }]])) },
    archive: ['A', 'B', 'C'].flatMap(suffix => [
      paper('gpu-' + suffix, 'Knowledge reuse for a GPU kernel agent ' + suffix),
      paper('generic-' + suffix, 'Knowledge reuse for a travel planning agent ' + suffix),
    ]),
    review: (item, search) => search.references[0].title.includes('GPU') === item.id.startsWith('gpu-') && item.title,
  });
  assert(reviews.every(({ search }) => search.references.length === 1));
  assert(!reviews.some(({ paper, search }) => search.references[0].title.includes('GPU') && paper.id.startsWith('generic-')));
  assert.deepEqual(result.keywords.map(k => [k.rule.artifact ?? '', k.independent]), [['accelerator-kernel', 3], ['', 3]]);
});

test('a weak first shortlist is extended without reviewing the same rejected papers twice', async t => {
  const keyword = 'tensor sharding';
  const rows = Array.from({ length: 11 }, (_, i) =>
    paper('2612.' + (10001 + i) + 'v1', 'Tensor sharding and scheduling study ' + i));
  const { result, reviews, queries } = await recommend(t, {
    interests: keyword, normalization: { interestKeywords: [keyword] }, recent: rows,
    review: item => item.id >= rows[8].id && item.title,
  });
  assert.equal(result.keywords[0]?.independent, 3);
  assert.deepEqual(reviews.map(r => r.paper.id), rows.map(p => p.id));
  assert.deepEqual(queries, []);
  const support = result.keywords[0] as { supportPapers?: { id: string; title: string }[] };
  assert.deepEqual(support.supportPapers, rows.slice(8).map(({id,title}) => ({id,title})));
});

test('review sees the contribution at the end of a long abstract and ignores a quote from unrelated background', async t => {
  const keyword = 'tensor sharding';
  const positive = 'The optimizer performs tensor sharding across devices.';
  const unrelated = 'Previous work relies on simulators.';
  const rows = ['A', 'B', 'C'].map(suffix => paper('valid-' + suffix, 'Distributed training ' + suffix,
    'A problem description. '.repeat(80) + positive));
  rows.push(paper('incorrect', 'Tensor sharding with uncertain evidence', unrelated + ' We present a benchmark.'));
  const { result, reviews } = await recommend(t, {
    interests: keyword, normalization: { interestKeywords: [keyword] }, archive: rows,
    review: item => item.id === 'incorrect' ? unrelated : item.abstract.includes(positive) && positive,
  });
  assert(reviews.every(({paper}) => paper.id === 'incorrect' || paper.abstract.endsWith(positive)));
  assert.equal(result.keywords[0]?.independent, 3);
  assert(!result.relatedPapers.some(p => p.id === 'incorrect'));
});

test('the entire keyword and context pair is ranked before an isolated title hit', async t => {
  const topic = 'tensor sharding';
  const weak = Array.from({ length: 24 }, (_, i) =>
    paper('weak-' + i, 'Tensor sharding ' + i, 'A planning agent may use tensor sharding.'));
  const strong = ['A', 'B', 'C'].map(suffix =>
    paper('strong-' + suffix, 'Distributed models ' + suffix, 'We introduce an agent to optimize tensor sharding.'));
  const { result, reviews } = await recommend(t, {
    interests: topic, normalization: { interestKeywords: [topic],
      interestTopics: { [topic]: { term: topic, rule: { keyword: topic, requiresAny: ['agent'] } } } },
    archive: [...weak, ...strong], review: item => item.id.startsWith('strong') && item.abstract,
  });
  assert.deepEqual(reviews.slice(0, 3).map(item => item.paper.id), strong.map(p => p.id));
  assert.equal(result.keywords[0]?.independent, 3);
  assert.equal(reviews.length, 8);
});

test('a rejected title hit cannot increase the displayed score of another search', async t => {
  const terms = ['vector fusion', 'pipeline lowering'];
  const shared = paper('shared', 'Vector fusion for accelerated units', 'We introduce pipeline lowering for SIMD.');
  const { result } = await recommend(t, {
    interests: terms.join(', '), normalization: { interestKeywords: terms }, archive: [shared],
    review: (item, search) => search.term === terms[1] && item.abstract,
  });
  assert.equal(result.paperScores[shared.id], 8);
});

test('a supporting compiler used in hardware verification cannot create a compiler recommendation', async t => {
  const papers = ['A', 'B', 'C'].map(suffix => paper('rtl-' + suffix, 'Hardware verification ' + suffix,
    'We present a verification system for RTL designs. A Yosys compiler provides the input.'));
  const { result, reviews } = await recommend(t, {
    interests: 'compiler', normalization: { interestKeywords: ['compiler'] }, archive: papers,
  });
  assert.equal(reviews.length, 0);
  assert.equal(result.keywords.length, 0);
  assert.equal(result.relatedPapers.length, 0);
});

test('an explicitly requested accelerator workload is preserved when its retrieval rule is shorter', async t => {
  const topic = 'GPU kernel evolution';
  const { result, reviews } = await recommend(t, {
    interests: topic, normalization: { interestKeywords: [topic],
      interestTopics: { [topic]: { term: topic, rule: { keyword: 'kernel evolution', requiresAny: [] } } } },
    archive: ['A', 'B', 'C'].flatMap(suffix => [
      paper('gpu-' + suffix, 'Kernel evolution for GPU operators ' + suffix),
      paper('other-' + suffix, 'Kernel evolution in Gaussian processes ' + suffix),
    ]),
  });
  assert.equal(result.keywords[0]?.rule.artifact, 'accelerator-kernel');
  assert.equal(result.keywords[0]?.independent, 3);
  assert(!reviews.some(({paper}) => paper.id.startsWith('other-')));
});

test('a second batch of user interests cannot count the first batch input reference as independent support', async t => {
  const reference = paper('2610.21001v1', 'Tensor sharding for distributed inference');
  const { result, reviews } = await recommend(t, {
    interests: 'projection, translation, planning, compilation, pipeline, tensor sharding',
    references: [reference], normalization: {interestKeywords: ['tensor sharding']},
    archive: [reference, paper('A', 'Tensor sharding at scale'), paper('B', 'Adaptive tensor sharding')],
  });
  assert(!reviews.some(({paper}) => paper.id === reference.id));
  assert.equal(result.keywords.length, 0);
});

test('batching counts shared papers once, preserves exact versions and keeps every candidate', () => {
  const v1 = paper('2610.21001v1', 'Title', 'a'.repeat(80));
  const v2 = paper('2610.21001v2', 'Title', 'b'.repeat(80));
  const search = (term: string, candidates: SetupPaper[]) => ({term, candidates, aliases: []});
  const batches = keywordReviewBatches([search('first', [v1]), search('second', [v1, v2])], 100);
  assert.deepEqual(batches, [[search('first', [v1]), search('second', [v1])], [search('second', [v2])]]);
});
