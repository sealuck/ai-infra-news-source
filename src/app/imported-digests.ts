import type { DatabaseSync } from 'node:sqlite';

// Older revisions can store the displayed digest only in their original import.
// Read that field alone and never mix a previous or later version into this one.
export function importedDigests(db: DatabaseSync, eventIdsJson?: string) {
  const digests = db.prepare(`
    SELECT json_extract(entry.value, '$.entry.eventId') AS event_id,
      json_extract(entry.value, '$.entry.revisionKey') AS revision,
      json_extract(entry.value, '$.entry.summary.digest') AS digest
    FROM assessment_record a, json_each(a.payload_json, '$.entries') entry
    WHERE a.run_id LIKE 'digest:%'
      AND (? IS NULL OR json_extract(entry.value, '$.entry.eventId') IN (SELECT value FROM json_each(?)))
    ORDER BY a.run_id
  `).iterate(eventIdsJson ?? null, eventIdsJson ?? null);
  const byEvent = new Map<string, Map<string, string>>();
  for (const row of digests) {
    const id = String(row.event_id);
    const revisions = byEvent.get(id) ?? new Map<string, string>();
    revisions.set(String(row.revision), typeof row.digest === 'string' ? row.digest : '');
    byEvent.set(id, revisions);
  }
  return byEvent;
}
