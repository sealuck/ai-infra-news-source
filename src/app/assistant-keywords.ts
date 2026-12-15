import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { setupPaperUrl } from '../collectors/arxiv-setup.js';
import { folded } from '../core/search.js';
import type { KeywordReviewer } from './assistant-keyword-review.js';
import { archivedPaperSample } from './keyword-feedback.js';
import { compareKeywordGroups } from './keyword-comparison.js';
import { addVerifiedGroups, loadPaperInterests, matchPaperInterest, paperDirections, paperInterestHash, paperTopicRuleKey, paperTopicRules } from './paper-interests.js';
import { keywordSamples, recentPaperSample, titleKey, verifyPaperTopic } from './paper-backtest.js';
import { hasAcceleratorKernelEvidence, minimumIndependentPapers, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { setupPaperId, setupPaperIndex } from './setup-paper-index.js';

type Sample = ReturnType<typeof recentPaperSample>;
type Paper = Sample['papers'][number];

function referenceCoverage(paper: Paper, policy: ReturnType<typeof loadPaperInterests>, directions: ReturnType<typeof paperDirections>) {
  const { eligible, reason, topics } = matchPaperInterest(paper, policy);
  const matchedGroups = [];
  for (const direction of directions) for (const rule of direction.rules) {
    if (!topics.includes(rule.id)) continue;
    // Return only pairs which actually occurred together, not the Cartesian
    // product of a rule's keywords and its possible contexts.
    for (const context of rule.requiresAny?.length ? rule.requiresAny : [undefined]) {
      const single = { ...rule, requiresAny: context ? [context] : [] };
      const hit = matchPaperInterest(paper, { ...policy, topics: [single] });
      if (hit.eligible) matchedGroups.push({ direction: direction.label, terms: hit.terms.slice(0, 3), context, evidence: hit.evidence });
    }
  }
  return { id: paper.id, title: paper.title.slice(0, 180), url: setupPaperUrl(paper), eligible, reason,
    matchedGroups: matchedGroups.slice(0, 6), more: Math.max(0, matchedGroups.length - 6) };
}

function resolvePapers(db: DatabaseSync, input: unknown, papers: Paper[]) {
  assert(Array.isArray(input) && input.length <= 5, '一次最多核对 5 篇参考论文。');
  const lookup = db.prepare("SELECT json_extract(metadata_json,'$.id') AS id, title, abstract FROM setup_paper_index WHERE paper_id = ?");
  const found = new Map<string, Paper>();
  const missing = new Set<string>();
  for (const value of input) {
    const id = typeof value === 'string' && /^(?:arxiv:|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?(\d{4}\.\d{4,5}(?:v[1-9]\d*)?)(?:\.pdf)?$/i.exec(value.trim())?.[1]?.toLowerCase();
    assert(id, '参考论文需要完整的 arXiv 编号或链接。');
    const base = setupPaperId(id);
    const indexed = lookup.get(base);
    const all = indexed ? [...papers, { id: String(indexed.id), title: String(indexed.title), abstract: String(indexed.abstract) }] : papers;
    const paper = all.filter(row => row.id === id || id === base && setupPaperId(row.id) === base)
      .sort((a, b) => Number(b.id.split('v')[1] ?? 0) - Number(a.id.split('v')[1] ?? 0))[0];
    if (paper) found.set(paper.id, paper);
    else missing.add(id);
  }
  return { references: [...found.values()], missing: [...missing] };
}

function group(input: unknown, kernelReference: boolean) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '请提供关键词和可选语境词。');
  const fields = input as Record<string, unknown>;
  const { keyword, context = '', acceleratorKernel = kernelReference } = fields;
  assert(Object.keys(fields).every(k => ['keyword', 'context', 'acceleratorKernel'].includes(k))
    && typeof keyword === 'string' && typeof context === 'string' && typeof acceleratorKernel === 'boolean'
    && !/[\r\n]/.test(keyword + context), '每组使用一个关键词和至多一个语境词。多个组合请分组提交。');
  const form = new URLSearchParams({ terms: keyword, requiresAny: context });
  if (acceleratorKernel) form.set('artifact', 'accelerator-kernel');
  const rule = { ...paperTopicRules(form), ...(acceleratorKernel ? { artifact: 'accelerator-kernel' as const } : {}) };
  return { rule, form };
}

// Local replay is sufficient for questions about literal coverage. For
// recommendations and saves, independently check the shortlisted evidence.
export async function assistantKeywords(db: DatabaseSync, args: Record<string, unknown>, signal?: AbortSignal,
  sample: Sample = recentPaperSample(db), reviewer?: KeywordReviewer) {
  signal?.throwIfAborted();
  const policy = loadPaperInterests(db);
  const directions = paperDirections(db, policy);
  const index = setupPaperIndex(db);
  const collected = index.collected();
  const { references, missing } = resolvePapers(db, args.references ?? [], [...sample.papers, ...collected]);
  const coverage = references.map(paper => referenceCoverage(paper, policy, directions));
  const topic = typeof args.topic === 'string' && args.topic.trim();
  const matches = directions.filter(d => topic && (d.id === topic || folded(d.label) === folded(topic)));
  const owner = matches.length === 1 ? matches[0] : undefined;
  const groups = args.groups ?? [];
  assert(Array.isArray(groups) && groups.length <= 8, '每次最多比较 8 组关键词。');
  if (!groups.length) {
    assert(!args.apply, '请先指定要保存的关键词组。');
    return { report: { missing, coverage, references: references.map(p => ({ id: p.id, abstract: p.abstract })),
      directions: directions.slice(0, 50).map(d => ({ id: d.id, name: d.label })),
      rules: owner?.rules.slice(0, 12).map(r => ({ enabled: r.enabled, terms: r.terms, context: r.requiresAny, artifact: r.artifact })) } };
  }
  const kernelReference = !!references.length && references.every(paper => hasAcceleratorKernelEvidence(paperTextEvidence(paper)));
  if (args.apply) assert(args.apply === true && owner, '请指定已有论文方向的准确名称或 ID。');
  const selected = groups.map(item => group(item, kernelReference));
  assert(new Set(selected.map(row => paperTopicRuleKey(row.rule))).size === selected.length, '请移除重复组合。');
  const referenceIds = [...references.map(({ id, title }) => ({ id, title })), ...missing.map(id => ({ id, title: '' }))];
  const checked = selected.map(({ rule }) => {
    signal?.throwIfAborted();
    const support = keywordSamples({
      rule: { ...rule, id: 'trial', references: referenceIds }, label: rule.terms[0],
      terms: rule.terms, context: rule.requiresAny, excludes: policy.excludeTerms,
    }, [...sample.papers, ...collected, ...index.search(rule.terms, rule.requiresAny)]);
    return { rule, support, approved: support.length >= minimumIndependentPapers, requireReference: references.length > 0 };
  });
  const missingIds = new Set(missing.map(setupPaperId));
  const usable = (p: Paper) => !missingIds.has(setupPaperId(p.id));
  const pool = sample.papers.filter(usable);
  const archive = archivedPaperSample(db).filter(usable);
  const initial = compareKeywordGroups(policy, pool, checked, references, archive);
  const assess = !!(args.review || args.apply);
  const ready = initial.choices.filter(choice => choice.approved && !choice.existing
    && (!references.length || choice.referenceHits.length));
  const decisions = new Map<number, Awaited<ReturnType<KeywordReviewer>>[number]>();
  if (assess && !missing.length && ready.length && (!args.apply || ready.length === selected.length)) {
    assert(reviewer, '请先配置模型进行论文贡献核验。');
    const checks = ready.map(choice => {
      const { rule, support } = checked[choice.index];
      const added = new Set(choice.examples.map(p => p.id));
      return { rule, support: [...support].sort((a, b) => Number(added.has(b.id)) - Number(added.has(a.id))) };
    });
    const evaluations = await reviewer(checks, references, owner?.label ?? (topic || undefined), signal);
    signal?.throwIfAborted();
    assert.equal(paperInterestHash(policy), paperInterestHash(loadPaperInterests(db)), '论文规则已变化，请重新回放。');
    ready.forEach((choice, i) => decisions.set(choice.index, evaluations[i]));
  }
  const comparison = decisions.size ? compareKeywordGroups(policy, pool,
    checked.map((item, index) => ({ ...item, ...decisions.get(index) })), references, archive) : initial;
  const results = comparison.choices.map(result => {
    const { rule, support } = checked[result.index];
    const review = decisions.get(result.index);
    const added = new Set(result.examples.map(p => p.id));
    const examples = review ? review.support.slice(0, 3) : [...result.examples, ...support.filter(p => !result.examples.some(item =>
      setupPaperId(item.id) === setupPaperId(p.id) || titleKey(item.title) === titleKey(p.title)))].slice(0, 3);
    return { keyword: rule.terms[0], context: rule.requiresAny[0], artifact: rule.artifact, existing: result.existing,
      referenceHits: result.referenceHits, independentSupport: support.length, addedVersions: result.added,
      coveredVersions: result.overlap, addedTitleOrContribution: result.strong, distinctNewPapers: result.distinct,
      archivedPapers: result.archived, reason: missing.length ? '参考论文未找到'
        : review?.issue ?? result.reason,
      candidateForReview: result.checked && !missing.length,
      recommended: result.checked && !missing.length && !!review?.approved,
      reviewed: review?.reviewed, verifiedSupport: review?.independent, reviewIncomplete: review?.incomplete,
      counterexample: review?.counterexample && { ...review.counterexample, url: setupPaperUrl(review.counterexample) },
      examples: examples.map(paper => {
        const source = support.find(p => p.id === paper.id) ?? sample.papers.find(p => p.id === paper.id);
        const match = source && rankPaperTerms(paperTextEvidence(source), rule.terms, rule.requiresAny, { requireTechnicalEvidence: true });
        return { title: paper.title.slice(0, 180), url: setupPaperUrl(paper), added: added.has(paper.id),
          evidence: match?.evidence, excerpt: match?.evidence === 'contribution' ? match.section?.slice(0, 320) : undefined };
      }) };
  });
  const union = new Set(comparison.choices.flatMap((choice, i) => results[i].recommended ? choice.versionKeys : []));
  const report = { consideredVersions: comparison.considered, missing, coverage, unavailableBatches: sample.unavailable,
    topic: owner?.label, results, minimumSupport: minimumIndependentPapers, recommendedAddedVersions: union.size,
    archivedSample: comparison.archiveCount, reviewRequested: assess,
    note: '近期增量按版本与现有规则比较。独立支持另含本地索引，排除参考论文及重复版本。归档仅用于排序。'
      + (assess ? '实际贡献核验只覆盖抽取的样本，见 reviewed 和 verifiedSupport。' : '仅为规则回放。candidateForReview 可送审，尚未核验实际贡献。') };
  if (!args.apply) return { report };
  assert(args.apply === true && owner, '请指定已有论文方向的准确名称或 ID。');
  const reason = missing.length ? '参考论文尚未收录或缺少指定版本，未生成保存预览。'
    : results.some(item => item.existing) ? '包含已覆盖或停用的组合，请只提交新增组。'
    : results.some(item => item.independentSupport < minimumIndependentPapers) ? '部分组合缺少独立论文支持，未生成保存预览。'
    : references.length && results.some(item => !item.referenceHits.length) ? '部分组合没有命中参考论文，未生成保存预览。'
    : results.some(item => item.reviewIncomplete) ? '贡献核验未完成，请重试。未生成保存预览。'
    : results.some(item => (item.verifiedSupport ?? 0) < minimumIndependentPapers) ? '部分组合通过贡献核验的论文不足，未生成保存预览。' : '';
  if (reason) return { report: { ...report, reason } };
  const changes: Parameters<typeof addVerifiedGroups>[1] = [];
  for (const { form } of selected) {
    form.set('directionId', owner.id);
    const verification = await verifyPaperTopic(db, form, { sample, references: referenceIds, signal,
      history: async () => ({ papers: new Map(), incomplete: true }) });
    assert(verification.proof, '论文规则或本地样本已变化，请重新回放。');
    changes.push({ form, proof: verification.proof, references: referenceIds });
  }
  const proposal = {
    title: '为「' + owner.label + '」新增 ' + changes.length + ' 组关键词',
    details: results.flatMap(item => [
      { text: '关键词 ' + item.keyword + ' · 语境词 ' + (item.context || '无') + (item.artifact ? ' · 仅匹配加速器算子论文' : '')
        + ' · 贡献核验通过 ' + item.verifiedSupport + ' 篇 · 新增候选 ' + item.addedVersions + ' 个版本' },
      ...item.examples.slice(0, 1).map(p => ({ text: p.title, href: p.url })),
    ]),
    confirm: () => {
      const [id] = addVerifiedGroups(db, changes);
      return '/configure?tab=papers&saved=1&direction=' + encodeURIComponent(id) + '#paper-' + encodeURIComponent(id);
    },
  };
  return { report, proposal };
}
