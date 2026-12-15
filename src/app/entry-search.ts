import type { DatabaseSync } from 'node:sqlite';
import { hash, parseJson } from '../core/json.js';
import { bylineIndex } from './byline-index.js';
import { importedDigests } from './imported-digests.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function summaryFields(summary: unknown) {
  return object(typeof summary === 'string' ? parseJson(summary) : summary);
}

function text(...fields: unknown[]) {
  return fields.flat().filter(value => typeof value === 'string' && value.trim()).join(' ');
}

// Explicitly select editorial text. Never index JSON keys, evidence records, source URLs
// or internal status flags. Callers supply the effective byline and visible labels.
export function entrySearchText(summary: unknown, ...fields: unknown[]) {
  const source = summaryFields(summary);
  const body = source.sections ? object(source.sections) : source;
  const background = object(body.background);
  const verified = Array.isArray(background.verified) ? background.verified.flatMap(author => {
    const row = object(author);
    const works = Array.isArray(row.works) ? row.works.flatMap(work => [object(work).title, object(work).role]) : [];
    return [row.name, row.organization, ...works];
  }) : [];
  const results = Array.isArray(body.results) ? body.results.flatMap(value =>
    typeof value === 'string' ? [value] : [object(value).result, object(value).conditions]) : body.results;
  return text(body.digest, body.background, background.notes, body.authorBackground, verified, body.problem,
    body.contributions, results, body.approach || body.change, body.reading, body.versionDelta, body.projects, ...fields);
}

// Mirror the detail view: a saved translation wins, but only for this exact abstract.
function paperSearchText(summary: Record<string, unknown>, row: Record<string, unknown>) {
  const abstract = row.abstract || summary.originalAbstract;
  if (typeof abstract !== 'string' || !abstract) return '';
  const imported = object(summary.abstractTranslation);
  const current = hash(abstract);
  const translation = row.original_hash === current ? row.translation : imported.originalHash === current ? imported.text : '';
  return text(row.paper_title, abstract, translation);
}

type SearchRecord = { text: string; eventId: string; revisionKey: string };
type LinkedNames = Record<'author' | 'organization' | 'project', string[]>;
const cache = new WeakMap<DatabaseSync, { bylines: ReturnType<typeof bylineIndex>; records: Map<string, SearchRecord> }>();

function reportedCredits(summary: Record<string, unknown>, linked?: LinkedNames) {
  const background = object(summary.background);
  const authors = Array.isArray(background.authors)
    ? background.authors.map(author => typeof author === 'string' ? author : object(author).name).filter(Boolean) : [];
  const organizations = text(background.affiliations, background.organization);
  return { authors: authors.length ? authors : linked?.author, affiliations: organizations || linked?.organization };
}

// Build a read-only index once per database version. Callers append only the
// labels that are visible in the current view, never the entire private label set.
export function entrySearchIndex(db: DatabaseSync) {
  const bylines = bylineIndex(db);
  const cached = cache.get(db);
  if (cached?.bylines === bylines) return cached.records;
  const records = new Map<string, SearchRecord>();
  const linked = new Map<string, LinkedNames>();
  for (const row of db.prepare(`SELECT t.revision_id, t.role, w.name FROM effective_revision_target t
    JOIN watch_target w ON w.id = t.target_id`).iterate()) {
    const id = String(row.revision_id);
    if (row.role !== 'project' && bylines.credits.has(id)) continue;
    const names: LinkedNames = linked.get(id) ?? { author: [], organization: [], project: [] };
    names[row.role as keyof LinkedNames].push(String(row.name));
    linked.set(id, names);
  }
  const rows = db.prepare(`SELECT r.id, r.event_id, r.revision_key, e.kind, d.data_json,
    COALESCE(d.reason_to_read, NULLIF(json_extract(a.snapshot_json, '$.reasonToRead'), ''), r.reason_to_read) reason,
    COALESCE(json_extract(a.snapshot_json, '$.summary'), r.summary_json) original,
    COALESCE(NULLIF(json_extract(p.evidence_json, '$.metadata.abstract'), ''), json_extract(s.payload_json, '$.abstract')) abstract,
    COALESCE(json_extract(p.evidence_json, '$.metadata.title'), json_extract(s.payload_json, '$.title')) paper_title,
    x.original_hash, x.translation
    FROM event_revision r JOIN event e ON e.id = r.event_id
    JOIN review_item i ON i.revision_id = r.id AND i.state <> 'deleted'
    LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived'
    LEFT JOIN entry_edit d ON d.revision_id = r.id
    LEFT JOIN paper_reading p ON p.revision_id = r.id
    LEFT JOIN paper_abstract_translation x ON x.revision_id = r.id
    LEFT JOIN source_record s ON s.source = 'arxiv' AND r.event_id LIKE 'arxiv:%'
      AND s.external_id = substr(r.event_id, 7) AND s.revision_key = r.revision_key
      AND EXISTS (SELECT 1 FROM revision_evidence v WHERE v.revision_id = r.id AND v.source_record_id = s.id)`);
  let imported: ReturnType<typeof importedDigests> | undefined;
  for (const row of rows.iterate()) {
    const id = String(row.id);
    const summary = summaryFields(row.original);
    const effective = row.data_json ? summaryFields(row.data_json) : summary;
    const edited = object(effective.entities);
    const names = linked.get(id);
    const credits = bylines.credits.get(id) ?? reportedCredits(summary, names);
    const abstract = row.kind === 'paper' ? paperSearchText(summary, row) : '';
    const eventId = String(row.event_id);
    const revisionKey = String(row.revision_key);
    let fallback;
    if (row.data_json ? !Object.hasOwn(object(effective.sections), 'digest') : !summary.digest) {
      imported ??= importedDigests(db);
      fallback = imported.get(eventId)?.get(revisionKey);
    }
    records.set(id, { eventId, revisionKey,
      text: entrySearchText(effective, fallback, row.reason, edited.author ?? credits.authors,
        edited.organization ?? credits.affiliations, names?.project, abstract) });
  }
  cache.set(db, { bylines, records });
  return records;
}
