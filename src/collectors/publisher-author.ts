import { openAlexBylineName } from './paper-author-sources.js';

export type PublicationAnchor = { title: string; authors: string[]; doi?: string | null };
type PublicationAuthor = { given?: string; family?: string; name?: string; ORCID?: string };
type Publication = { DOI?: string; title?: string[]; type?: string; author?: PublicationAuthor[] };
type ReadSource = (url: string) => Promise<string>;

const crossref = 'https://api.crossref.org/works';
const titleKey = (title: string) => title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const publishedTypes = new Set(['journal-article', 'proceedings-article', 'book-chapter']);

export function publicationDoi(value?: string | null) {
  const doi = value?.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase();
  return doi && /^10\.\d{4,9}\/[\w./;():+-]+$/i.test(doi) && !doi.startsWith('10.48550/arxiv.') ? doi : undefined;
}

function validOrcid(value?: string) {
  const id = /^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i.exec(value ?? '')?.[1].toUpperCase();
  if (!id) return;
  const digits = id.replace(/-/g, '');
  let checksum = 0;
  for (const digit of digits.slice(0, 15)) checksum = (checksum + Number(digit)) * 2;
  if (digits[15] === '0123456789X'[(12 - checksum % 11) % 11]) return id;
  return undefined;
}

function samePublishedName(name: string, expected: string) {
  const withoutMiddleInitials = (value: string) => value.split(' ')
    .filter((token, index, parts) => index === 0 || index === parts.length - 1 || !/^\p{L}\.?$/u.test(token)).join(' ');
  return name === expected || withoutMiddleInitials(name) === expected || name === withoutMiddleInitials(expected);
}

/** Match the publisher's complete ordered byline to the already-verified paper. */
function publisherSignature(record: Publication, anchor: PublicationAnchor, names: Set<string>) {
  const doi = publicationDoi(record.DOI);
  const authors = record.author ?? [];
  if (!doi || !record.type || !publishedTypes.has(record.type) || authors.length !== anchor.authors.length) return;
  const expectedDoi = publicationDoi(anchor.doi);
  if (expectedDoi ? expectedDoi !== doi : !record.title?.some(title => titleKey(title) === titleKey(anchor.title))) return;
  const byline = authors.map(author => openAlexBylineName(author.name ?? [author.given, author.family].filter(Boolean).join(' ')));
  const expected = anchor.authors.map(openAlexBylineName);
  if (!byline.every((name, index) => name && samePublishedName(name, expected[index]))) return;
  const matched = authors.filter((_, index) => names.has(expected[index]));
  const orcid = matched.length === 1 ? validOrcid(matched[0].ORCID) : undefined;
  if (!orcid || authors.filter(author => validOrcid(author.ORCID) === orcid).length !== 1) return;
  return { value: orcid, source: 'https://doi.org/' + doi };
}

export async function publisherOrcid(anchor: PublicationAnchor, aliases: Iterable<string>, read: ReadSource) {
  const names = new Set(Array.from(aliases, openAlexBylineName));
  if (!anchor.authors.some(name => names.has(openAlexBylineName(name)))) return;
  const doi = publicationDoi(anchor.doi);
  const url = doi ? crossref + '/' + doi : crossref + '?' + new URLSearchParams({
    'query.bibliographic': anchor.title + ' ' + anchor.authors[0], rows: '5', select: 'DOI,type,title,author',
  });
  const { message } = JSON.parse(await read(url)) as { message?: Publication & { items?: Publication[] } };
  const signatures = (doi ? message ? [message] : [] : message?.items ?? [])
    .flatMap(record => publisherSignature(record, anchor, names) ?? []);
  const count = new Set(signatures.map(signature => signature.value)).size;
  if (count > 1) return { conflicting: true as const };
  if (count === 1) return signatures[0];
  return undefined;
}
