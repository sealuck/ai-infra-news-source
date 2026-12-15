// Local maintenance only. Verify the original manifest and editorial evidence before attaching coverage.
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { readManifest } from '../dist/src/app/daily.js';
import { coverageManifestForRun, recordEditionCoverage } from '../dist/src/app/edition-coverage.js';
import { recordId } from '../dist/src/app/publication.js';
import { hash, readJson } from '../dist/src/core/json.js';
import { openDatabase, root, transaction } from '../dist/src/db/connection.js';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, outputs: { type: 'string' }, apply: { type: 'boolean', default: false },
} });
assert(values.db, 'Specify an existing news database with --db. Default mode is read-only.');
const path = resolve(values.db);
const outputs = resolve(values.outputs ?? join(root, 'outputs'));
assert(statSync(path).isFile() && statSync(outputs).isDirectory(), 'Invalid database or outputs directory');

function verifySelection(saved, selection, manifest, legacy) {
  const rows = selection.entries;
  const records = new Map(manifest.collection.records.map(({ alias, record }) => [alias, record]));
  assert(Array.isArray(rows) && saved.entries.length, 'Missing selected entries');
  if (!legacy) assert.equal(rows.length, saved.entries.length, 'Editorial entry count mismatch');
  const matched = new Set();
  for (const { entry } of saved.entries) {
    const primary = recordId(entry.primary);
    const candidates = rows.filter(row => legacy ? row.eventId === entry.eventId : row.primary === primary);
    assert.equal(candidates.length, 1, 'Selected event missing or ambiguous');
    const [row] = candidates;
    assert(!matched.has(row), 'Duplicate selected event');
    matched.add(row);
    const evidence = [entry.primary, ...entry.references];
    if (legacy) {
      // Early selection files identify a single source per event, sometimes a secondary citation.
      const source = evidence.find(record => recordId(record) === row.sourceAlias);
      assert(source && hash(records.get(row.sourceAlias) ?? null) === hash(source), 'Legacy evidence mismatch');
    } else {
      assert.equal(row.eventId ?? entry.primary.source + ':' + entry.primary.externalId, entry.eventId, 'Event mismatch');
      const selected = new Set([row.primary, ...(row.references ?? [])]);
      assert.deepEqual(selected, new Set(evidence.map(recordId)), 'Selected evidence mismatch');
      for (const record of evidence) {
        assert.equal(hash(records.get(recordId(record)) ?? null), hash(record), 'Source evidence changed');
      }
    }
  }
}

function resolveCoverage(run) {
  const issue = run.issue_date;
  const saved = JSON.parse(run.payload_json);
  assert(hash(saved) === run.assessment_hash && saved.issue === issue && saved.source === 'daily-collector',
    'Stored assessment does not match the run');
  const assessment = join(outputs, 'daily-assessment-' + issue + '.json');
  const legacy = !existsSync(assessment);
  const selection = readJson(legacy ? join(outputs, 'daily-selection-' + issue + '.json') : assessment);
  assert(!selection.issue || selection.issue === issue, 'Selection date mismatch');
  for (const prefix of ['daily-manifest-', 'daily-verified-manifest-', 'daily-manifest-verified-']) {
    const file = join(outputs, prefix + issue + '.json');
    if (!existsSync(file)) continue;
    const input = readJson(file);
    if (input.manifestHash !== selection.manifestHash) continue;
    const manifest = readManifest(input);
    const { window } = manifest;
    assert(window.issue === issue && window.timeZone === run.time_zone
      && window.from === run.window_start_utc && window.until === run.cutoff_utc, 'Run window mismatch');
    verifySelection(saved, selection, manifest, legacy);
    assert(manifest.collection.coverage.length, 'No source coverage in the original manifest');
    return { issue, manifestHash: manifest.manifestHash, collection: manifest.collection };
  }
  throw new Error('No matching collection manifest');
}

function restore(db) {
  const runs = db.prepare(`SELECT r.*, a.payload_json, a.assessment_hash FROM run r
    JOIN assessment_record a ON r.id = a.run_id
    WHERE r.fixture_id = 'daily-collector' ORDER BY r.issue_date, r.id`).all();
  const result = { mode: values.apply ? 'apply' : 'dry-run', verified: 0, written: 0, existing: 0, skipped: [] };
  for (const run of runs) {
    if (coverageManifestForRun(db, run.id)) { result.existing++; continue; }
    let coverage;
    try {
      coverage = resolveCoverage(run);
    } catch (error) {
      result.skipped.push({ issue: run.issue_date, reason: error.code === 'ENOENT'
        ? 'Missing assessment or selection' : error.message.split('\n')[0] });
      continue;
    }
    result.verified++;
    if (values.apply) {
      recordEditionCoverage(db, coverage, run.id);
      assert.equal(coverageManifestForRun(db, run.id), coverage.manifestHash, 'Manifest already attached to another run');
      result.written++;
    }
  }
  return result;
}

// Do not initialize an unrelated SQLite file when the caller selected the wrong path.
if (values.apply) {
  const existing = new DatabaseSync(path, { readOnly: true });
  try {
    assert(existing.prepare("SELECT 1 FROM schema_migration WHERE version = '001_initial.sql'").get(),
      'An existing AI Infra database is required');
    existing.prepare('SELECT r.fixture_id, a.assessment_hash FROM run r JOIN assessment_record a ON a.run_id = r.id LIMIT 0');
  } finally { existing.close(); }
}
const db = values.apply ? openDatabase(path) : new DatabaseSync(path, { readOnly: true });
try {
  const result = values.apply ? transaction(db, () => restore(db)) : restore(db);
  console.log(JSON.stringify(result, null, 2));
} finally { db.close(); }
