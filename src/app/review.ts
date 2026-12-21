import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { hash, parseJson } from '../core/json.js';
import { paperMetadata, type PaperMetadata } from '../core/paper.js';
import { beijingDate, utcInstant } from '../core/time.js';
import { transaction } from '../db/connection.js';
import type { Approval } from './approval.js';
import { saveRecords } from './publication.js';
import { proposeArchivedAuthors } from './watch-proposals.js';
import { proposeArchivedRepositories } from './repository-tracking.js';

const outcomes = {
  archive: { from: ['pending', 'skipped'], to: 'archived' },
  restore: { from: ['archived', 'skipped'], to: 'pending' },
  delete: { from: ['archived'], to: 'deleted' },
} as const;

export type ReviewAction = keyof typeof outcomes;
export function isReviewAction(value: unknown): value is ReviewAction {
  return typeof value === 'string' && Object.hasOwn(outcomes, value);
}

export interface ReviewRequest {
  itemId: string;
  action: ReviewAction;
  expectedVersion: number;
  requestId: string;
  note?: string;
}

type ArchiveSnapshot = Record<string, unknown> & {
  summary: Record<string, unknown>;
  bibliography?: PaperMetadata;
  verification?: Approval['verification'] | 'queued';
};

export interface ArchiveVerificationJob {
  itemId: string;
  decisionId: string;
  revisionId: string;
  eventId: string;
  paper: PaperMetadata;
}

function verifyRequest(value: unknown): ReviewRequest {
  const request = value as ReviewRequest;
  assert(request && typeof request.itemId === 'string' && request.itemId.trim() &&
    typeof request.requestId === 'string' && request.requestId.trim() && request.requestId.length <= 200,
  'itemId and requestId are required');
  assert(isReviewAction(request.action), 'Unknown review action');
  assert(Number.isSafeInteger(request.expectedVersion) && request.expectedVersion >= 0, 'Invalid review version');
  assert(request.note === undefined || (typeof request.note === 'string' && request.note.length <= 1000), 'Invalid review note');
  return request;
}

function archivedSources(db: DatabaseSync, revisionId: string) {
  const evidence = db.prepare(
    'SELECT s.id, s.canonical_url AS url, s.source, s.evidence_hash ' +
    'FROM revision_evidence re JOIN source_record s ON s.id = re.source_record_id ' +
    'WHERE re.revision_id = ? ORDER BY s.canonical_url',
  ).all(revisionId);
  const targets = db.prepare(
    'SELECT t.id, t.name, rt.role FROM revision_target rt JOIN watch_target t ON t.id = rt.target_id ' +
    'WHERE rt.revision_id = ? ORDER BY rt.role, t.id',
  ).all(revisionId);
  return { evidence, targets };
}

function writeArchive(db: DatabaseSync, itemId: string, decisionId: string, at: string, note: string) {
  const item = db.prepare(
    'SELECT r.id AS revision_id, r.event_id, r.title, r.primary_topic_id, r.summary_json, r.reason_to_read, ' +
    'r.published_json, e.first_published_json FROM review_item i JOIN event_revision r ON r.id = i.revision_id ' +
    'JOIN event e ON e.id = r.event_id WHERE i.id = ?',
  ).get(itemId)!;
  const revisionId = String(item.revision_id);
  const summary = parseJson(String(item.summary_json)) as Record<string, unknown>;
  const old = db.prepare('SELECT snapshot_json FROM archive_entry WHERE review_item_id = ?').get(itemId);
  const previous = old && parseJson(String(old.snapshot_json)) as ArchiveSnapshot | undefined;
  const bibliography = previous?.bibliography ?? paperMetadata(db, String(item.event_id), revisionId);
  if (previous?.summary.background) summary.background = previous.summary.background;
  const alreadyVerified = previous?.verification === 'complete' || previous?.verification === 'metadata-only';
  const snapshot: ArchiveSnapshot = {
    eventId: item.event_id, revisionId, title: item.title, topicId: item.primary_topic_id,
    firstPublished: parseJson(String(item.first_published_json)), published: parseJson(String(item.published_json)),
    summary, reasonToRead: item.reason_to_read, ...archivedSources(db, revisionId), note,
    ...(bibliography ? { bibliography, verification: alreadyVerified ? previous.verification : 'queued' } : {}),
  };
  db.prepare(
    'INSERT INTO archive_entry VALUES (?, ?, ?, ?, ?) ON CONFLICT (review_item_id) DO UPDATE SET ' +
    'decision_id = excluded.decision_id, archived_at_utc = excluded.archived_at_utc, ' +
    'archive_date = excluded.archive_date, snapshot_json = excluded.snapshot_json',
  ).run(itemId, decisionId, at, beijingDate(at), JSON.stringify(snapshot));
}

function deleteArchivedContent(db: DatabaseSync, itemId: string, revisionId: string) {
  db.prepare('DELETE FROM archive_entry WHERE review_item_id = ?').run(itemId);
  db.prepare('DELETE FROM paper_reading WHERE revision_id = ?').run(revisionId);
  db.prepare('DELETE FROM entry_comment WHERE revision_id = ?').run(revisionId);
  db.prepare('DELETE FROM entry_target WHERE revision_id = ?').run(revisionId);
  db.prepare('DELETE FROM entry_edit WHERE revision_id = ?').run(revisionId);
  db.prepare(
    'DELETE FROM entry_label WHERE event_id = (SELECT event_id FROM event_revision WHERE id = ?) ' +
    "AND NOT EXISTS (SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id " +
    "WHERE r.event_id = entry_label.event_id AND i.state <> 'deleted')",
  ).run(revisionId);
}

export function applyReviewDecision(db: DatabaseSync, candidate: unknown, at: string) {
  const request = verifyRequest(candidate);
  const note = request.note ?? '';
  const requestHash = hash([request.action, request.expectedVersion, note]);
  const { from, to: state } = outcomes[request.action];
  const version = request.expectedVersion + 1;
  const existing = db.prepare('SELECT id, request_hash FROM review_decision WHERE review_item_id = ? AND request_id = ?')
    .get(request.itemId, request.requestId);
  if (existing) {
    assert(existing.request_hash === requestHash, 'Request ID already used with different input');
    return { itemId: request.itemId, decisionId: String(existing.id), state, version };
  }

  const item = db.prepare('SELECT revision_id, state, state_version FROM review_item WHERE id = ?').get(request.itemId);
  assert(item, 'Unknown review item');
  assert(item.state_version === request.expectedVersion, 'Stale review version; reload the item');
  assert(from.some(state => state === item.state),
    request.action === 'restore' ? 'Only archived or skipped items can be restored'
      : from[0] === 'pending' ? 'Item has already been reviewed' : 'Item is not archived');

  const id = hash([request.itemId, request.requestId]);
  db.prepare('INSERT INTO review_decision VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, request.itemId, request.requestId, requestHash, request.expectedVersion, request.action, at, note);
  db.prepare('UPDATE review_item SET state = ?, state_version = ? WHERE id = ?').run(state, version, request.itemId);
  if (request.action === 'archive') {
    writeArchive(db, request.itemId, id, at, note);
    proposeArchivedAuthors(db, request.itemId, String(item.revision_id));
    proposeArchivedRepositories(db, String(item.revision_id));
  }
  if (request.action === 'delete') deleteArchivedContent(db, request.itemId, String(item.revision_id));

  return { itemId: request.itemId, decisionId: id, state, version };
}

export function decide(db: DatabaseSync, request: ReviewRequest, now = new Date().toISOString()) {
  return transaction(db, () => applyReviewDecision(db, request, utcInstant(now)));
}

export function decideBatch(db: DatabaseSync, requests: unknown[]) {
  const at = new Date().toISOString();
  return transaction(db, () => requests.map(request => {
    db.exec('SAVEPOINT review_request');
    try {
      const result = applyReviewDecision(db, request, at);
      db.exec('RELEASE review_request');
      return { ok: true as const, ...result };
    } catch (error) {
      db.exec('ROLLBACK TO review_request; RELEASE review_request');
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

export function queuedArchiveVerifications(db: DatabaseSync, limit: number): ArchiveVerificationJob[] {
  return db.prepare(
    'SELECT i.id, a.decision_id, r.id AS revision_id, r.event_id, a.snapshot_json FROM archive_entry a ' +
    'JOIN review_item i ON i.id = a.review_item_id JOIN event_revision r ON r.id = i.revision_id ' +
    "WHERE i.state = 'archived' AND json_extract(a.snapshot_json, '$.verification') = 'queued' " +
    'ORDER BY a.archived_at_utc, a.review_item_id LIMIT ?',
  ).all(limit).map(row => ({
    itemId: String(row.id), decisionId: String(row.decision_id), revisionId: String(row.revision_id),
    eventId: String(row.event_id), paper: (parseJson(String(row.snapshot_json)) as ArchiveSnapshot).bibliography!,
  }));
}

export function finishArchiveVerification(db: DatabaseSync, job: ArchiveVerificationJob, approval: Approval, inTransaction = false) {
  const finish = () => {
    const row = db.prepare(
      'SELECT a.snapshot_json FROM archive_entry a JOIN review_item i ON i.id = a.review_item_id ' +
      "WHERE i.state = 'archived' AND i.id = ? AND a.decision_id = ? AND json_extract(a.snapshot_json, '$.verification') = 'queued'",
    ).get(job.itemId, job.decisionId);
    if (!row) return;
    const snapshot = parseJson(String(row.snapshot_json)) as ArchiveSnapshot;
    if (approval.records.length) {
      const publication = db.prepare(
        'SELECT r.run_id FROM daily_report_item i JOIN daily_report r ON r.id = i.report_id WHERE i.revision_id = ? LIMIT 1',
      ).get(job.revisionId);
      assert(typeof publication?.run_id === 'string', 'Published revision has no originating report');
      const saved = saveRecords(db, publication.run_id, {
        observedAt: new Date().toISOString(), records: approval.records, coverage: [],
      });
      for (const source of saved.values()) {
        db.prepare('INSERT INTO revision_evidence VALUES (?, ?) ON CONFLICT DO NOTHING').run(job.revisionId, source.id);
        db.prepare('INSERT INTO event_evidence VALUES (?, ?) ON CONFLICT DO NOTHING').run(job.eventId, source.id);
      }
      for (const organization of approval.organizationIds) {
        db.prepare("INSERT INTO revision_target VALUES (?, ?, 'organization') ON CONFLICT DO NOTHING").run(job.revisionId, organization);
      }
      Object.assign(snapshot, archivedSources(db, job.revisionId));
    }
    if (approval.background) snapshot.summary.background = { ...snapshot.summary.background as object, ...approval.background };
    snapshot.verification = approval.verification;
    db.prepare('UPDATE archive_entry SET snapshot_json = ? WHERE review_item_id = ?').run(JSON.stringify(snapshot), job.itemId);
  };
  if (inTransaction) finish();
  else transaction(db, finish);
}
