import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { issueWindow } from '../core/time.js';
import { loadIssue, type Fixture } from '../collectors/replay.js';
import { transaction } from '../db/connection.js';
import { seedDatabase } from './config.js';
import { getReport } from './queries.js';
import { applyDecision, recordId, saveRecords } from './publication.js';

export function replay(db: DatabaseSync, fixture: Fixture, issue: string) {
  const window = issueWindow(issue);
  const input = loadIssue(fixture, issue);
  seedDatabase(db);
  const runId = fixture.id + ':' + issue;
  const manifest = {
    window,
    observedAt: input.observedAt,
    records: input.records.map(({ alias, record }) => ({ alias, id: recordId(record), hash: hash(record) })),
    coverage: input.coverage,
  };
  const manifestHash = hash(manifest);
  const assessment = { schemaVersion: 1, runId, manifestHash, decisions: input.decisions };
  const assessmentHash = hash(assessment);

  transaction(db, () => {
    const previous = db.prepare(`
      SELECT r.run_id, a.assessment_hash FROM daily_report r
      JOIN assessment_record a ON a.run_id = r.run_id
      WHERE r.time_zone = ? AND r.cutoff_utc = ?
    `).get(window.timeZone, window.until);
    if (previous) {
      assert(previous.run_id === runId && previous.assessment_hash === assessmentHash,
        'Issue already published with a different fixture, evidence or assessment');
      return;
    }

    db.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?)').run(runId, fixture.id, issue, window.timeZone, window.from, window.until);
    const aliases = saveRecords(db, runId, input);
    db.prepare('INSERT INTO evidence_manifest VALUES (?, 1, ?, ?)').run(runId, manifestHash, JSON.stringify(manifest));
    db.prepare('INSERT INTO assessment_record VALUES (?, ?, ?, 1, ?)').run(runId, manifestHash, assessmentHash, JSON.stringify(assessment));

    db.prepare('INSERT INTO daily_report VALUES (?, ?, ?, ?)').run(runId, runId, window.timeZone, window.until);
    const addReportItem = db.prepare('INSERT INTO daily_report_item VALUES (?, ?, ?, ?, ?)');
    let rank = 0;
    for (const decision of input.decisions) {
      const item = applyDecision(db, decision, aliases, window);
      if (item) addReportItem.run(runId, item.eventId, item.revisionId, ++rank, item.section);
    }
  });

  return getReport(db, issue);
}
