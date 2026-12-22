import assert from 'node:assert/strict';
import { validArxivCategory } from '../app/arxiv-categories.js';
import type { SourceRecord } from '../app/publication.js';
import { decodeHtml } from './arxiv.js';

export function arxivXmlField(xml: string, tag: string) {
  const value = xml.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>'))?.[1] ?? '';
  return decodeHtml(value.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1'));
}

export function arxivApiQuery(params: Record<string, string>) {
  return 'https://export.arxiv.org/api/query?' + new URLSearchParams(params);
}

export function arxivSearchPhrases(terms: string[]) {
  const phrases = terms.map(term => term.replace(/["\\]/g, ' '));
  return '(' + phrases.flatMap(term => ['ti:"' + term + '"', 'abs:"' + term + '"']).join(' OR ') + ')';
}

export function arxivAtomPage(xml: string) {
  const field = arxivXmlField;
  assert(/<feed\b/i.test(xml) && /<opensearch:totalResults>/i.test(xml), 'arXiv 未返回可解析的检索结果。');
  assert(!/<id>https?:\/\/arxiv\.org\/api\/errors/i.test(xml), 'arXiv 返回了检索错误。');
  const entries = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)];
  const papers = entries.flatMap(([, entry]) => {
    const id = /^(?:https?:\/\/(?:www\.)?arxiv\.org\/abs\/|arxiv:\s*)?(\d{4}\.\d{4,5}(?:v[1-9]\d*)?)\/?$/i.exec(field(entry, 'id'))?.[1];
    const title = field(entry, 'title').replace(/\s+/g, ' ');
    const submitted = Date.parse(field(entry, 'published'));
    if (!id || !title || !Number.isFinite(submitted)) return [];
    const updated = Date.parse(field(entry, 'updated'));
    const categories = [...entry.matchAll(/<(?:arxiv:primary_category|category)\b[^>]*\bterm=["']([^"']+)["']/gi)]
      .map(match => decodeHtml(match[1])).filter(validArxivCategory);
    return [{ id, title, submitted: new Date(submitted).toISOString(), abstract: field(entry, 'summary').replace(/\s+/g, ' '),
      updated: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
      doi: field(entry, 'arxiv:doi') || null,
      comment: field(entry, 'arxiv:comment'),
      authors: [...entry.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi)].map(([, author]) => field(author, 'name')).filter(Boolean),
      categories: [...new Set(categories)] }];
  });
  const total = Number(field(xml, 'opensearch:totalResults'));
  assert(Number.isSafeInteger(total) && total >= 0 && (papers.length || total === 0), 'arXiv 样本记录不完整。');
  return { papers, total, entries: entries.length };
}

export function arxivVersionRecord(paper: ReturnType<typeof arxivAtomPage>['papers'][number]): SourceRecord | undefined {
  const [, base, version] = /^(\d{4}\.\d{4,5})(v[1-9]\d*)$/.exec(paper.id) ?? [];
  if (!version || !paper.abstract || !paper.authors.length) return;
  // published is the first submission; updated belongs to the version in this entry.
  const time = version === 'v1' ? paper.submitted : paper.updated;
  if (!time || (version !== 'v1' && time <= paper.submitted)) return;
  const history = [{ version: 'v1', submittedAt: paper.submitted }];
  if (version !== 'v1') history.push({ version, submittedAt: time });
  const published = { precision: 'instant' as const, utc: time };
  return {
    source: 'arxiv', scope: base, externalId: base, revisionKey: version, url: 'https://arxiv.org/abs/' + paper.id,
    published, submitted: published,
    payload: { title: paper.title, abstract: paper.abstract, authors: paper.authors, doi: paper.doi, history,
      ...(paper.categories.length && { categories: paper.categories }),
      htmlUrl: 'https://arxiv.org/html/' + paper.id, ...(paper.comment ? { comment: paper.comment } : {}) },
  };
}
