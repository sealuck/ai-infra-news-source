import type { DatabaseSync } from 'node:sqlite';
import { bylineIndex } from './byline-index.js';
import { catalogAwardAuthors, loadPaperAwardCatalog, type CatalogPaperAward } from './paper-award-catalog.js';
import { bylineAwardIdentities, identityFor, verifiedPaperAuthorId, type PaperAuthorEvidence, type SignedPaperAuthor } from './paper-credits.js';

type Paper = { id: string; title: string };
type ArchivedPaper = Paper & { authors: string[]; evidence: PaperAuthorEvidence[]; byline: SignedPaperAuthor[] };
type Credit = ReturnType<typeof catalogAwardAuthors>[number];
type Author = { id: string; name: string; papers: Map<string, Paper>; awards: Credit[] };
export type AwardWork = { record: CatalogPaperAward; archived: Map<string, string> };
type Source = {
  venue: string; kind: string; count: number; authors: Set<string>;
  works: Map<string, AwardWork>;
};

const awardKey = (year: number, award: string, title: string) => JSON.stringify([year, award, title]);

function sourceKind(venue: string) {
  if (venue === 'TRETS' || venue === 'IEEE TC') return '期刊';
  if (venue === 'ACM') return '学会';
  return '会议';
}

// The byline index changes with database writes, the catalogue with updates or overrides.
const cache = new WeakMap<DatabaseSync, {
  credits: ReturnType<typeof bylineIndex>['credits'];
  records: ReturnType<typeof loadPaperAwardCatalog>;
  stats: ReturnType<typeof summarizeAwards>;
}>();

export function awardInsights(db: DatabaseSync) {
  const { credits } = bylineIndex(db);
  const records = loadPaperAwardCatalog();
  const last = cache.get(db);
  if (last?.credits === credits && last.records === records) return last.stats;
  const rows = db.prepare(`SELECT r.id, r.event_id, COALESCE(edit.title, json_extract(a.snapshot_json, '$.title'), r.title) AS title
    FROM review_item i JOIN event_revision r ON r.id = i.revision_id
    JOIN event e ON e.id = r.event_id AND e.kind = 'paper'
    JOIN archive_entry a ON a.review_item_id = i.id
    LEFT JOIN entry_edit edit ON edit.revision_id = r.id
    WHERE i.state = 'archived' ORDER BY a.archived_at_utc DESC, r.id`).all();
  const stats = summarizeAwards(records, rows.map(row => {
    const signed = credits.get(String(row.id));
    return { id: String(row.event_id), title: String(row.title), authors: signed?.authors ?? [],
      evidence: signed?.evidence ?? [], byline: signed?.unindexed?.byline ?? [] };
  }));
  if (!db.isTransaction) cache.set(db, { credits, records, stats });
  return stats;
}

export function summarizeAwards(records: ReturnType<typeof loadPaperAwardCatalog>, archive: ArchivedPaper[]) {
  const sources = new Map<string, Source>();
  const years = new Map<number, number>();
  const awards = new Map<string, Credit[]>();
  for (const record of records) {
    const { venue, year } = record;
    const source = sources.get(venue) ?? { venue, kind: sourceKind(venue), count: 0, authors: new Set<string>(), works: new Map() };
    // Keep every award searchable, even before its authors are indexed or archived.
    source.works.set(awardKey(year, record.award, record.title), { record, archived: new Map() });
    source.count++;
    sources.set(venue, source);
    years.set(year, (years.get(year) ?? 0) + 1);
    const credited = new Set<string>();
    for (const credit of catalogAwardAuthors([record])) {
      const id = verifiedPaperAuthorId(credit.authorId, credit.workIndex);
      if (credited.has(id)) continue;
      credited.add(id);
      const entries = awards.get(id) ?? [];
      entries.push(credit);
      awards.set(id, entries);
    }
  }

  // This is a retrospective ranking. The feed only shows awards known at publication time.
  const authors = new Map<string, Author>();
  const papers = new Set<string>();
  const matched = new Set<string>();
  for (const paper of archive) {
    papers.add(paper.id);
    const signed = new Map(bylineAwardIdentities(paper.authors, paper.byline, paper.evidence, awards)
      .map(person => [person.name, person.id]));
    for (const name of paper.authors) {
      const id = identityFor(name, paper.evidence) ?? signed.get(name);
      if (!id) continue;
      const entries = awards.get(id);
      if (!entries) continue;
      let author = authors.get(id);
      if (!author) {
        author = { id, name, papers: new Map(), awards: entries.sort((a, b) => b.awardInfo.year - a.awardInfo.year) };
        authors.set(id, author);
        for (const entry of entries) {
          const source = sources.get(entry.awardInfo.venue)!;
          source.authors.add(id);
          const key = awardKey(entry.awardInfo.year, entry.awardInfo.name, entry.title);
          source.works.get(key)!.archived.set(id, name);
        }
      }
      if (!author.papers.has(paper.id)) author.papers.set(paper.id, { id: paper.id, title: paper.title });
      matched.add(paper.id);
    }
  }
  const venues = [...sources.values()].sort((a, b) => b.authors.size - a.authors.size
    || b.count - a.count || a.venue.localeCompare(b.venue));
  return {
    count: records.length, conferences: venues.filter(v => v.kind === '会议').length, recipients: awards.size,
    years: [...years].sort(([a], [b]) => a - b), venues, archived: papers.size, matched: matched.size,
    authors: [...authors.values()].sort((a, b) => b.papers.size - a.papers.size || b.awards.length - a.awards.length
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
  };
}
