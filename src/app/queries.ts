import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { parseJson } from '../core/json.js';
import { folded, searchScore } from '../core/search.js';
import { displayDigest, paperDigestParts } from '../core/news-digest.js';
import { newsTitle } from '../core/news-title.js';
import { readEntryEdit, revisionEntities, targetOptions } from './entries.js';
import { entrySearchIndex } from './entry-search.js';
import { importedDigests } from './imported-digests.js';
import { coverageCounts, editionCoverage, latestCollectionDate } from './edition-coverage.js';
import { bylineIndex, creditRevisions } from './byline-index.js';
import { dailyPaperMatch, hasPaperDirections, loadPaperInterests, matchPaperInterest } from './paper-interests.js';
import { paperSignature, readPaperMetadata, readPaperReading } from './paper-reading.js';
import { publicSourceUrl } from './public-feed.js';
import { beijingDate, dateOnly, effectiveDate, issueWindow, type TimeEvidence } from '../core/time.js';

export interface Filters {
  itemId?: string;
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
type HistoryKey = [number, string, number, string, string, string, number?];
const searchIndexes = new WeakMap<DatabaseSync, ReturnType<typeof entrySearchIndex>>();

function prepareSearch(db: DatabaseSync) {
  const documents = entrySearchIndex(db);
  if (!searchIndexes.has(db)) {
    db.function('entry_score', (keyword, title, revision, labels) => {
      const doc = searchIndexes.get(db)!.get(String(revision));
      const content = [doc?.text, ...JSON.parse(String(labels))].join(' ');
      return searchScore(String(keyword), String(title), content, doc?.eventId, doc?.revisionKey);
    });
  }
  searchIndexes.set(db, documents);
}

// Apply today's rules to the personal inbox. Reuse decisions across page requests.
const interestCache = new WeakMap<DatabaseSync, { stamp: string; results: Map<string, boolean> }>();
function prepareInterests(db: DatabaseSync, interests: ReturnType<typeof loadPaperInterests>) {
  const version = db.prepare('SELECT total_changes() writes, data_version FROM pragma_data_version').get();
  const stamp = JSON.stringify([version, interests.topics, interests.excludeTerms]);
  if (!db.isTransaction && interestCache.get(db)?.stamp === stamp) return;
  const results = new Map<string, boolean>();
  if (db.isTransaction) interestCache.delete(db);
  else interestCache.set(db, { stamp, results });
  db.function('matches_interest', (revision, title, payload, published) => {
    const id = String(revision);
    const prior = results.get(id);
    if (prior !== undefined) return Number(prior);
    const metadata = payload ? parseJson(String(payload)) as Record<string, unknown> : {};
    // A published, reviewed paper has already passed the contribution check.
    // Still respect the reader's active keywords, context and exclusions.
    const collected = metadata.paperInterest as { requiresReview?: boolean; topics?: string[] } | undefined;
    const matches = (abstract: string) => {
      const paper = { title: String(metadata.title ?? title), abstract };
      if (!published || collected?.requiresReview !== true) return matchPaperInterest(paper, interests).eligible;
      const current = dailyPaperMatch(paper, interests);
      return current.eligible && (!current.requiresReview || current.topics.some(t => collected.topics?.includes(t)));
    };
    const eligible = typeof metadata.abstract !== 'string' || !metadata.abstract.trim()
      || matches(metadata.abstract);
    results.set(id, eligible);
    return Number(eligible);
  });
}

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

function queryItems(db: DatabaseSync, state: ReviewListState, filters: Filters, page?: { after?: HistoryKey },
  selection?: { eventId?: string; revisionKey?: string; editionCutoff?: string }) {
  const interests = !filters.publicEditions && state === 'current'
    ? loadPaperInterests(db) : undefined;
  if (interests?.enabled) prepareInterests(db, interests);
  const scoped = state === 'history' && !filters.itemId && (!filters.from || !filters.through) ? historyFilters(filters) : filters;
  const { topic, from, through, organization, author, project, keyword } = scoped;
  const editionScoped = state === 'current' || state === 'history';
  const localFeed = editionScoped && !filters.publicEditions;
  if (topic) assert(db.prepare('SELECT id FROM topic WHERE id = ?').get(topic), 'Unknown topic: ' + topic);
  if (from) dateOnly(from);
  if (through) dateOnly(through);
  if (from && through) assert(from <= through, 'Invalid date range');
  const term = keyword?.trim() || '';
  const showLabels = filters.includeLabels ?? !filters.publicEditions;
  const labelKeys = showLabels ? [...new Set((filters.labels ?? []).map(folded).filter(Boolean))] : [];
  const ids = (id: string | undefined, kinds: string[]) => id
    ? JSON.stringify(targetOptions(db, kinds).find(option => option.ids.includes(id))?.ids ?? [])
    : null;
  if (term) prepareSearch(db);
  const labelsSql = showLabels ? `(SELECT json_group_array(label ORDER BY label_key)
    FROM entry_label WHERE entry_label.event_id = items.event_id)` : "'[]'";
  const after = page?.after;
  const dateKey = (date = '') => Number(date.replaceAll('-', ''));
  const historyOrder = `-relevance, -sort_time, -CAST(REPLACE(COALESCE(included_on, ''), '-', '') AS INTEGER),
    COALESCE(report_rank, ${Number.MAX_SAFE_INTEGER}), -CAST(REPLACE(COALESCE(date, ''), '-', '') AS INTEGER), event_id, revision_id`;

  return db.prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM topic WHERE id = $topic
      UNION ALL
      SELECT topic.id FROM topic JOIN subtree ON topic.parent_id = subtree.id
    ),
    report_dates AS (
      SELECT item.revision_id, report.cutoff_utc AS first_cutoff, item.rank, item.section,
        ${localFeed ? 'supplement.added_at_utc' : 'NULL'} AS supplemented_at,
        ROW_NUMBER() OVER (PARTITION BY item.revision_id ORDER BY
          -- Select an occurrence inside the requested dates before deduplication.
          -- Keep the original first occurrence as a fallback so out-of-range
          -- members cannot reappear as manually restored items.
          CASE WHEN $scope = 'current' AND report.cutoff_utc = $latest THEN 0
            WHEN $scope = 'history' AND report.cutoff_utc < $latest
              AND ($from IS NULL OR DATE(report.cutoff_utc, '+8 hours') >= $from)
              AND ($through IS NULL OR DATE(report.cutoff_utc, '+8 hours') <= $through) THEN 0
            ELSE 1 END,
          report.cutoff_utc) AS chronology
      FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
      ${localFeed ? 'LEFT JOIN report_supplement supplement ON supplement.report_id = item.report_id AND supplement.event_id = item.event_id' : ''}
      WHERE $scope IN ('current', 'history') AND report.time_zone = 'Asia/Shanghai'
        AND ($publicEditions = 0 OR ($scope = 'current' AND report.cutoff_utc = $latest)
          OR ($scope = 'history' AND report.cutoff_utc < $latest))
    ),
    restored AS (
      -- Daily membership takes precedence. For a personal item use its first
      -- archive decision, which survives re-archiving and a missing public date.
      SELECT d.review_item_id, DATE(d.decided_at_utc, '+8 hours') AS first_archive
      FROM review_decision d
      WHERE $publicEditions = 0 AND $scope IN ('current','history') AND d.action = 'archive'
        AND NOT EXISTS (SELECT 1 FROM review_decision earlier WHERE earlier.review_item_id = d.review_item_id
          AND earlier.action = 'archive' AND earlier.expected_version < d.expected_version)
    ),
    items AS (
      SELECT i.id, i.state, i.state_version, r.event_id, r.id AS revision_id, r.revision_key, e.kind AS event_kind,
        r.public_date AS publication_date,
        COALESCE(edit.title, r.title) AS title, COALESCE(edit.topic_id, r.primary_topic_id) AS topic_id,
        COALESCE(edit.reason_to_read, r.reason_to_read) AS reason_to_read, r.summary_json, edit.data_json,
        COALESCE(r.public_date, a.archive_date, restored.first_archive) AS date,
        restored.first_archive,
        report_dates.first_cutoff, report_dates.rank AS report_rank, report_dates.section AS report_section, report_dates.supplemented_at,
        COALESCE(DATE(report_dates.first_cutoff, '+8 hours'), restored.first_archive, r.public_date, DATE(skip.decided_at_utc, '+8 hours')) AS included_on,
        a.snapshot_json, a.archived_at_utc, archive_decision.rowid AS archive_order
      FROM review_item i
      JOIN event_revision r ON r.id = i.revision_id
      JOIN event e ON e.id = r.event_id
      LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived' AND $publicEditions = 0
      LEFT JOIN review_decision archive_decision ON archive_decision.id = a.decision_id
      LEFT JOIN report_dates ON report_dates.revision_id = r.id AND report_dates.chronology = 1
      LEFT JOIN restored ON restored.review_item_id = i.id AND i.state = 'pending'
      LEFT JOIN review_decision skip ON $scope = 'history' AND report_dates.first_cutoff IS NULL
        AND i.state = 'skipped' AND skip.review_item_id = i.id
        AND skip.expected_version = i.state_version - 1 AND skip.action = 'skip'
      LEFT JOIN entry_edit edit ON edit.revision_id = r.id
      WHERE i.state IN (SELECT value FROM json_each($states))
        AND ($itemId IS NULL OR i.id = $itemId)
        AND ($eventId IS NULL OR r.event_id = $eventId)
        AND ($revisionKey IS NULL OR r.revision_key = $revisionKey)
        AND ($onlyPapers = 0 OR e.kind = 'paper')
        AND ($onlyOther = 0 OR e.kind <> 'paper')
    ), selected AS (
    SELECT *, ${labelsSql} AS labels_json FROM items
    WHERE ($topic IS NULL OR topic_id IN (SELECT id FROM subtree))
      AND ($scope <> 'current' OR first_cutoff = $latest OR (first_cutoff IS NULL AND first_archive IS NULL))
      AND ($scope <> 'history' OR state = 'skipped' OR first_cutoff < $latest OR (first_cutoff IS NULL AND first_archive IS NOT NULL))
      AND ($publicEditions = 0 OR first_cutoff IS NOT NULL)
      AND ($from IS NULL OR (CASE WHEN $scope = 'history' THEN included_on ELSE date END) >= $from)
      AND ($through IS NULL OR (CASE WHEN $scope = 'history' THEN included_on ELSE date END) <= $through)
      ${interests?.enabled ? `AND (first_archive IS NOT NULL OR event_kind <> 'paper' OR (
        EXISTS (SELECT 1 FROM json_each($paperRoots) root WHERE topic_id = root.value OR topic_id LIKE root.value || '/%')
        AND matches_interest(revision_id, title, (SELECT source.payload_json FROM revision_evidence evidence
          JOIN source_record source ON source.id = evidence.source_record_id
          WHERE evidence.revision_id = items.revision_id AND source.source = 'arxiv'
            AND (items.event_id NOT LIKE 'arxiv:%' OR
              (source.external_id = substr(items.event_id, 7) AND source.revision_key = items.revision_key)) LIMIT 1),
          first_cutoff IS NOT NULL)))` : ''}
      AND NOT EXISTS (
        SELECT 1 FROM json_each($labels) wanted
        WHERE NOT EXISTS (SELECT 1 FROM entry_label label WHERE label.event_id = items.event_id AND label.label_key = wanted.value))
      AND ($organization IS NULL OR revision_id IN (SELECT value FROM json_each($organization)))
      AND ($author IS NULL OR revision_id IN (SELECT value FROM json_each($author)))
      AND ($project IS NULL OR EXISTS (
        SELECT 1 FROM effective_revision_target t WHERE t.revision_id = items.revision_id AND t.role = 'project' AND t.target_id IN (SELECT value FROM json_each($project))))
    ), scored AS (
      -- Keep the issue date for filtering. A supplement sorts at its actual arrival,
      -- ahead of that day's regular issue but behind the following day's issue.
      SELECT *, COALESCE(unixepoch(supplemented_at, 'subsec'), unixepoch(included_on, '-8 hours'), 0) AS sort_time,
        ${term ? 'entry_score($term, title, revision_id, labels_json)' : '0'} AS relevance
      FROM selected
    )
    ${page ? `, matches AS (
      SELECT *, COUNT(*) OVER () AS matching_total FROM scored WHERE relevance >= 0
    )
    SELECT * FROM matches
    WHERE $cursor IS NULL OR (${historyOrder}) > ($cursor, $arrival, $included, $rank, $date, $event, $revision)
    ORDER BY ${historyOrder}
    LIMIT ${historyPageSize + 1}` : `SELECT * FROM scored WHERE relevance >= 0
    ORDER BY archived_at_utc DESC NULLS LAST, archive_order DESC NULLS LAST,
      CASE WHEN $scope = 'history' THEN sort_time WHEN $scope = 'current' THEN unixepoch(supplemented_at, 'subsec') END DESC NULLS LAST,
      CASE WHEN $scope = 'history' THEN included_on END DESC NULLS LAST,
      report_rank ASC NULLS LAST, date DESC NULLS LAST, event_id, revision_id`}
  `).all({
    $scope: state, $states: JSON.stringify(filters.publicEditions ? ['pending', 'archived']
      : state === 'history' ? ['pending', 'skipped'] : [state === 'current' ? 'pending' : state]),
    $latest: editionScoped ? selection?.editionCutoff ?? latestEdition(db) : null, $topic: topic ?? null, $from: from ?? null, $through: through ?? null,
    $organization: creditRevisions(db, 'organization', organization), $author: creditRevisions(db, 'author', author),
    $project: ids(project, ['project']), $labels: JSON.stringify(labelKeys),
    $itemId: filters.itemId ?? null, $eventId: selection?.eventId ?? null, $revisionKey: selection?.revisionKey ?? null,
    $onlyPapers: Number(scoped.onlyPapers ?? false),
    $onlyOther: Number(scoped.onlyOther ?? false),
    ...(interests?.enabled ? { $paperRoots: JSON.stringify(interests.topicRoots) } : {}),
    $publicEditions: Number(filters.publicEditions ?? false),
    ...(term ? { $term: term } : {}),
    ...(page ? { $cursor: after?.[0] ?? null, $included: -dateKey(after?.[1]),
      $arrival: -(after?.[6] ?? (after?.[1] ? Date.parse(after[1] + 'T00:00:00+08:00') / 1000 : 0)),
      $rank: after?.[2] ?? null, $date: -dateKey(after?.[3]), $event: after?.[4] ?? null, $revision: after?.[5] ?? null } : {}),
  }).map(row => {
    const labels = JSON.parse(String(row.labels_json)) as string[];
    return { row, labels, score: Number(row.relevance) };
  }).sort((a, b) => state === 'archived' ? 0 : b.score - a.score).map(({ row, labels, score }) => ({
    id: String(row.id), event_id: String(row.event_id), revision_id: String(row.revision_id),
    state: String(row.state), state_version: Number(row.state_version),
    topic_id: String(row.topic_id), title: newsTitle(String(row.title), String(row.event_kind)), reason_to_read: String(row.reason_to_read), date: row.date,
    archived_at: typeof row.archived_at_utc === 'string' ? row.archived_at_utc : null,
    included_on: editionScoped ? row.included_on : null, report_section: row.report_section,
    sort_time: Number(row.sort_time),
    ...(typeof row.supplemented_at === 'string' ? { supplemented_on: beijingDate(row.supplemented_at) } : {}),
    report_rank: typeof row.report_rank === 'number' ? row.report_rank : null,
    labels, score,
    summary: parseJson(String(row.data_json ?? row.summary_json)),
    publicationDate: typeof row.publication_date === 'string' ? row.publication_date : null,
    matchingTotal: typeof row.matching_total === 'number' ? row.matching_total : null,
    snapshot: row.snapshot_json === null ? null : parseJson(String(row.snapshot_json)),
  }));
}

function publicItem({ report_rank, publicationDate, matchingTotal, sort_time, ...item }: ReturnType<typeof queryItems>[number]) {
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
    const date = beijingDate(cutoff);
    const coverage = coverageCounts(editionCoverage(db, date, String(report.run_id)).coverage);
    return { date, cutoff, entries: Number(report.entries), coverage };
  }
  const latest = edition(latestEdition(db));
  const currentDay = latest?.date === today ? latest : latest && latest.date > today ? edition(issueWindow(today).until) : null;
  function unpublished(date: string) {
    const { status, coverage } = editionCoverage(db, date);
    return status === 'unknown' || status === 'published' ? null : { date, status, coverage: coverageCounts(coverage) };
  }
  const collected = latestCollectionDate(db);
  const latestCollection = collected && (!latest || collected > latest.date) ? unpublished(collected) : null;
  const todayCollection = currentDay || !collected || collected < today ? null
    : collected === today ? latestCollection : unpublished(today);
  return { today, timeZone, latestEdition: latest, todayEdition: currentDay, latestCollection, todayCollection };
}

function historyKey(row: ReturnType<typeof queryItems>[number]): HistoryKey {
  return [-row.score, String(row.included_on ?? ''), row.report_rank ?? Number.MAX_SAFE_INTEGER,
    String(row.date ?? ''), row.event_id, row.revision_id, row.sort_time];
}

function decodeHistoryKey(cursor: string): HistoryKey {
  assert(cursor.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(cursor), '历史资讯分页位置无效');
  const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  assert(Array.isArray(key) && (key.length === 6 || (key.length === 7 && Number.isFinite(key[6])))
    && Number.isFinite(key[0]) && Number.isSafeInteger(key[2])
    && [1, 3, 4, 5].every(index => typeof key[index] === 'string'), '历史资讯分页位置无效');
  return key as HistoryKey;
}

export function listHistoryPage(db: DatabaseSync, filters: Filters, cursor?: string) {
  const after = cursor ? decodeHistoryKey(cursor) : undefined;
  const matches = queryItems(db, 'history', filters, { after });
  const page = matches.slice(0, historyPageSize);
  const next = matches.length > page.length
    ? Buffer.from(JSON.stringify(historyKey(page[page.length - 1]))).toString('base64url') : null;
  const total = matches[0]?.matchingTotal ?? (after ? queryItems(db, 'history', filters, {})[0]?.matchingTotal : null) ?? 0;
  return { rows: page.map(publicItem), total, next };
}

export function listTopics(db: DatabaseSync, includeRuleIds = false) {
  // A child rule can still be referenced by an older revision. The parent
  // direction already includes it in recursive topic filters.
  const visible = !includeRuleIds && hasPaperDirections(db)
    ? ' WHERE NOT EXISTS (SELECT 1 FROM paper_direction_rule d WHERE d.topic_id = topic.id AND d.direction_id <> topic.id)' : '';
  return db.prepare('SELECT id, parent_id, label FROM topic' + visible + ' ORDER BY id').all();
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

  const { coverage } = editionCoverage(db, issue, report.run_id);
  return { issue, window, runId: report.run_id, items, coverage };
}

export function getEvents(db: DatabaseSync, eventIds: string[]) {
  const ids = [...new Set(eventIds)];
  const events = new Map<string, ReturnType<typeof readEvent>>();
  if (!ids.length) return events;

  const requested = JSON.stringify(ids);
  const byEvent = importedDigests(db, requested);
  const rows = readEventRows(db, requested);
  for (const id of ids) events.set(id, readEvent(rows, id, byEvent.get(id)));
  return events;
}

export function getEvent(db: DatabaseSync, eventId: string) {
  return getEvents(db, [eventId]).get(eventId)!;
}

export function revisionEvidence(db: DatabaseSync, event: ReturnType<typeof readEvent>, revisionId: string) {
  if (event.kind !== 'paper' || event.revisions.length === 1) return event.evidence;
  const sources = db.prepare('SELECT source_record_id FROM revision_evidence WHERE revision_id = ?').all(revisionId);
  const ids = new Set(sources.map(row => row.source_record_id));
  return event.evidence.filter(record => ids.has(record.id));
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
  const byline = paper ? paperSignature(readPaperReading(db, revision.id)?.evidence).byline : [];
  const entities = revisionEntities(db, revision.id);
  const names = (values: string[], limit: number) => [...new Map(values.map(value => [folded(value), boundedText(value, 120)]))
    .values()].filter(Boolean).slice(0, limit);
  const reported = Array.isArray(background.authors) ? background.authors.map(value =>
    boundedText(typeof value === 'string' ? value : fields(value).name, 150)).filter(Boolean) : [];
  const credits = paper ? bylineIndex(db).credits.get(revision.id) : undefined;
  const affiliations = names(credits?.affiliations ?? edit?.entities?.organization ?? [
    ...(Array.isArray(background.affiliations) ? background.affiliations.map(value => boundedText(value, 150)) : []),
    boundedText(background.organization, 150), ...byline.flatMap(person => person.affiliations), ...entities.organization,
  ], 10);
  const authors = names(credits?.authors ?? edit?.entities?.author ?? (reported.length ? reported : metadata?.authors.length ? metadata.authors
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
  const sources = (edit?.sources ?? revisionEvidence(db, event, revision.id).map(source => ({ url: source.url, label: source.label ?? source.source })))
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

function readEventRows(db: DatabaseSync, requested: string) {
  // Read each relation independently to avoid multiplying revisions by sources and issues.
  function grouped(sql: string) {
    const rows = db.prepare(sql).all(requested);
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const id = String(row.event_id);
      const group = groups.get(id);
      if (group) group.push(row);
      else groups.set(id, [row]);
    }
    return groups;
  }
  const events = new Map(db.prepare(`
    SELECT id, kind, first_published_json FROM event WHERE id IN (SELECT value FROM json_each(?))
  `).all(requested).map(row => [String(row.id), row]));
  const revisions = grouped(`
    SELECT r.event_id, r.id, r.revision_key, r.previous_revision_id, r.title, r.primary_topic_id AS topic_id, r.reason_to_read,
      r.summary_json, r.published_json, i.id AS item_id, i.state, i.state_version, a.snapshot_json
    FROM event_revision r JOIN review_item i ON i.revision_id = r.id
    LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived'
    WHERE r.event_id IN (SELECT value FROM json_each(?)) AND i.state <> 'deleted'
    ORDER BY r.event_id, CASE WHEN r.event_id LIKE 'arxiv:%' THEN CAST(substr(r.revision_key, 2) AS INTEGER) END, r.rowid
  `);
  const evidence = grouped(`
    SELECT e.event_id, s.id, s.source, s.canonical_url AS url, s.published_json, s.submitted_json,
      json_extract(s.payload_json, '$.digestLabel') AS label,
      CASE WHEN s.source = 'github-pr' THEN json_extract(s.payload_json, '$.title') END AS title
    FROM event_evidence e JOIN source_record s ON s.id = e.source_record_id
    WHERE e.event_id IN (SELECT value FROM json_each(?))
    ORDER BY e.event_id, s.source = 'digest-reference', s.source, s.external_id, s.revision_key
  `);
  const reports = grouped(`
    SELECT item.event_id, date(report.cutoff_utc, '+8 hours') AS issue, item.section, item.revision_id
    FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
    WHERE item.event_id IN (SELECT value FROM json_each(?)) AND report.time_zone = 'Asia/Shanghai'
    ORDER BY item.event_id, report.cutoff_utc
  `);
  return { events, revisions, evidence, reports };
}

function readEvent(rows: ReturnType<typeof readEventRows>, eventId: string, imported?: Map<string, string>) {
  const event = rows.events.get(eventId);
  const versions = rows.revisions.get(eventId);
  assert(event && versions?.length, 'Unknown event: ' + eventId);
  const revisions = versions.map(row => ({
    id: String(row.id), revision_key: String(row.revision_key), previous_revision_id: row.previous_revision_id,
    topic_id: String(row.topic_id), title: String(row.title), reason_to_read: String(row.reason_to_read), item_id: String(row.item_id),
    state: String(row.state), state_version: Number(row.state_version),
    summary: parseJson(String(row.summary_json)), published: parseJson(String(row.published_json)),
    importedDigest: imported?.get(String(row.revision_key)) ?? '',
    snapshot: row.snapshot_json === null ? null : parseJson(String(row.snapshot_json)),
  }));
  const evidence = (rows.evidence.get(eventId) ?? []).map(row => ({
    id: String(row.id), source: String(row.source), url: String(row.url),
    label: typeof row.label === 'string' ? row.label : null,
    title: typeof row.title === 'string' ? row.title : null,
    published: parseJson(String(row.published_json)),
    submitted: row.submitted_json === null ? null : parseJson(String(row.submitted_json)),
  }));
  const reports = (rows.reports.get(eventId) ?? []).map(row => ({
    issue: String(row.issue), section: String(row.section), revisionId: String(row.revision_id),
  }));
  return { id: String(event.id), kind: String(event.kind), firstPublished: parseJson(String(event.first_published_json)), revisions, evidence, reports };
}
