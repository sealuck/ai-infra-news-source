import { effectiveAwards } from './award-updates.js';
import { root } from '../db/connection.js';
import { publicSourceUrl } from './public-feed.js';

export type CatalogPaperAward = {
  venue: string;
  year: number;
  award: string;
  title: string;
  paperTitle?: string;
  paperYear?: number;
  sourceUrl: string;
  doi?: string;
  arxivId?: string;
  paperUrl?: string;
  announcedOn?: string;
  authors?: string[];
  bylineReview?: {
    announced: string[];
    published: string[];
    announcementUrl: string;
    publicationUrl: string;
    note: string;
  };
  authorAliases?: Record<string, string>;
  workIndex?: string;
  matchedAuthors?: { name: string; id: string; evidenceUrls?: string[] }[];
};

export type PaperAwardInfo = { venue: string; year: number; name: string; position?: number | 'co-first' };

export const openAlexAuthorId = /^https:\/\/openalex\.org\/A[1-9]\d*$/;
export const openAlexWorkId = /^https:\/\/openalex\.org\/W[1-9]\d*$/;

export function loadPaperAwardCatalog() {
  return effectiveAwards(root).awards;
}

export function catalogAwardAuthors(records = loadPaperAwardCatalog()) {
  return records.flatMap(record => {
    const { venue, year, award, title, sourceUrl, workIndex, announcedOn } = record;
    const url = publicSourceUrl(sourceUrl);
    if (!url || !workIndex || !openAlexWorkId.test(workIndex)) return [];
    const paperName = title.length > 64 ? title.slice(0, 63).replace(/\s+\S*$/, '') + '…' : title;
    const label = `${paperName} · ${venue} ${year} ${award}`;
    return (record.matchedAuthors ?? []).flatMap(author => {
      if (!openAlexAuthorId.test(author.id)) return [];
      const byline = record.authors ?? [];
      const index = byline.indexOf(author.name);
      const position = index >= 0 && index === byline.lastIndexOf(author.name) ? index + 1 : undefined;
      const awardInfo: PaperAwardInfo = { venue, year, name: award, position };
      return [{ authorId: author.id, name: author.name, title, label, url, awardInfo, workIndex, announcedOn,
        arxivId: record.arxivId, coauthors: byline.filter(name => name !== author.name) }];
    });
  });
}
