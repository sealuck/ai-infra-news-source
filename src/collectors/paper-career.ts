type Author = { id?: string; display_name?: string; orcid?: string };
type Authorship = { author?: Author; is_corresponding?: boolean };
type Work = {
  id?: string; doi?: string; title?: string; publication_date?: string;
  authorships?: Authorship[];
  primary_location?: { source?: { display_name?: string }; landing_page_url?: string };
};

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const https = (s?: string) => {
  const url = s && URL.parse(s);
  return url && url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
};

type CareerPaper = { id: string; title: string; authors: string[]; firstDate: string };
type CareerAuthor = { name: string; profile?: string; homepage?: string; matching?: string;
  works: { title: string; url: string; date: string; venue?: string; position: number }[] };

async function indexedCareer(paper: CareerPaper,
  budget: AbortSignal, request = fetch) {
  async function get(url: URL) {
    const headers = { Accept: 'application/json' } as Record<string, string>;
    const key = process.env.OPENALEX_API_KEY?.trim();
    if (url.hostname === 'api.openalex.org' && key) headers.Authorization = 'Bearer ' + key;
    const response = await request(url, {
      headers, redirect: 'error',
      signal: AbortSignal.any([budget, AbortSignal.timeout(5000)]),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + url.hostname);
    return response.json();
  }
  const authors: CareerAuthor[] = [];
  try {
    const doi = 'https://doi.org/10.48550/arXiv.' + paper.id;
    let current: Work | null = await get(new URL('https://api.openalex.org/works/' + doi));
    if (!current && paper.authors.length >= 2) {
      const url = new URL('https://api.openalex.org/works');
      url.search = new URLSearchParams({ search: paper.title, 'per-page': '5' }).toString();
      const matches: Work[] = ((await get(url))?.results ?? []).filter((work: Work) =>
        normalize(work.title ?? '') === normalize(paper.title) && paper.authors.slice(0, 2).every((name, index) =>
          normalize(work.authorships?.[index]?.author?.display_name ?? '') === normalize(name)));
      if (matches.length === 1) current = matches[0];
    }
    if (!current) return { authors, gap: '文献索引未能唯一定位本篇论文，无法据此确认作者身份' };
    const byline = current.authorships ?? [];
    const matched = byline.filter((item, index) => Boolean(paper.authors[index] && item.author?.display_name
      && normalize(paper.authors[index]) === normalize(item.author.display_name)));
    const picked = new Set([...(matched.slice(0, 1)), ...(matched.filter(item => item.is_corresponding).slice(0, 1)), ...(matched.slice(-1))]);
    for (const { author } of picked) {
      const aid = author?.id?.match(/^https:\/\/openalex\.org\/(A\d+)$/)?.[1];
      if (!aid || !author?.display_name) continue;
      const orcid = author.orcid?.match(/^https:\/\/orcid\.org\/(\d{4}-\d{4}-\d{4}-[\dX]{4})$/)?.[1];
      const profile = orcid ? 'https://orcid.org/' + orcid : 'https://openalex.org/' + aid;
      const evidence: typeof authors[number] = { name: author.display_name, profile, works: [] };
      authors.push(evidence);
      const works = new URL('https://api.openalex.org/works');
      works.search = new URLSearchParams({ filter: 'authorships.author.id:' + aid + ',to_publication_date:' + paper.firstDate,
        sort: 'publication_date:desc', 'per-page': '10' }).toString();
      const result = await get(works);
      for (const work of (result?.results ?? []) as Work[]) {
        const position = work.authorships?.findIndex(item => item.author?.id === author.id) ?? -1;
        const url = https(work.doi) || https(work.primary_location?.landing_page_url);
        if ((work.id && work.id === current.id) || !work.title || normalize(work.title) === normalize(paper.title)
          || !work.publication_date || work.publication_date >= paper.firstDate || position < 0 || !url) continue;
        evidence.works.push({ title: work.title, url, date: work.publication_date, venue: work.primary_location?.source?.display_name,
          position: position + 1 });
        if (evidence.works.length >= 5) break;
      }
      if (orcid) {
        try {
          const person = await get(new URL('https://pub.orcid.org/v3.0/' + orcid + '/person'));
          evidence.homepage = (person?.['researcher-urls']?.['researcher-url'] ?? [])
            .map((item: { url?: { value?: string } }) => https(item.url?.value)).find(Boolean);
        } catch { /* A missing homepage does not invalidate linked publications. */ }
      }
      if (evidence.works.length && picked.size > 2 && authors.length >= 2) break;
    }
    return { authors, gap: authors.some(author => author.works.length)
      ? undefined : '索引未返回可按作者 ID 和日期确认的早期作品' };
  } catch (error) {
    return { authors, gap: '作者资料查询未完成：' + String(error) };
  }
}

export async function paperCareer(paper: CareerPaper, budget: AbortSignal, request = fetch) {
  const result = await indexedCareer(paper, budget, request);
  if (result.authors.some(author => author.works.length) || budget.aborted || paper.authors.length < 2) return result;

  const [first, ...others] = paper.authors;
  const words = first.trim().split(/\s+/);
  const last = words.pop()!;
  const url = new URL('https://arxiv.org/search/advanced');
  url.search = new URLSearchParams({ advanced: '', 'terms-0-term': words.length ? last + ', ' + words.join(' ') : first,
    'terms-0-field': 'author', 'terms-0-operator': 'AND', abstracts: 'show', order: '-submitted_date', size: '50',
    'date-filter_by': 'date_range', 'date-to_date': paper.firstDate, 'date-date_type': 'submitted_date' }).toString();
  try {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.any([budget, AbortSignal.timeout(5000)]) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const coauthors = new Set(others.map(normalize));
    const works = paperSearchPage(await response.text()).rows.flatMap(row => {
      const names = row.authors.map(normalize);
      const position = names.indexOf(normalize(first));
      if (position < 0 || !names.some(name => coauthors.has(name)) || !row.day || row.day >= paper.firstDate
        || row.id.replace(/v\d+$/, '') === paper.id) return [];
      return [{ title: row.title, url: 'https://arxiv.org/abs/' + row.id, date: row.day, position: position + 1 }];
    }).slice(0, 5);
    if (!works.length) return result;
    const matched = result.authors.find(author => normalize(author.name) === normalize(first));
    if (matched) {
      matched.works = works;
      matched.matching = 'arXiv 早期论文同时匹配全名和本文至少一名共同作者';
    } else result.authors.push({ name: first, works, matching: 'arXiv 早期论文同时匹配全名和本文至少一名共同作者' });
    return { ...result, gap: result.gap ? result.gap + '；已用 arXiv 署名交叉核查补充证据' : undefined };
  } catch (error) {
    return { ...result, gap: [result.gap, 'arXiv 作者补查未完成：' + String(error)].filter(Boolean).join('；') };
  }
}

export function careerUrls(career: Awaited<ReturnType<typeof paperCareer>> | undefined) {
  return career?.authors.flatMap(author => [...(author.profile ? [author.profile] : []), ...(author.homepage ? [author.homepage] : []),
    ...author.works.map(work => work.url)]) ?? [];
}
import { paperSearchPage } from './paper-search.js';

