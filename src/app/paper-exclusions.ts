import type { DatabaseSync } from 'node:sqlite';
import type { SourceRecord } from './publication.js';

export type PaperExclusion = {
  alias: string;
  reason: string;
  duplicateOf?: string;
  sharedContribution?: string;
};

// Relevance is a property of one paper. Negative relevance verdicts cannot
// make editorial comparisons, even if the model uses a non-quota euphemism.
export function editorialTradeoff(reason: string) {
  return /名额|(?:篇幅|版面|篇数)(?:有限|不足|限制|所限|用尽|已满)|(?:受限于|限于)(?:篇幅|版面)|(?:配额|容量限制|数量限制).{0,8}(?:未选|入选|收录)|优先(?:保留|收录|选入)|低优先级备选|价值(?:排序|略低|较低)|(?:主题|方向|选题)(?:高度|较为)?(?:相近|类似|接近|重叠)|本(?:批|期).{0,15}(?:已选|优先|已有)|已(?:入选|收录|报道)|重复(?:报道|收录|选入)|(?:editorial|selection|daily) (?:quota|limit)|lower priority (?:paper|candidate)|similar (?:topic|direction)/i.test(reason);
}

type Paper = { eventId: string; title: string; authors: string[]; abstract: string };
const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const text = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
export const revisionConflict = '对已报道旧版的论文逐项比较摘要。只改措辞、补充已有指标的条件或变更版本号不算新贡献。无实质新增时本篇只填含共同贡献原文的 paperExclusions。有新方法或新结果时，在该条目顶层 newContribution 逐字摘录仅本版有的新贡献原文（至少 32 字符）。summary.versionDelta 只用一句话说明这段新增贡献，数值和单位须直接来自这段引文，不要列出未变的指标或改写摘要的细节。';

// Restrict quantitative claims in the change note to its own supporting
// excerpt. A metric elsewhere in both abstracts is not evidence of a change.
function measurements(s: string) {
  return text(s).replace(/(\d)\s*\\?%/g, '$1%').match(/(?<![\da-zA-Z.])(?:\d+(?:\.\d+)?%|\d+\.\d+|\d+(?=\s*(?:倍|×|[KMGT]i?B\b|ms\b|tok\/s\b)))/g) ?? [];
}

// Do not turn a new version number or the editor's own "nothing new" note
// into a second story. Only compare against a published, older primary.
export function revisionCheck(db: DatabaseSync, until: string) {
  const previous = db.prepare(`SELECT json_extract(s.payload_json,'$.abstract') AS abstract
    FROM event_revision r JOIN daily_report_item i ON i.revision_id=r.id
    JOIN daily_report d ON d.id=i.report_id JOIN revision_evidence e ON e.revision_id=r.id
    JOIN source_record s ON s.id=e.source_record_id
    WHERE r.event_id=? AND d.time_zone='Asia/Shanghai' AND d.cutoff_utc<=?
      AND s.source='arxiv' AND r.event_id='arxiv:'||s.external_id AND r.revision_key=s.revision_key
      AND CAST(substr(r.revision_key,2) AS INTEGER)<?`);
  return (record: SourceRecord, delta: unknown, evidence: unknown) => {
    const old = previous.all('arxiv:' + record.externalId, until, Number(record.revisionKey.slice(1)));
    if (!old.length) return true;
    const abstract = text(String(record.payload.abstract ?? ''));
    const quote = typeof evidence === 'string' ? text(evidence) : '';
    const metrics = new Set(measurements(quote));
    return quote.length >= 32 && abstract.includes(quote) &&
      !old.some(row => text(String(row.abstract ?? '')).includes(quote)) &&
      typeof delta === 'string' && !!delta.trim() &&
      measurements(delta).every(n => metrics.has(n)) &&
      !/(?:未见|没有|未发现|无)(?:任何|明确|明显|实质性?|可核实的|技术性?|的)*(?:新增|增量|更新|变化|改动|新贡献|新方法或(?:实质)?新结果)|no (?:substantive |material )?(?:changes?|updates?|new contributions?)\b/i.test(delta);
  };
}
function paper(id: string, payload: SourceRecord['payload']): Paper {
  return { eventId: 'arxiv:' + id, title: String(payload.title ?? ''), abstract: String(payload.abstract ?? ''),
    authors: Array.isArray(payload.authors) ? payload.authors.filter(name => typeof name === 'string') : [] };
}

// Index only primary papers actually published before the cutoff. A paper
// merely used as a citation, or another candidate, is not a published result.
export function publishedPapers(db: DatabaseSync, until: string) {
  return db.prepare(`SELECT DISTINCT s.external_id, s.payload_json
    FROM daily_report d JOIN daily_report_item i ON i.report_id=d.id
    JOIN event_revision r ON r.id=i.revision_id JOIN revision_evidence e ON e.revision_id=r.id
    JOIN source_record s ON s.id=e.source_record_id
    WHERE d.time_zone='Asia/Shanghai' AND d.cutoff_utc<=? AND s.source='arxiv'
      AND i.event_id='arxiv:'||s.external_id AND r.revision_key=s.revision_key`)
    .all(until).map(row => paper(String(row.external_id), JSON.parse(String(row.payload_json))));
}

export function duplicateCandidates(record: SourceRecord, published: Paper[], selected: SourceRecord[]) {
  const own = paper(record.externalId, record.payload);
  const names = new Set(own.authors.map(key).filter(Boolean));
  const title = key(own.title);
  return [...published, ...selected.filter(r => r !== record && r.source === 'arxiv').map(r => paper(r.externalId, r.payload))]
    .filter(other => other.eventId === own.eventId ||
      (title && title === key(other.title) && other.authors.some(name => names.has(key(name)))))
    .map(({ eventId, title, abstract }) => ({ eventId, title, abstract }));
}

// Give the editor exact copyable spans when a revised abstract rephrases
// the surrounding sentence. Overlap alone never constitutes a verdict.
export function sharedExcerpts(current: string, earlier: string) {
  const words = text(current).split(' ');
  const prior = text(earlier);
  const spans: string[] = [];
  for (let i = 0; i < words.length;) {
    let end = i + 1;
    let quote = words[i];
    while (end < words.length && quote.length < 32) quote += ' ' + words[end++];
    if (quote.length < 32 || !prior.includes(quote)) { i++; continue; }
    while (end < words.length && prior.includes(quote + ' ' + words[end])) quote += ' ' + words[end++];
    spans.push(quote);
    i = end;
  }
  return spans.sort((a, b) => b.length - a.length).slice(0, 4);
}

// Use the same check on model output, cached repairs and imported assessments.
// If identity or common evidence is uncertain, ask for the independent story.
export function validPaperExclusion(row: PaperExclusion, record: SourceRecord, published: Paper[], selected: SourceRecord[], scoped: boolean) {
  if (typeof row.reason !== 'string' || !row.reason.trim()) return false;
  // With interest filtering disabled there is no preceding contribution verdict.
  if (!scoped && !row.duplicateOf && !row.sharedContribution)
    return !editorialTradeoff(row.reason) && !/重复|同一(?:工作|成果)/.test(row.reason);
  if (!row.duplicateOf || typeof row.sharedContribution !== 'string') return false;
  const quote = text(row.sharedContribution);
  return quote.length >= 32 && text(String(record.payload.abstract ?? '')).includes(quote)
    && duplicateCandidates(record, published, selected).some(other =>
      other.eventId === row.duplicateOf && text(other.abstract).includes(quote));
}
