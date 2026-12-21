import { arxivAuthorText, arxivWorkId, openAlexBylineName, openAlexSignedByline } from './paper-author-sources.js';
import { SourceHttpError } from './arxiv.js';
import { paperSearchPage } from './paper-search.js';

type Author = { id?: string; display_name?: string; orcid?: string };
type Authorship = { institutions?: { id?: string; display_name?: string }[]; author?: Author; is_corresponding?: boolean; raw_author_name?: string; raw_orcid?: string };
type Work = {
  id?: string; doi?: string; title?: string; publication_date?: string;
  cited_by_count?: number;
  authorships?: Authorship[];
  primary_location?: { source?: { display_name?: string; type?: string }; landing_page_url?: string };
  locations?: { landing_page_url?: string; pdf_url?: string }[];
};

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const https = (s?: string) => {
  const url = s && URL.parse(s);
  return url && url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
};

type CareerPaper = { id?: string; doi?: string; title: string; authors: string[]; firstDate: string };

// OpenAlex may merge namesakes. A shared ID alone is not evidence that a
// previous publication is relevant to the current work.
export function relatedWork(title: string, other: string) {
  const stop = new Set('with from into based using through via toward study analysis efficient learning model system performance framework fast scalable automated method approach large language evaluation design data adaptive neural network'.split(' '));
  const terms = (value: string) => new Set((value.normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [])
    .map(t => t.replace(/s$/, '')).filter(t => !stop.has(t)));
  const current = terms(title), prior = terms(other);
  if ([...current].filter(t => prior.has(t)).length >= 2) return true;
  return [
    'compiler compilation compiling llvm mlir codegen lowering polyhedral',
    'megakernel kernel gpu cuda simd triton accelerator tensorcore npu',
    'inference serving decoding prefill llm transformer attention quantization',
    'sharding collective allreduce distributed parallelism',
    'verification proof theorem equivalence lean coq',
  ].some(group => group.split(' ').some(t => current.has(t)) && group.split(' ').some(t => prior.has(t)));
}
export type IndexedPaperAuthor = { name: string; authorId: string; paper: string };
type CareerAuthor = { name: string; profile?: string; homepage?: string; matching?: string;
  works: { title: string; url: string; date: string; venue?: string; position: number;
    arxivId?: string; citations?: number; venueType?: string; indexUrl?: string }[] };
type Career = { authors: CareerAuthor[]; identities?: IndexedPaperAuthor[]; gap?: string; retry?: boolean; awaitingIndex?: boolean; rateLimitMs?: number };

async function indexedCareer(paper: CareerPaper,
  budget: AbortSignal, request: typeof fetch, representative: boolean) {
  async function get(url: URL) {
    const headers = { Accept: 'application/json' } as Record<string, string>;
    const key = process.env.OPENALEX_API_KEY?.trim();
    if (url.hostname === 'api.openalex.org' && key) headers.Authorization = 'Bearer ' + key;
    const response = await request(url, {
      headers, redirect: 'error',
      signal: AbortSignal.any([budget, AbortSignal.timeout(5000)]),
    });
    if (response.status === 404) return null;
    if (response.status === 429) throw new SourceHttpError(429, url.origin, response.headers?.get('Retry-After'));
    if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + url.hostname);
    return response.json();
  }
  const authors: CareerAuthor[] = [];
  const identities: IndexedPaperAuthor[] = [];
  try {
    const doi = paper.doi?.trim().replace(/^https:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase();
    const arxivDoi = paper.id && /^\d{4}\.\d{4,5}$/.test(paper.id) ? '10.48550/arxiv.' + paper.id : undefined;
    const title = normalize(paper.title);
    const signedByline = (work: Work) => openAlexSignedByline(paper.id, paper.authors, work,
      title && normalize(work.title ?? '') === title ? doi : undefined);
    let current: Work | null = null;
    for (const candidate of new Set([doi, arxivDoi])) {
      if (!candidate || !/^10\.\d{4,9}\/[\w./;():+-]+$/i.test(candidate)) continue;
      const work: Work | null = await get(new URL('https://api.openalex.org/works/https://doi.org/' + candidate));
      if (work && signedByline(work)) {
        current = work;
        break;
      }
      current ??= work;
    }
    if ((!current || (representative && !signedByline(current))) && paper.authors.length) {
      const url = new URL('https://api.openalex.org/works');
      url.search = new URLSearchParams({ search: paper.title, 'per-page': '5' }).toString();
      const matches: Work[] = ((await get(url))?.results ?? []).filter((work: Work) => title && normalize(work.title ?? '') === title);
      const signed = matches.filter(work => signedByline(work));
      if (signed.length === 1) current = signed[0];
      else if (!current && !representative && paper.authors.length >= 2) {
        const legacy = matches.filter(work => paper.authors.slice(0, 2).every((name, index) =>
          normalize(work.authorships?.[index]?.author?.display_name ?? '') === normalize(name)));
        if (legacy.length === 1) current = legacy[0];
      }
    }
    if (!current) return { authors, identities, awaitingIndex: true,
      gap: '文献索引未能唯一定位本篇论文，无法据此确认作者身份' };
    const signed = signedByline(current);
    if (representative && !signed) return { authors, identities, awaitingIndex: true,
      gap: '文献索引尚未提供与本篇论文标识及完整署名一致的记录' };
    const byline = current.authorships ?? [];
    const nameKey = (name: string) => arxivAuthorText(name).toLowerCase();
    const matched = byline.flatMap((item, index) => {
      const name = paper.authors[index];
      return name && (signed || nameKey(name) === nameKey(item.raw_author_name || item.author?.display_name || '')) ? [{ item, name }] : [];
    });
    if (signed && current.id) for (const { item, name } of matched) {
      const authorId = item.author?.id;
      const uniqueName = paper.authors.filter(candidate => openAlexBylineName(candidate) === openAlexBylineName(name)).length === 1;
      const uniqueId = byline.filter(signature => signature.author?.id === authorId).length === 1;
      const orcids = new Set([item.raw_orcid, item.author?.orcid].flatMap(value =>
        value?.match(/\d{4}-\d{4}-\d{4}-[\dX]{4}/i)?.[0].toUpperCase() ?? []));
      if (authorId && /^https:\/\/openalex\.org\/A[1-9]\d*$/i.test(authorId) && uniqueName && uniqueId && orcids.size <= 1) {
        identities.push({ name, authorId, paper: current.id });
      }
    }
    const eligible = representative ? matched.filter(({ name }) => identities.some(identity => identity.name === name)) : matched;
    const picked = new Set([...eligible.slice(0, 1), ...eligible.filter(({ item }) => item.is_corresponding).slice(0, 1), ...eligible.slice(-1)]);
    for (const { item, name } of picked) {
      const { author } = item;
      const aid = author?.id?.match(/^https:\/\/openalex\.org\/(A\d+)$/)?.[1];
      if (!aid || !author?.display_name) continue;
      const orcid = author.orcid?.match(/^https:\/\/orcid\.org\/(\d{4}-\d{4}-\d{4}-[\dX]{4})$/)?.[1];
      const profile = orcid ? 'https://orcid.org/' + orcid : 'https://openalex.org/' + aid;
      const evidence: typeof authors[number] = { name, profile, works: [] };
      authors.push(evidence);
      const works = new URL('https://api.openalex.org/works');
      works.search = new URLSearchParams({ filter: 'authorships.author.id:' + aid + ',to_publication_date:' + paper.firstDate,
        sort: representative ? 'cited_by_count:desc' : 'publication_date:desc', 'per-page': '10' }).toString();
      const result = await get(works);
      for (const work of (result?.results ?? []) as Work[]) {
        const positions = work.authorships?.flatMap((item, index) => item.author?.id === author.id ? [index + 1] : []) ?? [];
        const url = https(work.doi) || https(work.primary_location?.landing_page_url);
        if ((work.id && work.id === current.id) || !work.title || normalize(work.title) === normalize(paper.title)
          || !work.publication_date || work.publication_date >= paper.firstDate || positions.length !== 1 || !url) continue;
        const prior = work.authorships![positions[0] - 1];
        const priorName = prior.raw_author_name || prior.author?.display_name;
        if ((priorName && openAlexBylineName(priorName) !== openAlexBylineName(name))
          || !relatedWork(paper.title, work.title)) continue;
        const orcidId = (value?: string) => value?.match(/\d{4}-\d{4}-\d{4}-[\dX]{4}/i)?.[0].toUpperCase();
        const ids = new Set([item.raw_orcid, author.orcid, prior.raw_orcid, prior.author?.orcid].map(orcidId).filter(Boolean));
        if (ids.size > 1) continue;
        const here = new Set(item.institutions?.map(i => i.id).filter(Boolean));
        const there = prior.institutions?.flatMap(i => i.id ?? []) ?? [];
        const colleagues = new Set(byline.flatMap(a => a.author?.id && a.author.id !== author.id ? [a.author.id] : []));
        const shared = work.authorships?.some(a => a.author?.id && colleagues.has(a.author.id));
        if (here.size && there.length && !there.some(id => here.has(id)) && !shared
          && !(orcidId(item.raw_orcid) && orcidId(prior.raw_orcid))) continue;
        evidence.works.push({ title: work.title, url, date: work.publication_date, venue: work.primary_location?.source?.display_name,
          position: positions[0], arxivId: arxivWorkId(work), citations: work.cited_by_count, venueType: work.primary_location?.source?.type,
          indexUrl: /^https:\/\/openalex\.org\/W[1-9]\d*$/i.test(work.id ?? '') ? work.id : undefined });
        if (evidence.works.length >= (representative ? 10 : 5)) break;
      }
      if (orcid && !representative) {
        try {
          const person = await get(new URL('https://pub.orcid.org/v3.0/' + orcid + '/person'));
          evidence.homepage = (person?.['researcher-urls']?.['researcher-url'] ?? [])
            .map((item: { url?: { value?: string } }) => https(item.url?.value)).find(Boolean);
        } catch { /* A missing homepage does not invalidate linked publications. */ }
      }
      if (evidence.works.length && picked.size > 2 && authors.length >= 2) break;
    }
    return { authors, identities, gap: authors.some(author => author.works.length)
      ? undefined : '未找到署名、日期及研究方向均能核对的早期作品' };
  } catch (error) {
    if (error instanceof SourceHttpError && error.status === 429) return {
      authors, identities, retry: true, rateLimitMs: error.retryAfterMs ?? 30_000, gap: '作者资料查询触发限流',
    };
    return { authors, identities, retry: true, gap: '作者资料查询未完成：' + String(error) };
  }
}

export async function paperCareer(paper: CareerPaper, budget: AbortSignal, request = fetch, { representative = false } = {}): Promise<Career> {
  const result = await indexedCareer(paper, budget, request, representative);
  if (representative || !paper.id || result.authors.some(author => author.works.length) || budget.aborted || paper.authors.length < 2) return result;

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
      if (position < 0 || !relatedWork(paper.title, row.title) || !names.some(name => coauthors.has(name)) || !row.day || row.day >= paper.firstDate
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

