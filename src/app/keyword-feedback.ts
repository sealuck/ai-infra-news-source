import type { DatabaseSync } from 'node:sqlite';
import { arxivEntryId, folded } from '../core/search.js';

type SamplePaper = { id: string; title: string; abstract: string };

// Restoring an item keeps its archive snapshot. Only the current decision is
// positive feedback. Use the same version-bound source as paperMetadata, in
// one query so that a newer, unarchived revision can never replace the sample.
export function archivedPaperSample(db: DatabaseSync): SamplePaper[] {
  const rows = db.prepare(`
    SELECT s.external_id, s.revision_key, s.canonical_url,
      json_extract(s.payload_json, '$.title') AS title,
      CASE WHEN json_type(s.payload_json, '$.abstract') = 'text'
        THEN json_extract(s.payload_json, '$.abstract') END AS abstract,
      json_extract(p.evidence_json, '$.metadata.title') AS reading_title,
      CASE WHEN json_type(p.evidence_json, '$.metadata.abstract') = 'text'
        THEN json_extract(p.evidence_json, '$.metadata.abstract') END AS reading_abstract
    FROM archive_entry a
    JOIN review_item i ON i.id = a.review_item_id AND i.state = 'archived'
    JOIN review_decision d ON d.id = a.decision_id AND d.review_item_id = i.id
      AND d.action = 'archive' AND d.expected_version + 1 = i.state_version
    JOIN event_revision r ON r.id = i.revision_id
    JOIN event e ON e.id = r.event_id AND e.kind = 'paper'
    JOIN source_record s ON s.source = 'arxiv' AND s.external_id = substr(r.event_id, 7)
      AND s.revision_key = r.revision_key
    JOIN revision_evidence v ON v.revision_id = r.id AND v.source_record_id = s.id
    LEFT JOIN paper_reading p ON p.revision_id = r.id
    WHERE r.event_id GLOB 'arxiv:*' AND json_type(s.payload_json, '$.title') = 'text'
    ORDER BY r.event_id, CAST(substr(r.revision_key, 2) AS INTEGER) DESC`).iterate();
  const ids = new Set<string>();
  const titles = new Set<string>();
  const sample: SamplePaper[] = [];
  for (const row of rows) {
    const base = String(row.external_id);
    const version = String(row.revision_key);
    const link = arxivEntryId.exec(String(row.canonical_url));
    if (ids.has(base) || !/^v[1-9]\d*$/.test(version) || link?.[1] !== base || link[2] && link[2] !== version) continue;
    const title = String(row.title).trim();
    const key = folded(title);
    let abstract = String(row.abstract ?? '').trim();
    // Older imports sometimes have only a title, with the abstract fetched
    // separately by the reading worker for this exact revision.
    if (!abstract && folded(String(row.reading_title ?? '')) === key) abstract = String(row.reading_abstract ?? '').trim();
    if (!key || !abstract) continue;
    ids.add(base);
    if (titles.has(key)) continue;
    titles.add(key);
    sample.push({ id: base + version, title, abstract });
  }
  return sample;
}
