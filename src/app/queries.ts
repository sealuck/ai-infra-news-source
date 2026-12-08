import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { parseJson } from '../core/json.js';
import { folded, searchScore } from '../core/search.js';
import { displayDigest, paperDigestParts } from '../core/news-digest.js';
import { newsTitle } from '../core/news-title.js';
import { listLabels, readEntryEdit, revisionEntities, targetOptions } from './entries.js';
import { loadPaperInterests, matchPaperInterest } from './paper-interests.js';
import { readPaperMetadata, readPaperReading } from './paper-reading.js';
import { publicSourceUrl } from './public-feed.js';
import { beijingDate, dateOnly, effectiveDate, issueWindow, type TimeEvidence } from '../core/time.js';

export interface Filters {
  topic?: string;
  from?: string;
  through?: string;
  organization?: string;
  author?: string;
  project?: string;
  keyword?: string;
  labels?: string[];
  onlyPapers?: boolean;
  onlyOther?: boolean;
  publicEditions?: boolean;
  includeLabels?: boolean;
}

export type ReviewListState = 'pending' | 'archived' | 'current' | 'history';

export const DEFAULT_HISTORY_MONTHS = 3;
export const historyPageSize = 24;
type HistoryKey = [number, string, number, string, string, string];
const historySearchRegistered = new WeakSet<DatabaseSync>();

export function historyMonths(input?: string) {
  const months = Number(input ?? DEFAULT_HISTORY_MONTHS);
  assert(Number.isSafeInteger(months) && months > 0, 'History window must be a positive number of months');
  return months;
}

export function historyFilters(filters: Filters, months = DEFAULT_HISTORY_MONTHS, today = beijingDate(new Date().toISOString())): Filters {
  const through = dateOnly(filters.through ?? today);
  const start = new Date(through + 'T00:00:00Z');
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - months);
  assert(start.getUTCFullYear() > 0, 'History window exceeds the supported calendar');
  const endOfMonth = new Date(start);
  endOfMonth.setUTCMonth(endOfMonth.getUTCMonth() + 1, 0);
  start.setUTCDate(Math.min(day, endOfMonth.getUTCDate()));
  return { ...filters, from: filters.from ?? start.toISOString().slice(0, 10), through };
}

export function latestEdition(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT MAX(cutoff_utc) AS cutoff FROM daily_report WHERE time_zone = 'Asia/Shanghai'").get();
  return typeof row?.cutoff === 'string' ? row.cutoff : null;
}

function queryItems(db: DatabaseSync, state: ReviewListState, filters: Filters, publicPage?: { after?: HistoryKey },
  selection?: { eventId?: string; revisionKey?: string; editionCutoff?: string }) {
  const interests = loadPaperInterests(db);
  const scoped = state === 'history' && (!filters.from || !filters.through) ? historyFilters(filters) : filters;
  const { topic, from, through, organization, author, project, keyword } = scoped;
  const editionScoped = state === 'current' || state === 'history';
  if (topic) assert(db.prepare('SELECT id FROM topic WHERE id = ?').get(topic), 'Unknown topic: ' + topic);
  if (from) dateOnly(from);
  if (through) dateOnly(through);
  if (from && through) assert(from <= through, 'Invalid date range');
  const term = keyword?.trim() || '';
  const labelKeys = [...new Set((filters.labels ?? []).map(folded).filter(Boolean))];
  const ids = (id: string | undefined, kinds: string[]) => id
    ? JSON.stringify(targetOptions(db, kinds).find(option => option.ids.includes(id))?.ids ?? [])
    : null;
  if (publicPage && !historySearchRegistered.has(db)) {
    db.function('public_history_score', { deterministic: true }, (keyword, title, content) =>
      searchScore(String(keyword), String(title), String(content)));
    historySearchRegistered.add(db);
  }
  const after = publicPage?.after;
  const dateKey = (date = '') => Number(date.replaceAll('-', ''));
  const historyOrder = `-relevance, -CAST(REPLACE(COALESCE(included_on, ''), '-', '') AS INTEGER),
    COALESCE(report_rank, ${Number.MAX_SAFE_INTEGER}), -CAST(REPLACE(COALESCE(date, ''), '-', '') AS INTEGER), event_id, revision_id`;

  return db.prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM topic WHERE id = $topic
      UNION ALL
      SELECT topic.id FROM topic JOIN subtree ON topic.parent_id = subtree.id
    ),
    report_dates AS (
      SELECT item.revision_id, report.cutoff_utc AS first_cutoff, item.rank, item.section,
        ROW_NUMBER() OVER (PARTITION BY item.revision_id ORDER BY report.cutoff_utc) AS chronology
      FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
      WHERE $scope IN ('current', 'history') AND report.time_zone = 'Asia/Shanghai'
        AND ($publicEditions = 0 OR ($scope = 'current' AND report.cutoff_utc = $latest)
          OR ($scope = 'history' AND report.cutoff_utc < $latest))
    ),
    items AS (
      SELECT i.id, i.state, i.state_version, r.event_id, r.id AS revision_id, e.kind AS event_kind,
        r.public_date AS publication_date,
        CASE WHEN e.kind = 'paper' AND $scope IN ('current', 'history') THEN (
          SELECT source.payload_json FROM revision_evidence evidence
          JOIN source_record source ON source.id = evidence.source_record_id
          WHERE evidence.revision_id = r.id AND source.source = 'arxiv' LIMIT 1
        ) END AS paper_metadata_json,
        COALESCE(edit.title, r.title) AS title, COALESCE(edit.topic_id, r.primary_topic_id) AS topic_id,
        COALESCE(edit.reason_to_read, r.reason_to_read) AS reason_to_read, r.summary_json, edit.data_json,
        COALESCE(r.public_date, a.archive_date) AS date,
        report_dates.first_cutoff, report_dates.rank AS report_rank, report_dates.section AS report_section,
        COALESCE(DATE(report_dates.first_cutoff, '+8 hours'), r.public_date, DATE(skip.decided_at_utc, '+8 hours')) AS included_on,
        a.snapshot_json, a.archived_at_utc, archive_decision.rowid AS archive_order
      FROM review_item i
      JOIN event_revision r ON r.id = i.revision_id
      JOIN event e ON e.id = r.event_id
      LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived' AND $publicEditions = 0
      LEFT JOIN review_decision archive_decision ON archive_decision.id = a.decision_id
      LEFT JOIN report_dates ON report_dates.revision_id = r.id AND report_dates.chronology = 1
      LEFT JOIN review_decision skip ON $scope = 'history' AND report_dates.first_cutoff IS NULL
        AND i.state = 'skipped' AND skip.review_item_id = i.id
        AND skip.expected_version = i.state_version - 1 AND skip.action = 'skip'
      LEFT JOIN entry_edit edit ON edit.revision_id = r.id
      WHERE i.state IN (SELECT value FROM json_each($states))
        AND ($eventId IS NULL OR r.event_id = $eventId)
        AND ($revisionKey IS NULL OR r.revision_key = $revisionKey)
        AND ($paperRoots IS NULL OR e.kind <> 'paper' OR EXISTS (
          SELECT 1 FROM json_each($paperRoots) root WHERE COALESCE(edit.topic_id, r.primary_topic_id) = root.value
            OR COALESCE(edit.topic_id, r.primary_topic_id) LIKE root.value || '/%'))
        AND ($onlyPapers = 0 OR e.kind = 'paper')
        AND ($onlyOther = 0 OR e.kind <> 'paper')
    ), selected AS (
    SELECT * FROM items
    WHERE ($topic IS NULL OR topic_id IN (SELECT id FROM subtree))
      AND ($scope <> 'current' OR first_cutoff = $latest OR first_cutoff IS NULL)
      AND ($scope <> 'history' OR state = 'skipped' OR first_cutoff < $latest)
      AND ($publicEditions = 0 OR first_cutoff IS NOT NULL)
      AND ($from IS NULL OR (CASE WHEN $scope = 'history' THEN included_on ELSE date END) >= $from)
      AND ($through IS NULL OR (CASE WHEN $scope = 'history' THEN included_on ELSE date END) <= $through)
      AND NOT EXISTS (
        SELECT 1 FROM json_each($labels) wanted
        WHERE NOT EXISTS (SELECT 1 FROM entry_label label WHERE label.event_id = items.event_id AND label.label_key = wanted.value))
      AND ($organization IS NULL OR EXISTS (
        SELECT 1 FROM effective_revision_target t WHERE t.revision_id = items.revision_id AND t.role = 'organization' AND t.target_id IN (SELECT value FROM json_each($organization))))
      AND ($author IS NULL OR EXISTS (
        SELECT 1 FROM effective_revision_target t WHERE t.revision_id = items.revision_id AND t.role = 'author' AND t.target_id IN (SELECT value FROM json_each($author))))
      AND ($project IS NULL OR EXISTS (
        SELECT 1 FROM effective_revision_target t WHERE t.revision_id = items.revision_id AND t.role = 'project' AND t.target_id IN (SELECT value FROM json_each($project))))
    )
    ${publicPage ? `, scored AS (
      SELECT *, CASE WHEN $term = '' THEN 0 ELSE
        public_history_score($term, title, COALESCE(data_json, summary_json) || ' ' || reason_to_read) END AS relevance
      FROM selected
    ), matches AS (
      SELECT *, COUNT(*) OVER () AS matching_total FROM scored WHERE relevance >= 0
    )
    SELECT * FROM matches
    WHERE $cursor IS NULL OR (${historyOrder}) > ($cursor, $included, $rank, $date, $event, $revision)
    ORDER BY ${historyOrder}
    LIMIT ${historyPageSize + 1}` : `SELECT * FROM selected
    ORDER BY archived_at_utc DESC NULLS LAST, archive_order DESC NULLS LAST,
      CASE WHEN $scope = 'history' THEN included_on END DESC NULLS LAST,
      report_rank ASC NULLS LAST, date DESC NULLS LAST, event_id, revision_id`}
  `).all({
    $scope: state, $states: JSON.stringify(filters.publicEditions ? ['pending', 'archived']
      : state === 'history' ? ['pending', 'skipped'] : [state === 'current' ? 'pending' : state]),
    $latest: editionScoped ? selection?.editionCutoff ?? latestEdition(db) : null, $topic: topic ?? null, $from: from ?? null, $through: through ?? null,
    $organization: ids(organization, ['organization', 'team']), $author: ids(author, ['person']),
    $project: ids(project, ['project']), $labels: JSON.stringify(labelKeys),
    $eventId: selection?.eventId ?? null, $revisionKey: selection?.revisionKey ?? null,
    $onlyPapers: Number(scoped.onlyPapers ?? false),
    $onlyOther: Number(scoped.onlyOther ?? false),
    $paperRoots: !filters.publicEditions && interests.enabled && (state === 'current' || state === 'history') ? JSON.stringify(interests.topicRoots) : null,
    $publicEditions: Number(filters.publicEditions ?? false),
    ...(publicPage ? { $term: term, $cursor: after?.[0] ?? null, $included: -dateKey(after?.[1]),
      $rank: after?.[2] ?? null, $date: -dateKey(after?.[3]), $event: after?.[4] ?? null, $revision: after?.[5] ?? null } : {}),
  }).map(row => {
    const labels = filters.publicEditions && !filters.includeLabels ? [] : listLabels(db, String(row.event_id));
    return { row, labels, score: publicPage ? Number(row.relevance) : searchScore(term, String(row.title),
      [row.data_json ?? row.summary_json, row.reason_to_read, ...labels].join(' ')) };
  }).filter(hit => {
    if (hit.score < 0) return false;
    if (!filters.publicEditions && interests.enabled && (state === 'current' || state === 'history') && hit.row.event_kind === 'paper' && typeof hit.row.paper_metadata_json === 'string') {
      const metadata = parseJson(hit.row.paper_metadata_json) as Record<string, unknown>;
      if (typeof metadata.abstract === 'string' && metadata.abstract.trim()) {
        return matchPaperInterest({ title: String(metadata.title ?? hit.row.title), abstract: metadata.abstract }, interests).eligible;
      }
    }
    return true;
  }).sort((a, b) => state === 'archived' ? 0 : b.score - a.score).map(({ row, labels, score }) => ({
    id: String(row.id), event_id: String(row.event_id), revision_id: String(row.revision_id),
    state: String(row.state), state_version: Number(row.state_version),
    topic_id: String(row.topic_id), title: newsTitle(String(row.title), String(row.event_kind)), reason_to_read: String(row.reason_to_read), date: row.date,
    archived_at: typeof row.archived_at_utc === 'string' ? row.archived_at_utc : null,
    included_on: editionScoped ? row.included_on : null, report_section: row.report_section,
    report_rank: typeof row.report_rank === 'number' ? row.report_rank : null,
    labels, score,
    summary: parseJson(String(row.data_json ?? row.summary_json)),
    publicationDate: typeof row.publication_date === 'string' ? row.publication_date : null,
    matchingTotal: typeof row.matching_total === 'number' ? row.matching_total : null,
    snapshot: row.snapshot_json === null ? null : parseJson(String(row.snapshot_json)),
  }));
}

function publicItem({ report_rank, publicationDate, matchingTotal, ...item }: ReturnType<typeof queryItems>[number]) {
  return item;
}

export function listItems(db: DatabaseSync, state: ReviewListState, filters: Filters = {}) {
  return queryItems(db, state, filters).map(publicItem);
}

export function searchCandidates(db: DatabaseSync, state: ReviewListState, filters: Filters, selection?: {
  eventId?: string; revisionKey?: string; editionCutoff?: string; from?: string; through?: string;
}) {
  const scoped = state === 'history' ? { ...filters, from: '0001-01-01', through: '9999-12-31' } : filters;
  return queryItems(db, state, scoped, undefined, selection).filter(({ publicationDate }) =>
    (!selection?.from || Boolean(publicationDate && publicationDate >= selection.from)) &&
    (!selection?.through || Boolean(publicationDate && publicationDate <= selection.through)))
    .map(({ event_id, revision_id, score }) => ({ id: event_id, revisionId: revision_id, score }));
}

export function assistantEdition(db: DatabaseSync, now = new Date().toISOString()) {
  const today = beijingDate(now);
  const timeZone = 'Asia/Shanghai';
  function edition(cutoff: string | null) {
    if (!cutoff) return null;
    const report = db.prepare(`SELECT report.run_id, count(item.event_id) AS entries FROM daily_report report
      LEFT JOIN daily_report_item item ON item.report_id = report.id
      WHERE report.time_zone = ? AND report.cutoff_utc = ? GROUP BY report.id`).get(timeZone, cutoff);
    if (!report) return null;
    const coverage = db.prepare(`SELECT source, status, count(*) AS scopes FROM source_run
      WHERE run_id = ? GROUP BY source, status ORDER BY source, status`).all(String(report.run_id));
    return { date: beijingDate(cutoff), cutoff, entries: Number(report.entries), coverage };
  }
  const latest = edition(latestEdition(db));
  const currentDay = latest?.date === today ? latest : latest && latest.date > today ? edition(issueWindow(today).until) : null;
  return { today, timeZone, latestEdition: latest, todayEdition: currentDay };
}

function historyKey(row: ReturnType<typeof queryItems>[number]): HistoryKey {
  return [-row.score, String(row.included_on ?? ''), row.report_rank ?? Number.MAX_SAFE_INTEGER,
    String(row.date ?? ''), row.event_id, row.revision_id];
}

function decodeHistoryKey(cursor: string): HistoryKey {
  assert(cursor.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(cursor), '历史资讯分页位置无效');
  const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  assert(Array.isArray(key) && key.length === 6 && Number.isFinite(key[0]) && Number.isSafeInteger(key[2])
    && [1, 3, 4, 5].every(index => typeof key[index] === 'string'), '历史资讯分页位置无效');
  return key as HistoryKey;
}

export function listHistoryPage(db: DatabaseSync, filters: Filters, cursor?: string) {
  const after = cursor ? decodeHistoryKey(cursor) : undefined;
  if (filters.publicEditions) {
    const matches = queryItems(db, 'history', filters, { after });
    const page = matches.slice(0, historyPageSize);
    const next = matches.length > page.length
      ? Buffer.from(JSON.stringify(historyKey(page[page.length - 1]))).toString('base64url') : null;
    const total = matches[0]?.matchingTotal ?? (after ? queryItems(db, 'history', filters, {})[0]?.matchingTotal : null) ?? 0;
    return { rows: page.map(publicItem), total, next };
  }
  const all = queryItems(db, 'history', filters);
  // Match the SQL tie breakers after the stable keyword-score sort, even if the cursor item was archived.
  const compareText = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));
  const start = after ? all.findIndex(row => {
    const key = historyKey(row);
    return (key[0] - after[0] || compareText(after[1], key[1]) || key[2] - after[2]
      || compareText(after[3], key[3]) || compareText(key[4], after[4]) || compareText(key[5], after[5])) > 0;
  }) : 0;
  const page = start === -1 ? [] : all.slice(start, start + historyPageSize);
  const next = page.length && start + page.length < all.length
    ? Buffer.from(JSON.stringify(historyKey(page[page.length - 1]))).toString('base64url') : null;
  return { rows: page.map(publicItem), total: all.length, next };
}

export function listTopics(db: DatabaseSync) {
  return db.prepare('SELECT id, parent_id, label FROM topic ORDER BY id').all();
}

export function getReport(db: DatabaseSync, issue: string) {
  const window = issueWindow(issue);
  const report = db.prepare('SELECT id, run_id FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?').get(window.timeZone, window.until);
  assert(typeof report?.id === 'string' && typeof report?.run_id === 'string', 'No offline report for ' + issue);
  const items = db.prepare(`
    SELECT d.event_id, d.revision_id, d.rank, d.section, r.title, r.primary_topic_id AS topic_id,
      i.id AS item_id, i.state, i.state_version, r.published_json
    FROM daily_report_item d
    JOIN event_revision r ON r.id = d.revision_id
    JOIN review_item i ON i.revision_id = r.id
    WHERE d.report_id = ? ORDER BY d.rank
  `).all(report.id).map(row => ({
    event_id: String(row.event_id), revision_id: String(row.revision_id), rank: Number(row.rank),
    section: String(row.section), topic_id: String(row.topic_id), title: newsTitle(String(row.title)),
    item_id: String(row.item_id), state: String(row.state), state_version: Number(row.state_version),
    published: parseJson(String(row.published_json)),
  }));

  const coverage = db.prepare('SELECT source, scope_key, status, cursor, error FROM source_run WHERE run_id = ? ORDER BY source, scope_key').all(report.run_id);
  return { issue, window, runId: report.run_id, items, coverage };
}

export function getEvents(db: DatabaseSync, eventIds: string[]) {
  const ids = [...new Set(eventIds)];
  const events = new Map<string, ReturnType<typeof readEvent>>();
  if (!ids.length) return events;

  const digests = db.prepare(`
    SELECT json_extract(entry.value, '$.entry.eventId') AS event_id,
      json_extract(entry.value, '$.entry.revisionKey') AS revision,
      json_extract(entry.value, '$.entry.summary.digest') AS digest
    FROM assessment_record a, json_each(a.payload_json, '$.entries') entry
    WHERE a.run_id LIKE 'digest:%'
      AND json_extract(entry.value, '$.entry.eventId') IN (SELECT value FROM json_each(?))
    ORDER BY a.run_id
  `).all(JSON.stringify(ids));
  const byEvent = new Map<string, Map<string, string>>();
  for (const row of digests) {
    const id = String(row.event_id);
    const revisions = byEvent.get(id) ?? new Map<string, string>();
    revisions.set(String(row.revision), typeof row.digest === 'string' ? row.digest : '');
    byEvent.set(id, revisions);
  }
  for (const id of ids) events.set(id, readEvent(db, id, byEvent.get(id)));
  return events;
}

export function getEvent(db: DatabaseSync, eventId: string) {
  return getEvents(db, [eventId]).get(eventId)!;
}

function fields(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function boundedText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

export function assistantEntry(db: DatabaseSync, event: ReturnType<typeof readEvent>, revisionId?: string, includeReading = false) {
  const revision = revisionId ? event.revisions.find(row => row.id === revisionId || row.revision_key === revisionId) : event.revisions.at(-1);
  if (!revision) return null;
  const edit = readEntryEdit(db, revision.id)?.draft;
  const snapshot = fields(revision.snapshot);
  const original = fields(snapshot.summary ?? revision.summary);
  const background = fields(original.background);
  const paper = event.kind === 'paper';
  const published = revision.published as TimeEvidence;
  const metadata = paper ? readPaperMetadata(db, event.id, revision.id) : null;
  const byline = paper ? readPaperReading(db, revision.id)?.evidence.html?.byline ?? [] : [];
  const entities = revisionEntities(db, revision.id);
  const names = (values: string[], limit: number) => [...new Map(values.map(value => [folded(value), boundedText(value, 120)]))
    .values()].filter(Boolean).slice(0, limit);
  const reported = Array.isArray(background.authors) ? background.authors.map(value =>
    boundedText(typeof value === 'string' ? value : fields(value).name, 150)).filter(Boolean) : [];
  const affiliations = names(edit?.entities?.organization ?? [
    ...(Array.isArray(background.affiliations) ? background.affiliations.map(value => boundedText(value, 150)) : []),
    boundedText(background.organization, 150), ...byline.flatMap(person => person.affiliations), ...entities.organization,
  ], 10);
  const authors = names(edit?.entities?.author ?? (reported.length ? reported : metadata?.authors.length ? metadata.authors
    : byline.length ? byline.map(person => person.name) : entities.author), 24);
  const reasonToRead = boundedText(edit?.reasonToRead ?? snapshot.reasonToRead ?? revision.reason_to_read, 800);
  const fullDigest = edit?.sections.digest ?? (boundedText(original.digest, 10000) || revision.importedDigest);
  const digest = displayDigest(fullDigest, published, event.kind, affiliations);
  const abstract = boundedText(metadata?.abstract || original.originalAbstract, 1800);
  const contributions = Array.isArray(original.contributions) ? original.contributions.map(value => boundedText(value, 1000)).join('\n\n') : original.contributions;
  const results = Array.isArray(original.results) ? original.results.map(value => {
    const result = fields(value);
    return [boundedText(result.result, 800), boundedText(result.conditions, 400)].filter(Boolean).join(' ');
  }).join('\n\n') : original.results;
  const sections = {
    background: boundedText(edit?.sections.background ?? background.notes, 800),
    problem: boundedText(edit?.sections.problem ?? original.problem, 900),
    contributions: boundedText(edit?.sections.contributions ?? contributions, 850),
    approach: boundedText(edit?.sections.approach ?? original.approach ?? original.change, 850),
    results: boundedText(edit?.sections.results ?? results, 850),
    versionDelta: boundedText(edit?.sections.versionDelta ?? original.versionDelta, 500),
  };
  const reading = edit?.sections.reading ?? original.reading;
  const sources = (edit?.sources ?? event.evidence.map(source => ({ url: source.url, label: source.label ?? source.source })))
    .flatMap(source => {
      const url = publicSourceUrl(source.url);
      return url && url.length <= 350 ? [{ url, label: boundedText(source.label, 100) }] : [];
    }).slice(0, 5);
  return {
    id: event.id, revisionId: revision.id, version: revision.revision_key, state: revision.state,
    title: newsTitle(edit?.title ?? revision.title, event.kind), kind: event.kind, topicId: edit?.topicId ?? revision.topic_id,
    publicationDate: effectiveDate(published), firstPublishedDate: effectiveDate(event.firstPublished as TimeEvidence),
    editions: event.reports.filter(report => report.revisionId === revision.id).slice(-5).map(({ issue, section }) => ({ issue, section })),
    authors, affiliations, projects: names(entities.project, 8), sections, reasonToRead, abstract, sources,
    digest: boundedText((paper ? paperDigestParts(digest).work : digest) || sections.problem || sections.contributions
      || sections.approach || sections.results || reasonToRead || abstract, 1500),
    ...(includeReading ? { reading: boundedText(reading, 2300) } : {}),
  };
}

export function readAssistantEntry(db: DatabaseSync, eventId: string, revisionId?: string, includeReading = false) {
  if (!db.prepare(`SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id
    WHERE r.event_id = ? AND i.state <> 'deleted' LIMIT 1`).get(eventId)) return null;
  return assistantEntry(db, getEvent(db, eventId), revisionId, includeReading);
}

function readEvent(db: DatabaseSync, eventId: string, imported?: Map<string, string>) {
  const event = db.prepare('SELECT id, kind, first_published_json FROM event WHERE id = ?').get(eventId);
  assert(event, 'Unknown event: ' + eventId);
  const revisions = db.prepare(`
    SELECT r.id, r.revision_key, r.previous_revision_id, r.title, r.primary_topic_id AS topic_id, r.reason_to_read,
      r.summary_json, r.published_json, i.id AS item_id, i.state, i.state_version, a.snapshot_json
    FROM event_revision r JOIN review_item i ON i.revision_id = r.id
    LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived'
    WHERE r.event_id = ? AND i.state <> 'deleted' ORDER BY r.rowid
  `).all(eventId).map(row => ({
    id: String(row.id), revision_key: String(row.revision_key), previous_revision_id: row.previous_revision_id,
    topic_id: String(row.topic_id), title: String(row.title), reason_to_read: String(row.reason_to_read), item_id: String(row.item_id),
    state: String(row.state), state_version: Number(row.state_version),
    summary: parseJson(String(row.summary_json)), published: parseJson(String(row.published_json)),
    importedDigest: imported?.get(String(row.revision_key)) ?? '',
    snapshot: row.snapshot_json === null ? null : parseJson(String(row.snapshot_json)),
  }));
  assert(revisions.length, 'Unknown event: ' + eventId);
  const evidence = db.prepare(`
    SELECT s.id, s.source, s.canonical_url AS url, s.published_json, s.submitted_json,
      json_extract(s.payload_json, '$.digestLabel') AS label,
      CASE WHEN s.source = 'github-pr' THEN json_extract(s.payload_json, '$.title') END AS title
    FROM event_evidence e JOIN source_record s ON s.id = e.source_record_id
    WHERE e.event_id = ? ORDER BY s.source = 'digest-reference', s.source, s.external_id, s.revision_key
  `).all(eventId).map(row => ({
    id: String(row.id), source: String(row.source), url: String(row.url),
    label: typeof row.label === 'string' ? row.label : null,
    title: typeof row.title === 'string' ? row.title : null,
    published: parseJson(String(row.published_json)),
    submitted: row.submitted_json === null ? null : parseJson(String(row.submitted_json)),
  }));
  const reports = db.prepare(
    "SELECT date(report.cutoff_utc, '+8 hours') AS issue, item.section, item.revision_id FROM daily_report_item item " +
    "JOIN daily_report report ON report.id = item.report_id WHERE item.event_id = ? AND report.time_zone = 'Asia/Shanghai' " +
    'ORDER BY report.cutoff_utc',
  ).all(eventId).map(row => ({ issue: String(row.issue), section: String(row.section), revisionId: String(row.revision_id) }));
  return { id: String(event.id), kind: String(event.kind), firstPublished: parseJson(String(event.first_published_json)), revisions, evidence, reports };
}
