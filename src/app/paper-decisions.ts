import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { issueWindow } from '../core/time.js';
import { publishedPapers, validPaperExclusion, type PaperExclusion } from './paper-exclusions.js';
import { newsPolicy } from './news-policy.js';
import { paperInterestHash, type PaperInterests, type dailyPaperMatch } from './paper-interests.js';
import { learnPaperCategories, paperTopicRuleKey } from './paper-subscriptions.js';
import type { PaperReview, paperReviewCatalog } from './paper-review.js';
import type { Collection } from './publication.js';

function policyKey(policy: PaperInterests) {
  return hash([newsPolicy.hash, paperInterestHash(policy)]);
}

// Only completed, explained decisions suppress later reviews. New versions
// have their own key, and a policy change can reopen a previously rejected hit.
export function reviewedPaper(db: DatabaseSync, policy: PaperInterests, issue: string) {
  const key = policyKey(policy);
  const prior = db.prepare("SELECT 1 FROM event_revision WHERE event_id=? AND revision_key=?");
  const decision = db.prepare("SELECT 1 FROM paper_decision WHERE paper_id=? AND version=? AND policy_hash=? AND issue<=? AND outcome<>'unexplained' LIMIT 1");
  return (id: string, version: string) => Boolean(prior.get('arxiv:' + id, version) || decision.get(id, version, key, issue));
}

export function paperDecisionWriter(db: DatabaseSync, issue: string, manifest: string, policy: PaperInterests,
  records: Collection['records'], matches: Map<string, ReturnType<typeof dailyPaperMatch>>,
  catalog: ReturnType<typeof paperReviewCatalog>, reviews: Map<string, PaperReview>,
  entries: { primary: string; topicId: string; reasonToRead: string }[], exclusions: unknown) {
  const selected = new Map(entries.map(entry => [entry.primary, entry]));
  const reasons = new Map<string, PaperExclusion>();
  assert(Array.isArray(exclusions), '论文排除理由必须是数组');
  const prior = exclusions.length ? publishedPapers(db, issueWindow(issue).until) : [];
  const included = records.filter(r => selected.has(r.alias)).map(r => r.record);
  for (const row of exclusions) {
    assert(row && matches.get(row.alias)?.eligible && !selected.has(row.alias) && !reasons.has(row.alias)
      && (!reviews.has(row.alias) || reviews.get(row.alias)?.verdict === 'direct')
      && typeof row.reason === 'string' && row.reason.trim(), '论文排除理由无效或与评审结论冲突');
    const record = records.find(r => r.alias === row.alias)!.record;
    // publishSupplement may independently suppress an already issued paper.
    // Check the database, never infer this from the wording of a rejection.
    const issued = db.prepare(`SELECT 1 FROM daily_report d JOIN daily_report_item i ON i.report_id=d.id
      LEFT JOIN revision_evidence e ON e.revision_id=i.revision_id
      WHERE d.time_zone='Asia/Shanghai' AND d.cutoff_utc=? AND (i.event_id=? OR e.source_record_id=?) LIMIT 1`)
      .get(issueWindow(issue).until, 'arxiv:' + record.externalId, row.alias);
    assert(issued || validPaperExclusion(row, record, prior, included, policy.enabled),
      '论文排除必须指明实际入选的重复论文和双方共同的贡献原文');
    reasons.set(row.alias, { alias: row.alias, reason: row.reason.trim(),
      ...(row.duplicateOf && { duplicateOf: row.duplicateOf, sharedContribution: row.sharedContribution }) });
  }
  const key = policyKey(policy);
  return () => {
    const insert = db.prepare('INSERT OR IGNORE INTO paper_decision VALUES (?,?,?,?,?,?,?,?)');
    for (const { alias, record } of records) {
      if (record.source !== 'arxiv') continue;
      const match = matches.get(alias)!;
      const review = reviews.get(alias);
      const entry = selected.get(alias);
      const negative = review && review.verdict !== 'direct' ? review : undefined;
      const outcome = entry ? 'selected' : !match.eligible ? 'filtered' : negative?.verdict
        ?? (reasons.has(alias) ? 'editorial' : 'unexplained');
      const reason = entry?.reasonToRead ?? (!match.eligible ? match.reason : negative?.reason ?? reasons.get(alias)?.reason)
        ?? '编辑未选入，未提供具体理由';
      insert.run(manifest, issue, record.externalId, record.revisionKey, key, outcome, reason,
        JSON.stringify({ match, review, exclusion: reasons.get(alias), topicId: entry?.topicId, title: record.payload.title,
          submitted: record.submitted, announcement: record.payload.rssAnnouncement }));
      if (!entry || !Array.isArray(record.payload.categories)) continue;
      const direction = catalog.find(d => d.id === entry.topicId || d.rules.some(r => r.id === entry.topicId));
      for (const rule of direction?.rules ?? []) if (match.topics.includes(rule.id)) {
        learnPaperCategories(db, paperTopicRuleKey(rule), [{ id: record.externalId, categories: record.payload.categories }], true);
      }
    }
  };
}
