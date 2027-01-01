import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { scanDaily } from '../src/collectors/daily.js';
import { searchSetupArxiv } from '../src/collectors/arxiv-setup.js';
import { collectInterestPapers, linkedArxivIds, lowFirstVersions, paperRss, paperSearchPage } from '../src/collectors/paper-search.js';
import { reviewedPaper } from '../src/app/paper-decisions.js';
import { assertPaperKeywordEvidence, verifyPaperTopic } from '../src/app/paper-backtest.js';
import { savePaperTopic } from '../src/app/paper-interests.js';
import { expectedArxivRssDates } from '../src/collectors/arxiv-schedule.js';
import { loadPaperInterests, matchPaperInterest, resolvePaperTracking, type PaperTracking } from '../src/app/paper-interests.js';
import { configuredSources, createDailyManifest, prepareDailyPublication, publishDaily, reviewDaily } from '../src/app/daily.js';
import { analyzeSetup, applySetup, readSetupDraft, saveSetupDraft, setupKeywordChoice, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { seedDatabase } from '../src/app/config.js';
import { decideWatchProposal, listWatchProposals } from '../src/app/watch-proposals.js';
import { createWatchEnrichment, enqueueMissingWatchOrcids, enqueueWatchEnrichment } from '../src/app/watch-enrichment.js';
import { publisherOrcid } from '../src/collectors/publisher-author.js';
import { hash } from '../src/core/json.js';
import { paperCareer } from '../src/collectors/paper-career.js';
import { applyPaperRepairs, pendingPaperRepairs } from '../src/app/paper-repair.js';
import { screenNews } from '../src/app/news-policy.js';
import { assessDailyWithLlm, llmSettings, reviewPaperContributions } from '../src/app/llm-assessment.js';
import { dailyPaperMatch } from '../src/app/paper-interests.js';
import { hostedReviewBatch, numberedReviewBatch, paperReviewCatalog, paperReviewContext, reviewDirectionIndex } from '../src/app/paper-review.js';
import { recordSection } from '../src/app/publication.js';
import { importDigests } from '../src/app/import-digests.js';
import { listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { decideRepository, pendingRepositories, trackedRepositories } from '../src/app/repository-tracking.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import type { SourceRecord } from '../src/app/publication.js';
import { collectionSetupForm } from '../src/web/collection-setup.js';
import { findSetupSocial, searchSetupOpenAlex } from '../src/app/setup-discovery.js';
import { setupPaperIndex } from '../src/app/setup-paper-index.js';

const window = issueWindow('2026-11-24');

test('arXiv keyword backfill recovers a rate-limited query through the official search page', async () => {
  const results = await searchSetupArxiv([
    { term: 'recovered', terms: ['kernel evolution'], requiresAny: ['Ascend'], citedTitles: [] },
    { term: 'still limited', terms: ['multi-DSL routing'], citedTitles: [] },
  ], async address => {
    const url = new URL(address);
    if (url.hostname === 'export.arxiv.org' || url.searchParams.get('query')?.includes('multi-DSL')) {
      throw new SourceHttpError(429, address);
    }
    assert.equal(url.pathname, '/search/');
    assert.equal(url.searchParams.get('query'), '"kernel evolution" AND "Ascend"');
    return '<h1>Showing 1 of 1 results</h1><li class="arxiv-result"><p class="title is-5 mathjax">Kernel evolution for Ascend</p>'
      + '<span class="abstract-full mathjax" id="2611.10001v1-abstract-full">We generate Ascend operators. <a class="is-size-7">Less</a></span></li>';
  });
  assert.deepEqual(results.map(item => [item.term, item.total, item.failed, item.failure, item.papers.map(paper => paper.id)]), [
    ['recovered', 1, false, undefined, ['2611.10001v1']], ['still limited', null, true, 'rate-limit', []],
  ]);
});

test('setup lets two verified rules under one direction be checked and saved separately', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const selection = setupSelection(snapshot, new URLSearchParams({ examples: '2610.14740v2' }));
    const candidate = (id: string, title: string, abstract: string) => ({ id, title, abstract, authors: [], categories: ['cs.SE'], submitted: null });
    const example = candidate('2610.14740v2', 'Cross-Layer Kernel Development',
      'The tool enables coding agents to develop kernels across abstraction levels.');
    const papers = [
      candidate('W101', 'Coding Agents for Fast GPU Kernel Optimization', 'We evaluate a code agent.'),
      candidate('W102', 'Automating GPU optimization', 'We present coding agents that generate and tune kernels.'),
      candidate('W103', 'Using multiple programming levels', 'We introduce coding agents that optimize CUDA kernels.'),
      candidate('W104', 'Coding agents for database kernels', 'We present an index optimizer.'),
      candidate('W105', 'Temperature monitoring', 'Coding agents write tests. We present a benchmark for accelerator kernels.'),
    ];
    const alternatives = [
      candidate('W106', 'GPU kernels across abstraction levels', 'We introduce a selection policy.'),
      candidate('W107', 'Distributed programming abstractions', 'We tune kernels across abstraction levels. We introduce a kernel transform across abstraction levels.'),
      candidate('W108', 'Search for tiled GPU code', 'The system synthesizes kernels using multiple abstraction levels.'),
      candidate('W109', 'Database kernels at many abstraction levels', 'We study storage indexing.'),
      candidate('W110', 'Operating-system kernels and abstraction levels', 'We evaluate device drivers.'),
    ];
    const recall: { terms: string[]; context?: string[] }[] = [];
    const reviewed = new Set<string>();
    const modelRequests: string[] = [];
    const analysis = await analyzeSetup(snapshot, selection, async (instructions, evidence) => {
      modelRequests.push(instructions);
      if (instructions.startsWith('Normalize')) return { categories: ['cs.SE'], referenceTopics: {
        [example.id]: [
          { term: 'develop kernels', role: 'problem', evidence: ['coding agents to develop kernels'] },
          { term: 'agent-driven GPU kernel development', role: 'problem', evidence: ['coding agents to develop kernels across abstraction levels'],
            rules: [
              { keyword: 'abstraction level', requiresAny: ['kernel'] },
              { keyword: 'kernel', requiresAny: ['abstraction level'] },
              { keyword: 'coding agent', requiresAny: ['kernel', 'accelerator memory'] },
            ] },
        ],
      } };
      if (instructions.startsWith('Verify archive')) {
        const batch = evidence as { papers: { id: string; title: string; abstract: string }[]; searches: { term: string; candidateIds: string[] }[] };
        return { decisionsByKeyword: Object.fromEntries(batch.searches.map(({ term, candidateIds }) => [term,
          Object.fromEntries(candidateIds.map(id => {
            reviewed.add(id);
            return [id, { related: !['W104', 'W109', 'W110'].includes(id), reason: 'GPU code generation evidence',
              evidence: id === 'W108' ? batch.papers.find(paper => paper.id === id)?.abstract : batch.papers.find(paper => paper.id === id)?.title }];
          }))])) };
      }
      return { repositories: [], works: [], authors: [] };
    }, async input => {
      const url = new URL(input);
      if (url.searchParams.has('id_list')) return '<feed><opensearch:totalResults>1</opensearch:totalResults><entry>'
        + '<id>https://arxiv.org/abs/' + example.id + '</id><published>2026-10-10T09:00:51Z</published><title>' + example.title
        + '</title><summary>' + example.abstract + '</summary><category term="cs.SE"/></entry></feed>';
      if (url.hostname === 'export.arxiv.org') return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      return '<html></html>';
    }, new Date('2026-12-07T05:00:00Z'), {
      savedRss: () => ({ batches: [], unavailable: 0 }),
      onlineIndex: async (terms, context) => {
        recall.push({ terms, context });
        return [...(terms.includes('coding agent') ? papers : alternatives), example];
      },
    });
    assert.deepEqual(recall, [
      { terms: ['abstraction level'], context: ['kernel'] },
      { terms: ['coding agent'], context: ['kernel'] },
    ]);
    assert(modelRequests.every(instructions => /^(Normalize|For each exact paper ID|Verify archive|Rank candidates)/.test(instructions)));
    assert(reviewed.has('W104') && reviewed.has('W109') && reviewed.has('W110'));
    assert(!reviewed.has('W105') && !reviewed.has(example.id));
    const [levels, keyword] = analysis.keywords;
    assert.equal(analysis.keywords.length, 2);
    assert.deepEqual(levels.rule, { terms: ['abstraction level'], requiresAny: ['kernel'] });
    assert.equal(levels.independent, 3);
    assert.equal(keyword.term, 'agent-driven GPU kernel development');
    assert.equal(keyword.independent, 3);
    assert.equal(keyword.reviewed, 4);
    assert.equal(keyword.compared, 2);
    assert.deepEqual(keyword.rule, { terms: ['coding agent'], requiresAny: ['kernel'] });
    assert.deepEqual(keyword.aliases, []);
    const html = collectionSetupForm(snapshot, selection, analysis);
    const group = html.match(/<fieldset class="setup-keyword-group"><legend>agent-driven GPU kernel development<\/legend>[\s\S]*?<\/fieldset>/)?.[0];
    assert(group);
    assert.match(group, /关键词 coding agent · 语境词 kernel/);
    assert.match(group, /关键词 abstraction level · 语境词 kernel/);
    assert.equal(Array.from(group.matchAll(/name="keyword"/g)).length, 2);
    assert.doesNotMatch(html, /name="direction"/);
    assert.notEqual(setupKeywordChoice(keyword), setupKeywordChoice(levels));
    saveSetupDraft(db, 'scoped-generation-test', selection, analysis);
    assert.throws(() => applySetup(db, new URLSearchParams({
      version: snapshot.version, setupDraft: 'scoped-generation-test', keyword: keyword.term,
    })), /缺少本次分析验证/);
    applySetup(db, new URLSearchParams([['version', snapshot.version], ['setupDraft', 'scoped-generation-test'],
      ['keyword', setupKeywordChoice(keyword)], ['keyword', setupKeywordChoice(levels)]]));
    const policy = loadPaperInterests(db);
    const newTopics = policy.topics.filter(topic => topic.id.startsWith('research-interests/'));
    assert.equal(newTopics.length, 2);
    const [saved] = newTopics;
    assert.deepEqual(saved.requiresAny, ['kernel']);
    assert.deepEqual(saved.terms, ['coding agent']);
    assert(matchPaperInterest(example, policy).topics.includes(saved.id));
    assert(!matchPaperInterest(papers[4], policy).topics.includes(saved.id));
  } finally { db.close(); }
});

test('a sparse first extraction is supplemented with independent grounded rules and contribution topics', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const example = { id: '2610.31034v1', title: 'CANNBot-CAKE: Collaborative Agentic Kernel Evolution for Ascend NPU',
      abstract: 'We present a system for iterative operator generation and optimization on Ascend NPUs. '
        + 'We thus present multi-DSL routing for AscendC operators and CANN runtimes. We also propose knowledge reuse through reviewed evaluation records.' };
    const cake = { id: '2608.12629v1', title: 'CAKE: Compiler-Agent Co-Design for Frontier Kernel Evolution',
      abstract: 'We present a compiler-agent co-design for kernel evolution on NVIDIA GPUs.' };
    const unrelated = { id: '2501.00001v1', title: 'Kernel Evolution in the Linux Operating System',
      abstract: 'We trace development in the Linux kernel.' };
    const weights = { id: 'W2982089334', title: 'Differentiable Kernel Evolution',
      abstract: 'We propose learning the receptive fields of convolution filters.' };
    const management = { id: 'W2001593609', title: 'An agent model for organizational knowledge reuse',
      abstract: 'We propose knowledge reuse through reviewed evaluation records for organizational learning.' };
    const selection = setupSelection(snapshot, new URLSearchParams({ examples: example.id }));
    const calls: { terms: string[]; context?: string[] }[] = [];
    const reviewed = new Set<string>();
    let supplemented = false;
    let checkedFabricatedEvidence = false;
    const atom = '<feed><opensearch:totalResults>1</opensearch:totalResults><entry><id>https://arxiv.org/abs/' + example.id
      + '</id><published>2026-10-22T10:12:45Z</published><title>' + example.title + '</title><summary>' + example.abstract
      + '</summary><category term="cs.AI"/></entry></feed>';
    const result = await analyzeSetup(snapshot, selection, async (instructions, evidence) => {
      if (instructions.startsWith('Normalize')) return { referenceTopics: { [example.id]: [
        { term: 'agent-driven kernel evolution for Ascend NPU', method: 'agentic kernel evolution', role: 'problem', evidence: ['Agentic Kernel Evolution'],
          rules: [{ keyword: 'kernel', requiresAny: ['NPU'] }, { keyword: 'NPU', requiresAny: ['kernel'] },
            { keyword: 'Ascend NPU kernel', requiresAny: [] }] },
        { term: 'automated kernel optimization', method: 'collaborative agentic kernel evolution', role: 'problem',
          evidence: ['Collaborative Agentic Kernel Evolution'], rules: [{ keyword: 'kernel evolution', requiresAny: ['NPU'] }] },
      ] } };
      if (instructions.startsWith('For each exact paper ID')) {
        const { existingTopics } = evidence as { existingTopics: Record<string, { term: string }[]> };
        assert.deepEqual(existingTopics[example.id].map(topic => topic.term), ['agent-driven kernel evolution for Ascend NPU', 'automated kernel optimization']);
        supplemented = true;
        return { referenceTopics: { [example.id]: [
          { term: 'agent-driven kernel evolution for Ascend NPU', role: 'problem', evidence: ['operator generation and optimization'],
            rules: [{ keyword: 'kernel-evolution', requiresAny: [] }, { keyword: 'operator generation', requiresAny: ['optimization'] }] },
          { term: 'adaptive DSL routing', role: 'problem', evidence: ['multi-DSL routing for AscendC operators'],
            rules: [{ keyword: 'multi-DSL routing', requiresAny: ['AscendC', 'operators'] },
              { keyword: 'CANN', requiresAny: ['multi-DSL routing'] }] },
          { term: 'reuse of optimization knowledge', role: 'problem', evidence: ['knowledge reuse through reviewed evaluation records'],
            rules: [{ keyword: 'knowledge reuse', requiresAny: ['evaluation records'] }] },
        ] } };
      }
      if (instructions.startsWith('Verify archive')) {
        assert.match(instructions, /convolution filter weights or receptive fields/);
        assert.match(instructions, /even if the inferred topic label or reference mentions a specific device/);
        const { searches } = evidence as { searches: { term: string; topic: string; rule?: { requiresAny: string[] }; candidateIds: string[] }[] };
        assert(searches.some(search => search.topic.includes('Ascend NPU') && search.rule?.requiresAny.length === 0));
        return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) => [term,
          Object.fromEntries(candidateIds.map(id => {
            reviewed.add(id);
            return [id, { related: true, reason: 'Accelerator relevance', evidence: cake.title }];
          }))])) };
      }
      const candidates = evidence as { repositories: { repository: string; excerpt: string }[]; works: { title: string }[] };
      assert(!candidates.repositories.some(item => item.repository === 'example/generic-agent'));
      assert(!candidates.works.some(item => item.title === management.title));
      checkedFabricatedEvidence ||= candidates.repositories.some(item => item.repository === 'example/gpu-agent');
      return { repositories: [
        ...candidates.repositories.filter(item => item.repository === 'isl-org/kernelfoundry')
          .map(item => ({ repository: item.repository, evidence: item.excerpt })),
        { repository: 'example/gpu-agent', evidence: 'Imaginary GPU kernel optimizer' },
      ], works: [{ url: 'https://openalex.org/W2001593609', evidence: management.title }], authors: [] };
    }, async input => {
      const url = new URL(input);
      if (url.searchParams.has('id_list')) return atom;
      if (url.pathname === '/html/' + example.id) return '<p>We release CAKE in our official repository.'
        + '<a href="https://gitcode.com/cann/cannbot-skills">CANNBot</a></p>'
        + '<section class="ltx_bibliography"><li class="ltx_bibitem"><span class="ltx_bibblock">Authors.</span>'
        + '<span class="ltx_bibblock">KernelFoundry: Hardware-aware evolutionary GPU kernel optimization.</span></li>'
        + '<p>Our code is available at <a href="https://gitcode.com/example/cited-only">cited code</a></p></section>';
      if (url.hostname === 'export.arxiv.org') return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
      if (url.searchParams.get('q')?.includes('"KernelFoundry" in:name')) return JSON.stringify({ items: [{
        full_name: 'isl-org/kernelfoundry', name: 'kernelfoundry', private: false, size: 50, stargazers_count: 45,
        pushed_at: '2026-10-25T00:00:00Z', description: 'Evolutionary GPU kernel optimization framework',
      }] });
      if (url.searchParams.get('q')?.includes('reuse optimization knowledge')) return JSON.stringify({ items: [
        { full_name: 'example/generic-agent', private: false, stargazers_count: 1000, pushed_at: '2026-10-25T00:00:00Z',
          description: 'Reuse of optimization knowledge for general agent workflows' },
        { full_name: 'example/gpu-agent', private: false, stargazers_count: 50, pushed_at: '2026-10-25T00:00:00Z',
          description: 'Reuse of optimization knowledge in a GPU kernel evaluator' },
      ] });
      if (url.hostname === 'raw.githubusercontent.com') return url.pathname.includes('kernelfoundry')
        ? '# KernelFoundry\nA GPU kernel optimization framework.' : '';
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return JSON.stringify({ results: [{ id: 'https://openalex.org/' + management.id,
        title: management.title }] });
      return '';
    }, new Date('2026-12-07T05:00:00Z'), {
      savedRss: () => ({ batches: [], unavailable: 0 }),
      onlineIndex: async (terms, context) => {
        calls.push({ terms, context });
        const found = terms.includes('kernel evolution') ? [cake, unrelated, weights] : terms.includes('knowledge reuse') ? [management] : [];
        return found.map(paper => ({ ...paper, authors: [], categories: [], submitted: null }));
      },
    });
    assert.deepEqual(calls, [
      { terms: ['kernel evolution'], context: [] }, { terms: ['agentic kernel evolution'], context: [] },
      { terms: ['operator generation'], context: ['optimization'] },
      { terms: ['kernel evolution'], context: ['Ascend'] },
      { terms: ['kernel evolution'], context: [] }, { terms: ['collaborative agentic kernel evolution'], context: [] },
      { terms: ['kernel evolution'], context: ['NPU'] },
      { terms: ['multi-DSL routing'], context: ['AscendC'] },
      { terms: ['CANN'], context: ['multi-DSL routing'] },
      { terms: ['multi-DSL routing'], context: ['operators'] },
      { terms: ['knowledge reuse'], context: ['evaluation records'] },
    ]);
    assert(supplemented);
    assert(checkedFabricatedEvidence);
    assert.deepEqual([...reviewed], [cake.id]);
    assert.deepEqual(result.relatedPapers.map(paper => paper.id), [cake.id]);
    assert.equal(result.keywords.length, 0);
    assert.deepEqual(result.checked[0].paper?.projectUrls, ['https://gitcode.com/cann/cannbot-skills']);
    assert.deepEqual(result.suggestedRepositories.map(({ repository, stars }) => [repository, stars]), [['isl-org/kernelfoundry', 45]]);
    const html = collectionSetupForm(snapshot, selection, result);
    assert(!result.relatedWorks.length);
    assert.doesNotMatch(html, /延伸阅读/);
    assert.doesNotMatch(html, /粗筛 0 篇 · 精筛 0 篇 · 通过 0 篇/);
    const withGaps = collectionSetupForm(snapshot, selection, { ...result, discoveryCoverage: [{
      ...result.discoveryCoverage[0], partial: true, incomplete: { github: true, openAlex: false, relevance: false, social: false },
    }] });
    assert.match(withGaps, /GitHub 项目检索未完成 · agent-driven kernel evolution for Ascend NPU/);
    const repository = 'https://gitcode.com/cann/cannbot-skills';
    assert.match(html, /name="newRepository" value="https:\/\/gitcode\.com\/cann\/cannbot-skills"[^>]*checked/);
    assert.match(html, /论文代码<\/a><\/small><small>来源论文 · <a href="https:\/\/arxiv\.org\/abs\/2610\.31034v1"/);
    assert.doesNotMatch(html, /cited-only/);
    saveSetupDraft(db, 'paper-repositories', selection, result);
    applySetup(db, new URLSearchParams({ version: snapshot.version, setupDraft: 'paper-repositories', newRepository: repository }));
    const tracked = trackedRepositories(db).find(item => item.repository === repository);
    assert.equal(tracked?.project, 'cannbot-skills');
    assert.match(tracked?.note ?? '', /https:\/\/arxiv\.org\/abs\/2610\.31034v1/);
    const sources = configuredSources(db);
    assert.deepEqual(sources.gitcodeRepositories, [{ repository, trackPullRequests: true }]);
    assert(!sources.releaseRepositories?.includes(repository));
    const captured = await scanDaily({ ...sources, repositories: [], releaseRepositories: [], accounts: [],
      paperCategories: [], feeds: [], paperTracking: undefined }, window, 1, async address => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.gitcode.com');
      if (url.pathname.endsWith('/releases')) return JSON.stringify([{ tag_name: 'v1', created_at: window.from, name: 'Compiler v1' }]);
      assert.equal(url.searchParams.get('state'), 'merged');
      return JSON.stringify([{ number: 5, title: 'Add graph lowering', merged_at: window.from },
        { number: 6, title: 'Outside collection window', merged_at: window.until }]);
    });
    assert.deepEqual(captured.records.map(item => [item.source, item.url]).sort(), [
      ['gitcode-pr', repository + '/merge_requests/5'], ['gitcode-release', repository + '/releases/tag/v1'],
    ]);
    assert(captured.coverage.every(item => item.status === 'complete'));
  } finally { db.close(); }
});

test('setup searches a shared local index and sends the same paper body once for overlapping topics', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const index = setupPaperIndex(db);
    index.save(Array.from({ length: 9 }, (_, offset) => ({
      id: '2501.0000' + offset + 'v1', title: 'Tensor sharding for distributed training ' + offset,
      abstract: 'We partition model weights across devices for distributed training.', submitted: '2025-01-06T00:00:00Z',
      authors: [], categories: ['cs.DC'],
    })));
    const requests: URL[] = [];
    const result = await analyzeSetup(snapshot, setupSelection(snapshot, new URLSearchParams({ interests: 'tensor sharding, distributed training' })),
      async (instructions, evidence) => {
        if (instructions.startsWith('Normalize')) return { categories: ['cs.DC'], interestKeywords: ['tensor sharding', 'distributed training'] };
        if (instructions.startsWith('Verify archive')) {
          const { papers, searches } = evidence as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
          assert.equal(papers.length, 8);
          assert.equal(searches.length, 2);
          assert.deepEqual(searches[0].candidateIds, searches[1].candidateIds);
          return { decisionsByKeyword: Object.fromEntries(searches.map(search => [search.term,
            Object.fromEntries(search.candidateIds.map(id => [id, { related: true, reason: 'Model tensors distributed across devices',
              evidence: papers.find(paper => paper.id === id)?.title }]))])) };
        }
        return { repositories: [], works: [], authors: [] };
      }, async input => {
        const url = new URL(input);
        requests.push(url);
        if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Sat, 05 Dec 2026 00:00:00 GMT</pubDate></channel></rss>';
        if (url.hostname === 'api.github.com') return '{"items":[]}';
        if (url.hostname === 'api.openalex.org') return '{"results":[]}';
        if (url.pathname.startsWith('/html/')) return '<html></html>';
        assert(url.searchParams.get('search_query')?.includes('submittedDate:'));
        return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
      }, new Date('2026-12-06T00:00:00Z'), { index, savedRss: () => ({ batches: [], unavailable: 0 }) });
    assert.equal(result.archiveRequests, 0);
    const dated = requests.filter(request => request.hostname === 'export.arxiv.org');
    assert.equal(dated.length, 2);
    assert(dated.every(request => ['tensor sharding', 'distributed training'].filter(term =>
      request.searchParams.get('search_query')?.includes(term)).length === 1));
    assert.deepEqual(result.archiveCoverage.map(({ recalled, shortlisted, verified }) => [recalled, shortlisted, verified]), [[9, 8, 8], [9, 8, 8]]);
  } finally { db.close(); }
});

test('setup requires three distinct papers across RSS, OpenAlex and arXiv before recommending a keyword', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const index = setupPaperIndex(db);
    const interestKeywords = ['tensor sharding', 'dataflow compilation'];
    const selection = setupSelection(snapshot, new URLSearchParams({ interests: interestKeywords.join(', ') }));
    const events: string[] = [];
    const rssPaper = { id: '2503.00001v1', title: 'Dataflow compilation for accelerators', abstract: 'We compile programs to dataflow graphs.' };
    let reviewedAbstract: string | undefined;
    const analysis = await analyzeSetup(snapshot, selection, async (instructions, evidence) => {
      if (instructions.startsWith('Normalize')) return { categories: ['cs.PL'], interestKeywords };
      if (instructions.startsWith('Verify archive') || instructions.startsWith('Verify recent')) {
        const { papers, searches } = evidence as { papers: { id: string; title: string; abstract: string }[];
          searches: { term: string; candidateIds: string[] }[] };
        events.push('review ' + papers.map(paper => paper.id).join(','));
        if (papers.some(paper => paper.id === 'W101')) reviewedAbstract = papers.find(paper => paper.id === 'W101')?.abstract;
        return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) => [
          term, Object.fromEntries(candidateIds.map(id => [id, { related: id !== 'W102',
            reason: id === 'W102' ? 'A passing mention' : 'Describes the technique', evidence: papers.find(paper => paper.id === id)?.title }])),
        ])) };
      }
      return { repositories: [], works: [], authors: [] };
    }, async input => {
      const url = new URL(input);
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      if (input === 'https://arxiv.org/html/2503.00001v1') return '<html></html>';
      events.push('arXiv');
      assert.equal(url.hostname, 'export.arxiv.org');
      const query = url.searchParams.get('search_query') ?? '';
      assert(query.includes('dataflow compilation') && !query.includes('tensor sharding') && !query.includes('submittedDate:'));
      const candidates = [{ ...rssPaper, id: '2503.00001v2' },
        { ...rssPaper, id: '2503.00002v1', title: 'Dataflow compilation for streaming programs' }];
      return '<feed><opensearch:totalResults>2</opensearch:totalResults>' + candidates.map(paper =>
        '<entry><id>https://arxiv.org/abs/' + paper.id + '</id><title>' + paper.title + '</title><summary>' + paper.abstract
        + '</summary><published>2025-03-01T12:00:00Z</published><category term="cs.PL"/></entry>').join('') + '</feed>';
    }, new Date('2026-12-06T00:00:00Z'), {
      index, savedRss: () => ({ batches: [{ date: '2026-11-18', rows: [rssPaper] }], unavailable: 0 }),
      onlineIndex: terms => searchSetupOpenAlex(terms, async input => {
        const query = new URL(input).searchParams;
        const term = query.get('search.title_and_abstract');
        events.push('OpenAlex ' + term);
        assert(term === '"tensor sharding"' || term === '"dataflow compilation"');
        assert(!query.get('filter')?.includes('type:preprint'));
        return JSON.stringify({ results: term === '"tensor sharding"' ? [
          { id: 'https://openalex.org/W101', title: 'Tensor sharding in training', doi: 'https://doi.org/10.5555/example',
            abstract_inverted_index: { 'tensors.': [2], Shards: [0], model: [1] } },
          { id: 'https://openalex.org/W104', title: 'Tensor sharding for parallel models', abstract_inverted_index: { Shards: [0] } },
          { id: 'https://openalex.org/W105', title: 'Fast tensor sharding', abstract_inverted_index: { Shards: [0] } },
          { id: 'https://openalex.org/W103', title: 'A different tensor sharding paper', abstract_inverted_index: null },
        ] : [
          { id: 'https://openalex.org/W102', title: 'Notes on dataflow compilation', abstract_inverted_index: { Overview: [0] } },
          { id: 'https://openalex.org/W106', title: 'Graph rewriting in dataflow compilation', abstract_inverted_index: { Compiles: [0] } },
          { id: 'https://openalex.org/W107', title: rssPaper.title.toUpperCase(), abstract_inverted_index: { Compiles: [0] } },
        ] });
      }),
    });
    assert.deepEqual(events, ['review 2503.00001v1', 'OpenAlex "tensor sharding"', 'OpenAlex "dataflow compilation"',
      'review W101,W104,W105,W102,W106', 'arXiv', 'review 2503.00002v1']);
    assert.equal(reviewedAbstract, 'Shards model tensors.');
    assert.deepEqual(analysis.keywords.map(({ term, independent, rss, archive }) => [term, independent, rss, archive]), [
      ['tensor sharding', 3, 0, 3], ['dataflow compilation', 3, 1, 2],
    ]);
    assert.equal(analysis.indexedCount, 6);
    assert(index.search(['tensor sharding']).some(paper => paper.id === 'W101'));
    assert.match(collectionSetupForm(snapshot, selection, analysis), /href="https:\/\/openalex\.org\/W101"[^>]*>Tensor sharding in training<\/a><small>不限日期检索 · OpenAlex/);
  } finally { db.close(); }
});

test('setup supplements the original interest rules and links verified interests to merged changes and their authors', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const terms = ['register allocation', 'instruction selection', 'unsupported phrase'];
    const original = ['寄存器分配', 'LLVM指令选择', terms[2]];
    const selection = setupSelection(snapshot, new URLSearchParams({ interests: original.join('，') }));
    const source = (id: number, title: string) => ({ id: 'W' + id, title, abstract: title, authors: [], categories: ['cs.PL'], submitted: null });
    const allocationPapers = Array.from({ length: 3 }, (_, i) => source(i + 1, 'Register allocation in compilers ' + i));
    const selectionPapers = Array.from({ length: 3 }, (_, i) => source(i + 4, 'GlobalISel patterns for LLVM instruction selection ' + i));
    const modelRequests: string[] = [];
    const openAlexQueries: string[][] = [];
    const arxivQueries: string[] = [];
    const analysis = await analyzeSetup(snapshot, selection, async (instructions, evidence) => {
      modelRequests.push(instructions);
      if (instructions.startsWith('Normalize each independent topic')) {
        assert.deepEqual((evidence as { inputs: string[] }).inputs, original.slice(0, 2));
        return { interestTopics: {
          [original[0]]: { term: terms[0], repositories: ['llvm/llvm-project'] },
          [original[1]]: { term: terms[1], aliases: ['GlobalISel'], repositories: ['llvm/llvm-project'] },
        } };
      }
      if (instructions.startsWith('Normalize')) return { categories: ['cs.PL'], interestKeywords: [terms[2]] };
      if (instructions.startsWith('Verify archive')) {
        const { papers, searches } = evidence as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
        return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) =>
          [term, Object.fromEntries(candidateIds.map(id => [id, { related: true, reason: 'Describes implementation',
            evidence: papers.find(paper => paper.id === id)?.title }]))])) };
      }
      const { repositories } = evidence as { repositories: { repository: string; excerpt: string }[] };
      return { repositories: repositories.map(repo => ({ repository: repo.repository, evidence: repo.excerpt })), works: [], authors: [] };
    }, async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        const query = url.searchParams.get('q') ?? '';
        if (query.includes('unsupported phrase')) return '{"items":[]}';
        assert(query.includes('is:merged') && query.includes('repo:llvm/llvm-project'));
        const register = query.includes('"register allocation"');
        if (!register) assert(query.includes('"instruction selection"'));
        return JSON.stringify({ items: [{ html_url: 'https://github.com/llvm/llvm-project/pull/' + (register ? 10 : 20),
          title: register ? 'Faster register allocation' : 'Improve instruction selection',
          pull_request: { merged_at: '2026-11-17T10:00:00Z' }, user: { login: register ? 'allocator' : 'selector' } }] });
      }
      if (url.hostname === 'github.com' && url.pathname === '/selector') {
        return '<span class="vcard-fullname">Selector</span><span class="vcard-username">selector</span>'
          + '<ul class="vcard-details"><li><a href="https://x.com/selector">X</a></li></ul>';
      }
      if (url.pathname === '/users/selector') throw new Error('GitHub API rate limit');
      if (url.pathname === '/users/allocator') {
        const login = url.pathname.split('/').at(-1);
        return JSON.stringify({ login, name: login, type: 'User', twitter_username: login });
      }
      if (url.pathname === '/repos/llvm/llvm-project') {
        return '{"full_name":"llvm/llvm-project","private":false,"stargazers_count":40000}';
      }
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      if (url.hostname === 'export.arxiv.org') arxivQueries.push(url.searchParams.get('search_query') ?? '');
      return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    }, new Date('2026-12-06T00:00:00Z'), { savedRss: () => ({ batches: [], unavailable: 0 }),
      onlineIndex: async queries => {
        openAlexQueries.push(queries);
        if (queries.includes(terms[1])) return selectionPapers;
        if (queries.includes(terms[0])) return allocationPapers;
        return [source(7, 'An unsupported phrase experiment'), source(8, 'Another unsupported phrase experiment')];
      } });
    assert.deepEqual(openAlexQueries, [[terms[0]], [terms[1], 'GlobalISel'], [terms[2]]]);
    assert.deepEqual(arxivQueries, ['((ti:"unsupported phrase" OR abs:"unsupported phrase"))']);
    assert(modelRequests.every(instructions => /^(Normalize|Verify archive|Rank candidates)/.test(instructions)));
    assert.deepEqual(analysis.keywords.map(({ term }) => term), ['register allocation', 'instruction selection']);
    assert.deepEqual(analysis.suggestedRepositories.map(({ repository, clueIds }) => [repository, clueIds]),
      [['llvm/llvm-project', ['interest', 'interest:1']]]);
    assert.deepEqual(analysis.socialAccounts.map(({ handle, keywords, evidence }) => [handle, keywords, evidence[0].url]), [
      ['allocator', ['register allocation'], 'https://github.com/llvm/llvm-project/pull/10'],
      ['selector', ['instruction selection'], 'https://github.com/llvm/llvm-project/pull/20'],
    ]);
    const review = collectionSetupForm(snapshot, selection, analysis);
    const [registerChoice, instructionChoice] = analysis.keywords.map(setupKeywordChoice);
    assert(review.includes('data-setup-keywords="[&quot;' + registerChoice + '&quot;,&quot;' + instructionChoice
      + '&quot;]" data-setup-choice="repository:llvm/llvm-project" checked'));
    assert(review.includes('data-setup-keywords="[&quot;' + instructionChoice + '&quot;]" data-setup-choice="account:selector" checked'));
  } finally { db.close(); }
});

test('setup searches subsequent interest batches and retains documented projects alongside PR-derived projects', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const interests = ['megakernel', 'instruction selection', 'register allocation', 'tensor sharding', 'paged attention', 'FlashAttention'];
    const selection = setupSelection(snapshot, new URLSearchParams({ interests: interests.join('\n') }));
    const batches: string[][] = [];
    const searched: string[] = [];
    const rankedProjects: string[] = [];
    const model = async (instructions: string, evidence: object) => {
      if (instructions.startsWith('Normalize')) {
        const { interestInputs } = evidence as { interestInputs: string[] };
        batches.push(interestInputs);
        return { categories: ['cs.PL'], interestKeywords: interestInputs };
      }
      if (instructions.startsWith('Verify archive')) {
        const { papers, searches } = evidence as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
        return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) =>
          [term, Object.fromEntries(candidateIds.map(id => [id, { related: true, reason: 'Describes implementation',
            evidence: papers.find(paper => paper.id === id)?.title }]))])) };
      }
      const { repositories } = evidence as { repositories: { repository: string; excerpt: string }[] };
      rankedProjects.push(...repositories.map(repo => repo.repository));
      return { repositories: repositories.map(repo => ({ repository: repo.repository, evidence: repo.excerpt })), works: [], authors: [] };
    };
    const read = async (input: string) => {
      const url = new URL(input);
      const query = url.searchParams.get('q') ?? '';
      if (url.pathname === '/search/repositories') {
        searched.push(query);
        const active = { private: false, pushed_at: '2026-11-20T00:00:00Z' };
        return JSON.stringify({ items: query.startsWith('"megakernel"')
          ? [
            { ...active, full_name: 'example/personal-demo', description: 'Megakernel implementation', stargazers_count: 0, forks_count: 0 },
            { ...active, full_name: 'example/inactive', description: 'Megakernel implementation', stargazers_count: 5000, pushed_at: '2025-10-01T00:00:00Z' },
            { ...active, full_name: 'example/focused-kernel', name: 'Focused kernel', description: 'Compiler and runtime for megakernel', stargazers_count: 2750 },
          ]
          : query.startsWith('"FlashAttention"')
            ? [{ ...active, full_name: 'example/flash-attention', name: 'flash-attention', description: 'Fast exact attention',
              stargazers_count: 4, forks_count: 8 }]
            : [] });
      }
      if (url.pathname === '/search/issues') return JSON.stringify({ items: query.startsWith('"megakernel"') ? [
        { html_url: 'https://github.com/example/general-stack/pull/12', title: 'Add experimental megakernel',
          pull_request: { merged_at: '2026-11-18T00:00:00Z' }, user: { login: 'contributor' } },
        { html_url: 'https://github.com/example/small-pr/pull/1', title: 'Add experimental megakernel',
          pull_request: { merged_at: '2026-11-18T00:00:00Z' }, user: { login: 'other-contributor' } },
      ] : [] });
      if (url.hostname === 'raw.githubusercontent.com') return url.pathname.includes('flash-attention')
        ? '# FlashAttention\nThis repository provides the official implementation of FlashAttention.' : '# Compiler and runtime for megakernel\n## Installation';
      if (url.pathname === '/repos/example/general-stack') throw new Error('GitHub API quota');
      if (url.pathname === '/repos/example/small-pr') {
        return '{"full_name":"example/small-pr","private":false,"stargazers_count":1,"forks_count":0}';
      }
      if (input === 'https://github.com/example/general-stack') {
        return '<script>{"stargazerCount":420,"watcherCount":10,"forksCount":12,"stargazersPath":"/example/general-stack/stargazers"}</script>';
      }
      if (url.hostname === 'api.github.com') return '{}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    };
    const result = await analyzeSetup(snapshot, selection, model, read, new Date('2026-12-06T00:00:00Z'), {
      savedRss: () => ({ batches: [], unavailable: 0 }),
      onlineIndex: async terms => terms.flatMap(term => Array.from({ length: 3 }, (_, i) => ({
        id: 'W' + (interests.indexOf(term) * 3 + i + 1), title: 'Techniques for ' + term + ' ' + i, abstract: 'Detailed evaluation of ' + term,
        authors: [], categories: ['cs.PL'], submitted: null,
      }))),
    });
    assert.deepEqual(batches, [interests.slice(0, 5), ['FlashAttention']]);
    assert(searched.some(query => query.startsWith('"FlashAttention"')));
    assert(result.discoveryCoverage.some(clue => clue.id === 'interest:5' && clue.queried.includes('FlashAttention')));
    assert(result.keywords.some(item => item.term === 'FlashAttention' && item.validated));
    assert.deepEqual([...new Set(rankedProjects)].sort(), ['example/flash-attention', 'example/focused-kernel', 'example/general-stack']);
    assert.deepEqual(result.suggestedRepositories.map(({ repository, stars }) => [repository, stars]),
      [['example/focused-kernel', 2750], ['example/general-stack', 420], ['example/flash-attention', 4]]);
    saveSetupDraft(db, 'old-draft', selection, { ...result, suggestedRepositories: [...result.suggestedRepositories,
      { ...result.suggestedRepositories[0], repository: 'example/personal-demo', stars: 0, forks: undefined }] });
    const draft = readSetupDraft(db);
    assert.equal(draft?.id, 'old-draft');
    assert.deepEqual(draft?.analysis.suggestedRepositories, JSON.parse(JSON.stringify(result.suggestedRepositories)));
    const review = collectionSetupForm(snapshot, selection, draft?.analysis);
    assert.match(review, /data-setup-choice="repository:example\/focused-kernel" checked/);
    assert.doesNotMatch(review, /repository:example\/personal-demo/);
  } finally { db.close(); }
});

test('overlapping topics keep separate paper evidence and independent project and account slots', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const terms = ['kernel fusion', 'register allocation', 'instruction selection', 'tensor sharding', 'loop tiling'];
    const joint = { id: '2511.00000v1', title: 'Kernel fusion and register allocation', abstract: 'We implement kernel fusion.' };
    const rows = [joint, ...terms.flatMap((term, topic) => Array.from({ length: topic === 0 ? 36 : 10 }, (_, index) => ({
      id: '2511.' + String(1000 * (topic + 1) + index).padStart(5, '0') + 'v1',
      title: 'Implementation of ' + term + ' number ' + index, abstract: 'We evaluate ' + term + ' on benchmark workloads.',
    })))];
    const reviewed = new Map<string, string[]>();
    const searchedChanges: string[] = [];
    const model = async (instructions: string, evidence: object) => {
      if (instructions.startsWith('Normalize')) return { categories: ['cs.PL'], interestKeywords: terms };
      if (instructions.startsWith('Verify recent')) {
        const data = evidence as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
        return { decisionsByKeyword: Object.fromEntries(data.searches.map(({ term, candidateIds }) => {
          reviewed.set(term, candidateIds);
          return [term, Object.fromEntries(candidateIds.map(id => [id,
            { related: id !== joint.id || term === terms[0], reason: 'Scope checked',
              evidence: data.papers.find(paper => paper.id === id)?.title }]))];
        })) };
      }
      const { focus, repositories } = evidence as { focus: { terms: string[] }; repositories: { repository: string; excerpt: string }[] };
      assert.equal(focus.terms.length, 1);
      return { repositories: repositories.map(repo => ({ repository: repo.repository, evidence: repo.excerpt })), works: [], authors: [] };
    };
    const result = await analyzeSetup(snapshot, setupSelection(snapshot, new URLSearchParams({ interests: terms.join('\n') })), model,
      async input => {
        const url = new URL(input);
        const query = url.searchParams.get('q') ?? '';
        if (url.pathname === '/search/issues') {
          const term = terms.find(term => query.startsWith('"' + term + '"'));
          assert(term);
          searchedChanges.push(term);
          return '{"items":[]}';
        }
        if (url.pathname === '/search/repositories') {
          const term = terms.find(term => query.startsWith('"' + term + '"'));
          assert(term);
          const slug = term.replaceAll(' ', '-');
          return JSON.stringify({ items: ['one', 'two'].map(suffix => ({
            full_name: slug + '/example-' + suffix, name: suffix, description: 'Implementation of ' + term, private: false,
            stargazers_count: 80, pushed_at: '2026-11-20T00:00:00Z',
          })) });
        }
        if (url.pathname.startsWith('/users/')) {
          const login = url.pathname.split('/').at(-1)!;
          return JSON.stringify({ login, name: login, type: 'User', twitter_username: 'x_' + terms.findIndex(term => term.replaceAll(' ', '-') === login) });
        }
        if (url.pathname.endsWith('/contributors')) return '[]';
        if (url.hostname === 'api.openalex.org') return '{"results":[]}';
        throw new Error('Unexpected request: ' + input);
      }, new Date('2026-12-06T00:00:00Z'), { savedRss: () => ({ unavailable: 0, batches: [{ date: '2026-11-26', rows }] }) });
    assert.deepEqual([...reviewed].map(([term, ids]) => [term, ids.length]), terms.map(term => [term, 8]));
    assert(reviewed.get(terms[1])?.includes(joint.id));
    assert.deepEqual(result.keywords.map(item => item.rss), [8, 7, 8, 8, 8]);
    assert.deepEqual(searchedChanges.sort(), [...terms].sort());
    assert.equal(result.suggestedRepositories.length, 10);
    assert.deepEqual(result.discoveryCoverage.map(clue => [clue.projects, clue.accounts]), terms.map(() => [2, 1]));
  } finally { db.close(); }
});

test('setup looks up an author’s public GitHub profile when direct X lookup has no match', async () => {
  const account = await findSetupSocial({ name: 'Example Researcher', affiliations: ['Sample University'] }, async url =>
    url === 'https://github.com/example' ? '<span class="p-name vcard-fullname">Example Researcher</span>'
      + '<ul class="vcard-details"><li>Sample University</li><li><a href="https://twitter.com/realresearcher">X</a></li></ul>' : '',
    async () => ({ items: [], scope: 'fixture' }), []);
  assert.deepEqual(account, { handle: 'realresearcher', source: 'https://github.com/example', verified: true });
});

test('collection setup verifies titles in batches and extends existing sources atomically', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const initial = setupSnapshot(db);
    const now = new Date('2026-11-30T17:00:00Z');
    const entry = '<entry><id>http://arxiv.org/abs/2611.10203v2</id><title>MLIR Compiler Lowering</title>'
      + '<published>2026-11-17T10:00:00Z</published><summary>We introduce compiler lowering using MLIR and discuss verification.</summary>'
      + '<arxiv:comment>Code: https://github.com/example/paper-only.</arxiv:comment>'
      + '<author><name>Research Example</name></author><author><name>No Account Researcher</name></author>'
      + '<category term="cs.PL"/><category term="cs.LO"/></entry>';
    const unrelated = '<entry><id>http://arxiv.org/abs/2611.10204v1</id><title>Image Denoising</title>'
      + '<published>2026-11-18T10:00:00Z</published><summary>We present a method for image denoising. Existing work covers GPU kernel optimization.</summary>'
      + '<arxiv:comment>Code: https://github.com/example/denoise.</arxiv:comment>'
      + '<author><name>Niansong Zhang</name></author><category term="cs.CV"/></entry>';
    const matching = '<entry><id>http://arxiv.org/abs/2611.10205v1</id><title>Megakernel Compiler Lowering for LLMs</title>'
      + '<published>2026-11-19T10:00:00Z</published><summary>We introduce megakernel compiler lowering for model serving.</summary>'
      + '<author><name>Example Maintainer</name></author><category term="cs.PL"/></entry>';
    const requests: URL[] = [];
    const examples = ['2611.10203v2', 'MLIR Compiler Lowering', ...Array.from({ length: 11 }, (_, index) => 'Another Example ' + index)];
    const existing = configuredSources(db);
    const form = new URLSearchParams({ version: initial.version, interests: '巨核', examples: examples.join('\n'),
      arxivCategory: 'cs.LO', newRepository: 'example/compiler-kit', newAuthor: 'Research Example | @researchexample',
      newOrganization: 'Example Systems | @example_systems' });
    const dryRun = await analyzeSetup(initial, setupSelection(initial, form), async (instructions, evidence) => {
      if (instructions.startsWith('Normalize')) {
        assert(Object.hasOwn((evidence as { catalog: object }).catalog, 'physics.optics'));
        assert(Object.hasOwn((evidence as { catalog: object }).catalog, 'quant-ph'));
        assert.deepEqual((evidence as { papers: { keywords: string[] }[] }).papers[0].keywords, ['compiler lowering']);
        return { categories: ['cs.PL', 'cs.LO', 'cs.CV', 'not-a-category'],
          interestKeywords: ['megakernel'],
          referenceTopics: { '2611.10203v2': [
            { term: 'compiler lowering', role: 'problem', rule: { keyword: 'compiler lowering', requiresAny: [] },
              aliases: ['MLIR compiler'], implementations: ['MLIR compiler'], evidence: ['MLIR Compiler Lowering'] },
            { term: 'GPU kernel optimization', role: 'problem', rule: { keyword: 'GPU kernel optimization', requiresAny: [] },
              evidence: ['MLIR Compiler Lowering'] },
          ] }, contextKeywords: { '2611.10203v2': ['verification', 'lowering'] } };
      }
      if (instructions.startsWith('Verify recent')) {
        const { papers, searches } = evidence as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
        assert.deepEqual(papers.map(paper => paper.id), ['2611.10205v1']);
        return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) =>
          [term, Object.fromEntries(candidateIds.map(id => [id,
            { related: true, reason: 'Direct implementation', evidence: papers.find(paper => paper.id === id)?.title }]))])) };
      }
      const candidates = evidence as { keywords: string[]; focus: { id: string }; repositories: { repository: string; clueIds: string[] }[] };
      if (candidates.focus.id === 'interest') {
        assert.deepEqual(candidates.keywords, ['megakernel']);
        assert.deepEqual(candidates.repositories.map(({ repository, clueIds }) => [repository, clueIds]), [['example/megakernel', ['interest']]]);
        return { works: [{ url: 'https://openalex.org/W123', evidence: 'Megakernel research' }],
          repositories: [{ repository: 'example/megakernel', evidence: 'Megakernel implementation' }, 'example/denoise'],
          authors: [{ name: 'Example Maintainer' }] };
      }
      assert.deepEqual(candidates.keywords, ['compiler lowering', 'MLIR compiler']);
      assert.deepEqual(candidates.repositories.map(({ repository, clueIds }) => [repository, clueIds]), [
        ['example/compiler-kit', ['2611.10203v2']], ['example/mlir-notes', ['2611.10203v2']],
      ]);
      return { works: [], repositories: [{ repository: 'example/compiler-kit', evidence: 'MLIR compiler lowering backend' },
        'example/denoise', 'example/paper-only'], authors: ['Research Example'] };
    }, async input => {
      const url = new URL(input);
      requests.push(url);
      if (url.hostname === 'api.github.com') {
        if (url.pathname === '/search/repositories') {
          const query = url.searchParams.get('q') ?? '';
          if (query.startsWith('"megakernel"') && requests.filter(request => request.href === url.href).length === 1) {
            throw new SourceHttpError(403, url.href, '0', undefined, true);
          }
          const maintained = { private: false, stargazers_count: 100, pushed_at: '2026-11-20T00:00:00Z' };
          return JSON.stringify({ items: query.startsWith('"megakernel"')
            ? [{ ...maintained, full_name: 'example/megakernel', description: 'Megakernel implementation' }]
            : query.startsWith('"MLIR compiler"') ? [
              { ...maintained, full_name: 'example/compiler-kit', description: 'MLIR compiler lowering backend' },
              { ...maintained, full_name: 'example/mlir-notes', description: 'MLIR compiler verification tutorial', stargazers_count: 10000 },
            ] : [] });
        }
        if (url.pathname.endsWith('/contributors')) return '[{"login":"maintainer","type":"User"},{"login":"ghost","type":"User"}]';
        if (url.pathname === '/users/example') return '{"login":"example","type":"Organization","name":"Example Systems"}';
        if (url.pathname === '/orgs/example') return '{"login":"example","twitter_username":"example_systems"}';
        if (url.pathname === '/users/maintainer') return '{"login":"maintainer","type":"User","name":"Example Maintainer"}';
        if (url.pathname === '/users/maintainer/social_accounts') return '[{"url":"https://x.com/example_ml"}]';
        if (url.pathname === '/users/ghost') return '{"login":"ghost","type":"User","name":"No Public Account"}';
        return '{"full_name":"example/compiler-kit","private":false}';
      }
      if (url.hostname === 'raw.githubusercontent.com') return '';
      if (url.hostname === 'api.openalex.org') return JSON.stringify({ results: [{ id: 'https://openalex.org/W123', title: 'Megakernel research',
        cited_by_count: 84, authorships: [{ author: { display_name: 'Example Maintainer', orcid: 'https://orcid.org/0000-0002-1825-0097' } }] }] });
      if (url.hostname === 'pub.orcid.org') return '{"researcher-urls":{"researcher-url":[{"url":{"value":"https://x.com/example_ml"}}]}}';
      if (url.hostname === 'nitter.tiekoetter.is' && url.pathname === '/researchexample') {
        return '<title>Research Example (@researchexample) | Nitter</title><a class="profile-card-fullname">Research Example</a>';
      }
      if (url.pathname.startsWith('/html/')) return '<p class="ltx_keywords">Keywords: compiler lowering</p>';
      if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Mon, 30 Nov 2026 00:00:00 GMT</pubDate></channel></rss>';
      const history = url.searchParams.get('search_query')?.includes('submittedDate:');
      return history ? '<feed><opensearch:totalResults>3</opensearch:totalResults>' + entry + unrelated + matching + '</feed>'
        : '<feed><opensearch:totalResults>1</opensearch:totalResults>' + entry + '</feed>';
    }, now, { web: async () => ({ items: [], scope: 'fixture' }), savedRss: () => ({ unavailable: 0,
      batches: [{ date: '2026-11-19', rows: [{ id: '2611.10205v1', title: 'Megakernel Compiler Lowering for LLMs', abstract: '' }] }] }) });
    assert.equal(dryRun.month.from, '2026-11-01');
    assert.equal(dryRun.month.through, '2026-11-30');
    assert.equal(dryRun.checked[0].paper?.id, '2611.10203v2');
    assert.equal(dryRun.checked[1].paper?.id, '2611.10203v2');
    assert.equal(dryRun.checked.length, 13);
    assert.equal(requests.filter(url => url.searchParams.get('search_query')?.startsWith('ti:')).length, 2);
    assert.equal(requests.filter(url => url.pathname === '/search/repositories' && url.searchParams.get('q')?.startsWith('"megakernel"')).length, 2);
    assert(requests.some(url => url.searchParams.get('q')?.startsWith('"MLIR compiler" in:name,description archived:false')));
    assert.deepEqual(dryRun.sampleCategories, ['cs.PL', 'cs.LO', 'cs.CV']);
    assert.deepEqual(dryRun.suggestedCategories, ['cs.PL', 'cs.LO']);
    assert.deepEqual(dryRun.suggestedRepositories.map(item => [item.repository, item.clueIds]), [
      ['example/megakernel', ['interest']], ['example/compiler-kit', ['2611.10203v2']],
    ]);
    assert.equal(dryRun.suggestedRepositories[1].source, 'https://github.com/example/compiler-kit');
    assert(!requests.some(url => url.pathname.includes('paper-only')));
    assert.deepEqual(dryRun.discoveryCoverage.map(({ id, projects, accounts }) => [id, projects, accounts]), [
      ['interest', 1, 2], ['2611.10203v2', 1, 3],
    ]);
    assert(!requests.some(url => url.pathname.endsWith('/denoise')));
    assert.deepEqual(dryRun.socialAccounts.map(item => [item.name, item.handle, item.verified]), [
      ['Example Systems', 'example_systems', true], ['Example Maintainer', 'example_ml', true], ['Research Example', 'researchexample', false],
    ]);
    assert.deepEqual(dryRun.socialAccounts[1].evidence.map(item => item.role), ['主要贡献者', '主要贡献者', '论文作者']);
    const review = collectionSetupForm(initial, setupSelection(initial, form), dryRun);
    assert.match(review, /type="checkbox" name="newAuthor" value="Research Example \| @researchexample" data-setup-choice="pending:researchexample"><span>Research Example<small>@researchexample · 归属待核对/);
    assert.match(review, /type="checkbox" name="newAuthor" value="Example Maintainer \| @example_ml" data-setup-choice="account:example_ml" checked><span>/);
    assert.match(review, /type="checkbox" name="newOrganization" value="Example Systems \| @example_systems" data-setup-choice="account:example_systems" checked><span>/);
    assert.match(review, /关联词 · megakernel.*项目文档.*Megakernel implementation/);
    assert.match(review, /关联词 · compiler lowering.*项目文档.*按论文关键词推荐 · <a href="https:\/\/arxiv\.org\/abs\/2611\.10203v2"[^>]*>MLIR Compiler Lowering/);
    assert.match(review, /关联词 · compiler lowering.*论文作者.*MLIR Compiler Lowering/);
    assert.match(review, /主要贡献者 · <a href="https:\/\/github\.com\/example\/megakernel"/);
    assert.match(review, /论文作者 · <a href="https:\/\/openalex\.org\/W123"[^>]+>Megakernel research/);
    assert.doesNotMatch(review, /name="arxivCategory" value="cs\.CV"/);
    assert.doesNotMatch(review, /type="text"|setup-categories|No Public Account|No Account Researcher/);
    assert.deepEqual(dryRun.keywords, []);
    assert.doesNotMatch(review, /name="keyword" value="(?:megakernel|compiler lowering)"/);
    assert(requests.some(url => url.searchParams.get('search_query')?.includes('submittedDate:[202610311600 TO 202611301559]')));
    assert.equal(setupSnapshot(db).version, initial.version);

    const invalid = new URLSearchParams(form);
    invalid.set('newAuthor', 'Missing X profile');
    assert.throws(() => applySetup(db, invalid), /名称和 X 用户名/);
    assert.equal(setupSnapshot(db).version, initial.version);
    const unverified = new URLSearchParams(form);
    unverified.set('keyword', 'compiler lowering');
    assert.throws(() => applySetup(db, unverified), /请先分析并验证/);
    assert.throws(() => applySetup(db, form), /当前建议/);
    assert.equal(setupSnapshot(db).version, initial.version);
    saveSetupDraft(db, 'social-test', setupSelection(initial, form), dryRun);
    form.set('setupDraft', 'social-test');
    const forged = new URLSearchParams(form);
    forged.set('newAuthor', 'Research Example | @someoneelse');
    assert.throws(() => applySetup(db, forged), /账号/);
    assert.equal(applySetup(db, form).pendingAccounts, 1);
    const sources = configuredSources(db);
    assert.deepEqual(sources.paperCategories, [...new Set([...existing.paperCategories!, 'cs.LO'])]);
    assert(sources.releaseRepositories?.includes('example/compiler-kit'));
    assert(!sources.repositories.includes('example/compiler-kit'));
    assert.deepEqual(sources.repositories, existing.repositories);
    assert(existing.accounts.every(account => sources.accounts.includes(account)));
    assert(!sources.accounts.includes('researchexample'));
    const pending = listWatchProposals(db).filter(item => item.name === 'Research Example');
    assert.equal(pending.length, 1);
    assert.throws(() => decideWatchProposal(db, pending[0].id, 'approve'), /确认/);
    decideWatchProposal(db, pending[0].id, 'confirm-x');
    assert(configuredSources(db).accounts.includes('researchexample'));
    assert.throws(() => decideWatchProposal(db, pending[0].id, 'confirm-x'), /已处理/);
    assert.equal(configuredSources(db).accounts.filter(x => x === 'researchexample').length, 1);
    assert(sources.accounts.includes('example_systems'));
    assert.equal(setupSnapshot(db).authors.find(target => target.name === 'Example Systems')?.kind, 'organization');
    assert(sources.paperTracking?.interests.topics.some(topic => topic.enabled && topic.terms.includes('compiler lowering')));
    assert.throws(() => applySetup(db, form), /采集设置已变化/);
    const next = new URLSearchParams({ version: setupSnapshot(db).version, interests: '推理运行时' });
    applySetup(db, next);
    const expanded = configuredSources(db);
    assert.deepEqual(expanded.paperCategories, sources.paperCategories);
    assert.deepEqual(expanded.repositories, sources.repositories);
    assert.deepEqual(expanded.paperTracking?.interests.topics, sources.paperTracking?.interests.topics);
    db.exec("UPDATE tracked_repository SET enabled=0 WHERE repository='example/compiler-kit'");
    db.exec("UPDATE watch_target SET tracking_enabled=0 WHERE name='Example Systems'");
    const paused = setupSnapshot(db);
    const reviewAgain = collectionSetupForm(paused, setupSelection(paused), dryRun);
    assert.match(reviewAgain, /data-setup-choice="paused:account:example_systems"><span>Example Systems<small>@example_systems · 已停用/);
    assert.match(reviewAgain, /data-setup-choice="paused:repository:example\/compiler-kit"><span>/);
    saveSetupDraft(db, 'paused', setupSelection(paused), dryRun);
    applySetup(db, new URLSearchParams({ version: paused.version, setupDraft: 'paused' }));
    assert(!configuredSources(db).accounts.includes('example_systems'));
    assert(!configuredSources(db).releaseRepositories?.includes('example/compiler-kit'));
  } finally { db.close(); }
});

test('setup ranks archive candidates and retries incomplete decisions using shared paper metadata', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const snapshot = setupSnapshot(db);
    const selection = setupSelection(snapshot, new URLSearchParams({ examples: '2503.00001' }));
    const entry = (id: string, title: string, summary: string) => '<entry><id>https://arxiv.org/abs/' + id + '</id>'
      + '<title>' + title + '</title><summary>' + summary + '</summary><published>2025-03-01T12:00:00Z</published>'
      + '<category term="cs.DC"/></entry>';
    const reference = entry('2503.00001v1', 'Per-tensor sharding search',
      'We introduce tensor sharding for distributed training with symbolic dynamic programming.');
    const topic = 'sharding for distributed training';
    const citedTitle = 'Automatic sharding for model training';
    const relevant = entry('2503.00002v1', citedTitle, 'We introduce automatic sharding of tensors.');
    const unrelated = entry('2503.00003v1', 'Automatic sharding for databases',
      'We evaluate tensor sharding as a baseline. We introduce automatic sharding of database partitions.');
    const layout = entry('2503.00004v1', 'A multilingual training pipeline',
      'We introduce a multilingual training pipeline that uses automatic sharding of attention tensors to fit long contexts in accelerator memory.');
    const stray = entry('2503.00005v1', 'Sharding in a database engine',
      'We introduce database sharding for transaction throughput. We provide tensor statistics for diagnostics.');
    const tail = entry('2503.00013v1', 'Automatic cross-device sharding for model training',
      'We introduce automatic sharding to partition training tensors and minimize memory pressure.');
    const fillers = Array.from({ length: 7 }, (_, index) => entry('2503.000' + String(index + 6).padStart(2, '0') + 'v1',
      'Unrelated system ' + index, 'We introduce a scheduling policy for web requests.'));
    const feed = (entries: string[], total = entries.length) =>
      '<feed><opensearch:totalResults>' + total + '</opensearch:totalResults>' + entries.join('') + '</feed>';
    const recentQueries: string[] = [];
    const archiveQueries: string[] = [];
    let archiveReviews = 0;
    const analysis = await analyzeSetup(snapshot, selection, async (instructions, evidence) => {
      if (instructions.startsWith('Normalize')) return {
        categories: ['cs.DC'], interestKeywords: [], referenceTopics: { '2503.00001v1': [
          { term: topic, role: 'problem', rule: { keyword: 'sharding', requiresAny: ['tensor'] },
            aliases: ['automatic sharding', 'parallel partitioning'], evidence: ['Per-tensor sharding search', 'distributed training'] },
          { term: 'symbolic dynamic programming', role: 'method', rule: { keyword: 'symbolic dynamic programming', requiresAny: [] },
            evidence: ['symbolic dynamic programming'] },
        ] }, contextKeywords: {},
      };
      if (instructions.startsWith('Verify direct')) return { paperIds: [], keywords: [], authors: [] };
      if (instructions.startsWith('Verify archive')) {
        archiveReviews++;
        const { searches, papers } = evidence as { papers: { id: string; title: string }[];
          searches: { term: string; references: { title: string; id?: string }[]; candidateIds: string[] }[] };
        assert.deepEqual(searches.map(({ term, candidateIds }) => [term, [...candidateIds].sort()]), [
          [topic, ['2503.00002v1', '2503.00003v1', '2503.00004v1', '2503.00013v1']],
        ]);
        assert.deepEqual(papers.map(paper => paper.id), searches[0].candidateIds);
        assert.equal(searches[0].references[0].id, undefined);
        const accepted = new Set(['2503.00002v1', '2503.00004v1', '2503.00013v1']);
        const decisions = archiveReviews === 1 ? { '2503.00001v1': { related: true, reason: 'Input reference' } }
          : Object.fromEntries(searches[0].candidateIds.map(id => [id, {
            related: accepted.has(id),
            reason: accepted.has(id) ? 'Partitions model tensors' : 'Different operation',
            evidence: papers.find(paper => paper.id === id)?.title,
          }]));
        return { decisionsByKeyword: { [topic]: decisions } };
      }
      return { repositories: [], works: [], authors: [] };
    }, async input => {
      const url = new URL(input);
      if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Mon, 30 Nov 2026 00:00:00 GMT</pubDate></channel></rss>';
      if (url.hostname === 'api.github.com') return '{"items":[]}';
      if (url.hostname === 'api.openalex.org') return '{"results":[]}';
      if (url.pathname === '/html/2503.00001v1') return '<li class="ltx_bibitem"><span class="ltx_bibblock">Example Author.</span>'
        + '<span class="ltx_bibblock">' + citedTitle + '.</span><span class="ltx_bibblock">2025.</span></li>';
      if (url.pathname.startsWith('/html/')) return '<html></html>';
      assert.equal(url.hostname, 'export.arxiv.org');
      if (url.searchParams.has('id_list')) return feed([reference]);
      const query = url.searchParams.get('search_query') ?? '';
      if (query.includes('submittedDate:')) {
        recentQueries.push(query);
        return feed([]);
      }
      archiveQueries.push(query);
      const hits = query.includes('"sharding"') && query.includes('"tensor"') ? [reference, relevant, unrelated, layout, stray, ...fillers, tail]
        : [reference, unrelated];
      return feed(hits.slice(0, Number(url.searchParams.get('max_results'))), hits.length);
    }, new Date('2026-12-05T02:00:00Z'), { savedRss: () => ({ batches: [], unavailable: 0 }) });
    assert.equal(recentQueries.length, 1);
    assert.equal(archiveQueries.length, 1);
    assert.equal(archiveReviews, 2);
    assert(archiveQueries.every(query => !query.includes('submittedDate:') && !query.includes('cat:')));
    for (const query of [...recentQueries, ...archiveQueries]) {
      assert(query.includes('"sharding"') && query.includes('"tensor"'));
      assert(!query.includes(topic) && !query.includes('"automatic sharding"') && !query.includes('"parallel partitioning"'));
    }
    assert.deepEqual(analysis.keywords.map(({ term, rss, historical, archive, validated }) => [term, rss, historical, archive, validated]), [
      [topic, 0, 0, 3, true],
    ]);
    assert.deepEqual(analysis.archivePaperIds, ['2503.00002v1', '2503.00013v1', '2503.00004v1']);
    const review = collectionSetupForm(snapshot, selection, analysis);
    assert.match(review, /<legend>sharding for distributed training<\/legend>/);
    assert.match(review, /value="rule:[a-f0-9]+" checked><span>关键词 sharding · 语境词 tensor<small>3 篇独立论文支持 · 从参考论文提取/);
    assert.match(review, /粗筛 4 篇 · 精筛 4 篇 · 通过 3 篇/);
    assert(analysis.paperScores['2503.00002v1'] > analysis.paperScores['2503.00013v1']);
    assert.doesNotMatch(review, /将勾选项加入/);
    assert.doesNotMatch(review, /name="keyword" value="symbolic dynamic programming"/);
    assert.equal(setupSnapshot(db).version, snapshot.version);
    const [supported] = analysis.keywords;
    assert.deepEqual(supported.aliases, ['automatic sharding', 'parallel partitioning']);
    assert.deepEqual(supported.verifiedAliases, []);
    assert.deepEqual(supported.rule, { terms: ['sharding'], requiresAny: ['tensor'] });
    const legacyKeyword = { ...supported, term: 'legacy keyword count' };
    const rejectedKeyword = { ...supported, term: 'unvalidated keyword' };
    Reflect.deleteProperty(legacyKeyword, 'independent');
    Reflect.set(rejectedKeyword, 'validated', false);
    saveSetupDraft(db, 'validated-keywords', selection, { ...analysis, keywords: [supported,
      { ...supported, term: 'too little evidence', independent: 2 },
      rejectedKeyword, legacyKeyword,
    ] });
    assert.deepEqual(readSetupDraft(db)?.analysis.keywords.map(item => item.term), [topic]);
    const form = new URLSearchParams({ version: snapshot.version, setupDraft: 'validated-keywords', keyword: topic,
      keywordAliases: JSON.stringify([topic, 'ignore this alias']) });
    form.append('keywordAliases', 'this legacy field is ignored');
    const wrongDraft = new URLSearchParams(form);
    wrongDraft.set('setupDraft', 'different-draft');
    assert.throws(() => applySetup(db, wrongDraft), /这份建议已更新或已应用/);
    for (const term of ['too little evidence', 'legacy keyword count', 'unvalidated keyword', 'unselected']) {
      const rejected = new URLSearchParams(form);
      rejected.append('keyword', term);
      assert.throws(() => applySetup(db, rejected), /缺少本次分析验证的至少 3 篇独立论文/);
      assert.equal(setupSnapshot(db).version, snapshot.version);
      assert.equal(readSetupDraft(db)?.id, 'validated-keywords');
    }
    applySetup(db, form);
    const added = setupSnapshot(db).extraTopics;
    assert.deepEqual(added.map(({ terms, requiresAny }) => ({ terms, requiresAny })), [{ terms: ['sharding'], requiresAny: ['tensor'] }]);
    assert.equal(readSetupDraft(db), undefined);

    const legacyAlias = { ...supported, term: 'legacy verified topic', aliases: ['unchecked equivalent'] };
    Reflect.deleteProperty(legacyAlias, 'verifiedAliases');
    Reflect.deleteProperty(legacyAlias, 'rule');
    const next = setupSnapshot(db);
    saveSetupDraft(db, 'legacy-alias-draft', setupSelection(next), { ...analysis, keywords: [legacyAlias] });
    applySetup(db, new URLSearchParams({ version: next.version, setupDraft: 'legacy-alias-draft', keyword: legacyAlias.term }));
    assert.deepEqual(setupSnapshot(db).extraTopics.map(rule => rule.terms), [['sharding'], [legacyAlias.term]]);
  } finally { db.close(); }
});

const abs = (id: string, title: string) => '<meta name="citation_arxiv_id" content="' + id + 'v1"><meta name="citation_title" content="' + title
  + '"><meta property="og:description" content="We introduce an MLIR compiler."><meta name="citation_author" content="Niansong Zhang">'
  + '<div class="submission-history"><strong>[v1]</strong> Mon, 23 Nov 2026 12:00:00 UTC (1 MB)</div>';
function atomEntry(id: string, { title = 'MLIR Compiler', abstract = 'We introduce an MLIR compiler.', author = 'Niansong Zhang',
  published = '2026-11-23T12:00:00Z', updated = '' } = {}) {
  return '<entry><id>https://arxiv.org/abs/' + id + '</id><title>' + title + '</title><summary>' + abstract
    + '</summary><author><name>' + author + '</name></author><published>' + published + '</published><updated>' + (updated || published) + '</updated></entry>';
}
const atomFeed = (entries: string[]) => '<feed><opensearch:totalResults>' + entries.length
  + '</opensearch:totalResults>' + entries.join('') + '</feed>';
const record = (id: string, title: string, abstract: string, source = 'arxiv'): SourceRecord => ({
  source, scope: source === 'x' ? 'niansong_zhang' : id, externalId: id, revisionKey: 'v1',
  url: source === 'x' ? 'https://x.com/niansong_zhang/status/123' : 'https://arxiv.org/abs/' + id + 'v1',
  published: { precision: 'instant', utc: '2026-11-23T12:00:00.000Z' }, submitted: null,
  payload: { title, abstract, text: abstract },
});

test('paper interests stay separate from broad news and do not bypass scope for followed authors', () => {
  const tracking = resolvePaperTracking();
  assert.deepEqual(tracking.authors, ['Niansong Zhang', 'Tianqi Chen']);
  assert(tracking.linkScopes.some(scope => scope.source === 'github-release' && scope.scope === 'iree-org/iree'));
  assert(matchPaperInterest({ title: 'A New MLIR Dialect', abstract: 'Hardware lowering' }).eligible);
  assert(matchPaperInterest({ title: 'GPU Kernel Optimization', abstract: 'We introduce a search procedure.' }).eligible);
  const unrelated = { title: 'Runtime KV Cache Eviction', abstract: 'Existing compilers provide code generation for inference. We introduce a runtime cache eviction strategy for serving large language models.' };
  assert.deepEqual(matchPaperInterest(unrelated).topics, ['runtime/serving']);
  assert.equal(matchPaperInterest({ title: 'Geographical Dialects', abstract: 'We introduce a dialect survey.' }).eligible, false);
  assert.equal(matchPaperInterest({ title: 'Lowering Carbon Emissions', abstract: 'We propose a strategy for lowering emissions.' }).eligible, false);
  assert.equal(matchPaperInterest({ title: 'Code Generation with Language Models', abstract: 'We present a code generation benchmark for web applications.' }).eligible, false);
  const linearLayouts = matchPaperInterest({ title: 'Linear Layouts: Robust Code Generation of Efficient Tensor Computation Using F2', abstract: '' });
  assert(linearLayouts.topics.includes('compiler/layout'));
  assert(linearLayouts.topics.includes('compiler/codegen'));
  assert(matchPaperInterest({ title: 'A Simplified Layout Algebra for GPU Kernels', abstract: '' }).topics.includes('compiler/layout'));
  assert(matchPaperInterest({ title: 'Retargetable Compilation for Tensor Kernels via a Unified Layout Abstraction', abstract: '' }).topics.includes('compiler/layout'));
  assert(!matchPaperInterest({ title: 'ECDQC: Efficient Compilation for Distributed Quantum Computing with Linear Layout', abstract: '' }).topics.includes('compiler/layout'));
  assert.equal(matchPaperInterest({ title: 'Linear Layouts for Graph Drawing', abstract: 'We propose a layout conversion method for visualizing graphs.' }).eligible, false);
  assert.equal(screenNews(record('post', 'New model weights', 'A new model release', 'x')).eligible, true);
  const custom = structuredClone(loadPaperInterests());
  custom.topics = [{ id: 'compiler/mlir', enabled: true, terms: ['MLIR'] }];
  assert.equal(matchPaperInterest({ title: 'A general compiler', abstract: 'Compiler study' }, custom).eligible, false);
});

test('paper relevance recalls abstract phrasing across configured directions and rejects background-only matches', () => {
  const interests = structuredClone(loadPaperInterests());
  interests.topics = [{ id: 'compiler/custom', enabled: true, terms: ['symbolic tiling'], requiresAny: ['tensor'] }];
  const paper = { title: 'Better scheduling for irregular workloads',
    abstract: 'Symbolic tiling of tensor operations is a challenge when dimensions vary. We propose a schedule that adapts to shape changes.' };
  const recalled = matchPaperInterest(paper, interests);
  assert.equal(recalled.eligible, true);
  assert.equal(recalled.evidence, 'abstract');
  assert.equal(matchPaperInterest({ ...paper, title: 'Symbolic tiling for tensors' }, interests).evidence, 'title');
  assert.equal(matchPaperInterest({ ...paper, abstract: 'We evaluate symbolic tiling on tensors across several devices.' }, interests).evidence, 'contribution');
  assert.equal(matchPaperInterest({ ...paper, abstract: 'Prior work explored symbolic tiling of tensor programs. We present a storage system for spreadsheets.' }, interests).eligible, false);
  assert.equal(matchPaperInterest({ ...paper, abstract: 'Symbolic tiling has a long history. We present a tensor runtime with no scheduling changes.' }, interests).eligible, false);
});

test('generic compiler terms need technical evidence while specific paper directions retain their matches', () => {
  assert.equal(matchPaperInterest({ title: 'Radar Data Generation via Conditional Diffusion',
    abstract: 'We generate intermediate representations of raw radar data for human motion analysis.' }).eligible, false);
  assert.equal(matchPaperInterest({ title: 'An Agent for Refinement of ECG Classifiers',
    abstract: 'Criteria-to-Measurement Compilation converts curated ECG criteria into reproducible measurements.' }).eligible, false);

  const crossCompiler = matchPaperInterest({ title: 'Retrofitting Pure-Capability Security to Legacy Binaries',
    abstract: 'We present a system that retrofits security to legacy binaries by cross-compiling them to an instruction set architecture.' });
  assert.deepEqual(crossCompiler.topics, ['compiler']);
  assert.equal(crossCompiler.evidence, 'contribution');

  assert.deepEqual(matchPaperInterest({ title: 'A Retargetable Compiler',
    abstract: 'We present an approach that translates a portable input into native code.' }).topics, ['compiler']);
  assert(matchPaperInterest({ title: 'Denotational Results in Compiler Correctness',
    abstract: 'We present a proof of semantic reflection for closure conversion.' }).topics.includes('compiler'));
  assert(matchPaperInterest({ title: 'Symbolic Register Allocation', abstract: '' }).topics.includes('compiler/lowering'));
});

test('a verification toolchain component does not make RTL equivalence a compiler contribution', () => {
  const hardwareProof = { title: 'Agentic Theorem Proving for RTL Formal Verification',
    abstract: 'We present a framework that proves functional equivalence between RTL designs and reference models. '
      + 'A Yosys-based compiler translates RTL into Lean to support the proof.' };
  assert.equal(matchPaperInterest(hardwareProof).eligible, false);
  assert.equal(matchPaperInterest({ ...hardwareProof,
    title: 'RTL Formal Verification with Intermediate Representations' }).eligible, false);

  const interests = structuredClone(loadPaperInterests());
  interests.topics.push({ id: 'hardware/verification', enabled: true, terms: ['RTL formal verification'] });
  assert.deepEqual(matchPaperInterest(hardwareProof, interests).topics, ['hardware/verification']);
  assert(matchPaperInterest({ title: 'A Compiler for RTL Designs',
    abstract: 'The Yosys-based compiler preserves module hierarchy and optimizes RTL transformations.' }).topics.includes('compiler'));
});


test('daily review rescues keyword matches without waiving explicit scope, exclusions or context', () => {
  const policy = structuredClone(loadPaperInterests());
  policy.topics = [{ id: 'compiler', enabled: true, terms: ['compiling'], requiresAny: ['Triton'] }];
  const input = { title: 'Compiling Triton and PyTorch for a Configurable Open GPU',
    abstract: 'We present a compilation framework for Vortex.' };
  assert(!matchPaperInterest(input, policy).eligible);
  assert(dailyPaperMatch(input, policy).requiresReview);
  const across = { title: 'Compiling models', abstract: 'We use Triton.' };
  assert(!matchPaperInterest(across, policy).eligible);
  const match = dailyPaperMatch(across, policy);
  assert(match.requiresReview);
  assert.deepEqual(match.crossSentence, [{ topic: 'compiler', keywords: ['compiling'], context: ['Triton'] }]);
  assert(!dailyPaperMatch({ ...across, abstract: 'We use another tool.' }, policy).eligible);
  policy.excludeTerms = ['PyTorch'];
  assert(!dailyPaperMatch(input, policy).eligible);
  policy.excludeTerms = [];
  policy.topics[0].enabled = false;
  assert(!dailyPaperMatch(input, policy).eligible);
  assert(!dailyPaperMatch(across, policy).eligible);
});

test('cross-sentence matches stay within an active group and never bypass ordinary scope', () => {
  const policy = structuredClone(loadPaperInterests());
  policy.topics = [
    { id: 'runtime/serving', enabled: true, terms: ['prefix caching'], requiresAny: ['GPU', 'TPU'] },
    { id: 'runtime/serving/other', enabled: true, terms: ['retrieval'], requiresAny: ['inference'] },
  ];
  const input = { title: 'Serving', abstract: 'We improve prefix caching. This reduces inference time.' };
  assert(!dailyPaperMatch(input, policy).eligible);
  input.abstract += ' Our TPU implementation is faster.';
  assert(!matchPaperInterest(input, policy).eligible);
  const rescued = dailyPaperMatch(input, policy);
  assert(rescued.requiresReview);
  assert.deepEqual(rescued.crossSentence, [{ topic: 'runtime/serving', keywords: ['prefix caching'], context: ['TPU'] }]);
  const strict = dailyPaperMatch({ ...input, title: 'GPU prefix caching' }, policy);
  assert(strict.eligible && !strict.requiresReview);
  policy.excludeTerms = ['Serving'];
  assert(!dailyPaperMatch(input, policy).eligible);
  policy.excludeTerms = [];
  policy.topics[0].artifact = 'accelerator-kernel';
  assert(!dailyPaperMatch(input, policy).eligible);
});

test('review directions use matching active rules and only earlier independent archived papers', () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const primary = record('2611.11000', 'Earlier Tensor Compiler', 'A compilation framework.');
    importDigests(db, { schemaVersion: 1, id: 'review-context', source: 'test', entries: [{
      eventId: 'arxiv:' + primary.externalId, eventKind: 'paper', revisionKey: primary.revisionKey,
      topicId: 'compiler', title: '归档名称', reasonToRead: 'test', targets: [], summary: { digest: '不提供笔记' },
      primary, references: [], reports: [{ issue: '2026-11-24', section: 'new' }],
    }] });
    const [item] = listItems(db, 'pending');
    decide(db, { itemId: item.id, action: 'archive', expectedVersion: item.state_version, requestId: 'archive-context' });
    const policy = structuredClone(loadPaperInterests(db));
    const rule = policy.topics.find(r => r.id === 'compiler')!;
    rule.terms = ['translation'];
    const review = { title: 'A New Paper', abstract: 'We present translation.', topics: [rule.id], terms: rule.terms, alias: 'test' };
    const future = '2099-01-01T00:00:00Z';
    const context = paperReviewContext(db, policy, [review], future);
    assert.equal(context.length, 1);
    assert.deepEqual(context[0].rules.map(r => r.keywords), [['translation']]);
    assert.deepEqual(context[0].archivedExamples, [primary.payload.title]);
    assert(!JSON.stringify(context).includes('不提供笔记'));
    assert.deepEqual(paperReviewContext(db, policy, [review], '2000-01-01T00:00:00Z')[0].archivedExamples, []);
    assert.deepEqual(paperReviewContext(db, policy, [{ ...review, title: String(primary.payload.title) }], future)[0].archivedExamples, []);
    rule.enabled = false;
    assert.deepEqual(paperReviewContext(db, policy, [review], future), []);
  } finally { db.close(); }
});

test('review sentence numbers resolve only within the cited paper', () => {
  const input = { title: 'First title', abstract: 'First sentence. Second sentence!', alias: 'test', topics: [], terms: [] };
  const { decode } = numberedReviewBatch([input]);
  const d = { alias: 'p1', verdict: 'direct', reason: '直接贡献。', quoteIndex: 2 };
  assert.equal(decode([d]).get('test')!.quote, 'Second sentence!');
  assert.equal(decode([{ ...d, quoteIndex: 0 }]).get('test')!.quote, input.title);
  assert.throws(() => decode([{ ...d, quoteIndex: 3 }]), /引文编号/);
  assert.throws(() => decode([{ ...d, alias: 'p2' }]), /未知/);
  assert.throws(() => decode([d, d]), /重复/);
});

test('hosted review retains matching custom vocabulary without disclosing local examples or group names', () => {
  const id = 'private-rule';
  const match = { topic: id, keywords: ['prefix caching'], context: ['TPU'] };
  const paper = { alias: 'a', title: 'Prefix caching', abstract: 'We optimize TPU serving.',
    topics: [id], terms: match.keywords, crossSentence: [match] };
  const result = hostedReviewBatch([paper], [{ direction: 'private-title', projects: ['private-project'],
    archivedExamples: ['private-paper'], relatedDirections: ['private-child'],
    rules: [{ id, keywords: [...match.keywords, 'private-term'], context: [...match.context, 'private-context'], artifact: undefined }] }]);
  assert(!JSON.stringify(result).includes('private'));
  const [rule] = result.directions[0].rules;
  assert.deepEqual(rule.keywords, match.keywords);
  assert.deepEqual(rule.context, match.context);
  assert.equal(result.papers[0].topics[0], rule.id);
  assert.equal(result.papers[0].crossSentence![0].topic, rule.id);
  assert.equal(paper.topics[0], id);
});

test('one request checks other enabled directions, recovers the chosen topic and binds it to evidence', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const policy = structuredClone(loadPaperInterests(db));
    policy.topics.find(r => r.id === 'compiler/graph')!.enabled = false;
    const catalog = paperReviewCatalog(db, policy);
    const paper = { alias: 'abc', title: 'Benchmarking AI-generated operator kernels',
      abstract: 'The tests cover sparse attention. Our GPU benchmark verifies speed and accuracy.',
      topics: ['runtime/serving'], terms: ['sparse attention'] };
    const options = llmSettings({ AI_NEWS_LLM_MODEL: 'mock', AI_NEWS_LLM_BASE_URL: 'https://example.test' });
    let calls = 0;
    const result = await reviewPaperContributions([paper], options, async (_url, init) => {
      calls++;
      const payload = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      assert.equal(payload.directions.length, 1);
      const dirs = payload.enabledDirections as ReturnType<typeof reviewDirectionIndex>;
      assert(!dirs.some(d => d.id === 'compiler/graph'));
      assert.match(dirs.find(d => d.id === 'compiler/agent-tuning')!.scope!, /评测/);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ paperReviews: [{
        alias: 'p1', quoteIndex: 0, reason: '算子评测是主要贡献。', choice: 'compiler/agent-tuning',
      }] }) } }] });
    }, paperReviewContext(db, policy, [paper], window.until), catalog);
    assert.equal(calls, 1);
    assert.equal(result.get(paper.alias)?.topicId, 'compiler/agent-tuning');
    assert.equal(result.get(paper.alias)?.quote, paper.title);
    const { decode } = numberedReviewBatch([paper], catalog);
    const response = { alias: 'p1', reason: '未发现系统贡献。', quoteIndex: 1 };
    for (const choice of ['compiler/graph', 'invented', undefined]) {
      assert.throws(() => decode([{ ...response, choice }]), /有效的论文方向/);
    }
    assert.equal(decode([{ ...response, choice: 'background' }]).get(paper.alias)?.verdict, 'background');
    assert.equal(decode([{ ...response, choice: 'unrelated' }]).get(paper.alias)?.topicId, undefined);
  } finally { db.close(); }
});

test('hosted alternate directions preserve private group aliases and enforce required artifacts', async () => {
  const policy = structuredClone(loadPaperInterests());
  const id = 'private-topic';
  policy.topics.push({ id, enabled: true, terms: ['GPU', 'private-term'], artifact: 'accelerator-kernel' });
  const catalog = paperReviewCatalog(undefined, policy);
  const paper = { alias: 'abc', title: 'GPU kernel optimization', abstract: 'GPU scheduling.',
    topics: ['runtime/serving'], terms: ['scheduling'] };
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'mock', AI_NEWS_LLM_BASE_URL: 'https://example.test' });
  const result = await reviewPaperContributions([paper], options, async (_url, init) => {
    assert(!String(init?.body).includes('private-'));
    const payload = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const other = payload.enabledDirections.at(-1);
    assert.deepEqual(other.groups[0].keywords, ['GPU']);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ paperReviews: [{
      alias: 'p1', quoteIndex: 0, reason: '改进加速器算子。', choice: other.id,
    }] }) } }] });
  }, [], catalog);
  assert.equal(result.get(paper.alias)?.topicId, id);
  const { decode } = numberedReviewBatch([{ ...paper, title: 'CPU scheduling' }], catalog);
  assert.throws(() => decode([{ alias: 'p1', quoteIndex: 0, reason: '证据不足。', choice: id }]), /加速器算子证据/);
});

test('cross-sentence RSS hits need positive review to make it through to the published inbox', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const id = '2611.11001v1', title = 'Speculative decoding with linear attention';
  const abstract = 'We present a fast state recovery method. It avoids redundant GPU work.';
  const rss = '<rss><channel><pubDate>' + window.until + '</pubDate><item><guid>oai:arXiv.org:' + id
    + '</guid><title>' + title + '</title><arxiv:announce_type>new</arxiv:announce_type><description>Abstract: '
    + abstract + '</description></item></channel></rss>';
  const found = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async url =>
    url.includes('rss.arxiv.org') ? rss : atomFeed([atomEntry(id, { title, abstract })]));
  assert.equal(found.records.length, 1);
  const manifest = createDailyManifest(window, found);
  const audit = reviewDaily(manifest, 1);
  const [paper] = audit.paperReviewQueue;
  assert.deepEqual(paper.crossSentence, [{ topic: 'runtime/serving', keywords: ['speculative decoding'], context: ['GPU'] }]);
  const result = { alias: paper.alias, quote: abstract, reason: '通过恢复状态加速推测解码。', verdict: 'direct' };
  const assessment = { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [{
    primary: paper.alias, eventKind: 'paper', topicId: 'runtime/serving', title: '线性注意力下的推测解码',
    reasonToRead: '介绍推理优化', summary: { digest: '改进状态恢复，减少重复计算。' },
  }] };
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => prepareDailyPublication(db, manifest, { ...assessment, paperReviews: [] }), /尚未逐篇复核/);
    assert.throws(() => prepareDailyPublication(db, manifest, { ...assessment,
      paperReviews: [{ ...result, verdict: 'background' }] }), /positive contribution/);
    const changed = { ...result, topicId: 'compiler/scheduling' };
    assert.throws(() => prepareDailyPublication(db, manifest, { ...assessment, paperReviews: [changed] }), /发布方向/);
    const entries = assessment.entries.map(entry => ({ ...entry, topicId: changed.topicId }));
    assert.equal(publishDaily(db, manifest, { ...assessment, entries, paperReviews: [changed] }).created, 1);
    assert.deepEqual(listItems(db, 'current').map(row => row.event_id), ['arxiv:2611.11001']);
  } finally { db.close(); }
});

test('a delayed new RSS v1 at cutoff retains its submission and requires an exact model review to publish', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const title = 'Tailor: Compiling Triton and PyTorch for a Configurable Open GPU';
  const abstract = 'We present a compilation framework for Vortex.';
  const types = ['new', 'cross', 'replace', 'new', 'new'];
  const ids = ['2610.12345v1', '2610.12346v1', '2610.12347v2', '2610.12348v2', '2611.12349v1'];
  const rss = '<rss><channel><pubDate>' + window.until + '</pubDate>' + ids.map((id, j) =>
    '<item><guid>oai:arXiv.org:' + id + '</guid><title>' + title + '</title><arxiv:announce_type>' + types[j]
      + '</arxiv:announce_type><description>Abstract: ' + abstract + '</description></item>').join('') + '</channel></rss>';
  const old = '2026-10-10T00:00:00.000Z';
  const found = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async url =>
    url.includes('rss.arxiv.org') ? rss : atomFeed(ids.map((id, j) => atomEntry(id, { title, abstract,
      published: j === 4 ? window.until : old, updated: '2026-10-25T00:00:00.000Z' })
      .replace('</entry>', '<arxiv:primary_category term="cs.MS"/></entry>'))));
  assert.deepEqual(found.records.map(r => r.externalId), ['2610.12345']);
  const paper = found.records[0];
  assert.deepEqual(paper.submitted, { precision: 'instant', utc: old });
  assert.deepEqual(paper.published, { precision: 'instant', utc: window.until });
  assert.equal(recordSection(paper, window), 'new');
  assert.equal(recordSection(paper, issueWindow('2026-11-25')), 'recent');
  assert.equal(recordSection({ ...paper, source: 'web' }, window), 'future');
  const manifest = createDailyManifest(window, found);
  const audit = reviewDaily(manifest, 1);
  const [{ alias }] = audit.paperReviewQueue;
  const selection = { primary: alias, eventKind: 'paper', topicId: 'compiler', title: '面向开放 GPU 的编译框架',
    reasonToRead: '介绍跨平台编译', summary: { digest: '编译框架适配开放 GPU。' } };
  const assessment = { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [selection] };
  const result = { alias, quote: abstract, reason: '编译框架适配新的 GPU。', verdict: 'direct' };
  const db = openDatabase(':memory:');
  try {
    const check = (paperReviews: unknown[]) => prepareDailyPublication(db, manifest, { ...assessment, paperReviews });
    assert.throws(() => check([]), /尚未逐篇复核/);
    assert.throws(() => check([result, result]), /重复/);
    assert.throws(() => check([{ ...result, quote: 'unverified evidence' }]), /逐字/);
    assert.throws(() => check([{ ...result, verdict: 'background' }]), /positive contribution/);
    assert.equal(check([result])[0].reports[0].section, 'new');
    assert.ok(!configuredSources(db).paperCategories!.includes('cs.MS'));
    assert.equal(publishDaily(db, manifest, { ...assessment, paperReviews: [result] }).created, 1);
    assert.equal(publishDaily(db, manifest, { ...assessment, paperReviews: [result] }).created, 0);
    assert.ok(configuredSources(db).paperCategories!.includes('cs.MS'));
    assert.equal(db.prepare('SELECT count(*) n FROM paper_decision').get()?.n, 1);
    for (const publicEditions of [false, true]) {
      const inbox = listItems(db, 'current', { publicEditions });
      assert.deepEqual(inbox.map(row => row.event_id), ['arxiv:2610.12345']);
      assert.equal(inbox[0].report_section, 'new');
    }
  } finally { db.close(); }
});

test('model review uses whole abstracts, retries an invalid batch and removes incidental hits before editing', async () => {
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'mock', AI_NEWS_LLM_BASE_URL: 'http://localhost:8080',
    AI_NEWS_LLM_MAX_CANDIDATES: '1' });
  const abstract = 'Integer inference and proof compilers implement requantization. ' + 'More data. '.repeat(160) + 'We give an exact test.';
  const first = record('2611.11201', 'Bit-Exact INT8 Requantization', abstract);
  const second = record('2611.11202', 'Recording compilation results', 'We report energy use.');
  const manifest = createDailyManifest(window, { records: [first, second], coverage: [] });
  const queue = reviewDaily(manifest, 1).paperReviewQueue;
  assert.equal(queue.length, 2);
  const respond = (paperReviews: unknown[]) => Response.json({ choices: [{ message: { content: JSON.stringify({ paperReviews }) } }] });
  const requests: string[] = [];
  const db = openDatabase(':memory:');
  try {
    const result = await assessDailyWithLlm(db, manifest, options, async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const { papers: [paper], directions } = JSON.parse(request.messages[1].content);
      assert(directions.some((d: { rules: { id: string }[] }) => d.rules.some(r => r.id === 'compiler')));
      requests.push(paper.title);
      if (paper.title === first.payload.title) assert.equal(paper.abstract.map((s: { text: string }) => s.text).join(' '), abstract);
      if (requests.length === 1) return respond([]);
      return respond([{ alias: paper.alias, quoteIndex: 0, reason: '仅为测试对照。', choice: 'background' }]);
    });
    assert.deepEqual(requests, [queue[0].title, queue[0].title, queue[1].title]);
    assert.equal(result.assessment.paperReviews.length, 2);
    assert.equal(result.sent, 0);
    assert.deepEqual(result.assessment.entries, []);
    assert.equal(db.prepare('SELECT count(*) n FROM paper_decision').get()?.n, 0);
    publishDaily(db, manifest, result.assessment);
    assert.equal(db.prepare("SELECT count(*) n FROM paper_decision WHERE outcome='background' AND reason='仅为测试对照。'").get()?.n, 2);
    const policy = loadPaperInterests(db);
    assert.ok(reviewedPaper(db, policy, window.issue)(first.externalId, 'v1'));
    assert.ok(!reviewedPaper(db, policy, window.issue)(first.externalId, 'v2'));
    policy.excludeTerms.push('changed');
    assert.ok(!reviewedPaper(db, policy, window.issue)(first.externalId, 'v1'));
    await assert.rejects(reviewPaperContributions(queue, options, async () => respond([])), /尚未逐篇复核/);
  } finally { db.close(); }
});

test('RSS discovery reads metadata only for papers that pass the local interest filter', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const rss = '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate>'
    + '<item><guid>oai:arXiv.org:2611.10001v1</guid><title>MLIR Compiler</title><description>Abstract: We present an MLIR compiler.'
    + '</description><dc:creator>Niansong Zhang</dc:creator></item>'
    + '<item><guid>oai:arXiv.org:2611.10002v1</guid><title>Fast Serving</title><description>Abstract: We present a cache.'
    + '</description><dc:creator>Other Author</dc:creator></item></channel></rss>';
  assert.equal(paperRss(rss).rows.length, 2);
  const calls: string[] = [];
  const result = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async url => {
    calls.push(url);
    if (url.includes('rss.arxiv.org')) return rss;
    assert.equal(new URL(url).searchParams.get('id_list'), '2611.10001v1');
    return atomFeed([atomEntry('2611.10001v1')]);
  });
  assert.equal(calls.length, 2);
  assert.equal(result.records[0].externalId, '2611.10001');
  assert.equal(result.records[0].published.precision === 'instant' && result.records[0].published.utc, '2026-11-23T12:00:00.000Z');
  assert.equal(result.coverage[0].status, 'complete');
  assert.equal(result.coverage[0].error, null);
  const repeat = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined,
    async url => { calls.push(url); return rss; }, undefined, false, undefined,
    (id, version) => id === '2611.10001' && version === 'v1');
  assert.equal(calls.length, 3);
  assert.deepEqual(repeat.records, []);
});

test('daily arXiv metadata retries a timed-out batch and verifies all candidates after the discovery deadline', async t => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const ids = Array.from({ length: 43 }, (_, index) => '2611.' + (10001 + index) + 'v1');
  const rss = '<rss><channel><pubDate>' + window.until + '</pubDate>' + ids.map(id =>
    '<item><guid>oai:arXiv.org:' + id + '</guid><title>MLIR Compiler</title>'
      + '<description>Abstract: We introduce an MLIR compiler.</description></item>').join('') + '</channel></rss>';
  const globalDeadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 100_000 ? globalDeadline.signal : timeout(ms));
  const batches: string[][] = [];
  const result = await scanDaily({
    repositories: [], accounts: [], mirrors: [], categories: [], paperAuthors: [], feeds: [],
    paperCategories: ['cs.PL'], paperTracking: { interests, authors: [], linkScopes: [] },
  }, window, 1, async (raw, signal) => {
    const url = new URL(raw);
    if (url.hostname === 'rss.arxiv.org') {
      globalDeadline.abort();
      return rss;
    }
    assert(!signal?.aborted);
    const group = url.searchParams.get('id_list')!.split(',');
    assert.equal(url.searchParams.get('max_results'), String(group.length));
    batches.push(group);
    if (batches.length === 1) throw new DOMException('batch timed out', 'TimeoutError');
    return atomFeed(group.toReversed().map(id => atomEntry(id)));
  });
  assert.deepEqual(batches.map(batch => batch.length), [20, 20, 20, 3]);
  assert.deepEqual(batches[0], batches[1]);
  assert.deepEqual(result.records.map(record => record.externalId + record.revisionKey).sort(), ids);
  assert(!result.coverage.some(row => row.source === 'paper-metadata'));
});

test('a failed metadata batch leaves later batches available and an incorrect Atom version falls back to its exact page', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.topics.enabled = false;
  interests.channels.links.enabled = true;
  interests.channels.links.pages = [];
  const ids = Array.from({ length: 22 }, (_, index) => '2611.' + (10001 + index) + 'v2');
  interests.channels.links.paperIds = ids;
  interests.channels.links.maxPapers = ids.length;
  interests.retrieval.requestIntervalMs = 0;
  const batches: string[][] = [];
  const pages: string[] = [];
  const result = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async raw => {
    const url = new URL(raw);
    const group = url.searchParams.get('id_list')?.split(',');
    if (group) {
      batches.push(group);
      if (group.length === 20) throw new DOMException('batch timed out', 'TimeoutError');
      return atomFeed(group.map(id => id === ids[0] ? atomEntry(id.replace(/v2$/, 'v3'), { updated: '2026-11-23T15:00:00Z' })
        : atomEntry(id, { updated: '2026-11-23T14:00:00Z' })));
    }
    pages.push(url.pathname);
    assert.equal(url.pathname, '/abs/' + ids[0]);
    return abs('2611.10001', 'MLIR Compiler').replace('10001v1', '10001v2')
      .replace('(1 MB)</div>', '(1 MB) <strong>[v2]</strong> Mon, 23 Nov 2026 13:00:00 UTC</div>');
  });
  assert.deepEqual(batches.map(batch => batch.length), [20, 20, 2, 1]);
  assert.deepEqual(pages, ['/abs/' + ids[0]]);
  assert.equal(result.coverage.filter(row => row.source === 'paper-metadata' && row.status === 'failed').length, 20);
  const timestamps = Object.fromEntries(result.records.map(record => [record.externalId + record.revisionKey, record.submitted]));
  assert.deepEqual(timestamps, {
    [ids[0]]: { precision: 'instant', utc: '2026-11-23T13:00:00.000Z' },
    [ids[1]]: { precision: 'instant', utc: '2026-11-23T14:00:00.000Z' },
  });
});

test('dated discovery keeps a single-word paper keyword attached to its context', async () => {
  const interests = loadPaperInterests();
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const topic = { id: 'compiler/concurrent-kernels', enabled: true, terms: ['kernel'],
    requiresAny: ['co-executed', 'concurrent kernel execution', 'horizontal fusion'] };
  interests.topics = [topic];
  const title = 'Parallel Schedules for Model Training';
  const abstract = 'We present a compiler that arranges independent kernels into co-executed pairs.';
  const entry = (id: string, summary: string) => '<entry><id>https://arxiv.org/abs/' + id + 'v1</id>'
    + '<title>' + title + '</title><published>2026-11-23T12:00:00Z</published>'
    + '<author><name>Example Author</name></author><summary>' + summary + '</summary></entry>';
  const requests: URL[] = [];
  const result = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async url => {
    const address = new URL(url);
    requests.push(address);
    if (address.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate></channel></rss>';
    if (address.searchParams.get('sortBy') === 'lastUpdatedDate') return atomFeed([]);
    if (address.searchParams.has('id_list')) return atomFeed([atomEntry('2611.10001v1', { title, abstract })]);
    if (address.hostname === 'export.arxiv.org') return '<feed><opensearch:totalResults>2</opensearch:totalResults>'
      + entry('2611.10001', abstract) + entry('2611.10002', 'We present a new GPU kernel.') + '</feed>';
    assert.fail(url);
  });
  // The Atom hit already supplies the exact version and publication timestamp.
  assert.deepEqual(requests.map(url => url.hostname), ['rss.arxiv.org', 'export.arxiv.org', 'export.arxiv.org']);
  assert.equal(requests[1].searchParams.get('sortBy'), 'lastUpdatedDate');
  assert.match(requests[2].searchParams.get('search_query')!, /abs:"kernel"\) AND \(ti:"co-executed".*submittedDate:/);
  assert.deepEqual(result.records.map(row => row.externalId), ['2611.10001']);
  const { progress, ...coverage } = result.coverage.at(-1)!;
  assert.equal(progress?.done, true);
  assert.equal(progress?.page, 1);
  assert.deepEqual(coverage, { source: 'paper-topics', scope: topic.id, status: 'partial',
    cursor: requests[2].href, error: 'Dated search cannot guarantee discovery of all revisions or unannounced submissions' });
});

test('dated search keeps precise revision evidence and records gaps rather than guessing dates', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.links.enabled = true;
  interests.channels.links.pages = [];
  interests.channels.links.paperIds = ['2611.10003v2'];
  interests.topics = [{ id: 'compiler/mlir', enabled: true, terms: ['MLIR'] }];
  interests.retrieval = { ...interests.retrieval, maxPages: 1, requestIntervalMs: 0 };
  const html = '<h1>Showing 1–50 of 52 results</h1><li class="arxiv-result"><p class="title is-5 mathjax">MLIR Compiler</p>'
    + '<p class="authors"><a href="#">Niansong Zhang</a></p><span class="abstract-full mathjax" id="2611.10001v1-abstract-full">'
    + 'We present an MLIR <span class="search-hit">compiler</span>. <a class="is-size-7">Less</a></span>'
    + '<p><span>Submitted</span> 23 November, 2026; </p></li>';
  assert.equal(paperSearchPage(html).total, 52);
  assert.equal(paperSearchPage(html).rows[0].abstract, 'We present an MLIR compiler .');
  const calls: string[] = [];
  const result = await collectInterestPapers({ interests, authors: ['Niansong Zhang'], linkScopes: [] }, window, undefined, async url => {
    calls.push(url);
    if (url.includes('rss.arxiv.org')) return '<rss><channel><pubDate>Tue, 01 Dec 2026 00:00:00 +0000</pubDate></channel></rss>';
    if (new URL(url).searchParams.get('sortBy') === 'lastUpdatedDate') return atomFeed([]);
    const ids = new URL(url).searchParams.get('id_list');
    if (ids) {
      assert.equal(ids, '2611.10001v1,2611.10003v2');
      return atomFeed([atomEntry('2611.10001v1'), atomEntry('2611.10003v2', { updated: '2026-11-24T01:00:00Z' })]);
    }
    if (new URL(url).hostname === 'export.arxiv.org') {
      assert.match(new URL(url).searchParams.get('search_query')!, /au:"Niansong Zhang".*submittedDate:/);
      return '<feed><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/2611.10001v1</id>'
        + '<title>MLIR Compiler</title><published>2026-11-23T12:00:00Z</published><author><name>Niansong Zhang</name></author>'
        + '<summary>We present an MLIR compiler.</summary></entry></feed>';
    }
    if (new URL(url).pathname === '/search/advanced') return html;
    assert.fail(url);
  });
  assert.equal(calls.filter(url => new URL(url).searchParams.has('id_list')).length, 1);
  assert.deepEqual(result.records.map(row => row.externalId), ['2611.10001']);
  assert.deepEqual((result.records[0].payload.discoveredBy as { channel: string }[]).map(origin => origin.channel).sort(), ['authors', 'topics']);
  assert.equal(result.coverage.find(row => row.source === 'paper-updates')?.status, 'complete');
  assert(result.coverage.filter(row => row.source !== 'paper-updates').every(row => row.status === 'partial'));
  assert.deepEqual(linkedArxivIds('https://papers.cool/arxiv/2611.10003 https://arxiv.org/pdf/2611.10003v2.pdf'), ['2611.10003', '2611.10003v2']);
});

test('one RSS batch matches aliases and TeX-accented bylines, and OpenAlex supplements by verified author ID', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.topics.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const authorProfiles = [
    { name: 'Niansong Zhang', aliases: ['N. Zhang'], openAlexId: 'https://openalex.org/A123' },
    { name: 'Shared Author', aliases: [] },
    { name: 'Shared Author', aliases: [] },
    { name: 'Jérémy Thibault', aliases: [] },
  ];
  const rssPaper = (id: string, author: string) => '<item><guid>oai:arXiv.org:' + id + 'v1</guid><title>MLIR Compiler</title>'
    + '<description>Abstract: We present an MLIR compiler.</description><dc:creator>' + author + '</dc:creator></item>';
  const rss = '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate>'
    + rssPaper('2611.10001', 'Contributor, N.   ZHANG') + rssPaper('2611.10002', 'Shared Author')
    + rssPaper('2611.10003', "J\\'er\\'emy Thibault") + '</channel></rss>';
  const candidates = [
    { id: 'https://openalex.org/W10001', doi: 'https://doi.org/10.48550/arXiv.2611.10001' },
    { id: 'https://openalex.org/W10004', locations: [{ landing_page_url: 'http://arxiv.org/abs/2611.10004' }] },
    { id: 'https://openalex.org/W10005', doi: 'https://doi.org/10.48550/arXiv.2611.10005' },
    { id: 'https://openalex.org/W10006', doi: 'https://doi.org/10.48550/arXiv.2611.10006',
      authorships: [{ author: { id: 'https://openalex.org/A456', display_name: 'Niansong Zhang' } }] },
    { id: 'https://openalex.org/W10007', doi: 'https://doi.org/10.1000/not-an-arxiv-preprint' },
  ].map(work => ({ title: 'MLIR Compiler', publication_date: '2026-11-23',
    authorships: [{ author: { id: 'https://openalex.org/A123', display_name: 'Niansong Zhang' } }], ...work }));
  const calls: URL[] = [];
  const result = await collectInterestPapers({ interests, authors: ['Niansong Zhang', 'Shared Author', 'Jérémy Thibault'], authorProfiles, linkScopes: [] },
    window, undefined, async value => {
      const url = new URL(value);
      calls.push(url);
      if (url.hostname === 'rss.arxiv.org') return rss;
      if (url.hostname === 'api.openalex.org') {
        assert.match(url.searchParams.get('filter')!, /^author\.id:A123,has_arxiv:true,from_publication_date:/);
        return JSON.stringify({ meta: { count: candidates.length }, results: candidates });
      }
      assert.equal(url.hostname, 'export.arxiv.org');
      assert.equal(url.searchParams.get('id_list'), '2611.10001v1,2611.10003v1,2611.10004,2611.10005');
      return atomFeed([atomEntry('2611.10001v1'), atomEntry('2611.10003v1', { author: 'Jérémy Thibault' }),
        atomEntry('2611.10004v1'), atomEntry('2611.10005v1', { author: 'Other Author' })]);
    });
  assert.equal(calls.filter(url => url.hostname === 'rss.arxiv.org').length, 1);
  assert.equal(calls.filter(url => url.hostname === 'api.openalex.org').length, 1);
  assert.equal(calls.filter(url => url.searchParams.has('id_list')).length, 1);
  assert.deepEqual(result.records.map(record => record.externalId).sort(), ['2611.10001', '2611.10003', '2611.10004']);
  const matched = result.records.find(record => record.externalId === '2611.10001')!;
  assert.deepEqual((matched.payload.discoveredBy as { evidence: string }[]).map(origin => origin.evidence).sort(), ['byline', 'openalex-author']);
  const accented = result.records.find(record => record.externalId === '2611.10003')!;
  assert.equal((accented.payload.discoveredBy as { scope: string }[])[0].scope, 'Jérémy Thibault');
  assert(result.coverage.some(row => row.source === 'paper-authors-rss' && row.status === 'partial'));
  assert(result.coverage.some(row => row.source === 'paper-authors-openalex' && row.status === 'partial'));
  assert(result.coverage.some(row => row.source === 'paper-authors-evidence' && row.scope === '2611.10005'));
});

test('OpenAlex rate limits leave the RSS and official arXiv author paths available', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.topics.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const requests: URL[] = [];
  const result = await collectInterestPapers({ interests, authors: ['Niansong Zhang'], linkScopes: [],
    authorProfiles: [{ name: 'Niansong Zhang', aliases: [], openAlexId: 'A123' }] }, window, undefined, async raw => {
    const url = new URL(raw);
    requests.push(url);
    if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate>'
      + '<item><guid>oai:arXiv.org:2611.10001v1</guid><title>MLIR Compiler</title><description>Abstract: We present an MLIR compiler.</description>'
      + '<dc:creator>Niansong Zhang</dc:creator></item></channel></rss>';
    if (url.hostname === 'api.openalex.org') throw new SourceHttpError(429, url.href, '600');
    if (url.searchParams.has('id_list')) return atomFeed([atomEntry('2611.10001v1'), atomEntry('2611.10002v1')]);
    if (url.hostname === 'export.arxiv.org') return '<feed><opensearch:totalResults>1</opensearch:totalResults><entry>'
      + '<id>http://arxiv.org/abs/2611.10002v1</id><title>MLIR Compiler</title><published>2026-11-23T12:00:00Z</published>'
      + '<author><name>Niansong Zhang</name></author><summary>We present an MLIR compiler.</summary></entry></feed>';
    assert.fail(raw);
  });
  assert.equal(requests.filter(url => url.hostname === 'api.openalex.org').length, 1);
  assert.equal(requests.filter(url => url.hostname === 'export.arxiv.org').length, 2);
  assert.deepEqual(result.records.map(record => record.externalId).sort(), ['2611.10001', '2611.10002']);
  assert(result.coverage.some(row => row.source === 'paper-authors-openalex' && row.status === 'failed' && row.error?.includes('429')));
  assert(result.coverage.some(row => row.source === 'paper-authors' && row.status === 'partial'));
});

test('watch enrichment binds public author and profile details and preserves user edits and verified affiliations', async () => {
  const db = openDatabase(':memory:');
  const target = (id: string, name: string, paper: string) => {
    db.prepare("INSERT INTO watch_target VALUES (?, 'person', ?, 0)").run(id, name);
    db.prepare('INSERT INTO watch_target_setting (target_id, arxiv_enabled, arxiv_name, arxiv_paper_id) VALUES (?, 1, ?, ?)')
      .run(id, name, paper);
    enqueueWatchEnrichment(db, id, { mayEnableX: true });
  };
  const rows = [
    { id: 'fresh-author', name: 'Fresh Author', paper: '2611.10201', alex: 'A201', orcid: '0000-0002-1825-0097', handle: 'fresh_author' },
    { id: 'edited-author', name: 'Edited Author', paper: '2611.10202', alex: 'A202', orcid: '0000-0001-5109-3700', handle: 'edited_author' },
    { id: 'different-byline', name: 'Different Byline', paper: '2611.10203', alex: 'A203', orcid: '0000-0002-1694-233X', handle: 'wrong_person' },
    { id: 'linked-affiliation', name: 'Linked Affiliation', paper: '2611.10204', alex: 'A204', orcid: '0000-0002-2336-1875', handle: 'linked_author' },
  ];
  for (const row of rows) target(row.id, row.name, row.paper);
  db.prepare("INSERT INTO watch_target VALUES ('verified-organization', 'organization', 'Verified Organization', 1)").run();
  db.prepare(`INSERT INTO watch_relation VALUES ('verified-affiliation', 'linked-affiliation', 'verified-organization',
    'affiliation', 'researcher', 'https://evidence.example.org', NULL, NULL)`).run();
  const socialProfiles = [
    { handle: 'known_social', name: 'Known Person', screen_name: 'KNOWN_SOCIAL', publicName: 'Known Person' },
    { handle: 'wrong_name', name: 'Expected Name', screen_name: 'wrong_name', publicName: 'Wrong Name' },
    { handle: 'wrong_handle', name: 'Expected Person', screen_name: 'alternate', publicName: 'Expected Person' },
  ];
  for (const { handle, name } of socialProfiles) {
    db.prepare("INSERT INTO watch_target VALUES (?, 'person', ?, 1)").run(handle, name);
    db.prepare("INSERT INTO watch_identifier VALUES ('x', ?, ?, ?)").run(handle, handle, 'https://x.com/' + handle);
    enqueueWatchEnrichment(db, handle);
  }
  const last = createWatchEnrichment(db);
  last.close();

  const worker = createWatchEnrichment(db, { mirrors: [], web: async () => { throw new Error('unexpected public search'); }, read: async value => {
    const url = new URL(value);
    if (url.hostname === 'arxiv.org') {
      const row = rows.find(item => url.pathname.endsWith(item.paper))!;
      return abs(row.paper, 'MLIR Compiler').replace('Niansong Zhang', row.name);
    }
    if (url.hostname === 'api.openalex.org') {
      const row = rows.find(item => url.searchParams.get('filter')?.endsWith(item.paper))!;
      if (row.id === 'edited-author') db.prepare("UPDATE watch_target_setting SET note = 'User edit', organization = 'User Organization' WHERE target_id = ?").run(row.id);
      const author = { id: 'https://openalex.org/' + row.alex, display_name: row.id === 'different-byline' ? 'Wrong Researcher' : row.name,
        orcid: 'https://orcid.org/' + row.orcid };
      return JSON.stringify({ results: [{ id: 'https://openalex.org/W' + row.alex.slice(1), doi: 'https://doi.org/10.48550/arxiv.' + row.paper,
        authorships: [{ author, institutions: [{ display_name: 'Paper Institute' }] }] }] });
    }
    if (url.hostname === 'pub.orcid.org') {
      const row = rows.find(item => url.pathname.includes(item.orcid))!;
      return JSON.stringify({ 'researcher-urls': { 'researcher-url': [{ url: { value: 'https://x.com/' + row.handle } },
        { 'url-name': 'Personal website', url: { value: 'https://' + row.id + '.example.org/' } }] } });
    }
    if (url.hostname === 'api.fxtwitter.com') {
      const row = socialProfiles.find(item => url.pathname.endsWith(item.handle))!;
      return JSON.stringify({ code: 200, user: { screen_name: row.screen_name, name: row.publicName,
        website: { url: 'https://known-person.example.org/' } } });
    }
    throw new Error('Unexpected source ' + url.href);
  } });
  try {
    const count = rows.length + socialProfiles.length;
    assert.equal(db.prepare('SELECT count(*) AS count FROM watch_author_enrichment WHERE attempts = 0').get()!.count, count);
    worker.wake();
    const ready = () => db.prepare('SELECT count(*) AS count FROM watch_author_enrichment WHERE attempts > 0').get()!.count === count;
    for (let check = 0; !ready() && check < 50; check++) await new Promise(resolve => setTimeout(resolve, 10));
    assert(ready());
    const enabled = db.prepare('SELECT tracking_enabled FROM watch_target WHERE id = ?');
    assert.equal(enabled.get('fresh-author')!.tracking_enabled, 1);
    assert.equal(enabled.get('edited-author')!.tracking_enabled, 0);
    assert.equal(enabled.get('different-byline')!.tracking_enabled, 0);
    const identifiers = db.prepare('SELECT value FROM watch_identifier WHERE target_id = ? ORDER BY namespace');
    assert.deepEqual(identifiers.all('fresh-author').map(row => row.value), ['A201', '0000-0002-1825-0097', 'https://fresh-author.example.org/', 'fresh_author']);
    assert.deepEqual(identifiers.all('edited-author').map(row => row.value), ['A202', '0000-0001-5109-3700', 'https://edited-author.example.org/', 'edited_author']);
    assert.deepEqual(identifiers.all('different-byline'), []);
    assert.deepEqual(identifiers.all('known_social').map(row => row.value), ['https://known-person.example.org/', 'known_social']);
    assert.deepEqual(identifiers.all('wrong_name').map(row => row.value), ['wrong_name']);
    assert.deepEqual(identifiers.all('wrong_handle').map(row => row.value), ['wrong_handle']);
    const settings = db.prepare('SELECT organization, note FROM watch_target_setting WHERE target_id = ?');
    assert.equal(settings.get('fresh-author')!.organization, 'Paper Institute');
    assert.equal(settings.get('edited-author')!.organization, 'User Organization');
    assert.equal(settings.get('edited-author')!.note, 'User edit');
    assert.equal(settings.get('linked-affiliation')!.organization, null);
    assert(db.prepare('SELECT due_at FROM watch_author_enrichment WHERE target_id = ?').get('different-byline')!.due_at);
  } finally {
    worker.close();
    db.close();
  }
});

test('publisher ORCID requires matching publication and ordered full signatures', async () => {
  const anchor = { title: 'A Compiler for Streaming', authors: ['Li Kai', 'Other A. Author'] };
  const author = { given: 'Li', family: 'Kai', ORCID: 'https://orcid.org/0009-0008-8870-4892' };
  const coauthor = { given: 'Other', family: 'Author' };
  const paper = { DOI: '10.1145/1234.5678', type: 'proceedings-article', title: [anchor.title], author: [author, coauthor] };
  const lookup = (items: unknown[]) => publisherOrcid(anchor, ['Li Kai'], async url => {
    assert.equal(new URL(url).searchParams.get('query.bibliographic'), 'A Compiler for Streaming Li Kai');
    return JSON.stringify({ message: { items } });
  });
  assert.deepEqual(await lookup([paper]), { value: '0009-0008-8870-4892', source: 'https://doi.org/10.1145/1234.5678' });
  assert.equal(await lookup([{ ...paper, author: [coauthor, author] }]), undefined);
  assert.equal(await lookup([{ ...paper, type: 'posted-content' }]), undefined);
  assert.equal(await lookup([{ ...paper, author: [author, { ...coauthor, ORCID: author.ORCID }] }]), undefined);
  assert.equal(await lookup([{ ...paper, author: [{ ...author, ORCID: '0009-0008-8870-4893' }, coauthor] }]), undefined);
  assert.deepEqual(await lookup([paper, { ...paper, DOI: '10.1145/1234.7777',
    author: [{ ...author, ORCID: '0009-0007-4427-0036' }, coauthor] }]), { conflicting: true });
});

test('missing watch ORCIDs are backfilled from published bylines when the index is incomplete', async () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO watch_target VALUES ('pending', 'person', 'Niansong Zhang', 1)").run();
  db.prepare("INSERT INTO watch_identifier VALUES ('arxiv-author', 'Niansong Zhang', 'pending', 'https://arxiv.org/html/2611.10001v1')").run();
  db.prepare("INSERT INTO watch_identifier VALUES ('openalex-author', 'A201', 'pending', 'https://openalex.org/A201')").run();
  db.prepare("INSERT INTO watch_identifier VALUES ('x', 'verified_handle', 'pending', 'https://x.com/verified_handle')").run();
  db.prepare("INSERT INTO watch_target_setting (target_id, organization) VALUES ('pending', 'User Organization')").run();
  const calls: string[] = [];
  const title = 'MLIR Compiler';
  const doi = '10.1145/1234.5678';
  const authors = ['Niansong Zhang', 'First Collaborator', 'Second Collaborator'];
  const worker = createWatchEnrichment(db, { mirrors: [], read: async raw => {
    const url = new URL(raw);
    calls.push(raw);
    if (url.hostname === 'arxiv.org') return abs('2611.10001', title).replace('<div class="submission-history">',
      '<meta name="citation_author" content="First Collaborator"><meta name="citation_author" content="Second Collaborator"><div class="submission-history">');
    if (url.hostname === 'api.openalex.org') {
      if (url.searchParams.get('filter')?.startsWith('doi:')) return JSON.stringify({ results: [] });
      assert.equal(url.searchParams.get('filter'), 'author.id:A201,has_doi:true');
      return JSON.stringify({ results: [{ id: 'https://openalex.org/W123', title: 'Later MLIR Compiler', doi: 'https://doi.org/' + doi,
        authorships: authors.map((name, index) => ({ raw_author_name: name, author: { id: 'https://openalex.org/A' + (201 + index) } })) }] });
    }
    if (url.hostname === 'api.crossref.org') {
      if (url.pathname === '/works') return JSON.stringify({ message: { items: [] } });
      assert.equal(url.pathname, '/works/' + doi);
      return JSON.stringify({ message: { DOI: doi, type: 'proceedings-article', title: ['Later MLIR Compiler'],
        author: [{ given: 'Niansong', family: 'Zhang', ORCID: 'https://orcid.org/0000-0002-2850-0176' },
          { given: 'First', family: 'Collaborator' }, { given: 'Second', family: 'Collaborator' }] } });
    }
    if (url.hostname === 'pub.orcid.org' || url.hostname === 'api.fxtwitter.com') return '{}';
    assert.fail(raw);
  } });
  try {
    enqueueMissingWatchOrcids(db);
    worker.wake();
    const identity = db.prepare("SELECT value, source_url FROM watch_identifier WHERE target_id='pending' AND namespace='orcid'");
    for (let check = 0; !identity.get() && check < 50; check++) await new Promise(resolve => setTimeout(resolve, 10));
    const saved = identity.get();
    assert.equal(saved?.value, '0000-0002-2850-0176');
    assert.equal(saved?.source_url, 'https://doi.org/' + doi);
    assert.ok(calls[1].startsWith('https://api.crossref.org/works?'));
    assert.equal(db.prepare("SELECT organization FROM watch_target_setting WHERE target_id='pending'").get()?.organization, 'User Organization');
  } finally {
    worker.close();
    db.close();
  }
});

test('verified groups learn primary categories and keep manual subscriptions after a pause', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  db.prepare("INSERT INTO collection_setup VALUES (1, ?, '')").run('["cs.PL","cs.LO"]');
  const form = new URLSearchParams({ label: '自动微分', terms: 'automatic differentiation' });
  const papers = ['2611.11111v1', '2611.11112v1', '2611.11113v1'].map((id, i) => ({
    id, title: 'Automatic differentiation of numerical programs ' + i, abstract: 'We present a new technique.',
    categories: [i === 2 ? 'cs.CV' : 'math.NA', 'cs.CR'],
  }));
  const proof = assertPaperKeywordEvidence(await verifyPaperTopic(db, form, {
    sample: { papers, rssDates: [], manifestDates: [], unavailable: 0 },
    history: async () => ({ papers: new Map(), incomplete: false }),
  }));
  const id = savePaperTopic(db, form, proof);
  assert.deepEqual(configuredSources(db).paperCategories, ['cs.PL', 'cs.LO', 'cs.MS', 'math.NA']);
  const version = hash(loadPaperInterests(db).topics.find(r => r.id === id));
  savePaperTopic(db, new URLSearchParams({ id, action: 'disable', version }));
  assert.deepEqual(configuredSources(db).paperCategories, ['cs.PL', 'cs.LO']);
});

test('detect an unusually small v1 cohort only with enough comparable history', () => {
  assert.ok(lowFirstVersions(62, [516, 560, 509]));
  assert.ok(!lowFirstVersions(543, [560, 509, 62]));
  assert.ok(!lowFirstVersions(1, [560, 509]));
  assert.ok(!lowFirstVersions(1, [5, 4, 6]));
});

test('a substantiated negative review closes only its own paper, an unsupported duplicate does not', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const records = ['2611.11221', '2611.11222'].map(id => record(id, 'MLIR Compiler', 'We introduce an MLIR compiler.'));
  const manifest = createDailyManifest(window, { records, coverage: [] });
  const [{ alias, record: paper }, other] = manifest.collection.records;
  const assessment = { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: [],
    paperReviews: [{ alias, verdict: 'background', reason: '仅使用编译器测算能耗。', quote: 'MLIR Compiler' }] };
  assert.throws(() => publishDaily(db, manifest, { ...assessment, paperReviews: [],
    paperExclusions: [{ alias, reason: '重复报道。' }] }), /重复论文/);
  assert.throws(() => publishDaily(db, manifest, { ...assessment, paperReviews: [],
    paperPolicyHash: reviewDaily(manifest, null).paperPolicy.hash }), /尚未逐篇复核/);
  assert.throws(() => publishDaily(db, manifest, { ...assessment,
    paperReviews: [{ ...assessment.paperReviews[0], reason: '与已选论文方向相近。' }] }), /不能在贡献复核/);
  assert.throws(() => publishDaily(db, manifest, { ...assessment, paperExclusions: [{ alias: 'bad', reason: '其他' }] }));
  publishDaily(db, manifest, assessment);
  const skip = reviewedPaper(db, loadPaperInterests(db), window.issue);
  assert.ok(skip(paper.externalId, 'v1'));
  assert.ok(!skip(other.record.externalId, 'v1'));
});

test('weekend skips RSS but searches all categories over the configured lookback', async () => {
  assert.deepEqual(expectedArxivRssDates(issueWindow('2026-12-05')), []);
  assert.deepEqual(expectedArxivRssDates(issueWindow('2026-12-06')), []);
  assert.deepEqual(expectedArxivRssDates(issueWindow('2026-12-07')), ['2026-12-07']);
  assert.deepEqual(expectedArxivRssDates(issueWindow('2027-07-12')), ['2027-07-12']);
  const weekend = issueWindow('2026-12-06');
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  interests.topics = [{ id: 'compiler', enabled: true, terms: ['automatic differentiation'] }];
  const requests: URL[] = [];
  const collected = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, weekend, undefined, async url => {
    requests.push(new URL(url));
    return '<h1>Showing 0 results</h1>';
  });
  assert.deepEqual(requests.map(u => u.hostname), ['arxiv.org']);
  assert.equal(requests[0].pathname, '/search/advanced');
  assert.equal(requests[0].searchParams.get('terms-0-term'), '"automatic differentiation"');
  assert.equal(requests[0].searchParams.get('date-from_date'), '2026-11-29');
  assert.equal(requests[0].searchParams.get('date-to_date'), '2026-12-06');
  assert.equal(collected.coverage[0].status, 'complete');
  assert.match(collected.coverage[0].note!, /周末/);
  const review = reviewDaily(createDailyManifest(weekend, collected), 100);
  assert.deepEqual(review.gaps.map(g => g.source), ['paper-topics']);
  assert.equal(review.notices[0].note, collected.coverage[0].note);
});

test('an unavailable RSS and a timed out search group still allow a later group and metadata request', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval = { ...interests.retrieval, maxPages: 1, requestIntervalMs: 0 };
  interests.topics = [
    { id: 'compiler/mlir', enabled: true, terms: ['MLIR', ...Array.from({ length: 15 }, (_, i) => 'compiler phrase ' + i)] },
    { id: 'compiler/profiling', enabled: true, terms: ['GPU profiling', 'kernel tracing'] },
  ];
  const html = '<h1>Showing 1 of 1 results</h1><li class="arxiv-result"><p class="title is-5 mathjax">GPU profiling</p>'
    + '<span class="abstract-full mathjax" id="2611.10001v1-abstract-full">We present a profiler. <a class="is-size-7">Less</a></span>'
    + '<p><span>Submitted</span> 23 November, 2026; </p></li>';
  const requests: string[] = [];
  const collected = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, undefined, async (url, signal) => {
    assert(signal);
    const address = new URL(url);
    requests.push(url);
    if (address.hostname === 'rss.arxiv.org') throw new Error('feed unavailable');
    if (address.searchParams.get('sortBy') === 'lastUpdatedDate') throw new Error('category search unavailable');
    if (address.pathname === '/search/advanced') {
      const query = address.searchParams.get('terms-0-term')!;
      if (query.includes('"MLIR"')) throw new DOMException('query timed out', 'TimeoutError');
      assert.equal(query, '"GPU profiling" OR "kernel tracing"');
      return html;
    }
    assert.equal(address.searchParams.get('id_list'), '2611.10001v1');
    return atomFeed([atomEntry('2611.10001v1', { title: 'GPU profiling' })]);
  });
  assert.equal(requests.length, 6);
  assert.equal(new URL(requests[1]).searchParams.get('sortBy'), 'lastUpdatedDate');
  assert.match(new URL(requests[3]).searchParams.get('terms-0-term')!, /GPU profiling/);
  assert.match(new URL(requests[4]).searchParams.get('terms-0-term')!, /MLIR/);
  assert.equal(collected.records[0].externalId, '2611.10001');
  assert.deepEqual(collected.coverage.map(({ source, status }) => [source, status]), [
    ['paper-rss', 'failed'], ['paper-updates', 'failed'], ['paper-topics', 'failed'], ['paper-topics', 'partial'],
  ]);
});

test('pending seed collection and a slow linked page leave time to verify configured papers', async t => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.pages = ['https://example.org/slow', 'https://example.org/unreached'];
  interests.channels.links.paperIds = ['2611.10001v1'];
  interests.retrieval.requestIntervalMs = 0;
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const sources = { ready: new Promise(() => {}), available: () => [] };
  const requests: string[] = [];
  const collected = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, sources, async url => {
    requests.push(url);
    if (url.includes('rss.arxiv.org')) {
      clock += 60_000;
      return '<rss><channel><pubDate>' + window.until + '</pubDate>'
        + '<item><guid>oai:arXiv.org:2611.10002v1</guid><title>Unrelated paper</title>'
        + '<description>Abstract: This study examines rainfall.</description></item></channel></rss>';
    }
    if (url.endsWith('/slow')) {
      clock += 8000;
      throw new DOMException('link page timed out', 'TimeoutError');
    }
    assert.equal(new URL(url).searchParams.get('id_list'), '2611.10001v1');
    return atomFeed([atomEntry('2611.10001v1')]);
  });
  assert.equal(requests.length, 3);
  assert.equal(collected.records[0].externalId, '2611.10001');
  assert.equal(collected.coverage.find(row => row.source === 'paper-links')?.status, 'partial');
  assert.equal(collected.coverage.find(row => row.scope.endsWith('/unreached'))?.status, 'partial');
});

test('paper publication cannot bypass interest restrictions but ordinary model news remains eligible', () => {
  const compiler = record('2611.10001', 'MLIR Compiler', 'We introduce an MLIR compiler.');
  const runtime = record('2611.10002', 'Fast Serving', 'We introduce a runtime KV cache strategy.');
  const post = record('post', 'New Model Weights', 'We release new model weights.', 'x');
  const manifest = createDailyManifest(window, { records: [compiler, runtime, post], coverage: [] });
  const review = reviewDaily(manifest, 100);
  assert.equal(review.filtered.length, 1);
  assert.equal(review.filtered[0].rule, 'paper-outside-interests');
  assert.equal(review.sources.x.total, 1);
  const selected = (paper: SourceRecord) => ({ primary: manifest.collection.records.find(item => item.record === paper)!.alias,
    eventKind: 'paper', topicId: 'compiler/mlir', title: 'MLIR 编译器', reasonToRead: '编译器研究', summary: { digest: '研究 MLIR 的编译方案。', reviewDepth: 'brief' } });
  const assessment = { schemaVersion: 1, manifestHash: review.manifestHash, paperPolicyHash: review.paperPolicy.hash, entries: [selected(runtime)] };
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => publishDaily(db, manifest, assessment), /outside configured interests/);
    assert.equal(publishDaily(db, manifest, { ...assessment, entries: [selected(compiler)] }).created, 1);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, paperPolicyHash: 'obsolete' }), /Paper interests changed/);
  } finally { db.close(); }
});

test('standard paper publication binds the complete translation to its original revision', () => {
  const paper = record('2611.10001', 'An MLIR compiler', 'We introduce an MLIR compiler.');
  paper.payload.authors = ['Niansong Zhang'];
  const manifest = createDailyManifest(window, { records: [paper], coverage: [] });
  const db = openDatabase(':memory:');
  try {
    const review = reviewDaily(manifest, 10);
    const verified = {
      digest: '论文介绍一个 MLIR 编译器。', abstractTranslation: '我们提出了一个 MLIR 编译器。',
      background: { affiliations: [] }, authorBackground: '作者以原文题录为准，署名机构和代表作待核实。',
      researchLinks: [{ label: '论文题录', url: paper.url }], problem: '论文关注编译问题。',
      approach: '使用多层中间表示。', contributions: ['给出编译方案。'],
      results: [{ result: '摘要未报告实测结果。', conditions: '实验条件待核实。' }],
    };
    const entry = { primary: manifest.collection.records[0].alias, eventKind: 'paper',
      topicId: 'compiler/mlir', title: '新的 MLIR 编译器', reasonToRead: '编译器实现', summary: verified };
    const assessment = { schemaVersion: 2, manifestHash: review.manifestHash, entries: [entry] };
    const incomplete = { ...assessment, entries: [{ ...entry, summary: { ...verified, abstractTranslation: '' } }] };
    assert.throws(() => prepareDailyPublication(db, manifest, incomplete), /完整中文摘要/);
    const [prepared] = prepareDailyPublication(db, manifest, assessment);
    assert.deepEqual(prepared.summary.abstractTranslation, { originalHash: hash(paper.payload.abstract), text: verified.abstractTranslation });
    assert.deepEqual((prepared.summary.background as { authors: string[] }).authors, ['Niansong Zhang']);
    assert.equal(publishDaily(db, manifest, assessment).created, 1);
  } finally { db.close(); }
});

test('archiving queues official paper code once and requires approval to track it', () => {
  const paper = record('2611.10001', 'An MLIR compiler', 'Our code is available at https://github.com/example/paper-compiler.');
  const manifest = createDailyManifest(window, { records: [paper], coverage: [] });
  const db = openDatabase(':memory:');
  try {
    publishDaily(db, manifest, { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [{
      primary: manifest.collection.records[0].alias, eventKind: 'paper', topicId: 'compiler/mlir',
      title: '新的 MLIR 编译器', reasonToRead: '编译器实现', summary: { digest: '论文介绍一个 MLIR 编译器。',
        researchLinks: [{ label: '基线仓库', url: 'https://github.com/example/baseline' },
          { label: '配套代码仓库', url: 'https://github.com/EXAMPLE/paper-compiler.git' }] },
    }] });
    assert.deepEqual(pendingRepositories(db), []);
    const request = { itemId: listItems(db, 'pending')[0].id, action: 'archive' as const, expectedVersion: 0, requestId: 'paper-repo' };
    decide(db, request);
    decide(db, request);
    assert.deepEqual(pendingRepositories(db).map(item => item.repository.toLowerCase()), ['example/paper-compiler']);
    assert(!trackedRepositories(db).some(item => item.repository === 'example/paper-compiler'));
    decideRepository(db, new URLSearchParams({ action: 'approve', repository: 'example/paper-compiler', category: 'compiler', note: '论文的编译器实现' }));
    assert.deepEqual(pendingRepositories(db), []);
    const repository = trackedRepositories(db).find(item => item.repository === 'example/paper-compiler');
    assert(repository?.enabled);
    assert.equal(repository.note, '论文的编译器实现');
    assert.equal(repository.paper?.title, '新的 MLIR 编译器');
  } finally { db.close(); }
});

test('career evidence uses the current paper identity and excludes same-day or later works', async () => {
  const author = { id: 'https://openalex.org/A123', display_name: 'Wei Chen', orcid: 'https://orcid.org/0000-0000-0000-000X' };
  const works = [
    { title: 'Existing Compiler', publication_date: '2025-01-01', doi: 'https://doi.org/10.1234/old',
      authorships: [{ author: { id: 'https://openalex.org/A999', display_name: 'Another Author' } }, { author }] },
    { title: 'Experimental study of CO2 hydrate in nanoparticle-based media', publication_date: '2025-01-01',
      doi: 'https://doi.org/10.1234/unrelated', authorships: [{ author }] },
    { title: 'A Parallel Compiler', publication_date: '2025-01-01',
      doi: 'https://doi.org/10.1234/conflict', authorships: [{ raw_author_name: 'Another Name', author }] },
    { title: 'Earlier Compiler', publication_date: '2025-01-01',
      doi: 'https://doi.org/10.1234/affiliation', authorships: [{ institutions: [{id:'other'}], author }] },
    { title: 'Previous Compiler', publication_date: '2025-01-01',
      doi: 'https://doi.org/10.1234/orcid', authorships: [{ raw_orcid:'0000-0000-0000-0010', author }] },
    { title: 'Later Compiler', publication_date: '2026-11-25', doi: 'https://doi.org/10.1234/new', authorships: [{ author }] },
    { title: 'Namesake Compiler', publication_date: '2025-01-01', doi: 'https://doi.org/10.1234/namesake',
      authorships: [{ author: { ...author, id: 'https://openalex.org/A456' } }] },
  ];
  const result = await paperCareer({ id: '2611.10001', title: 'A New Compiler', authors: ['Wei Chen'], firstDate: '2026-11-24' },
    AbortSignal.timeout(1000), async input => {
      const url = new URL(String(input));
      if (url.hostname === 'pub.orcid.org') return Response.json({
        'researcher-urls': { 'researcher-url': [{ url: { value: 'https://example.org/wei' } }] },
      });
      if (url.pathname.includes('/works/https:')) return Response.json({ authorships: [{ institutions: [{id:'here'}], author }] });
      assert.match(url.searchParams.get('filter')!, /A123/);
      return Response.json({ results: works });
    });
  assert.equal(result.gap, undefined);
  assert.equal(result.authors[0].homepage, 'https://example.org/wei');
  assert.deepEqual(result.authors[0].works.map(work => [work.title, work.position]), [['Existing Compiler', 2]]);
});

test('verified author names in bibliographic order survive a prior-work rate limit', async () => {
  const paper = { id: '2612.05654', title: 'A New Parallel Compiler', authors: ['Wei Qiang', 'Gabriele Oliaro'], firstDate: '2026-12-08' };
  const workId = 'https://openalex.org/W7242647184';
  const authors = [
    { id: 'https://openalex.org/A123', display_name: 'Wei Qiang' },
    { id: 'https://openalex.org/A456', display_name: 'Gabriele Oliaro' },
  ];
  const result = await paperCareer(paper, AbortSignal.timeout(1000), async input => {
    const url = new URL(String(input));
    if (url.pathname.includes('/works/https:')) return Response.json({ id: workId, doi: 'https://doi.org/10.48550/arXiv.2612.05654',
      authorships: [{ raw_author_name: 'Qiang, Wei', author: authors[0] }, { raw_author_name: 'Oliaro, Gabriele', author: authors[1] }] });
    if (url.searchParams.get('filter')?.includes('A123')) return Response.json({ results: [{
      title: 'An Earlier Compiler', publication_date: '2025-09-01', doi: 'https://doi.org/10.1234/example', authorships: [{ author: authors[0] }],
    }] });
    assert.match(url.searchParams.get('filter')!, /A456/);
    return new Response(null, { status: 429 });
  }, { representative: true });
  assert.deepEqual(result.identities, paper.authors.map((name, index) => ({ name, authorId: authors[index].id, paper: workId })));
  assert.equal(result.authors[0].works[0].title, 'An Earlier Compiler');
  assert.equal(result.retry, true);
});

test('author identity fallback requires an exact paper anchor and the ordered full byline', async () => {
  const paper = { id: '2612.12345', title: 'A New Parallel Compiler', authors: ['Wei Qiang', 'Gabriele Oliaro'], firstDate: '2026-12-08' };
  const signatures = [
    { raw_author_name: 'Qiang, Wei', author: { id: 'https://openalex.org/A123', display_name: 'Wei Qiang' } },
    { raw_author_name: 'Oliaro, Gabriele', author: { id: 'https://openalex.org/A456', display_name: 'Gabriele Oliaro' } },
  ];
  const read = (results: object[]): typeof fetch => async input => {
    const url = new URL(String(input));
    if (url.pathname.includes('/works/https:')) return new Response(null, { status: 404 });
    return Response.json({ results: url.searchParams.has('search') ? results : [] });
  };
  const work = { id: 'https://openalex.org/W987', title: paper.title,
    primary_location: { landing_page_url: 'https://arxiv.org/abs/' + paper.id + 'v1' }, authorships: signatures };
  const wrongPaper = { ...work, id: 'https://openalex.org/W986', primary_location: { landing_page_url: 'https://arxiv.org/abs/2612.14001' } };
  const wrongByline = { ...work, id: 'https://openalex.org/W985', authorships: [...signatures].reverse() };
  const unresolved = await paperCareer(paper, AbortSignal.timeout(1000), read([wrongPaper, wrongByline]), { representative: true });
  assert.deepEqual(unresolved.identities, []);
  assert.equal(unresolved.awaitingIndex, true);
  const resolved = await paperCareer(paper, AbortSignal.timeout(1000), read([wrongPaper, wrongByline, work]), { representative: true });
  assert.deepEqual(resolved.identities?.map(identity => identity.paper), [work.id, work.id]);

  const doi = '10.1234/parallel-compiler';
  const published = { id: 'https://openalex.org/W984', title: paper.title, doi: 'https://doi.org/' + doi, authorships: signatures };
  const lookup = await paperCareer({ ...paper, doi }, AbortSignal.timeout(1000), read([published]), { representative: true });
  assert.deepEqual(lookup.identities?.map(identity => identity.paper), [published.id, published.id]);
  const unrelated = { ...wrongPaper, doi: published.doi };
  const conflict = await paperCareer({ ...paper, doi }, AbortSignal.timeout(1000), read([unrelated]), { representative: true });
  assert.deepEqual(conflict.identities, []);
});

test('rerun repairs only missing paper fields on the same archived revision', () => {
  const db = openDatabase(':memory:');
  const primary = record('2611.10001', 'A New MLIR Compiler', 'We introduce an MLIR compiler.');
  primary.payload.authors = ['Wei Chen'];
  const issue = '2026-11-24';
  try {
    importDigests(db, { schemaVersion: 1, id: 'repair-test', source: 'daily-collector', entries: [{
      eventId: 'arxiv:2611.10001', eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler/mlir',
      title: '一套新的 MLIR 编译器', reasonToRead: '研究中间表示', targets: [],
      summary: { digest: '保留原日报正文。', problem: '保留研究问题。' },
      primary, references: [], reports: [{ issue, section: 'new' }],
    }] });
    const [row] = listItems(db, 'pending');
    decide(db, { itemId: row.id, action: 'archive', expectedVersion: row.state_version, requestId: 'archive-repair-test' });
    const [job] = pendingPaperRepairs(db, issue).jobs;
    assert(!job.missing.includes('problem'));
    const review = { ...job, sections: { background: '作者曾参与编译器研究。', contributions: '提出一套编译方案。',
      approach: '使用 MLIR 表达计算。', results: '原摘要未报告性能数值。', problem: '无效覆盖' },
      translation: '我们提出一套 MLIR 编译器。', sources: [{ label: '论文原文', url: primary.url }] };
    assert.throws(() => applyPaperRepairs(db, issue, { entries: [{ ...review, originalHash: 'mismatch' }] }), /版本已变化/);
    assert.equal(applyPaperRepairs(db, issue, { entries: [review] }).remaining, 0);
    assert.equal(applyPaperRepairs(db, issue, { entries: [review] }).updated.length, 0);
    assert.equal(listItems(db, 'archived')[0].revision_id, row.revision_id);
    assert.match(String(db.prepare('SELECT data_json FROM entry_edit').get()?.data_json), /保留研究问题/);
  } finally { db.close(); }
});

test('current and historical paper views are narrow while other news and saved archives remain accessible', () => {
  const db = openDatabase(':memory:');
  const make = (id: string, kind: 'paper' | 'release', topicId: string) => ({
    eventId: id, eventKind: kind, revisionKey: '1', topicId, title: id, reasonToRead: 'test', targets: [], summary: { digest: '测试资讯' },
    primary: record(id, id, 'test'), references: [], reports: [{ issue: '2026-11-24', section: 'new' }],
  });
  try {
    const compiler = make('compiler-paper', 'paper', 'compiler');
    compiler.primary.payload = { title: 'A Compiler for Tensor Programs', abstract: 'We present a compiler that transforms tensor programs into native code.' };
    const mislabeled = make('misclassified-runtime', 'paper', 'compiler');
    mislabeled.primary.payload = { title: 'Fast Vector Retrieval', abstract: 'We introduce a runtime vector retrieval engine.' };
    importDigests(db, { schemaVersion: 1, id: 'paper-scope-test', source: 'test', entries: [
      compiler, make('runtime-paper', 'paper', 'runtime'), make('hardware-news', 'release', 'hardware'),
      mislabeled,
    ] });
    assert.deepEqual(listItems(db, 'current').map(item => item.event_id).sort(), ['compiler-paper', 'hardware-news']);
    const all = listItems(db, 'pending');
    const saved = all.find(item => item.event_id === 'runtime-paper')!;
    decide(db, { itemId: saved.id, action: 'archive', expectedVersion: saved.state_version, requestId: 'archive-outside-current-interests' });
    assert.equal(listItems(db, 'archived')[0].event_id, 'runtime-paper');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM event').get()?.count, 4);
  } finally { db.close(); }
});
