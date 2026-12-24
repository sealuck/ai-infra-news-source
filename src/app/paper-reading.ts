import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { plainText, fetchPaper, readHtml, SourceHttpError } from '../collectors/arxiv.js';
import { arxivAuthorText, isAuthorNote, openAlexBylineName } from '../collectors/paper-author-sources.js';
import { paperCareer } from '../collectors/paper-career.js';
import { printedAuthorNames, readPaperPdf, type PdfSignature } from '../collectors/paper-pdf.js';
import { proposePdfAffiliations } from './pdf-byline.js';
import { hash, parseJson } from '../core/json.js';
import { paperMetadata } from '../core/paper.js';
import { issueWindow } from '../core/time.js';
import { transaction } from '../db/connection.js';
import { compactInstitutions, paperProfile } from './paper-profile.js';
import { mergeVerifiedPaperCredits, paperAuthorNotes, storedPaperAuthorEvidence, verifiedPaperAwards, verifiedPaperCredits, type PaperAuthorEvidence, type SignedPaperAuthor } from './paper-credits.js';

type Byline = SignedPaperAuthor & { affiliations: string[] };
type PaperHtml = { byline: Byline[]; sections: { title: string; anchor: string }[]; affiliations?: string[] };
interface PaperReading {
  metadata?: { title: string; abstract: string; authors: string[]; firstDate?: string };
  html?: PaperHtml | null;
  pdf?: PdfSignature | null;
  authorEvidence?: PaperAuthorEvidence | null;
  authorEvidencePending?: boolean;
  verification?: PaperVerification;
  bylineVersion?: number;
}

type Check = 'pending' | 'verified' | 'partial' | 'unmatched' | 'unavailable';
type PaperVerification = {
  authors: Check; affiliations: Check; identities: Check; awards: Check;
  checkedAt?: string; authorCount: number; identifiedCount: number; awardCount: number;
};

function identifiedAuthors(authors: string[], evidence: PaperAuthorEvidence[]) {
  const names = authors.map(name => arxivAuthorText(name).toLowerCase());
  const identities = evidence.flatMap(item => item.identities);
  return names.filter((name, i) => names.indexOf(name) === i && names.lastIndexOf(name) === i
    && new Set(identities.filter(row => arxivAuthorText(row.name).toLowerCase() === name).map(row => row.authorId)).size === 1).length;
}

export function paperLinks(eventId: string, version: string) {
  const id = /^arxiv:(\d{4}\.\d{4,5})$/.exec(eventId)?.[1];
  if (!id || !/^v[1-9]\d*$/.test(version)) return null;
  const key = id + version;
  return { key, abstract: 'https://arxiv.org/abs/' + key, html: 'https://arxiv.org/html/' + key };
}

export function readPaperReading(db: DatabaseSync, revisionId: string) {
  const row = db.prepare('SELECT evidence_json, last_error FROM paper_reading WHERE revision_id = ?').get(revisionId);
  if (!row) return null;
  return { evidence: parsePaperReading(String(row.evidence_json)), delayed: row.last_error !== null };
}

export function parsePaperReading(json: string) {
  const evidence = parseJson(json) as PaperReading;
  if (evidence.html) evidence.html = reconcilePaperByline(evidence.html, evidence.metadata?.authors ?? []);
  return evidence;
}

function hasAffiliations(source?: Pick<PaperHtml, 'affiliations' | 'byline'> | null) {
  return Boolean(source?.affiliations?.length || source?.byline.some(person => person.affiliations.length));
}

function mappedAuthors(source?: Pick<PaperHtml, 'byline'> | null) {
  return new Set(source?.byline.filter(p => p.affiliations.length).map(p => authorNameKey(p.name)));
}

function flattened(html?: PaperHtml | null) {
  const values = [...html?.affiliations ?? [], ...html?.byline.flatMap(p=>p.affiliations) ?? []];
  return values.filter(text => (text.match(/\b(?:university|college|institute|laboratory|lab|research|innovation)\b/gi) ?? []).length >= 3
    || /\bUniversity\s+[A-Z][a-z]+\s+University\b/.test(text));
}

function preferPdf(html: PaperHtml | null | undefined, pdf: PdfSignature) {
  if (!hasAffiliations(html)) return true;
  const combined = authorNameKey(pdf.affiliations.join(' '));
  if (pdf.affiliations.length>1 && flattened(html).some(value=>authorNameKey(value)===combined)
    && (html?.affiliations ?? []).every(s=>authorNameKey(s)===combined || pdf.affiliations.includes(s))) return true;
  if (!html || html.affiliations?.length) return false;
  const original = mappedAuthors(html);
  const updated = mappedAuthors(pdf);
  if (updated.size <= original.size || ![...original].every(name => updated.has(name))) return false;
  // A PDF can separate institutions flattened into a single HTML cell. Keep
  // the HTML if the PDF would lose any of its institution names.
  const printed = ' ' + authorNameKey(pdf.affiliations.join(' ')) + ' ';
  return html.byline.every(p => {
    if (!p.affiliations.length) return true;
    const corresponding = pdf.byline.find(row => authorNameKey(row.name) === authorNameKey(p.name));
    return p.affiliations.every(value => {
      const cell = ' ' + authorNameKey(value) + ' ';
      return printed.includes(cell) && corresponding?.affiliations.some(name => cell.includes(' ' + authorNameKey(name) + ' '));
    });
  });
}

// Keep HTML availability and PDF provenance separate. A PDF never supplies HTML sections.
export function paperSignature(reading?: PaperReading): {
  byline: Byline[]; affiliations: string[]; url?: string; authorLine?: string;
} {
  const html = reading?.html;
  const pdf = reading?.pdf;
  if (!pdf || !preferPdf(html, pdf)) return { byline: html?.byline ?? [], affiliations: html?.affiliations ?? [] };
  if (pdf.authorLine) return { byline: pdf.byline, affiliations: pdf.affiliations, url: pdf.url, authorLine: pdf.authorLine };
  const byline: Byline[] = pdf.byline.map(person => {
    const same = html?.byline.filter(p => authorNameKey(p.name) === authorNameKey(person.name));
    return same?.length === 1 ? { ...same[0], ...person } : person;
  });
  const combined = pdf.affiliations.length > 1 ? authorNameKey(pdf.affiliations.join(' ')) : undefined;
  for (const person of html?.byline ?? []) {
    // A flattened institution list is paper-level evidence only. Preserve
    // any other signed affiliations and identifiers for this author.
    if (!pdf.byline.some(p => authorNameKey(p.name) === authorNameKey(person.name)))
      byline.push({...person, affiliations:person.affiliations.filter(s=>authorNameKey(s)!==combined)});
  }
  return { byline, affiliations: pdf.affiliations, url: pdf.url };
}

export type PaperByline = { url: string; byline: Byline[]; affiliations: string[]; authorLine?: string; method?: PdfSignature['method']; corresponding?: string };
export const bylineVersion = 3;

// Editorial review, manual imports and the background worker share the same
// evidence rules. Callers may defer the slower PDF pass until all HTML is read.
export async function collectPaperByline(links: NonNullable<ReturnType<typeof paperLinks>>, authors: string[],
  sources: Pick<PaperReading, 'html' | 'pdf' | 'bylineVersion'>,
  load: { html?: () => Promise<string>; pdf?: () => Promise<PdfSignature | null> }) {
  const errors: unknown[] = [];
  // Revisit old negative parses once. A previously successful PDF is reusable.
  if (sources.pdf && (sources.pdf.url !== 'https://arxiv.org/pdf/' + links.key ||
    (!hasAffiliations(sources.pdf) && sources.bylineVersion !== bylineVersion))) delete sources.pdf;
  if (sources.html) sources.html = reconcilePaperByline(sources.html, authors);
  if (sources.html === undefined && !hasAffiliations(sources.pdf) && load.html) {
    try {
      sources.html = parsePaperHtml(await load.html(), authors);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('HTTP 404 ')) sources.html = null;
      else errors.push(error);
    }
  }
  const limited = errors.some(error => error instanceof SourceHttpError && error.status === 429);
  const needsPdf = !limited && sources.pdf === undefined && (flattened(sources.html).length>0 ||
    (!sources.html?.affiliations?.length && mappedAuthors(sources.html).size < new Set(authors.map(authorNameKey)).size));
  if (needsPdf && load.pdf) {
    try {
      const pdf = await load.pdf();
      if (pdf && pdf.url !== 'https://arxiv.org/pdf/' + links.key) throw new Error('Unexpected paper PDF version');
      sources.pdf = pdf;
      if (hasAffiliations(sources.pdf)) errors.length = 0;
    } catch (error) {
      errors.push(error);
    }
  }
  sources.bylineVersion = bylineVersion;
  const signed = paperSignature(sources);
  const affiliations = [...new Set([...signed.byline.flatMap(p => p.affiliations), ...signed.affiliations])];
  const evidence: PaperByline = { ...signed, url: signed.url ?? links.html, affiliations,
    ...(signed.url && sources.pdf && { method: sources.pdf.method, corresponding: sources.pdf.corresponding }) };
  return { evidence, errors, needsPdf: needsPdf && sources.pdf === undefined };
}

export function readPaperMetadata(db: DatabaseSync, eventId: string, revisionId: string) {
  const stored = readPaperReading(db, revisionId)?.evidence.metadata;
  return stored?.abstract ? stored : paperMetadata(db, eventId, revisionId) ?? stored;
}

export function readAbstractTranslation(db: DatabaseSync, revisionId: string, original: string) {
  const row = db.prepare('SELECT translation FROM paper_abstract_translation WHERE revision_id = ? AND original_hash = ?')
    .get(revisionId, hash(original));
  return typeof row?.translation === 'string' ? row.translation : '';
}

export function saveAbstractTranslation(db: DatabaseSync, eventId: string, version: string, value: string) {
  assert(paperLinks(eventId, version), 'Expected a versioned arXiv paper');
  return transaction(db, () => {
    const row = db.prepare('SELECT id FROM event_revision WHERE event_id = ? AND revision_key = ?').get(eventId, version);
    assert(typeof row?.id === 'string', 'Paper revision does not exist');
    writeAbstractTranslation(db, eventId, row.id, value);
    return { eventId, version };
  });
}

export function writeAbstractTranslation(db: DatabaseSync, eventId: string, revisionId: string, value: string, originalHash?: string) {
  const translation = value.trim();
  assert(translation && translation.length <= 24000, 'Expected a nonempty abstract translation');
  const metadata = readPaperMetadata(db, eventId, revisionId);
  assert(metadata?.abstract, 'Original abstract is not available');
  const currentHash = hash(metadata.abstract);
  assert(originalHash === undefined || originalHash === currentHash, '原文摘要已改变，请按当前版本重新核对译文');
  db.prepare('INSERT INTO paper_abstract_translation VALUES (?, ?, ?) ON CONFLICT(revision_id) DO UPDATE SET original_hash = excluded.original_hash, translation = excluded.translation')
    .run(revisionId, currentHash, translation);
}

function latexElements(html: string, className: string) {
  const open: { tag: string; start: number; contentStart: number; matches: boolean }[] = [];
  const elements: { start: number; end: number; content: string }[] = [];
  for (const match of html.matchAll(/<(\/?)(span|div)\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)) {
    const [markup, closing, name] = match;
    const tag = name.toLowerCase();
    const start = match.index;
    if (!closing) {
      const classes = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(markup);
      const matches = (classes?.[1] ?? classes?.[2] ?? '').split(/\s+/).includes(className);
      open.push({ tag, start, contentStart: start + markup.length, matches });
      continue;
    }
    const index = open.findLastIndex(element => element.tag === tag);
    if (index < 0) continue;
    const element = open[index];
    open.length = index;
    if (element.matches) elements.push({ start: element.start, end: start + markup.length, content: html.slice(element.contentStart, start) });
  }
  return elements.sort((a, b) => a.start - b.start);
}

function bylineText(markup: string) {
  const text = markup.split(/<(?:span|div|a)\b[^>]*(?:\bclass\s*=\s*["'][^"']*\bltx_(?:note|note_mark|role_email)\b|\bhref\s*=\s*["']mailto:)/i, 1)[0];
  return plainText(text.replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, ''))
    .split(/\bEmail\s*:|\{[^{}]+\}@[\p{L}\d.-]+\.[\p{L}]{2,}|(?:^|\s|[,(;])[^\s@<>]+@[\p{L}\d.-]+\.[\p{L}]{2,}|\s+(?:(?:co-)?corresponding authors?|(?:authors? )?contributed equally|equal contribution)\b/iu, 1)[0]
    .trim();
}

const authorNameKey = (value: string) => arxivAuthorText(value.replace(/\\(?:firstname|lastname|fnsep)\b/g, ' '))
  .toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

function bylineEmailHashes(markups: string[]) {
  const addresses = new Set<string>();
  for (const markup of markups) {
    const text = plainText(markup).replace(/\{([^{}]+)\}@([\w.-]+\.[a-z]{2,})/gi, (_full, users: string, domain: string) =>
      users.split(',').map(user => user.trim() + '@' + domain).join(' '));
    const links = [...markup.matchAll(/\bhref=["']mailto:([^"'?\s]+)["']/gi)].map(match => match[1]);
    for (const address of [...links, ...(text.match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi) ?? [])]) {
      addresses.add(address.toLowerCase());
    }
  }
  return [...addresses].map(address => hash(address));
}

function numberedSuperscripts(markup: string) {
  return [...markup.matchAll(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi)].flatMap(match => {
    const text = plainText(match[1]);
    return /^\d+(?:\s*,\s*\d+)*$/.test(text) ? [{
      numbers: text.split(',').map(number => number.trim()), start: match.index, end: match.index + match[0].length,
    }] : [];
  });
}

function groupedByline(person: string, contacts: { content: string }[], authors: readonly string[], emailHashes: string[]): Byline[] {
  const markers = numberedSuperscripts(person);
  if (markers.length < 2 || bylineText(person.slice(markers.at(-1)!.end))) return [];
  const affiliations = new Map<string, Set<string>>();
  for (const { content } of contacts) {
    const groups = numberedSuperscripts(content);
    groups.forEach((group, index) => {
      const affiliation = bylineText(content.slice(group.end, groups[index + 1]?.start));
      if (/\p{L}/u.test(affiliation)) for (const number of group.numbers) {
        const values = affiliations.get(number) ?? new Set<string>();
        affiliations.set(number, values.add(affiliation));
      }
    });
  }
  const names = new Set(authors.map(authorNameKey));
  const byline = markers.map((marker, index) => ({
    name: bylineText(person.slice(markers[index - 1]?.end ?? 0, marker.start)).replace(/^[\s,;]+(?:and\s+)?/i, ''),
    affiliations: marker.numbers.flatMap(number => [...affiliations.get(number) ?? []]),
    ...(emailHashes.length ? { groupEmailHashes: emailHashes } : {}),
  }));
  return markers.every(marker => marker.numbers.every(number => affiliations.get(number)?.size === 1))
    && byline.every(author => author.affiliations.length && author.name && (!names.size || names.has(authorNameKey(author.name))))
    && new Set(byline.map(author => authorNameKey(author.name))).size === byline.length ? byline : [];
}

function authorListMatcher(authors: readonly string[]) {
  const names = [...new Set(authors.map(authorNameKey).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  return (value: string) => {
    let remaining = authorNameKey(value);
    if (!remaining) return false;
    while (remaining) {
      const name = names.find(name => remaining === name || remaining.startsWith(name + ' '));
      if (!name) return false;
      remaining = remaining.slice(name.length).trimStart().replace(/^and\s+/, '');
    }
    return true;
  };
}

function cleanInstitutions(values: string[]) {
  return values.map(value => value.replace(/\s*\((?:co-)?corresponding authors?\)$/i, '').trim())
    .filter(value => value && !/https?:\/\/|^www\.|@|^orcid\b|^\d{4}-\d{4}-\d{4}-[\dX]{4}/i.test(value) && !isAuthorNote(value));
}

// Some templates split a name across creators, or spell one token differently
// between the metadata and a long byline. This can corroborate the document,
// never the identity or affiliations of the person whose name differs.
function corroboratedRoster(byline: Byline[], authors: readonly string[]) {
  const signed = authorNameKey(byline.map(person => person.name).join(' '));
  const expected = authorNameKey(authors.join(' '));
  if (!expected || !signed) return false;
  if (signed === expected) return true;
  if (new Set(authors.map(authorNameKey)).size < 4) return false;
  const words = expected.split(' ');
  const printed = signed.split(' ');
  return printed.length === words.length && printed.filter((word, i) => word !== words[i]).length === 1;
}

const addressOnly = /^[\p{L} .-]+,\s*[A-Z]{2},\s*USA$/u;

// Apply the same exclusions to legacy summaries when they supply the displayed institutions.
export function paperInstitutions(values: string[], authors: readonly string[]) {
  const isAuthorList = authorListMatcher(authors);
  return compactInstitutions(cleanInstitutions(values).filter(name => !isAuthorList(name)));
}

export function reconcilePaperByline(html: PaperHtml, authors: readonly string[]): PaperHtml {
  const names = new Set(authors.map(openAlexBylineName).filter(Boolean));
  const isAuthorList = authorListMatcher(authors.length ? authors : html.byline.map(p => p.name));
  const affiliations = new Set(cleanInstitutions(html.affiliations ?? []).filter(name => !isAuthorList(name)));
  let corroborated: boolean | undefined;
  const byline = html.byline.flatMap(person => {
    const values = cleanInstitutions(person.affiliations);
    const group = names.size > 0 && !names.has(openAlexBylineName(person.name));
    if (group && !isAuthorList(person.name)) {
      corroborated ??= corroboratedRoster(html.byline, authors);
      if (!corroborated) return [];
    }
    const institutions = values.filter((value, index) => !isAuthorList(value) &&
      ((!group && !index) || !addressOnly.test(value)));
    // A group or a second row of authors in the affiliation field provides
    // paper-level evidence only. Never attribute its ORCID or email to one person.
    if (group || values.some(isAuthorList)) {
      for (const institution of institutions) affiliations.add(institution);
      return [];
    }
    return [{ ...person, affiliations: institutions }];
  });
  return { ...html, byline, ...(html.affiliations || affiliations.size ? { affiliations: [...affiliations] } : {}) };
}

export function parsePaperHtml(html: string, authors: readonly string[] = []): PaperHtml {
  const article = html.match(/<article\b[^>]*class=["'][^"']*\bltx_document\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (!article) throw new Error('arXiv HTML does not contain a LaTeXML article');
  const header = article.split(/<(?:section|div)\b[^>]*class=["'][^"']*\bltx_(?:abstract|section)\b/)[0];
  const byline = latexElements(header, 'ltx_creator').flatMap(({ content: creator }) => {
    const person = latexElements(creator, 'ltx_personname')[0]?.content ?? '';
    const name = bylineText(person);
    const contacts = latexElements(creator, 'ltx_role_affiliation');
    const institutions = latexElements(creator, 'ltx_affiliation_institution')
      .filter(institution => !contacts.some(contact => institution.start >= contact.start && institution.end <= contact.end));
    const affiliations = [...contacts, ...institutions].sort((a, b) => a.start - b.start)
      .map(({ content }) => bylineText(content).replace(/^Affiliation:\s*/i, '').replace(/\s+([,;])/g, '$1').replace(/[,;]+$/, '').trim())
      .filter(value => /\p{L}/u.test(value) && !value.includes('@'));
    const emailHashes = bylineEmailHashes([
      ...latexElements(creator, 'ltx_role_email').map(({ content }) => content),
      ...contacts.flatMap(({ content }) => /\bEmail\s*:/i.test(content) ? [content.split(/\bEmail\s*:/i).slice(1).join(' ')] : []),
    ]);
    const group = groupedByline(person, contacts, authors, emailHashes);
    if (group.length) return group;
    const orcids = new Set([...creator.matchAll(/\bhref=["']https?:\/\/orcid\.org\/(\d{4}-\d{4}-\d{4}-[\dX]{4})\/?["']/gi)]
      .map(match => match[1].toUpperCase()));
    const signature: SignedPaperAuthor = { name,
      ...(emailHashes.length === 1 ? { emailHash: emailHashes[0] } : {}),
      ...(orcids.size === 1 ? { orcid: [...orcids][0] } : {}) };
    return name && (affiliations.length || signature.emailHash || signature.orcid)
      ? [{ ...signature, affiliations: [...new Set(affiliations)] }] : [];
  });
  const sections = [...article.matchAll(/<section\b([^>]*\bclass=["'][^"']*\bltx_section\b[^"']*["'][^>]*)>\s*<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/g)]
    .flatMap(([, attributes, heading]) => {
      const anchor = attributes.match(/\bid=["']([\w.:-]+)["']/)?.[1];
      const title = plainText(heading);
      return anchor && title ? [{ title, anchor }] : [];
    });
  return reconcilePaperByline({ byline, sections }, authors);
}

const readingTargets = `
  FROM event_revision r JOIN event e ON e.id = r.event_id
  JOIN review_item i ON i.revision_id = r.id
  LEFT JOIN paper_reading p ON p.revision_id = r.id
  WHERE e.kind = 'paper' AND i.state <> 'deleted'
    AND ($cutoff IS NULL OR EXISTS (SELECT 1 FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
      WHERE item.revision_id = r.id AND report.time_zone = 'Asia/Shanghai' AND report.cutoff_utc = $cutoff))`;

export function paperVerificationStatus(db: DatabaseSync, issue?: string) {
  let catalog: ReturnType<typeof verifiedPaperAwards> | undefined;
  return db.prepare(`SELECT r.event_id, r.revision_key, p.retry_after_utc,
    CASE WHEN json_type(p.evidence_json, '$.verification') IS NULL THEN p.evidence_json END AS legacy,
    json_extract(r.summary_json, '$.authorEvidence') AS initial_evidence,
    json_extract(r.summary_json, '$.authorAwards') AS initial_awards,
    json_extract(p.evidence_json, '$.verification') AS checks
    ${readingTargets} ORDER BY r.rowid DESC`).all({ $cutoff: issue ? issueWindow(issue).until : null }).map(row => {
    const eventId = String(row.event_id);
    const version = String(row.revision_key);
    const fallback = paperLinks(eventId, version) ? 'pending' : 'unavailable';
    // Older jobs may already have bylines while waiting for indexing.
    // Derive their status locally without advancing the retry time.
    const cached = row.legacy ? parsePaperReading(String(row.legacy)) : undefined;
    const verification = row.checks ? parseJson(String(row.checks)) as PaperVerification
      : cached?.metadata ? verificationFor(eventId, cached, cached.metadata.firstDate,
        storedPaperAuthorEvidence(row.initial_evidence && parseJson(String(row.initial_evidence))),
        row.initial_awards && parseJson(String(row.initial_awards)), catalog ??= verifiedPaperAwards(db))
      : { authors: fallback, affiliations: fallback, identities: fallback, awards: fallback };
    return { eventId, version, verification, retryAfter: row.retry_after_utc };
  });
}

function takeJobs(db: DatabaseSync, issue?: string) {
  const now = new Date();
  const claimedUntil = new Date(now.getTime() + 120_000).toISOString();
  const cutoff = issue ? issueWindow(issue).until : null;
  return transaction(db, () => {
    const candidates = db.prepare(`
      SELECT r.id, r.event_id, r.revision_key, p.evidence_json,
        json_extract(r.summary_json, '$.authorEvidence') AS initial_evidence,
        json_extract(r.summary_json, '$.authorAwards') AS initial_awards
      ${readingTargets}
        AND r.event_id GLOB 'arxiv:[0-9][0-9][0-9][0-9].[0-9][0-9][0-9][0-9]*'
        AND (p.revision_id IS NULL OR p.retry_after_utc <= $now
          OR (p.retry_after_utc IS NULL AND (json_type(p.evidence_json, '$.verification') IS NULL
            OR (json_array_length(p.evidence_json, '$.pdf.affiliations') = 0
              AND coalesce(json_extract(p.evidence_json, '$.bylineVersion'), 0) < $bylineVersion))))
      ORDER BY r.rowid DESC
    `).iterate({ $now: now.toISOString(), $cutoff: cutoff, $bylineVersion: bylineVersion });
    const ready = [];
    for (const row of candidates) {
      const eventId = String(row.event_id);
      const links = paperLinks(eventId, String(row.revision_key));
      if (!links) continue;
      ready.push({ revisionId: String(row.id), eventId, links, claimedUntil,
        initial: storedPaperAuthorEvidence(row.initial_evidence && parseJson(String(row.initial_evidence))),
        awards: row.initial_awards && parseJson(String(row.initial_awards)),
        cached: row.evidence_json ? parseJson(String(row.evidence_json)) as PaperReading : {} });
      if (ready.length === 3) break;
    }
    const claim = db.prepare(`
      INSERT INTO paper_reading (revision_id, evidence_json, retry_after_utc) VALUES (?, '{}', ?)
      ON CONFLICT(revision_id) DO UPDATE SET retry_after_utc = excluded.retry_after_utc
    `);
    for (const job of ready) claim.run(job.revisionId, claimedUntil);
    return ready;
  });
}

async function enrichPaper(db: DatabaseSync, { revisionId, eventId, links, cached, claimedUntil, initial, awards }: ReturnType<typeof takeJobs>[number],
  catalog: ReturnType<typeof verifiedPaperAwards>) {
  const stored = paperMetadata(db, eventId, revisionId);
  const metadata = async () => {
    if (cached.metadata) return cached.metadata;
    if (stored?.abstract) return { title: stored.title, abstract: stored.abstract, authors: stored.authors, firstDate: stored.date ?? undefined };
    const paper = (await fetchPaper(links.key)).payload;
    return { title: paper.title, abstract: paper.abstract, authors: paper.authors,
      firstDate: paper.history.find(item => item.version === 'v1')?.submittedAt.slice(0, 10) };
  };
  const errors: unknown[] = [];
  try { cached.metadata = await metadata(); }
  catch (error) { errors.push(error); }
  const paper = cached.metadata;
  if (!errors.some(error => error instanceof SourceHttpError && error.status === 429)) {
    const result = await collectPaperByline(links, paper?.authors ?? stored?.authors ?? [], cached, {
      html: () => readHtml(links.html),
      pdf: paper && (() => readPaperPdf(links.key, paper, lines => proposePdfAffiliations(db, lines))),
    });
    if (paper && result.evidence.authorLine) paper.authors = printedAuthorNames(paper.authors, result.evidence.authorLine) ?? paper.authors;
    errors.push(...result.errors);
  }
  const hour = 60 * 60_000;
  let rateLimitMs = 0;
  let failed = false;
  for (const error of errors) {
    if (error instanceof SourceHttpError && error.status === 429) {
      rateLimitMs = Math.max(rateLimitMs, 1000, error.retryAfterMs ?? 30_000);
    } else failed = true;
  }
  let retryCreditsAfter = 0;
  const authors = cached.metadata?.authors ?? [];
  const firstDate = stored?.date ?? cached.metadata?.firstDate;
  const initialCount = identifiedAuthors(authors, initial);
  const ready = authors.length > 0 && initialCount === authors.length;
  if (!ready && (cached.authorEvidence === undefined || cached.authorEvidencePending) && cached.metadata) {
    const { title, authors } = cached.metadata;
    if (firstDate && authors.length) {
      const career = await paperCareer({ id: eventId.slice(6), doi: stored?.doi ?? undefined, title, authors, firstDate },
        AbortSignal.timeout(15_000), fetch, { representative: true });
      const paperAge = Date.now() - Date.parse(firstDate);
      if (career.rateLimitMs !== undefined) rateLimitMs = Math.max(rateLimitMs, 1000, career.rateLimitMs);
      else if (career.retry) retryCreditsAfter = hour;
      if (career.awaitingIndex && paperAge < 30 * 24 * hour) retryCreditsAfter = 24 * hour;
      if ((!retryCreditsAfter && career.rateLimitMs === undefined) || career.identities?.length) {
        cached.authorEvidence = mergeVerifiedPaperCredits(cached.authorEvidence, verifiedPaperCredits(db, firstDate, career));
      }
      cached.authorEvidencePending = retryCreditsAfter || career.rateLimitMs !== undefined ? true : undefined;
    } else {
      cached.authorEvidence = null;
      cached.authorEvidencePending = undefined;
    }
  }
  cached.verification = { ...verificationFor(eventId, cached, firstDate, initial, awards, catalog), checkedAt: new Date().toISOString() };
  const retryAfter = Math.max(rateLimitMs, failed ? hour : retryCreditsAfter);
  const retry = retryAfter ? new Date(Date.now() + retryAfter).toISOString() : null;
  const update = db.prepare('UPDATE paper_reading SET evidence_json = ?, retry_after_utc = ?, last_error = ? WHERE revision_id = ? AND retry_after_utc = ?');
  transaction(db,()=>{
    if (!update.run(JSON.stringify(cached),retry,errors.join('\n') || null,revisionId,claimedUntil).changes) return;
    // A successful background lookup must also replace the pending text
    // on the card. Never rewrite curated editions or user overrides.
    const original = db.prepare('SELECT summary_json FROM event_revision WHERE id=?').get(revisionId);
    const summary = original && JSON.parse(String(original.summary_json));
    if (summary?.profileVersion!==1 || summary.background?.affiliations?.length) return;
    const signature=paperSignature(cached);
    if (!hasAffiliations(signature)) return;
    const signed={...signature,url:signature.url ?? links.html,
      affiliations:[...new Set([...signature.affiliations,...signature.byline.flatMap(p=>p.affiliations)])],
      corresponding:signature.url ? cached.pdf?.corresponding : undefined};
    refreshPaperProfile(db,eventId,links.key.slice(eventId.slice(6).length),signed);
  });
  return { eventId, revisionId, available: Boolean(cached.metadata || cached.html), retry: Boolean(retry),
    verification: cached.verification, ...(rateLimitMs && { rateLimitMs }) };
}

function verificationFor(eventId: string, cached: PaperReading, firstDate: string | undefined, initial: PaperAuthorEvidence[],
  awards: unknown, catalog: ReturnType<typeof verifiedPaperAwards>): PaperVerification {
  const authors = cached.metadata?.authors ?? [];
  const evidence = [...initial, ...storedPaperAuthorEvidence(cached.authorEvidence)];
  const identifiedCount = identifiedAuthors(authors, evidence);
  const identities: Check = !authors.length ? cached.metadata ? 'unavailable' : 'pending'
    : identifiedCount === authors.length ? 'verified' : identifiedCount ? 'partial'
    : cached.authorEvidencePending ? 'pending' : firstDate ? 'unmatched' : 'unavailable';
  const signature = paperSignature(cached);
  const byline = signature.byline;
  const notes = paperAuthorNotes(eventId, evidence, catalog, awards,
    firstDate && authors.length ? { date: firstDate, authors, byline } : undefined);
  const awardCount = [...notes.values()].filter(item => item.awardInfo && authors.some(name =>
    arxivAuthorText(name).toLowerCase() === arxivAuthorText(item.name).toLowerCase())).length;
  return {
    authorCount: authors.length, identifiedCount, awardCount, identities,
    authors: authors.length ? 'verified' : cached.metadata ? 'unavailable' : 'pending',
    affiliations: hasAffiliations(signature) ? 'verified' : cached.html === undefined ? 'pending'
      : cached.html === null && !cached.pdf ? 'unavailable' : 'unmatched',
    awards: awardCount ? 'verified' : identities === 'verified' ? 'unmatched'
      : cached.authorEvidencePending || !cached.metadata || (cached.html === undefined && !cached.pdf) ? 'pending' : identities === 'partial' ? 'partial' : 'unavailable',
  };
}

// Preserve verified signatures from the editorial pass in the worker's
// versioned store. Never borrow a signature from another version or paper.
export function savePaperSignature(db: DatabaseSync, eventId: string, version: string, signed: PaperByline,
  catalog: ReturnType<typeof verifiedPaperAwards>) {
  const links = paperLinks(eventId,version);
  assert(links && (signed.url === links.html || signed.url === 'https://arxiv.org/pdf/' + links.key), '署名版本不匹配');
  const row = db.prepare('SELECT id,summary_json FROM event_revision WHERE event_id=? AND revision_key=?').get(eventId,version);
  assert(row);
  const revision = String(row.id);
  const meta = paperMetadata(db,eventId,revision);
  assert(meta?.authors.length);
  const summary = JSON.parse(String(row.summary_json));
  const roster = printedAuthorNames(meta.authors,signed.authorLine) ?? meta.authors;
  const existing = readPaperReading(db,revision)?.evidence ?? {};
  const byline = signed.byline.filter(person=>roster.some(name=>openAlexBylineName(name)===openAlexBylineName(person.name)));
  const affiliations = paperInstitutions(signed.affiliations,roster);
  if (!affiliations.length) return;
  const cached: PaperReading = { ...existing, bylineVersion, metadata: { title: meta.title, abstract: meta.abstract,
    authors: roster, firstDate: meta.date ?? undefined } };
  if (signed.url === links.html) {
    const unassigned = affiliations.filter(s=>!byline.some(person=>person.affiliations.includes(s)));
    cached.html = { byline, sections:existing.html?.sections ?? [], ...(unassigned.length && {affiliations:unassigned}) };
  } else {
    cached.pdf = { url:signed.url, method:signed.method ?? 'cached', affiliations,byline,corresponding:signed.corresponding,
      ...(signed.authorLine && {authorLine:signed.authorLine}) };
  }
  const evidence = storedPaperAuthorEvidence(summary.authorEvidence);
  const verification=verificationFor(eventId,cached,meta.date??undefined,evidence,summary.authorAwards,catalog);
  cached.verification={ ...verification, checkedAt:new Date().toISOString() };
  const retry=verification.identities!=='verified' || (signed.url===links.html && !cached.html?.affiliations?.length
    && mappedAuthors(cached.html).size<roster.length && !cached.pdf);
  db.prepare(`INSERT INTO paper_reading(revision_id,evidence_json,retry_after_utc) VALUES(?,?,?)
    ON CONFLICT(revision_id) DO UPDATE SET evidence_json=excluded.evidence_json,
    retry_after_utc=excluded.retry_after_utc,last_error=NULL`).run(revision,JSON.stringify(cached),retry ? new Date().toISOString() : null);
}

// Only regenerate the machine-generated fields. Local edits and separately
// reviewed public copies retain priority, as do already verified awards.
export function refreshPaperProfile(db: DatabaseSync, eventId:string, version:string, signed: PaperByline,
  career?: Awaited<ReturnType<typeof paperCareer>>) {
  const row=db.prepare('SELECT id,summary_json FROM event_revision WHERE event_id=? AND revision_key=?').get(eventId,version);
  assert(row);
  const revision=String(row.id);
  const metadata=paperMetadata(db,eventId,revision);
  assert(metadata);
  const links=paperLinks(eventId,version);
  assert(links && (signed.url===links.html || signed.url==='https://arxiv.org/pdf/'+links.key),'署名版本不匹配');
  const authors=printedAuthorNames(metadata.authors,signed.authorLine) ?? metadata.authors;
  const profile=paperProfile(authors,signed,career,metadata.date ?? undefined);
  const summary=JSON.parse(String(row.summary_json));
  const prior=summary.background ?? {};
  if (!profile.affiliations.length && prior.affiliations?.length) return;
  if (!career && summary.profileVersion===1 && !prior.affiliations?.length) {
    const priorWork=summary.authorBackground?.split(/署名机构待核实。|暂未核实本版论文的署名机构。/).at(1)?.trim();
    if (priorWork) profile.text+=' '+priorWork;
  }
  summary.background={...prior,authors,affiliations:profile.affiliations,notes:profile.text};
  summary.authorBackground=profile.text;
  summary.profileVersion=1;
  const sources=[{label:'本文署名',url:signed.url},...(profile.prior?[{label:'作者背景 · 相关工作',url:profile.prior}]:[])];
  summary.researchLinks=[...sources,...(summary.researchLinks??[]).filter((s:{url:string})=>!sources.some(x=>x.url===s.url))].slice(0,12);
  if (metadata.date && career?.identities?.length) summary.authorEvidence=mergeVerifiedPaperCredits(
    summary.authorEvidence,verifiedPaperCredits(db,metadata.date,career));
  db.prepare('UPDATE event_revision SET summary_json=? WHERE id=?').run(JSON.stringify(summary),revision);
}

export async function enrichPaperReadings(db: DatabaseSync, shouldContinue = () => true, maxBatches = Infinity, issue?: string) {
  const results = [];
  let catalog: ReturnType<typeof verifiedPaperAwards> | undefined;
  for (let batch = 0; batch < maxBatches && shouldContinue(); batch++) {
    const jobs = takeJobs(db, issue);
    if (!jobs.length) break;
    const awards = catalog ??= verifiedPaperAwards(db);
    const batchResults = await Promise.all(jobs.map(job => enrichPaper(db, job, awards)));
    results.push(...batchResults);
    if (batchResults.some(result => result.rateLimitMs)) break;
  }
  return results;
}

export function startPaperReadingWorker(db: DatabaseSync) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  const refresh = async () => {
    let delay = 30_000;
    try {
      const results = await enrichPaperReadings(db, () => !stopped);
      // Only an empty queue, a failed run or an upstream rate limit needs a timer.
      delay = results.reduce((max, row) => Math.max(max, row.rateLimitMs ?? 0), 0) || delay;
    } catch (error) {
      console.error('Paper reading:', error);
    }
    if (!stopped) timer = setTimeout(wake, delay).unref();
  };
  const wake = () => {
    pending = refresh();
  };
  wake();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
