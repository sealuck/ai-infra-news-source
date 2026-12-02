import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';

export type Namespace = 'x' | 'github-user' | 'github-repo' | 'arxiv-author';
export type Identity = [Namespace, string];
export const watchNamespaces = ['x', 'github-user', 'github-repo', 'arxiv-author'] as const;
interface Proposal {
  name: string;
  reason: string;
  url: string;
  identities: Identity[];
  itemId?: string;
}

function identityKey([namespace, value]: Identity) {
  return [namespace, value.normalize('NFKC').toLowerCase()];
}

export function validIdentity([namespace, value]: Identity) {
  if (namespace === 'arxiv-author') return /^[\p{L}\p{M}][\p{L}\p{M} .’'\-]{1,119}$/u.test(value) && value.includes(' ');
  if (namespace === 'x') return /^[a-z0-9_]{1,15}$/i.test(value);
  if (namespace === 'github-user') return /^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(value);
  return namespace === 'github-repo' && /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(value);
}

function knownIdentity(db: DatabaseSync, identity: Identity) {
  const [namespace, value] = identityKey(identity);
  return db.prepare(`SELECT t.id, t.tracking_enabled FROM watch_identifier i
    JOIN watch_target t ON t.id = i.target_id WHERE i.namespace = ? AND lower(i.value) = ?
    ORDER BY t.tracking_enabled DESC LIMIT 1`).get(namespace, value);
}

function propose(db: DatabaseSync, proposal: Proposal) {
  if (!proposal.identities.length || proposal.identities.some(identity => !validIdentity(identity))) return;
  if (URL.parse(proposal.url)?.protocol !== 'https:') return;
  if (proposal.identities.every(identity => knownIdentity(db, identity))) return;
  const keys = proposal.identities.map(identityKey);
  const id = hash(['follow', ...keys[0]]);
  // Keep one proposal per identity, including previously dismissed proposals.
  const sameIdentity = db.prepare(`SELECT 1 FROM watch_proposal p,
    json_each(CASE WHEN json_valid(p.evidence_ref) THEN p.evidence_ref END, '$.identities') i
    WHERE i.type = 'array' AND json_extract(i.value, '$[0]') = ?
      AND lower(json_extract(i.value, '$[1]')) = ? LIMIT 1`);
  const existing = keys.some(key => sameIdentity.get(...key));
  if (existing) return;
  db.prepare('INSERT INTO watch_proposal (id, reason, evidence_ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(id, proposal.reason, JSON.stringify(proposal));
}

export function seedWatchProposals(db: DatabaseSync) {
  for (const candidate of readJson(join(root, 'config', 'watch-proposals.json')) as Proposal[]) propose(db, candidate);
}

export function proposeArchivedAuthors(db: DatabaseSync, itemId: string, revisionId: string) {
  const revision = db.prepare('SELECT title, primary_topic_id, event_id FROM event_revision WHERE id = ?').get(revisionId);
  if (!revision || !/^(compiler|runtime|distributed|hardware|infra|models)(\/|$)/.test(String(revision.primary_topic_id))) return;
  const sources = db.prepare(`SELECT s.source, s.canonical_url, s.external_id, s.payload_json
    FROM revision_evidence re JOIN source_record s ON s.id = re.source_record_id WHERE re.revision_id = ?
    ORDER BY s.canonical_url`).all(revisionId);
  const eventId = String(revision.event_id);
  const reason = '来自你归档的「' + revision.title + '」。';
  for (const source of sources) {
    const url = String(source.canonical_url);
    const payload = JSON.parse(String(source.payload_json)) as { authors?: unknown; author?: unknown; name?: unknown; verifiedAt?: string };
    if (eventId !== source.source + ':' + source.external_id) continue;
    if (source.source === 'arxiv' && Array.isArray(payload.authors)) {
      for (const author of payload.authors.slice(0, 2)) {
        if (typeof author === 'string') propose(db, { name: author, reason, url, identities: [['arxiv-author', author]], itemId });
      }
    }
    if (typeof payload.author !== 'string') continue;
    const handle = payload.author;
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name : handle;
    const socialAuthor = /^https:\/\/x\.com\/([^/]+)\/status\/\d+$/i.exec(url)?.[1];
    if (source.source === 'x' && payload.verifiedAt && socialAuthor?.toLowerCase() === handle.toLowerCase() &&
      !knownIdentity(db, ['x', handle])?.tracking_enabled) {
      propose(db, { name, reason, url, identities: [['x', handle]], itemId });
    }
    if (source.source === 'github-pr' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i.test(url) &&
      !/(?:bot|actions)$/i.test(handle)) {
      propose(db, { name, reason, url, identities: [['github-user', handle]], itemId });
    }
  }
}

export function listWatchProposals(db: DatabaseSync) {
  return db.prepare(`SELECT id, evidence_ref FROM watch_proposal
    WHERE state = 'pending' AND json_type(CASE WHEN json_valid(evidence_ref) THEN evidence_ref END, '$.identities') = 'array'
    ORDER BY json_extract(evidence_ref, '$.itemId') IS NOT NULL, rowid`).all()
    .map(row => ({ ...JSON.parse(String(row.evidence_ref)) as Proposal, id: String(row.id) }));
}

export function decideWatchProposal(db: DatabaseSync, id: unknown, action: unknown) {
  assert(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), '无效的关注候选');
  assert(action === 'approve' || action === 'skip', '无效的关注操作');
  return transaction(db, () => {
    const candidate = listWatchProposals(db).find(proposal => proposal.id === id);
    assert(candidate, '候选已处理或不存在');
    if (action === 'skip') {
      db.prepare("UPDATE watch_proposal SET state = 'skipped' WHERE id = ?").run(id);
      return;
    }
    const existing = new Set(candidate.identities.flatMap(identity => {
      const row = knownIdentity(db, identity);
      return row ? [String(row.id)] : [];
    }));
    assert(existing.size <= 1, '这些身份已归属不同对象');
    const target = [...existing][0] ?? 'watch:' + id;
    const kind = candidate.identities[0][0] === 'github-repo' ? 'project' : 'person';
    db.prepare(`INSERT INTO watch_target (id, kind, name, tracking_enabled) VALUES (?, ?, ?, 1)
      ON CONFLICT (id) DO UPDATE SET tracking_enabled = 1`).run(target, kind, candidate.name);
    const addIdentity = db.prepare('INSERT INTO watch_identifier VALUES (?, ?, ?, ?)');
    for (const identity of candidate.identities) {
      if (!knownIdentity(db, identity)) addIdentity.run(...identity, target, candidate.url);
    }
    db.prepare("UPDATE watch_proposal SET state = 'approved', approved_target_id = ? WHERE id = ?").run(target, id);
  });
}

export function approvedWatchIdentities(db: DatabaseSync) {
  return db.prepare(`SELECT DISTINCT i.namespace, i.value, t.id AS targetId, t.kind, t.name
    FROM watch_identifier i JOIN watch_target t ON t.id = i.target_id
    JOIN watch_proposal p ON p.approved_target_id = t.id WHERE p.state = 'approved' AND t.tracking_enabled = 1
    ORDER BY i.namespace, i.value`).all().map(row => ({
    namespace: String(row.namespace), value: String(row.value), targetId: String(row.targetId),
    kind: String(row.kind), name: String(row.name),
  }));
}
