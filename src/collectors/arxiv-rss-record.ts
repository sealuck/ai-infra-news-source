import { validArxivCategory } from '../app/arxiv-categories.js';
import type { SourceRecord } from '../app/publication.js';
import { validRssAnnouncement } from '../core/paper.js';

type RssPaper = {
  id: string; title: string; abstract: string; authors: string[];
  announceType?: string; categories?: string[];
};

// The caller checks the issue window. RSS identifies a first public release,
// but supplies no submission history, even when it names the exact version.
export function rssFirstVersion(row: RssPaper, announced: string, rssUrl: string): SourceRecord | undefined {
  const base = /^(\d{4}\.\d{4,5})v1$/.exec(row.id)?.[1];
  if (!base || row.announceType !== 'new' || !row.title?.trim() || !row.abstract?.trim()) return;
  if (!validRssAnnouncement(announced, rssUrl)) return;
  if (!Array.isArray(row.authors) || !row.authors.length || row.authors.some(name => typeof name !== 'string'
    || !/\p{L}/u.test(name) || /(?:\bet al\.?|…|\.{3}|^unknown)$/i.test(name.trim()))) return;
  const categories = [...new Set(row.categories?.filter(validArxivCategory))];
  return {
    source: 'arxiv', scope: base, externalId: base, revisionKey: 'v1', url: 'https://arxiv.org/abs/' + row.id,
    published: { precision: 'instant', utc: announced }, submitted: null,
    payload: { title: row.title.trim(), abstract: row.abstract.trim(), authors: row.authors.map(name => name.trim()),
      doi: null, htmlUrl: 'https://arxiv.org/html/' + row.id, ...(categories.length && { categories }),
      metadataSource: 'rss', windowBasis: 'announcement', rssAnnouncement: { announced, type: 'new', url: rssUrl } },
  };
}
