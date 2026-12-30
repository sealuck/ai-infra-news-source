import type { DatabaseSync } from 'node:sqlite';
import { parseJson } from './json.js';

export interface PaperMetadata {
  id: string;
  version: string;
  title: string;
  url: string;
  abstract: string;
  authors: string[];
  creators: { creatorType: 'author'; firstName?: string; lastName?: string; name?: string }[];
  doi: string | null;
  date: string | null;
  dateBasis?: 'announcement';
}

export function validRssAnnouncement(announced: string, url: string) {
  return /^https:\/\/rss\.arxiv\.org\/rss\/[a-z][\w.-]*(?:\+[a-z][\w.-]*)*$/.test(url)
    && Number.isFinite(Date.parse(announced)) && new Date(announced).toISOString() === announced;
}

// The bibliography date also bounds author and award research. RSS's first
// public announcement can bound that search without becoming a submission.
export function paperReferenceDate(payload: Record<string, unknown>, version: string): Pick<PaperMetadata, 'date' | 'dateBasis'> {
  const history = payload.history as { version?: string; submittedAt?: string }[] | undefined;
  const first = history?.find(item => item.version === 'v1');
  if (first?.submittedAt) return { date: first.submittedAt.slice(0, 10) };
  const rss = payload.rssAnnouncement as { announced: string; type: string; url: string } | undefined;
  if (version === 'v1' && payload.metadataSource === 'rss' && payload.windowBasis === 'announcement'
    && rss?.type === 'new' && validRssAnnouncement(rss.announced, rss.url))
    return { date: rss.announced.slice(0, 10), dateBasis: 'announcement' as const };
  return { date: null };
}

export function paperMetadata(db: DatabaseSync, eventId: string, revisionId: string): PaperMetadata | null {
  const match = /^arxiv:(\d{4}\.\d{4,5})$/.exec(eventId);
  if (!match) return null;
  const record = db.prepare(
    "SELECT s.payload_json, s.revision_key, s.canonical_url FROM revision_evidence e " +
    "JOIN source_record s ON s.id = e.source_record_id JOIN event_revision r ON r.id = e.revision_id " +
    "WHERE e.revision_id = ? AND s.source = 'arxiv' AND s.external_id = ? AND s.revision_key = r.revision_key",
  ).get(revisionId, match[1]);
  if (!record) return null;
  const payload = parseJson(String(record.payload_json)) as {
    title?: string; abstract?: string; authors?: string[]; creators?: PaperMetadata['creators'];
    doi?: string; history?: { submittedAt?: string }[];
  };
  if (!payload.title || !payload.authors?.length) return null;
  const creators = payload.creators ?? payload.authors.map(name => {
    const separator = name.lastIndexOf(' ');
    if (separator < 0) return { creatorType: 'author' as const, name };
    return { creatorType: 'author' as const, firstName: name.slice(0, separator), lastName: name.slice(separator + 1) };
  });
  return {
    id: match[1], version: String(record.revision_key), title: payload.title, url: String(record.canonical_url),
    abstract: payload.abstract ?? '', authors: payload.authors, creators, doi: payload.doi ?? null,
    ...(payload.history?.[0]?.submittedAt ? { date: payload.history[0].submittedAt.slice(0, 10) }
      : paperReferenceDate(payload, String(record.revision_key))),
  };
}
