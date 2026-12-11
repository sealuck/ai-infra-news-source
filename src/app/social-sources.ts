import { xPostContext } from '../core/x-post.js';
import { publicSourceUrl } from './public-feed.js';
import type { SourceRecord } from './publication.js';

export function quotedSocialSources(records: SourceRecord[], editorialLinks: unknown) {
  const sources = new Map<string, string>();
  const editorial = new Map((Array.isArray(editorialLinks) ? editorialLinks : []).flatMap(item => {
    const url = typeof item?.url === 'string' ? publicSourceUrl(item.url) : null;
    return url ? [[url, typeof item.label === 'string' ? item.label.trim().slice(0, 120) : ''] as const] : [];
  }));
  for (const record of records) {
    if (record.source !== 'x') continue;
    const { quotedPost, links } = xPostContext(record.payload);
    const articleLinks = [...new Set([...links, ...(quotedPost?.links ?? [])])].flatMap(link => {
      const url = publicSourceUrl(link);
      if (!url || url === record.url || url === quotedPost?.url) return [];
      const parsed = new URL(url);
      const article = /^blog\./i.test(parsed.hostname) || /^\/(?:blogs?|news)\/.+/i.test(parsed.pathname);
      if (!article && !editorial.has(url)) return [];
      return [[url, (article ? '引用文章' : '引用内容') + ' · ' + (editorial.get(url) || parsed.hostname)] as const];
    });
    if (!quotedPost && !articleLinks.length) continue;
    const author = typeof record.payload.author === 'string' ? record.payload.author : record.scope;
    sources.set(record.url, '作者评论 · @' + author);
    if (quotedPost) {
      const original = publicSourceUrl(quotedPost.url);
      if (original && !sources.has(original)) sources.set(original, '引用原帖' + (quotedPost.author ? ' · @' + quotedPost.author : ''));
    }
    for (const [url, label] of articleLinks) if (!sources.has(url)) sources.set(url, label);
  }
  return [...sources].map(([url, label]) => ({ url, label }));
}
