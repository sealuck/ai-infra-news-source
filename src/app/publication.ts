import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { paperReferenceDate } from '../core/paper.js';
import { compareTime, effectiveDate, issueWindow, sectionFor } from '../core/time.js';
import type { TimeEvidence } from '../core/time.js';

export interface SourceRecord {
  source: string;
  scope: string;
  externalId: string;
  revisionKey: string;
  url: string;
  published: TimeEvidence;
  submitted: TimeEvidence | null;
  payload: Record<string, unknown>;
}

// arXiv's scheduled RSS batch belongs to (from, until], even when the
// announcement is exactly at the cutoff. Other timestamps remain [from, until).
export function recordSection(record: SourceRecord, window: ReturnType<typeof issueWindow>) {
  if (record.source !== 'arxiv' || record.payload.windowBasis !== 'announcement' || !record.payload.rssAnnouncement)
    return sectionFor(record.published, window);
  const rss = record.payload.rssAnnouncement as { announced: string; type: string; url: string };
  assert(record.revisionKey === 'v1' && rss.type === 'new' && rss.url?.startsWith('https://rss.arxiv.org/rss/')
    && record.published.precision === 'instant' && record.published.utc === rss.announced
    && (record.submitted === null
      ? paperReferenceDate(record.payload, record.revisionKey).dateBasis === 'announcement'
        && /^\d{4}\.\d{4,5}$/.test(record.externalId) && record.url === 'https://arxiv.org/abs/' + record.externalId + 'v1'
        && Array.isArray(record.payload.authors) && record.payload.authors.length > 0
        && record.payload.authors.every(name => typeof name === 'string' && name.trim())
      : record.submitted?.precision === 'instant' && record.submitted.utc <= rss.announced
        && record.submitted.utc < window.until), 'Invalid first arXiv announcement');
  return rss.announced > window.until ? 'future' : rss.announced > window.from ? 'new' : 'recent';
}
export interface Collection {
  metrics?: { seconds: number; requests: Record<string, number>; retries: Record<string, number> };
  observedAt: string;
  records: { alias: string; record: SourceRecord }[];
  coverage: { source: string; scope: string; status: 'complete' | 'partial' | 'failed'; cursor: string | null; error: string | null; note?: string;
    progress?: { group: string; page: number; fallback: boolean; switched?: boolean; done: boolean; stalled: number } }[];
}
export interface RevisionDecision {
  kind: 'new_event' | 'material_revision';
  eventId: string;
  eventKind: 'paper' | 'release' | 'technical_update';
  revisionKey: string;
  previousKey?: string;
  topicId: string;
  title: string;
  reasonToRead: string;
  evidence: string[];
  targets: { id: string; role: 'author' | 'organization' | 'project' }[];
  summary: Record<string, unknown>;
}
export type Decision = RevisionDecision | { kind: 'add_evidence'; eventId: string; evidence: string[] };
// Digest imports may arrive out of order. Live and replay decisions must still supply their predecessor.
type ImportedPaper = Omit<RevisionDecision, 'kind'> & { kind: 'import_arxiv_version' };

function requiredText(value: unknown, field: string): asserts value is string {
  assert(typeof value === 'string' && value.trim(), 'Missing ' + field);
}

export function recordId(record: SourceRecord) {
  return hash([record.source, record.externalId, record.revisionKey]);
}

function scopeId(runId: string, scope: { source: string; scope: string }) {
  return hash([runId, scope.source, scope.scope]);
}

export function saveRecords(db: DatabaseSync, runId: string, input: Collection) {
  const addScope = db.prepare('INSERT INTO source_run (id, run_id, source, scope_key, status) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING');
  const updateScope = db.prepare('UPDATE source_run SET status = ?, cursor = ?, error = ? WHERE id = ?');
  const addRecord = db.prepare('INSERT INTO source_record (id, source, external_id, revision_key, canonical_url, published_json, submitted_json, payload_json, evidence_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, external_id, revision_key) DO NOTHING');
  const observe = db.prepare('INSERT INTO source_observation VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const aliases = new Map<string, { id: string; record: SourceRecord }>();

  for (const { alias, record } of input.records) {
    requiredText(record.source, 'source');
    requiredText(record.externalId, 'externalId');
    requiredText(record.revisionKey, 'revisionKey');
    const scope = scopeId(runId, record);
    const id = recordId(record);
    addScope.run(scope, runId, record.source, record.scope, 'complete');
    addRecord.run(id, record.source, record.externalId, record.revisionKey, record.url,
      JSON.stringify(record.published), record.submitted ? JSON.stringify(record.submitted) : null,
      JSON.stringify(record.payload), hash(record.payload));
    observe.run(scope, id, input.observedAt);
    aliases.set(alias, { id, record });
  }

  for (const entry of input.coverage) {
    const id = scopeId(runId, entry);
    addScope.run(id, runId, entry.source, entry.scope, entry.status);
    updateScope.run(entry.status, entry.cursor, entry.error, id);
  }
  return aliases;
}

function arxivPosition(db: DatabaseSync, eventId: string, version: string) {
  const number = (key: string) => {
    assert(/^v[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key.slice(1))), 'Invalid arXiv version: ' + key);
    return Number(key.slice(1));
  };
  const incoming = number(version);
  const revisions = db.prepare('SELECT id, revision_key, previous_revision_id FROM event_revision WHERE event_id = ?')
    .all(eventId).map(row => ({ id: String(row.id), previous: row.previous_revision_id, n: number(String(row.revision_key)) }))
    .sort((a, b) => a.n - b.n);
  assert(revisions.every((row, index) => row.previous === (revisions[index - 1]?.id ?? null)), 'Inconsistent revision history: ' + eventId);
  const previous = revisions.findLast(r => r.n < incoming);
  const next = revisions.find(r => r.n > incoming);
  return { previous: previous?.id ?? null, next: next?.id };
}

export function applyDecision(
  db: DatabaseSync,
  decision: Decision | ImportedPaper,
  aliases: ReturnType<typeof saveRecords>,
  window: ReturnType<typeof issueWindow>,
) {
  requiredText(decision.eventId, 'eventId');
  assert(decision.evidence.length > 0, 'Decision must cite at least one reviewed record');
  const evidence = [...new Set(decision.evidence)].map(alias => {
    const entry = aliases.get(alias);
    assert(entry, 'Decision references a record absent from this run: ' + alias);
    assert(recordSection(entry.record, window) !== 'future', 'Evidence is after the issue cutoff: ' + alias);
    return entry;
  });
  const addEventEvidence = db.prepare('INSERT INTO event_evidence VALUES (?, ?) ON CONFLICT DO NOTHING');
  const event = db.prepare('SELECT kind FROM event WHERE id = ?').get(decision.eventId);
  if (decision.kind === 'add_evidence') {
    assert(event, 'Historical event not found: ' + decision.eventId);
    for (const item of evidence) addEventEvidence.run(decision.eventId, item.id);
    return null;
  }

  assert(decision.kind === 'new_event' || decision.kind === 'material_revision' || decision.kind === 'import_arxiv_version',
    'Unsupported fixture decision');
  requiredText(decision.revisionKey, 'revisionKey');
  requiredText(decision.title, 'title');
  requiredText(decision.topicId, 'topicId');
  requiredText(decision.reasonToRead, 'reasonToRead');
  assert(decision.summary && typeof decision.summary === 'object' && !Array.isArray(decision.summary), 'Invalid summary');
  const existing = db.prepare(`
    SELECT r.title, r.primary_topic_id, r.reason_to_read, r.summary_json, previous.revision_key AS previous_key
    FROM event_revision r LEFT JOIN event_revision previous ON previous.id = r.previous_revision_id
    WHERE r.event_id = ? AND r.revision_key = ?
  `).get(decision.eventId, decision.revisionKey);
  if (existing) {
    assert(event?.kind === decision.eventKind, 'Conflicting event kind');
    assert(existing.title === decision.title && existing.primary_topic_id === decision.topicId
      && existing.reason_to_read === decision.reasonToRead
      && existing.previous_key === (decision.previousKey ?? null), 'Revision key already has another assessment');
    assert.deepEqual(JSON.parse(String(existing.summary_json)), decision.summary, 'Revision key already has another summary');
    for (const item of evidence) addEventEvidence.run(decision.eventId, item.id);
    return null;
  }

  let previousId: string | null = null;
  let nextId: string | undefined;
  if (decision.kind === 'import_arxiv_version') {
    const source = evidence[0].record;
    assert(db.isTransaction && decision.eventKind === 'paper' && (!event || event.kind === 'paper') && source.source === 'arxiv'
      && decision.eventId === 'arxiv:' + source.externalId && decision.revisionKey === source.revisionKey,
    'Imported arXiv paper must match its source and version');
    const position = arxivPosition(db, decision.eventId, decision.revisionKey);
    previousId = position.previous;
    nextId = position.next;
    // Release the unique predecessor slot before splicing a historical version into the chain.
    if (nextId) db.prepare('UPDATE event_revision SET previous_revision_id = NULL WHERE id = ?').run(nextId);
  } else if (decision.kind === 'new_event') {
    assert(!event && decision.previousKey === undefined, 'Event already exists: ' + decision.eventId);
  } else {
    assert(event?.kind === decision.eventKind, 'Unknown event or changed event kind');
    requiredText(decision.previousKey, 'previousKey');
    const previous = db.prepare(`
      SELECT id FROM event_revision AS base
      WHERE event_id = ? AND revision_key = ?
        AND NOT EXISTS (SELECT 1 FROM event_revision WHERE previous_revision_id = base.id)
    `).get(decision.eventId, decision.previousKey);
    assert(typeof previous?.id === 'string', 'Material revision requires the current predecessor');
    previousId = previous.id;
  }

  const earliest = evidence.map(item => item.record).sort((a, b) => compareTime(a.published, b.published))[0];
  const published = earliest.published;
  const publishedJson = JSON.stringify(published);
  const id = hash([decision.eventId, decision.revisionKey]);
  if (!event) db.prepare('INSERT INTO event VALUES (?, ?, ?)').run(decision.eventId, decision.eventKind, publishedJson);
  db.prepare(`
    INSERT INTO event_revision
      (id, event_id, revision_key, previous_revision_id, primary_topic_id, title, summary_json, reason_to_read, published_json, public_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, decision.eventId, decision.revisionKey, previousId, decision.topicId, decision.title,
    JSON.stringify(decision.summary), decision.reasonToRead, publishedJson, effectiveDate(published));
  if (nextId) {
    db.prepare('UPDATE event_revision SET previous_revision_id = ? WHERE id = ?').run(id, nextId);
    if (!previousId) db.prepare('UPDATE event SET first_published_json = ? WHERE id = ?').run(publishedJson, decision.eventId);
  }

  const addRevisionEvidence = db.prepare('INSERT INTO revision_evidence VALUES (?, ?) ON CONFLICT DO NOTHING');
  for (const item of evidence) {
    addEventEvidence.run(decision.eventId, item.id);
    addRevisionEvidence.run(id, item.id);
  }
  const addTarget = db.prepare('INSERT INTO revision_target VALUES (?, ?, ?)');
  for (const target of decision.targets) addTarget.run(id, target.id, target.role);
  db.prepare('INSERT INTO review_item (id, revision_id) VALUES (?, ?)').run(id, id);
  return { eventId: decision.eventId, revisionId: id, section: recordSection(earliest, window) };
}
