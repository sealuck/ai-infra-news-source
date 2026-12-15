export const textKey = text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function authorKeys(name) {
  if (!name) return [];
  const parts = name.split(',');
  return parts.length === 2 ? [textKey(name), textKey(parts[1] + parts[0])] : [textKey(name)];
}
export const titleKey = title => textKey(title.replace(/(?:\\times|[×✕])/gu, 'x').replace(/^\s*position(?: paper)?:\s*/i, ''));
const personWords = name => {
  const [family, given, ...rest] = name.split(',');
  const natural = given && !rest.length ? `${given} ${family}` : name;
  return natural.normalize('NFKD').replace(/\p{M}|['’]/gu, '').toLowerCase()
    .replace(/[ıłøß]/gu, char => ({ ı: 'i', ł: 'l', ø: 'o', ß: 'ss' })[char]).match(/\p{L}+/gu) ?? [];
};

function samePersonName(left, right, allowInitials) {
  const rightKeys = authorKeys(right);
  if (authorKeys(left).some(key => key && rightKeys.includes(key))) return true;
  if (!allowInitials || !left || !right) return false;
  const a = personWords(left);
  const b = personWords(right);
  if (a.length < 2 || b.length < 2 || a.at(-1) !== b.at(-1) || a.at(-1).length < 2) return false;
  const compatible = (x, y) => x === y || ((x.length === 1 || y.length === 1) && x[0] === y[0]);
  if (!compatible(a[0], b[0])) return false;
  const middleA = a.slice(1, -1);
  const middleB = b.slice(1, -1);
  const [shorter, longer] = middleA.length <= middleB.length ? [middleA, middleB] : [middleB, middleA];
  let offset = 0;
  for (const part of longer) if (offset < shorter.length && compatible(shorter[offset], part)) offset++;
  return offset === shorter.length;
}
export const doiKey = value => (value ?? '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase().trim();
export const arxivKey = value => /^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/|10\.48550\/arxiv\.)?(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?(?:[?#].*)?$/i.exec(value ?? '')?.[1];

function workUrl(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url) return '';
  for (const key of url.searchParams.keys()) if (key.startsWith('utm_')) url.searchParams.delete(key);
  url.searchParams.sort();
  let host = url.hostname.replace(/^www\./, '');
  const path = url.pathname.replace(/\/$/, '');
  if (host === 'openreview.net' && ['/forum', '/pdf'].includes(path) && url.searchParams.has('id')) {
    return host + '/forum?id=' + url.searchParams.get('id');
  }
  if (host === 'usenix.net' && path.startsWith('/system/files/')) host = 'usenix.org';
  return host + path + url.search;
}

export function verify(record, work) {
  if (!/^https:\/\/openalex\.org\/W[1-9]\d*$/.test(work?.id ?? '')) return;
  const authorships = work.authorships ?? [];
  const names = authorships.map(author => author.raw_author_name || author.author?.display_name || '');
  const identifiers = [work.doi, ...(work.locations ?? []).flatMap(location => [location.landing_page_url, location.pdf_url])];
  const exact = (record.doi && identifiers.some(value => doiKey(value) === record.doi))
    || (record.arxivId && identifiers.some(value => arxivKey(doiKey(value)) === record.arxivId || arxivKey(value) === record.arxivId))
    || (record.paperUrl && identifiers.some(value => workUrl(value) === workUrl(record.paperUrl)));
  const sameTitle = textKey(work.title ?? '') === textKey(record.title)
    || (exact && [record.title, record.paperTitle].filter(Boolean).some(title => titleKey(work.title ?? '') === titleKey(title)));
  if (!sameTitle) return;
  const variants = authorships.map(author => [author.raw_author_name, author.author?.display_name].filter(Boolean));
  const sameLength = record.authors?.length === names.length;
  const allowInitials = Boolean(exact && sameLength);
  const matchesAt = (name, index) => variants[index].some(variant => samePersonName(name, variant, allowInitials)
    || (exact && Object.hasOwn(record.authorAliases ?? {}, name)
      && samePersonName(record.authorAliases[name], variant, false)));
  const sameByline = sameLength && record.authors.every((name, index) => matchesAt(name, index));
  const sameYear = work.publication_year === (record.paperYear ?? record.year);
  const missingIndexYear = work.publication_year == null && record.paperYear && record.paperUrl && names.length > 1;
  if (!exact && (record.doi || record.arxivId || !sameByline || !(sameYear || missingIndexYear))) return;
  const matchedAuthors = authorships.flatMap((authorship, index) => {
    const id = authorship.author?.id;
    const printed = record.authors?.filter(name => matchesAt(name, index));
    const name = printed?.[0] ?? authorship.author?.display_name ?? names[index];
    const orcids = new Set([authorship.raw_orcid, authorship.author?.orcid].filter(Boolean).map(value => value.replace(/^https?:\/\/orcid\.org\//i, '').toUpperCase()));
    const confirmedNameAtOtherPosition = exact && printed?.length === 1
      && variants[index].some(variant => samePersonName(name, variant, false));
    return (!printed || (printed.length === 1 && (!sameLength || matchesAt(record.authors[index], index) || confirmedNameAtOtherPosition)))
      && /^https:\/\/openalex\.org\/A[1-9]\d*$/.test(id ?? '') && textKey(name) && orcids.size <= 1
      && authorships.filter(author => author.author?.id === id).length === 1
      && variants.filter((_, candidate) => matchesAt(name, candidate)).length === 1 ? [{ name, id }] : [];
  });
  if (matchedAuthors.length) return { workIndex: work.id, matchedAuthors };
}
