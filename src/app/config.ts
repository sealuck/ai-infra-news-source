import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';
import { seedWatchProposals } from './watch-proposals.js';
import { seedTrackedRepositories } from './repository-tracking.js';

interface Topic {
  id: string;
  parentId: string | null;
  label: string;
}
interface Seed {
  targets: { id: string; kind: string; name: string; trackingEnabled: boolean }[];
  identifiers: { targetId: string; namespace: string; value: string; sourceUrl: string }[];
  relations: { id: string; fromTargetId: string; toTargetId: string; kind: string; role: string; sourceUrl: string }[];
}

export function seedDatabase(db: DatabaseSync) {
  const topics = readJson(join(root, 'config', 'topics.json')) as Topic[];
  const seed = readJson(join(root, 'config', 'watchlist.seed.json')) as Seed;
  const byId = new Map(topics.map(topic => [topic.id, topic]));
  assert.equal(byId.size, topics.length, 'Duplicate topic ID');
  const inserted = new Set<string>();

  transaction(db, () => {
    const topicInsert = db.prepare('INSERT INTO topic (id, parent_id, label) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET parent_id = excluded.parent_id, label = excluded.label');
    function addTopic(topic: Topic, visited: Set<string>) {
      if (inserted.has(topic.id)) return;
      assert(!visited.has(topic.id), 'Topic tree contains a cycle: ' + topic.id);
      visited.add(topic.id);
      if (topic.parentId !== null) {
        const parent = byId.get(topic.parentId);
        assert(parent, 'Unknown parent topic: ' + topic.parentId);
        addTopic(parent, visited);
      }
      topicInsert.run(topic.id, topic.parentId, topic.label);
      inserted.add(topic.id);
    }
    for (const topic of topics) addTopic(topic, new Set());

    seedTrackedRepositories(db);
    const insertTarget = db.prepare('INSERT INTO watch_target VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING');
    for (const item of seed.targets) insertTarget.run(item.id, item.kind, item.name, Number(item.trackingEnabled));

    const insertIdentifier = db.prepare(`INSERT INTO watch_identifier SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM watch_target_setting WHERE target_id = ?)
      ON CONFLICT (namespace, value) DO NOTHING`);
    for (const item of seed.identifiers) insertIdentifier.run(item.namespace, item.value, item.targetId, item.sourceUrl, item.targetId);

    const insertRelation = db.prepare('INSERT INTO watch_relation (id, from_target_id, to_target_id, kind, role, source_url) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING');
    for (const item of seed.relations) insertRelation.run(item.id, item.fromTargetId, item.toTargetId, item.kind, item.role, item.sourceUrl);
    seedWatchProposals(db);
  });
}
