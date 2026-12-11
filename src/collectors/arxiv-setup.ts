import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { validArxivCategory } from '../app/arxiv-categories.js';
import { folded } from '../core/search.js';
import { beijingDate } from '../core/time.js';
import { arxivAuthorKeywords, decodeHtml, parsePaper, plainText, readHtml, SourceHttpError } from './arxiv.js';
import { arxivApiQuery as paperQuery, arxivAtomPage as atom, arxivSearchPhrases } from './arxiv-atom.js';
import { paperRss, paperSearchPage } from './paper-search.js';

const modernId = /^(\d{4}\.\d{4,5})(v[1-9]\d*)?$/;

function paperId(input: string) {
  const url = URL.parse(input);
  const path = url && /^(?:www\.)?arxiv\.org$/i.test(url.hostname)
    ? /^\/(?:abs|pdf|html)\/([^/]+)$/.exec(url.pathname)?.[1]?.replace(/\.pdf$/, '') : null;
  const value = path ?? input.replace(/^arxiv:\s*/i, '');
  return modernId.test(value) ? value : undefined;
}

export type SetupPaper = { id: string; title: string; abstract: string; comment?: string; keywords?: string[]; citedTitles?: string[];
  projectUrls?: string[]; authors: string[]; categories: string[]; submitted: string | null };

export function setupPaperUrl(paper: Pick<SetupPaper, 'id'>) {
  return (/^W\d+$/.test(paper.id) ? 'https://openalex.org/' : 'https://arxiv.org/abs/') + paper.id;
}

let arxivRequests = Promise.resolve();
let lastArxivRequest = 0;

function setupArxivRead(url: string, read: (url: string) => Promise<string>, budget?: AbortSignal, notBefore = 0) {
  if (read !== readHtml) return read(url);
  const pending = arxivRequests.then(async () => {
    await delay(Math.max(0, Math.max(notBefore, lastArxivRequest + 3000) - Date.now()), undefined, { signal: budget });
    lastArxivRequest = Date.now();
    return readHtml(url, budget);
  });
  arxivRequests = pending.then(() => undefined, () => undefined);
  return pending;
}

type SetupArxivQuery = { term: string; terms: string[]; citedTitles: string[]; requiresAny?: string[] };
type SetupArxivFailure = 'rate-limit' | 'timeout' | 'network' | 'response' | 'cancelled';
type SetupArxivResult = { term: string; papers: SetupPaper[]; total: number | null; failed: boolean; failure?: SetupArxivFailure };

function searchFailure(error: unknown, budget?: AbortSignal): SetupArxivFailure {
  if (budget?.aborted) return 'cancelled';
  if (error instanceof SourceHttpError) {
    if (error.status === 429) return 'rate-limit';
    if (error.status === 408) return 'timeout';
    return error.status >= 500 ? 'network' : 'response';
  }
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) return 'timeout';
  return error instanceof TypeError ? 'network' : 'response';
}

export async function searchSetupArxiv(queries: SetupArxivQuery[], read: (url: string) => Promise<string>, filter?: string, budget?: AbortSignal) {
  const results: SetupArxivResult[] = [];
  let retryAt = 0;
  for (const { term, terms, citedTitles, requiresAny } of queries) {
    const titles = citedTitles.map(title => 'ti:"' + title.replace(/["\\]/g, ' ') + '"');
    const expression = '(' + [arxivSearchPhrases(terms), ...titles].join(' OR ') + ')';
    const query = [filter, expression, requiresAny?.length ? arxivSearchPhrases(requiresAny) : undefined].filter(Boolean).join(' AND ');
    const url = paperQuery({ search_query: query, max_results: '24', sortBy: 'relevance' });
    try {
      budget?.throwIfAborted();
      if (retryAt - Date.now() > 20_000) throw new SourceHttpError(429, url);
      const result = atom(await setupArxivRead(url, read, budget, retryAt));
      results.push({ term, papers: result.papers, total: result.total, failed: false });
    } catch (error) {
      let failure = searchFailure(error, budget);
      if (failure === 'rate-limit' && error instanceof SourceHttpError) {
        retryAt = Math.max(retryAt, Date.now() + (error.retryAfterMs ?? 5000));
      }
      if (retryAt - Date.now() <= 20_000 && ['rate-limit', 'timeout', 'network'].includes(failure)) {
        try {
          if (filter) {
            const result = atom(await setupArxivRead(url, read, budget, retryAt));
            results.push({ term, papers: result.papers, total: result.total, failed: false });
          } else {
            const quoted = (values: string[]) => {
              const phrases = values.map(value => '"' + value.replace(/["\\]/g, ' ') + '"');
              return phrases.length > 1 ? '(' + phrases.join(' OR ') + ')' : (phrases[0] ?? '');
            };
            const webQuery = [quoted([...terms, ...citedTitles]), requiresAny?.length ? quoted(requiresAny) : ''].filter(Boolean).join(' AND ');
            const address = 'https://arxiv.org/search/?' + new URLSearchParams({ query: webQuery,
              searchtype: 'all', abstracts: 'show', size: '25', order: '-submitted_date' });
            const page = paperSearchPage(await setupArxivRead(address, read, budget, retryAt));
            assert(Number.isFinite(page.total) && page.rows.length === page.size, 'arXiv 网页检索结果不完整。');
            results.push({ term, papers: page.rows.map(row => ({ ...row, submitted: null, categories: [] })),
              total: page.total, failed: false });
          }
          continue;
        } catch (fallbackError) {
          failure = searchFailure(fallbackError, budget);
          if (failure === 'rate-limit' && fallbackError instanceof SourceHttpError) {
            retryAt = Math.max(retryAt, Date.now() + (fallbackError.retryAfterMs ?? 5000));
          }
        }
      }
      results.push({ term, papers: [], total: null, failed: true, failure });
    }
  }
  return results;
}

function bibliographyTitles(html: string) {
  return [...html.matchAll(/<li\b[^>]*class=["'][^"']*\bltx_bibitem\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)].flatMap(([, entry]) => {
    const [, title] = [...entry.matchAll(/<span\b[^>]*class=["'][^"']*\bltx_bibblock\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)];
    const text = title ? plainText(title[1]).replace(/\.$/, '') : '';
    return text.length >= 12 && text.length <= 240 ? [text] : [];
  });
}

function declaredProjectUrls(paper: SetupPaper, html = '') {
  const declaration = /\b(?:our (?:source )?code|our implementation|official (?:code|repository|implementation)|(?:code|implementation) (?:is|will be) (?:available|released))\b/i;
  const body = html.split(/<(?:section|div)\b[^>]*class=["'][^"']*\bltx_bibliography\b/i, 1)[0];
  const paragraphs = Array.from(body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi), ([, paragraph]) =>
    plainText(paragraph.replace(/<a\b[^>]*\shref\s*=\s*["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi, '$1')));
  const urls = new Map<string, string>();
  for (const text of [paper.abstract, paper.comment ?? '', ...paragraphs]) {
    for (const match of text.matchAll(/https:\/\/(?:github\.com|gitcode\.com)\/[a-z\d_.-]+\/[a-z\d_.-]+(?=$|[\/\s),.;!?\]#])/gi)) {
      if (!declaration.test(text.slice(Math.max(0, match.index - 220), match.index))) continue;
      const url = URL.parse(match[0].replace(/\.+$/, ''));
      if (!url || !/^\/[a-z\d_-][\w.-]*\/[a-z\d_-][\w.-]*$/i.test(url.pathname)) continue;
      urls.set(folded(url.href), url.href);
    }
  }
  return [...urls.values()];
}

export function previousCalendarMonth(now: Date) {
  const [year, month] = beijingDate(now.toISOString()).split('-').map(Number);
  const from = Date.UTC(year, month - 2, 1);
  const end = Date.UTC(year, month - 1, 1);
  const offset = 8 * 3_600_000;
  return { from: new Date(from).toISOString().slice(0, 10), through: new Date(end - 1).toISOString().slice(0, 10),
    start: new Date(from - offset).toISOString(), end: new Date(end - offset).toISOString() };
}

function subjectCodes(html: string) {
  return [...new Set([...plainText(html).matchAll(/\(([^()]+)\)/g)].map(match => match[1]).filter(validArxivCategory))];
}

function monthlyList(html: string, category: string) {
  const total = Number(html.match(/\bTotal of ([\d,]+) entries\b/i)?.[1]?.replace(/,/g, ''));
  assert(Number.isSafeInteger(total) && total >= 0, '无法读取 arXiv 月度目录。');
  const papers = [...html.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)]
    .flatMap(([, link, info]): SetupPaper[] => {
      const id = link.match(/\bhref\s*=\s*["']\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)["']/i)?.[1];
      const block = (name: string) => info.match(new RegExp('<div\\b[^>]*class=["\'][^"\']*\\b' + name
        + '\\b[^"\']*["\'][^>]*>([\\s\\S]*?)</div>', 'i'))?.[1] ?? '';
      const title = plainText(block('list-title')).replace(/^Title:\s*/i, '');
      return id && title ? [{ id, title, abstract: '', submitted: null,
        categories: [...new Set([category, ...subjectCodes(block('list-subjects'))])],
        authors: [...block('list-authors').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map(([, name]) => plainText(name)),
      }] : [];
    });
  assert(papers.length || total === 0, 'arXiv 月度目录未返回可用条目。');
  return { papers, total };
}

export async function inspectArxivSetup(examples: string[],
  plan: (papers: SetupPaper[]) => Promise<{ categories: string[]; queries: SetupArxivQuery[]; localRecent?: SetupPaper[] }>, now = new Date(),
  read: (url: string) => Promise<string> = readHtml) {
  assert(examples.every(item => item.length <= 500), '每行填写一篇论文，每行最多 500 个字符。');
  const month = previousCalendarMonth(now);
  const warnings: string[] = [];
  let budget = AbortSignal.timeout(55_000);
  async function query(params: Record<string, string>) {
    return atom(await setupArxivRead(paperQuery(params), read, budget));
  }
  const fullRead = (url: string) => read === readHtml ? readHtml(url, budget) : read(url);
  const verified: SetupPaper[] = [];
  const ids = examples.flatMap(item => paperId(item) ?? []);
  const titles = examples.filter(item => !paperId(item) && !/^https?:\/\//i.test(item));
  for (let start = 0; start < ids.length && !budget.aborted; start += 25) {
    const batch = ids.slice(start, start + 25);
    try { verified.push(...(await query({ id_list: batch.join(','), max_results: String(batch.length) })).papers); }
    catch { /* Resolve on official abstract pages below. */ }
  }
  let titleLookupFailed = false;
  for (let start = 0; start < titles.length && !budget.aborted; start += 8) {
    const batch = titles.slice(start, start + 8);
    const queryText = batch.map(title => 'ti:"' + title.replace(/["\\]/g, ' ') + '"').join(' OR ');
    try { verified.push(...(await query({ search_query: queryText, max_results: String(batch.length * 5) })).papers); }
    catch { titleLookupFailed = true; }
  }
  const matchesId = (paper: SetupPaper, id: string) =>
    id.includes('v') ? paper.id === id : paper.id.replace(/v\d+$/, '') === id;
  for (const id of ids.filter(id => !verified.some(paper => matchesId(paper, id)))) {
    if (budget.aborted) break;
    try {
      const html = await fullRead('https://arxiv.org/abs/' + id);
      const result = parsePaper(html, id);
      const subjects = html.match(/<td\b[^>]*class=["'][^"']*\bsubjects\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? '';
      verified.push({ id: result.externalId + result.revisionKey, title: result.payload.title, abstract: result.payload.abstract,
        comment: result.payload.comment, authors: result.payload.authors, categories: subjectCodes(subjects),
        submitted: result.submitted?.precision === 'instant' ? result.submitted.utc : null });
    } catch { /* The result is explicitly marked unverified later. */ }
  }
  if (titleLookupFailed) warnings.push('部分论文标题查询暂时失败，可改用 arXiv 链接或编号。');
  if (budget.aborted) warnings.push('本轮论文核验已达到等待时限。未核验的论文仍列在结果中，可分批重试。');
  const checked = examples.map(item => {
    const id = paperId(item);
    return { input: item, paper: verified.find(paper => id ? matchesId(paper, id) : folded(paper.title) === folded(item)) };
  });
  const references = [...new Set(checked.flatMap(item => item.paper ?? []))];
  for (const paper of references) paper.projectUrls = declaredProjectUrls(paper);
  const metadataBudget = AbortSignal.timeout(6500);
  for (let start = 0; start < references.length && !metadataBudget.aborted; start += 4) {
    await Promise.allSettled(references.slice(start, start + 4).map(async paper => {
      const url = 'https://arxiv.org/html/' + paper.id;
      const html = await (read === readHtml ? readHtml(url, metadataBudget) : read(url));
      paper.keywords = arxivAuthorKeywords(html);
      paper.citedTitles = bibliographyTitles(html);
      paper.projectUrls = declaredProjectUrls(paper, html);
    }));
  }
  const verifiedCategories = [...new Set(checked.flatMap(item => item.paper?.categories ?? []))];
  const { categories: sampleCategories, queries, localRecent } = await plan(checked.flatMap(item => item.paper ?? []));
  assert(sampleCategories.length <= 16 && sampleCategories.every(validArxivCategory), '最多选择 16 个有效的 arXiv 板块。');
  budget = AbortSignal.timeout(55_000);
  const stamp = (date: string) => date.slice(0, 16).replace(/[-T:]/g, '');
  const rss = sampleCategories.length && !localRecent ? setupArxivRead('https://rss.arxiv.org/rss/' + sampleCategories.join('+'), read, budget)
    .then(paperRss).catch(() => null) : Promise.resolve(null);
  let historical: { papers: SetupPaper[]; total: number; mode: 'submission' | 'monthly-list' | 'local' } | undefined = localRecent
    ? { papers: localRecent, total: localRecent.length, mode: 'local' } : undefined;
  if (!localRecent && sampleCategories.length && queries.length) {
    const filter = '(' + sampleCategories.map(item => 'cat:' + item).join(' OR ') + ') AND submittedDate:['
      + stamp(month.start) + ' TO ' + stamp(new Date(Date.parse(month.end) - 60_000).toISOString()) + ']';
    const results = await searchSetupArxiv(queries, read, filter);
    const successful = results.filter(result => !result.failed);
    if (successful.length) {
      historical = { mode: 'submission', total: successful.reduce((sum, result) => sum + (result.total ?? 0), 0),
        papers: [...new Map(successful.flatMap(result => result.papers).filter(paper => paper.submitted
          && paper.submitted >= month.start && paper.submitted < month.end).map(paper => [paper.id, paper])).values()] };
      if (successful.length < results.length) warnings.push('部分方向的 arXiv 上月检索未完成。');
    } else {
      const boards = sampleCategories.slice(0, 5);
      const archived = await Promise.allSettled(boards.map(async category => {
        const address = 'https://arxiv.org/list/' + category + '/' + month.from.slice(0, 7) + '?skip=0&show=25';
        return monthlyList(await fullRead(address), category);
      }));
      const available = archived.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      if (available.length) {
        historical = { mode: 'monthly-list', total: available.reduce((sum, result) => sum + result.total, 0),
          papers: [...new Map(available.flatMap(result => result.papers).map(paper => [paper.id, paper])).values()] };
        warnings.push('日期查询暂不可用，改用 ' + available.length + ' 个板块的官方月度目录，每板块最多 25 条。关键词从目录标题验证。');
        if (boards.length < sampleCategories.length || available.length < boards.length) warnings.push('月度目录样本只覆盖部分板块。');
      } else warnings.push('上月 arXiv 档案未能读取，可缩小范围后重试。');
    }
  }
  const currentFeed = await rss;
  if (!localRecent && sampleCategories.length && !currentFeed) warnings.push('所选板块的当前 RSS 未能验证。');
  return { month, checked, verifiedCategories, sampleCategories, historical, currentFeed, warnings,
    queryTerms: queries.map(query => query.term), searchTerms: [...new Set(queries.flatMap(query => query.terms))] };
}
