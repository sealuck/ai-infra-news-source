import assert from 'node:assert/strict';
import type { PaperTracking } from '../app/paper-interests.js';

type AuthorConfiguration = NonNullable<PaperTracking['authorProfiles']>[number];
const texAccents: Record<string, string> = {
  "'": '\u0301', '`': '\u0300', '^': '\u0302', '"': '\u0308', '~': '\u0303', '=': '\u0304', '.': '\u0307',
  u: '\u0306', v: '\u030c', c: '\u0327', H: '\u030b', k: '\u0328', r: '\u030a', b: '\u0331', d: '\u0323',
};
const texLetters: Record<string, string> = {
  AA: 'Å', aa: 'å', AE: 'Æ', ae: 'æ', O: 'Ø', o: 'ø', OE: 'Œ', oe: 'œ', ss: 'ß', L: 'Ł', l: 'ł', i: 'ı', j: 'ȷ',
};

export function arxivAuthorText(name: string) {
  // RSS and the arXiv API can return TeX escapes, while the abstract page often prints Unicode.
  const decoded = name.replace(/\\(?:([`'"^~=.])\s*|([uvcHkrbd])(?:\s+|(?=\{)))(?:\{\s*(\\[ij]|\p{L})\s*\}|(\\[ij]|\p{L}))/gu,
    (_value, symbol: string | undefined, command: string | undefined, grouped: string | undefined, plain: string | undefined) => {
      const letter = grouped ?? plain!;
      return letter.replace(/^\\/, '') + texAccents[symbol ?? command!];
    }).replace(/\\(AA|aa|AE|ae|OE|oe|ss|O|o|L|l|i|j)(?!\p{L})(?:\{\})?/gu,
      (_value, letter: string) => texLetters[letter]);
  const ungrouped = decoded === name ? decoded : decoded.replace(/\{([\p{L}\p{M}]+)\}/gu, '$1');
  return ungrouped.normalize('NFKC').trim().replace(/\s+/g, ' ');
}

const normalize = (name: string) => arxivAuthorText(name).toLowerCase();

// LaTeXML and PDF footnotes sometimes mix contribution notes with institutions.
export function isAuthorNote(value: string) {
  const text = value.replace(/^[\s*†‡∗.()0-9]+|[\s.。)]+$/g, '');
  return /^(?:(?:co-)?corresponding authors?|equal contributions?|(?:these authors )?contributed equally(?: to this work)?|共同(?:第一)?作者|同等贡献|通讯作者)$/i.test(text)
    || /^(?:this )?work (?:was )?(?:done|performed|conducted|completed) (?:while|at|during|when)\b/i.test(text);
}

export function openAlexBylineName(name: string) {
  // Bibliographic exports may insert spaces between dotted initials
  // (C.C. vs C. C. and X.-F. vs X. -F.). Keep every letter and its order.
  const normalized = normalize(name).replace(/(?<!\p{L})(\p{L}\.)\s+(?=-?\p{L}\.)/gu, '$1');
  const [last, first, ...rest] = normalized.split(',').map(part => part.trim());
  // OpenAlex may record the same full signature in bibliographic order.
  return last && first && !rest.length && !/^(?:jr\.?|sr\.?|ii|iii|iv)$/u.test(first)
    ? first + ' ' + last : normalized;
}
const openAlexId = (value?: string | null) => /^(?:https:\/\/openalex\.org\/)?(A\d+)$/i.exec(value ?? '')?.[1].toUpperCase();
const orcidId = (value?: string | null) => /^(?:https:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i.exec(value ?? '')?.[1].toUpperCase();

export type AuthorProfile = {
  name: string;
  aliases: string[];
  keys: Set<string>;
  openAlexId?: string;
  orcid?: string;
  anchorPaper?: string;
  configured?: boolean;
};

export function paperAuthors(tracking: PaperTracking) {
  const configured: AuthorConfiguration[] = [...tracking.authorProfiles ?? []];
  const primary = new Set(configured.map(author => normalize(author.name)));
  for (const name of tracking.authors) {
    if (primary.has(normalize(name))) continue;
    primary.add(normalize(name));
    configured.push({ name, aliases: [], configured: true });
  }
  return configured.filter(author => normalize(author.name)).map(author => {
    const labels = [author.name, ...author.aliases].map(arxivAuthorText).filter(Boolean);
    const aliases = [...new Map(labels.map(name => [name.toLowerCase(), name])).values()];
    return { name: arxivAuthorText(author.name), aliases, keys: new Set(aliases.map(name => name.toLowerCase())), configured: author.configured,
      openAlexId: openAlexId(author.openAlexId), orcid: orcidId(author.orcid),
      anchorPaper: /^\d{4}\.\d{4,5}$/.test(author.anchorPaper ?? '') ? author.anchorPaper : undefined } satisfies AuthorProfile;
  });
}

export function bylineMatches(profiles: AuthorProfile[]) {
  const uniqueNames = new Map<string, AuthorProfile | null>();
  for (const profile of profiles) for (const key of profile.keys) uniqueNames.set(key, uniqueNames.has(key) ? null : profile);
  return (names: string[]) => new Set(names.flatMap(name => {
    const profile = uniqueNames.get(normalize(name));
    return profile ? [profile] : [];
  }));
}

export function signatureMatches(profile: AuthorProfile, names: string[]) {
  return names.some(name => profile.keys.has(normalize(name)));
}

export function authorSearchIdentity(profile: AuthorProfile) {
  return profile.openAlexId ?? profile.orcid;
}

type OpenAlexAuthorship = {
  author?: { id?: string; display_name?: string; orcid?: string };
  is_corresponding?: boolean;
  raw_author_name?: string;
  raw_orcid?: string;
  institutions?: { display_name?: string }[];
};

type OpenAlexWork = {
  id?: string;
  title?: string;
  doi?: string;
  publication_date?: string;
  authorships?: OpenAlexAuthorship[];
  primary_location?: { landing_page_url?: string; pdf_url?: string } | null;
  locations?: { landing_page_url?: string; pdf_url?: string }[];
  abstract_inverted_index?: Record<string, number[]>;
};

export function openAlexAuthorUrl(filter: string, page: number, size: number) {
  return 'https://api.openalex.org/works?' + new URLSearchParams({ filter, page: String(page + 1), per_page: String(size),
    sort: 'publication_date:desc', select: 'id,title,doi,publication_date,locations,authorships,abstract_inverted_index' });
}

export function openAlexAuthorsPage(body: string) {
  const page = JSON.parse(body) as { meta?: { count?: number }; results?: OpenAlexWork[] };
  assert(Array.isArray(page.results), 'OpenAlex 未返回可解析的论文列表。');
  return { works: page.results, total: page.meta?.count ?? NaN };
}

function workLocations(work: OpenAlexWork) {
  return [...(work.locations ?? []), ...(work.primary_location ? [work.primary_location] : [])];
}

function arxivWorkIds(work: OpenAlexWork) {
  const doi = /^(?:https:\/\/doi\.org\/)?10\.48550\/arxiv\.(\d{4}\.\d{4,5})(?:v[1-9]\d*)?$/i.exec(work.doi ?? '')?.[1];
  const byLocation = workLocations(work).flatMap(location => [location.landing_page_url, location.pdf_url])
    .map(url => /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v[1-9]\d*)?(?:\.pdf)?(?:[/?#]|$)/i.exec(url ?? '')?.[1]);
  return new Set([doi, ...byLocation].filter((id): id is string => Boolean(id)));
}

export function arxivWorkId(work: OpenAlexWork) {
  const ids = arxivWorkIds(work);
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function openAlexSignedByline(paper: string | undefined, names: string[], work: OpenAlexWork,
  publishedDoi?: string): OpenAlexAuthorship[] | undefined {
  if (!/^https:\/\/openalex\.org\/W[1-9]\d*$/i.test(work.id ?? '')) return;
  const ids = arxivWorkIds(work);
  const doi = publishedDoi?.trim().replace(/^https:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase();
  const indexedDoi = work.doi?.replace(/^https:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase();
  const matchesDoi = doi && /^10\.\d{4,9}\/[\w./;():+-]+$/i.test(doi) && indexedDoi === doi;
  const matchesArxiv = paper && ids.size === 1 && ids.has(paper);
  if (paper && ids.size && !matchesArxiv) return;
  if (!matchesArxiv && !matchesDoi) return;
  const byline = work.authorships ?? [];
  const expected = names.map(openAlexBylineName);
  if (expected.length && byline.length === expected.length && expected.every((author, index) =>
    author && openAlexBylineName(byline[index].raw_author_name || byline[index].author?.display_name || '') === author)) return byline;
  return undefined;
}

export function bindOpenAlexAuthors(profiles: AuthorProfile[], works: OpenAlexWork[]) {
  for (const profile of profiles) {
    if (authorSearchIdentity(profile) || !profile.anchorPaper) continue;
    const matches = new Set(works.filter(work => arxivWorkId(work) === profile.anchorPaper)
      .flatMap(work => work.authorships ?? []).flatMap(({ author, raw_author_name: rawName }) => {
        const id = openAlexId(author?.id);
        return id && signatureMatches(profile, [rawName ?? '', author?.display_name ?? '']) ? [id] : [];
      }));
    if (matches.size === 1) profile.openAlexId = [...matches][0];
  }
}

export function openAlexArxivCandidate(work: OpenAlexWork, profiles: AuthorProfile[]) {
  const id = arxivWorkId(work);
  if (!id || !work.title?.trim() || !/^https:\/\/openalex\.org\/W\d+$/i.test(work.id ?? '')) return;
  const authorships = work.authorships ?? [];
  const ids = new Set(authorships.map(({ author }) => openAlexId(author?.id)));
  const orcids = new Set(authorships.flatMap(({ author, raw_orcid: raw }) => [orcidId(author?.orcid), orcidId(raw)]));
  const matches = profiles.filter(profile => profile.openAlexId ? ids.has(profile.openAlexId) : profile.orcid && orcids.has(profile.orcid));
  if (!matches.length) return;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(work.abstract_inverted_index ?? {})) {
    for (const position of positions) if (Number.isInteger(position) && position >= 0 && position < 16_000) words[position] = word;
  }
  return { profiles: matches, row: { id, title: work.title.trim(), abstract: words.join(' ').replace(/\s+/g, ' ').trim(),
    authors: authorships.flatMap(({ author, raw_author_name: rawName }) => rawName ?? author?.display_name ?? []), day: work.publication_date },
  url: work.id! };
}
