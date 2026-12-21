import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { openDatabase, transaction } from '../db/connection.js';
import { beijingDate, issueWindow } from '../core/time.js';
import { publicSourceUrl } from './public-feed.js';
import { paperAwardsForEvidence, paperAwardsFromByline, storedPaperAuthorEvidence, verifiedPaperAwards } from './paper-credits.js';
import { paperSignature, readPaperReading } from './paper-reading.js';
import { paperMetadata } from '../core/paper.js';
import { hasPaperDirections } from './paper-interests.js';

export function publicSnapshot(path: string, from: string, through: string, { includeArchives = true, includeLabels }: {
  includeArchives?: boolean; includeLabels?: boolean;
} = {}) {
  const start = issueWindow(from);
  const end = issueWindow(through);
  assert(start.until <= end.until, 'Invalid public edition range');
  const source = new DatabaseSync(path, { readOnly: true });
  const snapshot = openDatabase(':memory:');
  try {
    source.exec('PRAGMA busy_timeout = 5000; BEGIN');
    const reports = source.prepare(`SELECT id, cutoff_utc FROM daily_report
      WHERE time_zone = ? AND cutoff_utc BETWEEN ? AND ? ORDER BY cutoff_utc`).all(start.timeZone, start.until, end.until);
    assert(reports.length, 'No published editions in the selected date range');
    const reportIds = JSON.stringify(reports.map(report => report.id));
    const items = source.prepare('SELECT * FROM daily_report_item WHERE report_id IN (SELECT value FROM json_each(?))').all(reportIds);
    const archived = includeArchives ? source.prepare(`SELECT r.event_id, i.revision_id, a.decision_id, a.archived_at_utc, a.archive_date
      FROM archive_entry a JOIN review_item i ON i.id = a.review_item_id
      JOIN event_revision r ON r.id = i.revision_id JOIN review_decision d ON d.id = a.decision_id
      WHERE i.state = 'archived' ORDER BY d.rowid`).all() : [];
    const revisionIds = JSON.stringify([...new Set([...items, ...archived].map(item => item.revision_id))]);
    const eventIds = JSON.stringify([...new Set([...items, ...archived].map(item => item.event_id))]);
    const inSet = ' IN (SELECT value FROM json_each(?))';
    const insertRows = (table: string, rows: Record<string, SQLInputValue>[]) => {
      if (!rows.length) return;
      const insert = snapshot.prepare('INSERT INTO ' + table + ' VALUES (' + Object.keys(rows[0]).map(() => '?').join(', ') + ')');
      for (const row of rows) insert.run(...Object.values(row));
    };
    const select = (sql: string, ...params: SQLInputValue[]) => source.prepare(sql).all(...params);

    transaction(snapshot, () => {
      insertRows('topic', includeArchives ? select('SELECT id, parent_id, label FROM topic ORDER BY length(id)') : select(`
        WITH RECURSIVE used(id, parent_id, label) AS (
          SELECT t.id, t.parent_id, t.label FROM topic t JOIN event_revision r ON r.primary_topic_id = t.id WHERE r.id${inSet}
          UNION SELECT t.id, t.parent_id, t.label FROM topic t JOIN used child ON child.parent_id = t.id
        ) SELECT * FROM used ORDER BY length(id)`, revisionIds));
      // Only the public topic hierarchy is needed, never settings or whether
      // a particular rule is still active. Older read-only sources predate it.
      if (hasPaperDirections(source)) {
        const ids = JSON.stringify(snapshot.prepare('SELECT id FROM topic').all().map(row => row.id));
        insertRows('paper_direction_rule', select(`SELECT topic_id, direction_id, 0 AS removed
          FROM paper_direction_rule WHERE topic_id <> direction_id AND topic_id${inSet}`, ids));
      }
      insertRows('event', select('SELECT * FROM event WHERE id' + inSet, eventIds));
      const reviews = new Map(source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_paper_review'").get()
        ? select('SELECT * FROM public_paper_review WHERE revision_id' + inSet, revisionIds).map(row => [row.revision_id, row])
        : []);
      const revisions = select(`SELECT id, event_id, revision_key,
        CASE WHEN previous_revision_id${inSet} THEN previous_revision_id END AS previous_revision_id,
        primary_topic_id, title, summary_json, reason_to_read, published_json, public_date
        FROM event_revision WHERE id${inSet}
        ORDER BY CASE WHEN event_id LIKE 'arxiv:%' THEN CAST(substr(revision_key, 2) AS INTEGER) END, rowid`, revisionIds, revisionIds);
      const readings = select('SELECT revision_id, evidence_json, NULL AS retry_after_utc, NULL AS last_error FROM paper_reading WHERE revision_id' + inSet, revisionIds);
      const awards = verifiedPaperAwards(source);
      for (const revision of revisions) {
        if (!String(revision.event_id).startsWith('arxiv:')) continue;
        const released = reviews.get(revision.id);
        if (released) {
          revision.title = released.title;
          revision.summary_json = released.summary_json;
        }
        const summary = JSON.parse(String(revision.summary_json));
        const eventId = String(revision.event_id);
        const revisionId = String(revision.id);
        const reading = readPaperReading(source, revisionId)?.evidence;
        const evidence = storedPaperAuthorEvidence(summary.authorEvidence, reading?.authorEvidence);
        const metadata = reading?.metadata;
        const stored = metadata?.firstDate ? null : paperMetadata(source, eventId, revisionId);
        const date = metadata?.firstDate ?? stored?.date;
        const { byline } = paperSignature(reading);
        const authorAwards = [
          ...paperAwardsForEvidence(evidence, awards),
          ...(date && byline.length ? paperAwardsFromByline(eventId, date, metadata?.authors ?? stored?.authors ?? [], byline, evidence, awards) : []),
        ];
        if (authorAwards.length) revision.summary_json = JSON.stringify({ ...summary,
          authorAwards: [...(Array.isArray(summary.authorAwards) ? summary.authorAwards : []), ...authorAwards] });
      }
      insertRows('event_revision', revisions);
      if (source.prepare("SELECT 1 FROM sqlite_schema WHERE name='entry_figure'").get()) {
        const figures = select('SELECT revision_id, source_url, image_url, description, digest, format, width, height, bytes FROM entry_figure WHERE revision_id' + inSet, revisionIds);
        insertRows('entry_figure', figures.filter(f => publicSourceUrl(String(f.source_url)) === f.source_url
          && publicSourceUrl(String(f.image_url)) === f.image_url && /^[a-f0-9]{64}$/.test(String(f.digest))));
      }
      const review = snapshot.prepare('INSERT INTO review_item (id, revision_id) VALUES (?, ?)');
      for (const revision of revisions) review.run(revision.id, revision.id);
      const markArchived = snapshot.prepare("UPDATE review_item SET state = 'archived', state_version = 1 WHERE id = ?");
      const decision = snapshot.prepare("INSERT INTO review_decision VALUES (?, ?, 'public-archive', '', 0, 'archive', ?, '')");
      const archive = snapshot.prepare("INSERT INTO archive_entry VALUES (?, ?, ?, ?, '{}')");
      for (const row of archived) {
        markArchived.run(row.revision_id);
        decision.run(row.decision_id, row.revision_id, row.archived_at_utc);
        archive.run(row.revision_id, row.decision_id, row.archived_at_utc, row.archive_date);
      }
      if (includeLabels !== false) {
        const labelEventIds = includeLabels ? eventIds : JSON.stringify([...new Set(archived.map(row => row.event_id))]);
        insertRows('entry_label', select('SELECT * FROM entry_label WHERE event_id' + inSet, labelEventIds));
      }

      const run = snapshot.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?)');
      const report = snapshot.prepare('INSERT INTO daily_report VALUES (?, ?, ?, ?)');
      for (const row of reports) {
        const cutoff = String(row.cutoff_utc);
        const issue = beijingDate(cutoff);
        const window = issueWindow(issue);
        run.run(row.id, 'public-preview', issue, window.timeZone, window.from, cutoff);
        report.run(row.id, row.id, window.timeZone, cutoff);
      }
      insertRows('daily_report_item', items);

      const evidence = select(`SELECT DISTINCT s.id, s.source, s.external_id, s.revision_key, s.canonical_url,
        s.published_json, s.submitted_json, json_object('digestLabel', json_extract(s.payload_json, '$.digestLabel'),
          'title', json_extract(s.payload_json, '$.title'), 'abstract', json_extract(s.payload_json, '$.abstract'),
          'authors', json_extract(s.payload_json, '$.authors'), 'history', json_extract(s.payload_json, '$.history')) AS payload_json,
        s.evidence_hash FROM source_record s JOIN revision_evidence e ON e.source_record_id = s.id
        WHERE e.revision_id${inSet}`, revisionIds).flatMap(row => {
        const url = publicSourceUrl(String(row.canonical_url));
        return url ? [{ id: row.id, ...row, canonical_url: url }] : [];
      });
      const sourceIds = JSON.stringify(evidence.map(row => row.id));
      insertRows('source_record', evidence);
      insertRows('revision_evidence', select('SELECT * FROM revision_evidence WHERE revision_id' + inSet + ' AND source_record_id' + inSet, revisionIds, sourceIds));
      snapshot.exec(`INSERT INTO event_evidence SELECT DISTINCT r.event_id, e.source_record_id
        FROM event_revision r JOIN revision_evidence e ON e.revision_id = r.id`);
      insertRows('paper_reading', readings);
      insertRows('paper_abstract_translation', select('SELECT * FROM paper_abstract_translation WHERE revision_id' + inSet, revisionIds));

      insertRows('watch_target', select(`SELECT DISTINCT t.id, t.kind, t.name, 0 AS tracking_enabled FROM watch_target t
        JOIN revision_target r ON r.target_id = t.id WHERE r.revision_id${inSet}`, revisionIds));
      insertRows('revision_target', select('SELECT * FROM revision_target WHERE revision_id' + inSet, revisionIds));
    });
    snapshot.exec('PRAGMA query_only = ON');
    return snapshot;
  } catch (error) {
    snapshot.close();
    throw error;
  } finally {
    source.close();
  }
}
