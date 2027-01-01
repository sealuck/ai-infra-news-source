import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { allowedPaperTopic, configuredSources } from '../src/app/daily.js';
import { dailyPaperMatch, loadPaperInterests, storePaperRule } from '../src/app/paper-interests.js';
import { hostedReviewBatch, paperReviewCatalog, reviewDirectionIndex } from '../src/app/paper-review.js';
import { openDatabase } from '../src/db/connection.js';

test('local distributed rules reach review and publication without sharing unrelated settings', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const id = 'distributed/ascend';
  assert(!allowedPaperTopic(loadPaperInterests(db), id));
  const rule = { enabled: true, terms: ['Ascend', 'HCCL', 'notInThisPaper'], requiresAny: ['communication', 'parallelism'] };
  storePaperRule(db, id, id, undefined, rule);
  const policy = configuredSources(db).paperTracking!.interests;
  assert(allowedPaperTopic(policy, id));
  assert(!dailyPaperMatch({ title: 'A model for translation', abstract: 'We train on Ascend devices.' }, policy).eligible);
  const paper = { title: 'Expert parallelism for language models', abstract: 'We implement a new dispatch protocol on Ascend.' };
  const match = dailyPaperMatch(paper, policy);
  assert(match.eligible && match.requiresReview);
  assert.deepEqual(match.topics, [id]);
  const input = hostedReviewBatch([{ alias: 'a', ...paper, topics: match.topics, terms: match.terms }],
    [], paperReviewCatalog(db, policy));
  const direction = reviewDirectionIndex(input.available).find(d => d.id === id);
  assert.equal(direction?.label, '昇腾分布式系统');
  assert.match(direction?.scope ?? '', /昇腾/);
  assert.deepEqual(direction?.groups[0].keywords, ['Ascend']);
  storePaperRule(db, id, id, undefined, { ...rule, enabled: false });
  assert(!allowedPaperTopic(loadPaperInterests(db), id));
});
