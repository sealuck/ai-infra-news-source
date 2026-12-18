import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { arxivAuthorText } from '../collectors/paper-author-sources.js';
import type { IndexedPaperAuthor, paperCareer } from '../collectors/paper-career.js';
import { readJson } from '../core/json.js';
import { githubRepository } from '../core/paper-code.js';
import { root } from '../db/connection.js';
import { catalogAwardAuthors, type PaperAwardInfo } from './paper-award-catalog.js';
import { effectiveAwards } from './award-updates.js';
import { publicSourceUrl } from './public-feed.js';

export type PaperCredit = {
  name: string; label: string; url: string; awardInfo?: PaperAwardInfo; workIndex?: string; forCurrentPaper?: boolean; authorId?: string;
};
export type ProjectOrganization = { name: string; url: string };
export type PaperAuthorEvidence = {
  date: string;
  identities: IndexedPaperAuthor[];
  notes: (PaperCredit & { workIndex: string })[];
};
export type SignedPaperAuthor = { name: string; emailHash?: string; orcid?: string; groupEmailHashes?: string[] };
type Award = PaperCredit & { awardInfo: PaperAwardInfo; announcedOn?: string; arxivId?: string;
  coauthors?: string[] };

const highlights = readJson(join(root, 'config', 'paper-credit-highlights.json')) as {
  institutions: string[];
  institutionDisplayNames?: Record<string, string>;
  authors: Record<string, PaperCredit[]>;
  repositoryOrganizations?: Record<string, ProjectOrganization>;
  authorIdentityCorrections?: { workIndex: string; indexedAuthorId: string; verifiedAuthorId: string }[];
  authorBylines?: Record<string, { emailHash?: string; orcid?: string; paperNames?: string[]; sourceUrl: string;
    collaboration?: { authors: string[]; sourceUrl: string } }>;
};
export let highlightedInstitutions: string[];
export const institutionDisplayNames = new Map<string, string>();
export function refreshInstitutions() {
  const rules = effectiveAwards(root).highlights;
  highlightedInstitutions = rules.institutions;
  institutionDisplayNames.clear();
  for (const [name, display] of Object.entries(rules.institutionDisplayNames)) {
    institutionDisplayNames.set(name.toLowerCase(), display);
  }
}
refreshInstitutions();
const authorKey = (name: string) => arxivAuthorText(name).toLowerCase();
const authorIdentityCorrections = new Map((highlights.authorIdentityCorrections ?? []).map(correction =>
  [correction.workIndex + '|' + correction.indexedAuthorId, correction.verifiedAuthorId]));
export const verifiedPaperAuthorId = (authorId: string, workIndex?: string) =>
  authorIdentityCorrections.get(workIndex + '|' + authorId) ?? authorId;

export function verifiedProjectOrganizations(evidence: { source: string; url: string }[]) {
  const organizations = new Map<string, ProjectOrganization>();
  for (const item of evidence) {
    const suffix = item.source === 'github-pr' ? /\/pull\/\d+\/?$/
      : item.source === 'github-release' ? /\/releases\/tag\/.+$/ : null;
    const url = suffix && URL.parse(item.url);
    if (!url || !suffix.test(url.pathname)) continue;
    url.pathname = url.pathname.replace(suffix, '');
    const repository = githubRepository(url.href)?.toLowerCase();
    const organization = repository && highlights.repositoryOrganizations?.[repository];
    if (organization) organizations.set(organization.name, organization);
  }
  return [...organizations.values()];
}

export function storedPaperAuthorEvidence(...values: unknown[]) {
  return values.flatMap(value => {
    const item = value as Partial<PaperAuthorEvidence> | null | undefined;
    if (!item || typeof item.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)
      || !Array.isArray(item.identities) || !Array.isArray(item.notes)) return [];
    return [{ date: item.date, identities: item.identities.filter(identity => typeof identity?.name === 'string'
      && /^https:\/\/openalex\.org\/A[1-9]\d*$/i.test(identity.authorId)
      && /^https:\/\/openalex\.org\/W[1-9]\d*$/i.test(identity.paper)),
    notes: item.notes.filter(note => typeof note?.name === 'string' && typeof note.label === 'string'
      && typeof note.url === 'string' && Boolean(publicSourceUrl(note.url))) }];
  });
}

export function mergeVerifiedPaperCredits(previous: PaperAuthorEvidence | null | undefined, current: PaperAuthorEvidence) {
  if (!previous || previous.date !== current.date) return current;
  const signatures = new Map<string, IndexedPaperAuthor[]>();
  for (const identity of [...previous.identities, ...current.identities]) {
    const key = authorKey(identity.name);
    const group = signatures.get(key) ?? [];
    group.push(identity);
    signatures.set(key, group);
  }
  const identities = [...signatures.values()].flatMap(group =>
    new Set(group.map(identity => identity.authorId)).size === 1 ? [group.at(-1)!] : []);
  const names = new Set(identities.map(identity => authorKey(identity.name)));
  const notes = new Map([...previous.notes, ...current.notes].flatMap(note => {
    const key = authorKey(note.name);
    return names.has(key) ? [[key, note] as const] : [];
  }));
  return { date: current.date, identities, notes: [...notes.values()] };
}

export function verifiedPaperCredits(db: DatabaseSync, date: string, career: Awaited<ReturnType<typeof paperCareer>>): PaperAuthorEvidence {
  const identities = career.identities ?? [];
  const archived = db.prepare(`SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id
    WHERE r.event_id = ? AND i.state = 'archived' LIMIT 1`);
  const notes = career.authors.flatMap(author => {
    if (!identities.some(identity => authorKey(identity.name) === authorKey(author.name))) return [];
    const ranked = author.works.flatMap(work => {
      const url = publicSourceUrl(work.url);
      if (!url || !work.indexUrl || work.date >= date) return [];
      const local = Boolean(work.arxivId && archived.get('arxiv:' + work.arxivId));
      const cited = work.citations ?? 0;
      if (!local && (cited < 50 || !['conference', 'journal'].includes(work.venueType ?? ''))) return [];
      return [{ work, url, local, cited }];
    }).sort((a, b) => Number(b.local) - Number(a.local) || b.cited - a.cited);
    const best = ranked[0];
    if (!best) return [];
    const title = best.work.title.trim().replace(/\s+/g, ' ');
    const label = (best.work.position === 1 ? '第一作者' : '合著') + ' · ' + (title.length > 78 ? title.slice(0, 77) + '…' : title);
    return [{ name: author.name, label, url: best.url, workIndex: best.work.indexUrl! }];
  });
  return { date, identities, notes };
}

export function identityFor(name: string, evidence: PaperAuthorEvidence[]): string | undefined {
  const ids = new Set(evidence.flatMap(item => item.identities
    .filter(author => authorKey(author.name) === authorKey(name))
    .map(author => verifiedPaperAuthorId(author.authorId, author.paper))));
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function verifiedPaperAwards(db: DatabaseSync) {
  const awards = new Map<string, Award[]>();
  const add = (id: string, award: Award) => {
    const list = awards.get(id) ?? [];
    list.push(award);
    awards.set(id, list);
  };
  for (const { authorId, ...award } of catalogAwardAuthors()) add(verifiedPaperAuthorId(authorId, award.workIndex), award);
  const anchors = Object.keys(highlights.authors).filter(id => highlights.authors[id].some(note => note.awardInfo));
  const rows = db.prepare(`SELECT r.event_id, json_extract(r.summary_json, '$.authorEvidence') AS initial,
      json_extract(p.evidence_json, '$.authorEvidence') AS enriched
    FROM event_revision r LEFT JOIN paper_reading p ON p.revision_id = r.id
    WHERE r.event_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(anchors));
  for (const eventId of anchors) {
    const evidence = rows.filter(row => row.event_id === eventId).flatMap(row => storedPaperAuthorEvidence(
      ...[row.initial, row.enriched].flatMap(value => typeof value === 'string' ? [JSON.parse(value)] : [])));
    for (const note of highlights.authors[eventId]) {
      if (!note.awardInfo || !publicSourceUrl(note.url)) continue;
      const identity = identityFor(note.name, evidence);
      if (identity) add(identity, { ...note, awardInfo: note.awardInfo });
    }
  }
  return awards;
}

export function paperAwardsForEvidence(evidence: PaperAuthorEvidence[], awards: Map<string, Award[]>) {
  const date = evidence[0]?.date;
  if (!date || !awards.size) return [];
  return [...new Set(evidence.flatMap(item => item.identities.map(author => author.name)))].flatMap(name => {
    const id = identityFor(name, evidence);
    if (!id) return [];
    const entries = awards.get(id) ?? [];
    const direct = entries.find(award => award.workIndex && evidence.some(item => item.identities.some(author =>
      author.paper === award.workIndex && verifiedPaperAuthorId(author.authorId, author.paper) === id)));
    const previous = previousAward(entries, date);
    const award = direct ?? previous;
    return award ? [{ name, label: award.label, url: award.url, awardInfo: award.awardInfo,
      workIndex: award.workIndex, forCurrentPaper: direct ? true : undefined }] : [];
  });
}

function previousAward(entries: Award[], date: string) {
  return entries.filter(award => award.announcedOn ? award.announcedOn <= date : award.awardInfo.year < Number(date.slice(0, 4)))
    .sort((a, b) => b.awardInfo.year - a.awardInfo.year)[0];
}

export function bylineAwardIdentities(authors: string[], byline: SignedPaperAuthor[],
  evidence: PaperAuthorEvidence[], awards: Map<string, Award[]>) {
  const uniqueNames = authors.map(authorKey).filter((key, _, all) => all.indexOf(key) === all.lastIndexOf(key));
  const names = new Set(uniqueNames);
  const indexed = new Set(evidence.flatMap(item => item.identities.map(author => authorKey(author.name))));
  if (uniqueNames.every(key => indexed.has(key))) return [];
  const candidates = new Map<string, Set<string>>();
  const bylineByName = new Map(byline.filter(author => byline.filter(item => authorKey(item.name) === authorKey(author.name)).length === 1)
    .map(author => [authorKey(author.name), author]));
  const namesByOrcid = new Map<string, string[]>();
  for (const [key, signature] of bylineByName) {
    if (signature.orcid && names.has(key)) {
      namesByOrcid.set(signature.orcid, [...(namesByOrcid.get(signature.orcid) ?? []), key]);
    }
  }
  const sharesCoauthors = (coauthors: string[], key: string) =>
    new Set(coauthors.map(authorKey).filter(name => name !== key && names.has(name))).size >= 3;
  for (const [id, entries] of awards) for (const award of entries) {
    const authorByline = highlights.authorBylines?.[id];
    const verified = authorByline && publicSourceUrl(authorByline.sourceUrl) ? authorByline : undefined;
    const collaboration = verified?.collaboration;
    const signed = verified?.orcid ? namesByOrcid.get(verified.orcid) : undefined;
    const verifiedAliases = new Set(verified?.paperNames?.map(authorKey));
    const signedAlias = signed?.length === 1 && verifiedAliases.has(signed[0]) ? signed : [];
    for (const key of new Set([authorKey(award.name), ...signedAlias])) {
      if (!names.has(key) || indexed.has(key)) continue;
      const signature = bylineByName.get(key);
      if (signature?.orcid && verified?.orcid && signature.orcid !== verified.orcid) continue;
      const fingerprintMatch = (signed?.length === 1 && signed[0] === key)
        || (verified?.emailHash && (signature?.emailHash === verified.emailHash
          || signature?.groupEmailHashes?.includes(verified.emailHash)));
      if (!fingerprintMatch && !sharesCoauthors(award.coauthors ?? [], key)
        && !(collaboration && publicSourceUrl(collaboration.sourceUrl) && sharesCoauthors(collaboration.authors, key))) continue;
      const matches = candidates.get(key) ?? new Set<string>();
      matches.add(id);
      candidates.set(key, matches);
    }
  }
  return authors.flatMap(name => {
    const matches = candidates.get(authorKey(name));
    if (matches?.size !== 1) return [];
    return [{ name, id: [...matches][0] }];
  });
}

export function paperAwardsFromByline(eventId: string, date: string, authors: string[], byline: SignedPaperAuthor[],
  evidence: PaperAuthorEvidence[], awards: Map<string, Award[]>): PaperCredit[] {
  return bylineAwardIdentities(authors, byline, evidence, awards).flatMap(({ name, id }) => {
    const award = previousAward((awards.get(id) ?? []).filter(item => 'arxiv:' + item.arxivId !== eventId), date);
    return award ? [{ name, label: award.label, url: award.url, awardInfo: award.awardInfo, workIndex: award.workIndex, authorId: id }] : [];
  });
}

export function paperAuthorNotes(eventId: string, evidence: PaperAuthorEvidence[], awards: Map<string, Award[]>, exported: unknown,
  unindexed?: { date: string; authors: string[]; byline: SignedPaperAuthor[] }) {
  const notes = new Map<string, PaperCredit>(evidence.flatMap(item => item.notes).map(note => [authorKey(note.name), note]));
  if (Array.isArray(exported)) for (const note of exported) {
    if (typeof note?.name === 'string' && typeof note.label === 'string' && typeof note.url === 'string' && publicSourceUrl(note.url)) {
      const key = authorKey(note.name);
      const indexed = note.authorId && evidence.some(item => item.identities.some(author => authorKey(author.name) === key));
      if (!indexed || note.authorId === identityFor(note.name, evidence)) notes.set(key, note);
    }
  }
  for (const note of paperAwardsForEvidence(evidence, awards)) notes.set(authorKey(note.name), note);
  if (unindexed) for (const note of paperAwardsFromByline(eventId, unindexed.date, unindexed.authors, unindexed.byline, evidence, awards)) {
    if (!notes.get(authorKey(note.name))?.awardInfo) notes.set(authorKey(note.name), note);
  }
  for (const note of highlights.authors[eventId] ?? []) {
    const key = authorKey(note.name);
    if (note.awardInfo || !notes.get(key)?.awardInfo) notes.set(key, note);
  }
  return notes;
}

const shortAwardNames = new Map([
  ['best paper', '最佳论文'],
  ['best student paper', '最佳学生论文'],
  ['best long paper', '最佳长论文'],
  ['best short paper', '最佳短论文'],
  ['outstanding paper', '杰出论文'],
  ['distinguished paper', '杰出论文'],
  ['distinguished student paper', '杰出学生论文'],
  ['test of time', '时间检验奖'],
  ['gordon bell prize for climate modelling', '戈登贝尔气候建模奖'],
  ['best paper honorable mention', '最佳论文荣誉提名'],
  ['outstanding paper honorable mention', '杰出论文荣誉提名'],
  ['best paper runner-up', '最佳论文亚军'],
  ['best paper (evaluations and datasets track)', '评测与数据集赛道最佳论文'],
  ['best paper runner-up (evaluations and datasets track)', '评测与数据集赛道最佳论文亚军'],
  ['best paper (datasets & benchmarks track)', '数据集与基准赛道最佳论文'],
  ['honorable mention', '荣誉提名'],
]);

export function compactPaperAward(info: PaperAwardInfo, forCurrentPaper = false) {
  if (!info || typeof info.venue !== 'string' || typeof info.name !== 'string' || !Number.isInteger(info.year)) return '';
  const name = info.name.replace(/\s+Award\b/i, '').trim();
  const award = shortAwardNames.get(name.toLowerCase()) ?? name;
  const label = info.year + ' ' + info.venue + ' ' + award;
  if (forCurrentPaper) return label;
  if (info.position === 'co-first') return '曾以共同一作获 ' + label;
  if (info.position === 1) return '曾以一作获 ' + label;
  if (typeof info.position === 'number' && Number.isInteger(info.position) && info.position > 1) {
    return '曾以第 ' + info.position + ' 作者获 ' + label;
  }
  return '曾获 ' + label;
}
