import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { folded } from '../core/search.js';
import { excludeReferences, isArtifactTitle, keywordSamples, recentPaperSample, titleKey } from './paper-backtest.js';
import { loadPaperInterests, matchPaperInterest, paperTopicRuleKey, type PaperInterests } from './paper-interests.js';
import { setupPaperId } from './setup-paper-index.js';
import { archivedPaperSample } from './keyword-feedback.js';
import type { analyzeSetup } from './collection-setup.js';

type Rule = Pick<PaperInterests['topics'][number], 'terms' | 'requiresAny' | 'artifact'>;
type Paper = { id: string; title: string; abstract: string };
type Example = Pick<Paper, 'id' | 'title'>;
type Group = { rule: Rule; support?: Example[]; approved?: boolean; reviewed?: number; independent?: number;
  rejected?: Set<string>; requireReference?: boolean };

function covers(current: Rule, proposal: Rule) {
  const contains = (words: string[], candidates: string[]) => {
    const known = new Set(words.map(folded));
    return candidates.every(term => known.has(folded(term)));
  };
  return (!current.artifact || current.artifact === proposal.artifact)
    && contains(current.terms, proposal.terms)
    && (!current.requiresAny?.length || Boolean(proposal.requiresAny?.length && contains(current.requiresAny, proposal.requiresAny)));
}

export function compareKeywordGroups(policy: PaperInterests, sample: Paper[], groups: Group[], references: Paper[] = [],
  archive: Paper[] = []) {
  const independent = excludeReferences(references);
  const pool = sample.filter(independent);
  const prior = archive.filter(independent);
  const baseline = new Map<Paper, boolean>();
  const covered = (paper: Paper) => {
    if (!baseline.has(paper)) baseline.set(paper, matchPaperInterest(paper, policy).eligible);
    return baseline.get(paper)!;
  };
  const results = groups.map(({ rule, support, approved = true, reviewed, independent: count, rejected, requireReference }, index) => {
    const current = policy.topics.find(topic => paperTopicRuleKey(topic) === paperTopicRuleKey(rule));
    const existing = current ? current.enabled ? 'active' : 'inactive'
      : policy.topics.some(topic => topic.enabled && covers(topic, rule)) ? 'covered' : undefined;
    const single = { enabled: true, topics: [{ ...rule, id: 'trial', enabled: true }], excludeTerms: policy.excludeTerms };
    const examples: Example[] = [];
    const strongIds = new Map<string, string>();
    const titles = new Set<string>();
    const versionKeys: number[] = [];
    let overlap = 0;
    let strong = 0;
    for (const [key, paper] of pool.entries()) {
      const match = matchPaperInterest(paper, single);
      if (!match.eligible) continue;
      if (covered(paper)) { overlap++; continue; }
      versionKeys.push(key);
      if (match.score < 8 || isArtifactTitle(paper.title)) continue;
      strong++;
      const id = setupPaperId(paper.id);
      if (rejected?.has(id)) continue;
      const title = titleKey(paper.title);
      if (strongIds.has(id) || titles.has(title)) continue;
      strongIds.set(id, title);
      titles.add(title);
      if (examples.length < 3) examples.push({ id: paper.id, title: paper.title });
    }
    const referenceHits = references.filter(paper => matchPaperInterest(paper, single).eligible).map(paper => paper.id);
    const precision = reviewed && count ? count / reviewed : 0;
    const positive = new Set(prior.filter(p => !isArtifactTitle(p.title) && matchPaperInterest(p, single).score >= 8)
      .map(p => setupPaperId(p.id)));
    return { index, existing, approved, referenceHits, added: versionKeys.length, versionKeys, overlap, strong, examples,
      support: support ?? [], strongIds, precision, positive, archived: positive.size,
      missingReference: Boolean(requireReference && !referenceHits.length) };
  });

  // Recompute marginal coverage after each selection. A user's archive is
  // positive evidence for tie-breaking, never a substitute for validation.
  const seen = new Set<string>();
  const seenTitles = new Set<string>();
  const seenReferences = new Set<string>();
  const seenArchive = new Set<string>();
  const unseen = (id: string, title: string) => !seen.has(id) && !seenTitles.has(title);
  const evaluate = (result: typeof results[number]) => {
    const distinct = [...result.strongIds].filter(([id, title]) => unseen(id, title)).length;
    const extraSupport = result.support.some(p => unseen(setupPaperId(p.id), titleKey(p.title)));
    const checked = result.approved && !result.existing && !result.missingReference && (distinct > 0
      || (!result.overlap && !result.added && extraSupport));
    const references = result.referenceHits.filter(id => !seenReferences.has(id)).length;
    const positives = [...result.positive].filter(id => !seenArchive.has(id)).length;
    return { result, distinct, checked, references, positives };
  };
  const choices = [];
  while (results.length) {
    const [next] = results.map(evaluate).sort((a, b) =>
      Number(b.checked) - Number(a.checked)
      || Number(b.result.approved && !b.result.existing) - Number(a.result.approved && !a.result.existing)
      || b.references - a.references
      || Number(!!b.distinct) - Number(!!a.distinct)
      || b.result.precision - a.result.precision
      || b.result.strong / (b.result.added || 1) - a.result.strong / (a.result.added || 1)
      || b.positives - a.positives
      || b.distinct - a.distinct || a.result.index - b.result.index);
    results.splice(results.indexOf(next.result), 1);
    const { checked, distinct } = next;
    const { strongIds, positive, precision: _, missingReference, ...result } = next.result;
    if (checked) {
      for (const [id, title] of strongIds) { seen.add(id); seenTitles.add(title); }
      for (const paper of result.support) { seen.add(setupPaperId(paper.id)); seenTitles.add(titleKey(paper.title)); }
      for (const id of result.referenceHits) seenReferences.add(id);
      for (const id of positive) seenArchive.add(id);
    }
    const reason: string = result.existing === 'active' ? '已启用' : result.existing === 'inactive' ? '已停用'
      : result.existing ? '现有关键词组已覆盖' : missingReference ? '未命中参考论文'
      : !result.approved ? '独立论文支持不足'
      : checked && distinct ? (choices.length === 0 ? '可新增 ' + distinct + ' 篇标题或贡献句命中的论文'
        : '可再补充 ' + distinct + ' 篇论文')
      : checked ? '近期未命中'
      : result.added && !result.strong ? '新增候选仅在摘要中提及'
      : !result.added && result.overlap ? '近期命中均已覆盖'
      : !strongIds.size && !result.support.length ? '缺少可核对的独立样本' : '与其他推荐组重复';
    choices.push({ ...result, distinct, checked, reason });
  }
  return { considered: pool.length, choices, archiveCount: prior.length };
}

export type KeywordComparison = ReturnType<typeof compareKeywordGroups>;
const snapshots = new WeakMap<DatabaseSync, { key: string; value: KeywordComparison }>();

export function setupComparison(db: DatabaseSync, analysis: Awaited<ReturnType<typeof analyzeSetup>>, draftId?: string) {
  if (!draftId || !analysis.keywords.length) return undefined;
  const policy = loadPaperInterests(db);
  const sample = recentPaperSample(db);
  const archived = archivedPaperSample(db);
  const key = hash([draftId, policy, analysis.keywords, sample.papers.map(p => p.id), archived.map(p => p.id)]);
  const cached = snapshots.get(db);
  if (cached?.key === key) return cached.value;
  const references = analysis.checked.flatMap(item => item.paper ?? []);
  const groups = analysis.keywords.map(item => {
    const rule = item.rule ?? { terms: [item.term, ...item.verifiedAliases ?? []] };
    // Old drafts have only a shared sample. Recheck it without inventing
    // a per-group verdict from a model that did not record one.
    const support = item.supportPapers ?? keywordSamples({
      rule: { id: 'draft', enabled: true, ...rule, references }, label: item.term, terms: rule.terms,
      context: rule.requiresAny ?? [], excludes: policy.excludeTerms,
    }, analysis.relatedPapers ?? []).slice(0, 12).map(({ id, title }) => ({ id, title }));
    return { rule, independent: item.independent, reviewed: item.reviewed, support };
  });
  const value = compareKeywordGroups(policy, sample.papers, groups, references, archived);
  snapshots.set(db, { key, value });
  return value;
}
