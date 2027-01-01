import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { allowedPaperTopic, configuredSources } from '../src/app/daily.js';
import { dailyPaperMatch, loadPaperInterests, paperTopicRules, storePaperRule } from '../src/app/paper-interests.js';
import { hostedReviewBatch, paperReviewCatalog, reviewDirectionIndex } from '../src/app/paper-review.js';
import { openDatabase } from '../src/db/connection.js';

test('compiler interests recall compiler studies and accelerator scheduling without requiring a broad compiler keyword', () => {
  const policy = loadPaperInterests();
  const examples = [
    ['compiler/pgo', 'Control-flow fidelity of SPEC CPU workloads', 'We evaluate the impact of PGO across GCC and LLVM.'],
    ['compiler/hls', 'Retrieval for agentic high-level synthesis optimization', 'We search over synthesis directives.'],
    ['compiler/hw-schedule', 'Hierarchical workload partitioning for NPUs', 'We distribute work between matrix and vector engines.'],
    ['compiler/hw-schedule', 'Wave-aware split selection', 'We tune GPU thread blocks for sequences of different lengths.'],
    ['compiler/ascend', 'Optimizing accelerator kernels', 'We present a self-improving kernel optimizer for Ascend NPUs.'],
    ['compiler/ascend', 'Operator fusion in CANN', 'Our approach fuses adjacent operators.'],
  ];
  for (const [topic, title, abstract] of examples) {
    const match = dailyPaperMatch({ title, abstract }, policy);
    assert(match.eligible && match.topics.includes(topic), title);
    if (title === 'Wave-aware split selection') assert(match.requiresReview && match.crossSentence.length === 1);
  }
  for (const title of [
    'PGO for pose graph optimization', 'Optimizing HLS streaming for video playback',
    'Workload partitioning in hospitals', 'Split selection in regression trees', 'Image classification on Ascend NPUs',
  ]) assert(!dailyPaperMatch({ title, abstract: '' }, policy).eligible, title);
});

test('new compiler directions have editable rules and review scopes, and local overrides survive seeding', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const policy = configuredSources(db).paperTracking!.interests;
  const catalog = reviewDirectionIndex(hostedReviewBatch([], [], paperReviewCatalog(db, policy)).available);
  for (const id of ['compiler/pgo', 'compiler/hls', 'compiler/hw-schedule', 'compiler/ascend']) {
    const direction = catalog.find(d => d.id === id);
    assert(direction?.label && direction.scope && allowedPaperTopic(policy, id), id);
    const { id: _, ...rule } = policy.topics.find(r => r.id === id)!;
    assert.deepEqual(paperTopicRules(new URLSearchParams({
      terms: rule.terms.join('\n'), requiresAny: rule.requiresAny!.join('\n'),
    })), rule);
  }
  const distributed = 'distributed/ascend';
  storePaperRule(db, distributed, distributed, undefined, { enabled: true, terms: ['Ascend'], requiresAny: ['communication'] });
  storePaperRule(db, 'compiler/ascend', 'compiler/ascend', undefined,
    { enabled: false, terms: ['Ascend'], requiresAny: ['kernel optimizer'] });
  seedDatabase(db);
  const custom = loadPaperInterests(db);
  assert(!dailyPaperMatch({ title: 'A kernel optimizer for Ascend NPUs', abstract: '' }, custom).eligible);
  assert.deepEqual(dailyPaperMatch({ title: 'Ascend communication', abstract: '' }, custom).topics, [distributed]);
});
