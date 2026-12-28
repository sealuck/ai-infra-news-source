import { arxivApiQuery, arxivAtomPage } from './arxiv-atom.js';

type Paper = ReturnType<typeof arxivAtomPage>['papers'][number];

// submittedDate would exclude revisions of older papers. Walk the newest
// versions first and stop only after reaching the lower bound or the last page.
export async function scanCategoryUpdates(categories: string[], until: string,
  read: (url: string) => Promise<string>, visit: (paper: Paper, url: string) => void) {
  const since = new Date(Date.parse(until) - 48 * 3600_000).toISOString();
  const query = '(' + [...new Set(categories)].map(code => 'cat:' + code).join(' OR ') + ')';
  const seen = new Set<string>();
  let start = 0, pages = 0, cursor = '', incomplete = false;
  let pageSize = 500;
  function result(error: string | null) {
    return { cursor, pages, count: seen.size, error };
  }
  while (start < 30_000) {
    cursor = arxivApiQuery({ search_query: query, sortBy: 'lastUpdatedDate', sortOrder: 'descending',
      start: String(start), max_results: String(Math.min(pageSize, 30_000 - start)) });
    let page: ReturnType<typeof arxivAtomPage>;
    try { page = arxivAtomPage(await read(cursor)); }
    catch (error) {
      // A slow connection may time out transferring a large Atom response.
      // Retry only that offset once. Never retry a quota or cancellation here.
      if (pageSize === 500 && error instanceof Error && error.name === 'TimeoutError') {
        pageSize = 250;
        continue;
      }
      return result(String(error));
    }
    pages++;
    incomplete ||= page.entries !== page.papers.length;
    let reachedStart = false;
    for (const paper of page.papers) {
      const time = paper.updated ?? (paper.id.endsWith('v1') ? paper.submitted : null);
      if (!time) { incomplete = true; continue; }
      if (time < since) { reachedStart = true; continue; }
      if (time >= until || seen.has(paper.id)) continue;
      seen.add(paper.id);
      visit(paper, cursor);
    }
    start += page.entries;
    if (reachedStart || start >= page.total) {
      return result(incomplete ? '部分 arXiv 更新记录缺少可解析的元数据' : null);
    }
    if (!page.entries) break;
  }
  return result('arXiv 更新分页未覆盖完整的 48 小时');
}
