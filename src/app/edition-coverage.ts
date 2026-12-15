import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { issueWindow } from '../core/time.js';
import type { Collection } from './publication.js';

export interface EditionCoverage {
  issue: string;
  manifestHash: string;
  collection: Pick<Collection, 'observedAt' | 'coverage'>;
  unselected?: boolean;
}

function hasCoverage(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='edition_coverage'").get());
}

export function coverageManifestForRun(db: DatabaseSync, runId: string) {
  if (!hasCoverage(db)) return undefined;
  const row = db.prepare('SELECT manifest_hash FROM edition_coverage WHERE run_id = ?').get(runId);
  return row && String(row.manifest_hash);
}

export function recordEditionCoverage(db: DatabaseSync, input: EditionCoverage, runId?: string) {
  const { issue, manifestHash, collection, unselected } = input;
  assert(Array.isArray(collection.coverage) && Number.isFinite(Date.parse(collection.observedAt)), 'Invalid collection coverage');
  for (const row of collection.coverage) {
    assert(typeof row?.source === 'string' && row.source.trim() && typeof row.scope === 'string' && row.scope.trim()
      && ['complete', 'partial', 'failed'].includes(row.status), 'Invalid collection scope');
  }
  // Registering the same manifest again must not erase its publication or editorial outcome.
  db.prepare(`INSERT INTO edition_coverage(manifest_hash, issue_date, observed_at_utc, coverage_json, run_id, unselected)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(manifest_hash) DO UPDATE SET
      run_id = COALESCE(edition_coverage.run_id, excluded.run_id),
      unselected = CASE WHEN COALESCE(edition_coverage.run_id, excluded.run_id) IS NOT NULL THEN 0
        ELSE MAX(edition_coverage.unselected, excluded.unselected) END`)
    .run(manifestHash, issue, new Date(collection.observedAt).toISOString(), JSON.stringify(collection.coverage), runId ?? null,
      Number(Boolean(unselected && !runId)));
}

type CoverageRow = {
  source: string;
  scope_key: string;
  status: Collection['coverage'][number]['status'] | 'unknown';
  cursor: string | null;
  error: string | null;
  note?: string;
};

// Read-only clients may still be on the schema preceding edition_coverage.
function attempts(db: DatabaseSync, issue: string) {
  if (hasCoverage(db)) return db.prepare(`SELECT coverage_json, unselected FROM edition_coverage
    WHERE issue_date = ? ORDER BY observed_at_utc, rowid`).all(issue);
  return db.prepare(`SELECT json_extract(m.payload_json, '$.collection.coverage') coverage_json, 0 unselected
    FROM evidence_manifest m JOIN run r ON r.id = m.run_id
    WHERE r.fixture_id = 'daily-candidates' AND r.issue_date = ?
      AND json_type(m.payload_json, '$.collection.coverage') = 'array'
    ORDER BY json_extract(m.payload_json, '$.collection.observedAt'), m.version`).all(issue);
}

export function latestCollectionDate(db: DatabaseSync) {
  const row = hasCoverage(db)
    ? db.prepare('SELECT MAX(issue_date) AS date FROM edition_coverage').get()
    : db.prepare("SELECT MAX(issue_date) AS date FROM run WHERE fixture_id = 'daily-candidates'").get();
  return typeof row?.date === 'string' ? row.date : null;
}

export function editionCoverage(db: DatabaseSync, issue: string, runId?: string) {
  if (!runId) {
    const window = issueWindow(issue);
    const report = db.prepare('SELECT run_id FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?')
      .get(window.timeZone, window.until);
    if (report) runId = String(report.run_id);
  }
  const rows = attempts(db, issue);
  const status = runId ? 'published' : !rows.length ? 'unknown' : rows.at(-1)?.unselected ? 'unselected' : 'collected';
  const scopes = new Map<string, CoverageRow>();
  // A retry usually covers only a subset. Merge by observation time, not import time.
  for (const row of rows) {
    const coverage: Collection['coverage'] = JSON.parse(String(row.coverage_json));
    for (const { source, scope, status, cursor, error, note } of coverage) {
      const key = source === 'x' || source.startsWith('github-') ? scope.toLowerCase() : scope;
      scopes.set(JSON.stringify([source, key]), {
        source, scope_key: scope, status, cursor: cursor ?? null, error: error ?? null, ...(note ? { note } : {}),
      });
    }
  }
  if (scopes.size || !runId) {
    const coverage = [...scopes.values()].sort((a, b) => a.source.localeCompare(b.source) || a.scope_key.localeCompare(b.scope_key));
    return { status, coverage };
  }
  // In digest imports source_run may have been synthesized from selected evidence.
  // It describes which items were imported, not how thoroughly their sources were read.
  const coverage = db.prepare(`SELECT source, scope_key,
      CASE WHEN run_id LIKE 'digest:%' THEN 'unknown' ELSE status END AS status, cursor, error
    FROM source_run WHERE run_id = ? ORDER BY source, scope_key`).all(runId) as CoverageRow[];
  return { status, coverage };
}

export function coverageCounts(rows: CoverageRow[]) {
  const groups = new Map<string, { source: string; status: CoverageRow['status']; scopes: number }>();
  for (const { source, status } of rows) {
    const key = JSON.stringify([source, status]);
    const group = groups.get(key) ?? { source, status, scopes: 0 };
    group.scopes++;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.source.localeCompare(b.source) || a.status.localeCompare(b.status));
}
