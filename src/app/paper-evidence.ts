import assert from 'node:assert/strict';
import { openAlexBylineName } from '../collectors/paper-author-sources.js';
import type { SourceRecord } from './publication.js';

// Event deduplication ignores versions. A byline, however, belongs to one revision.
function citation(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return;
  if (!/^(?:www\.)?arxiv\.org$/.test(url.hostname)) return;
  const match = /^\/(abs|html|pdf)\/(\d{4}\.\d{4,5})(v[1-9]\d*)?(\.pdf)?\/?$/.exec(url.pathname);
  if (!match || (match[4] && match[1] !== 'pdf')) return;
  return { id: match[2], version: match[3] };
}

export function paperAuthorNames(paper: SourceRecord) {
  const names = paper.payload.authors;
  return new Set(Array.isArray(names) ? names.filter(name => typeof name === 'string').map(openAlexBylineName).filter(Boolean) : []);
}

// A named previous paper can have its own byline link. Only an explicit
// claim about this paper (or an unqualified byline label) must point here.
const bylineLabel = /(?:本文|本篇|当前论文|本版).*(?:原文|作者|机构|署名|单位|题录)|^(?:(?:作者|机构|论文)?署名|论文原文|论文题录|论文单位|机构依据|byline|affiliations?)(?:核验|依据|来源|证明)?$/i;
const backgroundLabel = /背景|代表作|早期|前作|前期|合作|合著|参与|获奖|共同作者|\b(?:background|prior|earlier|award)\b/i;

export function createPaperEvidenceValidator(records: Iterable<SourceRecord>) {
  const papers = new Map<string, Map<string, SourceRecord>>();
  for (const record of records) {
    if (record.source !== 'arxiv') continue;
    const versions = papers.get(record.externalId) ?? new Map<string, SourceRecord>();
    versions.set(record.revisionKey, record);
    papers.set(record.externalId, versions);
  }
  return (paper: SourceRecord, links: unknown, requireCurrent = false) => {
    if (paper.source !== 'arxiv') return;
    const key = paper.externalId + paper.revisionKey;
    const primary = citation(paper.url);
    if (requireCurrent || primary) assert(primary?.id === paper.externalId
      && (primary.version === paper.revisionKey || (!requireCurrent && !primary.version)), key + ' 原文地址与当前版本不一致');
    let current = false;
    for (const link of Array.isArray(links) ? links : []) {
      const source = citation(link?.url);
      if (source?.id === paper.externalId && source.version === paper.revisionKey) {
        current = true;
        continue;
      }
      const label = typeof link?.label === 'string' ? link.label.trim() : '';
      assert(!bylineLabel.test(label), key + ' 署名依据必须来自当前版本的 arXiv 原文或题录');
      // Other versions may document changes. Independent profiles, awards and
      // papers outside this collection are additional sources, never the byline.
      if (!source || source.id === paper.externalId) continue;
      const versions = papers.get(source.id);
      if (!versions) continue;
      const authors = paperAuthorNames(paper);
      const related = source.version ? [versions.get(source.version)] : [...versions.values()];
      assert(backgroundLabel.test(label) && related.some(other =>
        other && [...paperAuthorNames(other)].some(name => authors.has(name))),
      key + ' 引用同批其他论文作为作者背景时，应注明用途并核对共同署名');
    }
    // Legacy digests can predate researchLinks. Their explicit byline claims
    // still have to match, but do not require inventing a missing source.
    assert(!requireCurrent || current, key + ' 缺少当前版本的 arXiv 论文署名来源');
  };
}
