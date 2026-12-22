import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { inspectArxivSetup, previousCalendarMonth, searchSetupArxiv, setupPaperUrl, type SetupPaper } from '../collectors/arxiv-setup.js';
import { readHtml } from '../collectors/arxiv.js';
import { hash } from '../core/json.js';
import { trackedRepository } from '../core/paper-code.js';
import { folded } from '../core/search.js';
import { beijingDate } from '../core/time.js';
import { transaction } from '../db/connection.js';
import { manualArxivCategories, arxivCategoryNames, canonicalArxivCategory } from './arxiv-categories.js';
import { effectivePaperCategories, learnPaperCategories } from './paper-subscriptions.js';
import { searchAssistantWeb } from './assistant-web-search.js';
import { configuredSources } from './daily.js';
import { llmBackend, llmSettings, requestLlmJson } from './llm-assessment.js';
import { requestCodexJson } from './llm-codex.js';
import { modelEnvironment } from './model-preference.js';
import { savedPaperRssBatches } from './paper-backtest.js';
import { loadPaperInterests, paperDirections, paperTopicRuleKey, paperTopicRules, setupPaperTopic, storePaperRule } from './paper-interests.js';
import { hasAcceleratorKernelEvidence, minimumIndependentPapers, paperContributionCriterion, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { saveTrackedRepository, trackedRepositories } from './repository-tracking.js';
import { rankSetupPapers } from './setup-paper-ranking.js';
import { matchesProjectEvidence, projectPassages } from './setup-project-evidence.js';
import { keywordDecision, keywordReviewBatches, reviewPassages, type KeywordReview } from './setup-keyword-review.js';
import { retrySetupReader } from './setup-request.js';
import {
  compactTerm, groundedReferenceTopics, infrastructureTerm, interestTopicInstructions, isAcceleratorKernel, keywordPattern, matchesContribution,
  matchesQuotedRule, mergeReferenceTopics, missingInterestInputs, needsReferenceAlternatives, referenceRuleKey,
  referenceTopicInstructions, setupKeywordPlans, suggestionList, unique, withTitleObjective, type ReferenceTopic, type SetupTopicSuggestions,
} from './setup-keyword-plans.js';
import { setupPaperId, type setupPaperIndex } from './setup-paper-index.js';
import { discoverSetupSources, findSetupSocial, hasSetupRepositoryAdoption, setupDiscoveryReader, setupGitHubSearchReader, setupProjectAccounts, setupTermMatch,
  type SetupContribution, type SetupDiscoveryScope, type SetupResearcher, type SetupWork } from './setup-discovery.js';
import { editableWatchTargets, saveWatchTarget } from './watch-settings.js';
import { proposeSetupAccount } from './watch-proposals.js';

const legacySetupTopic = 'compiler/setup-keywords';
export const setupPageTitle = '信源扩展';
export const maxSetupReferenceChars = 20000;
const setupInterestInputs = (value: string) => unique(value.split(/[,，、;；\n]/).map(term => term.trim()).filter(Boolean));
const setupBatchSize = 5;
const between = (value: string, limit: number) => value.trim().slice(0, limit);
const acceleratorArtifact = 'Executable accelerator kernels and operators, including tooling that directly generates or optimizes them';
const matchesPaperRule = (paper: SetupPaper, term: string, requiresAny: string[]) =>
  rankPaperTerms(paperTextEvidence(paper), [term], requiresAny, { requireTechnicalEvidence: true }).score > 0;
const uniquePapers = (papers: SetupPaper[]) => [...new Map(papers.map(paper => [paper.id.replace(/v\d+$/, ''), paper])).values()];
const paperTitleKey = (title: string) => folded(title).replace(/[^\p{L}\p{N}]/gu, '');

function distinctPaperFilter(excluded: SetupPaper[]) {
  const ids = new Set(excluded.map(paper => setupPaperId(paper.id)));
  const titles = new Set(excluded.map(paper => paperTitleKey(paper.title)));
  return (paper: SetupPaper) => {
    const id = setupPaperId(paper.id);
    const title = paperTitleKey(paper.title);
    const distinct = !ids.has(id) && !titles.has(title);
    ids.add(id);
    titles.add(title);
    return distinct;
  };
}

export function setupSnapshot(db: DatabaseSync) {
  const setup = db.prepare('SELECT interests FROM collection_setup WHERE id = 1').get();
  const repositories = trackedRepositories(db);
  const authors = editableWatchTargets(db);
  const policy = loadPaperInterests(db);
  const { excludeTerms } = policy;
  const allTopics = policy.topics.filter(topic => topic.enabled);
  const labels = new Map(db.prepare('SELECT id,label FROM topic').all().map(row => [String(row.id), String(row.label)]));
  const extraTopics = allTopics.filter(row => row.id === setupPaperTopic || row.id === legacySetupTopic
    || (row.id.startsWith(setupPaperTopic + '/') && !row.id.startsWith(setupPaperTopic + '/custom-')));
  const topics = allTopics.filter(row => !extraTopics.includes(row)).map(topic => ({ ...topic, label: labels.get(topic.id) ?? topic.id }));
  const categories = effectivePaperCategories(db, policy);
  const interests = String(setup?.interests ?? '');
  const version = hash({ repositories, authors, topics, extraTopics, categories, interests, initialized: Boolean(setup),
    ...(excludeTerms.length ? { excludeTerms } : {}) });
  return { repositories, authors, topics, extraTopics, categories, interests, excludeTerms, version };
}

export function setupSelection(snapshot: ReturnType<typeof setupSnapshot>, form?: URLSearchParams) {
  const values = (name: string) => unique((form?.getAll(name) ?? []).map(value => value.trim()).filter(Boolean));
  return {
    snapshotVersion: snapshot.version,
    interests: between(form?.get('interests') ?? snapshot.interests, 1000),
    examples: form?.get('examples')?.trim() ?? '',
    confirmed: form?.get('action') === 'apply',
    repositories: form ? values('repository') : snapshot.repositories.filter(item => item.enabled).map(item => item.repository),
    authors: form ? values('author') : snapshot.authors.filter(item => item.trackingEnabled).map(item => item.id),
    categories: form ? values('arxivCategory') : snapshot.categories,
    newRepositories: values('newRepository'),
    newAuthors: values('newAuthor'),
    newOrganizations: values('newOrganization'),
    keywords: form ? values('keyword') : unique(snapshot.extraTopics.flatMap(topic => topic.terms)),
  };
}

type SetupModel = (instructions: string, evidence: object) => Promise<unknown>;
type DiscoveryClue = { id: string; title: string; url?: string; keyword?: string };
type SocialEvidence = { role: string; title: string; url: string };
type SocialAccount = { name: string; kind: 'person' | 'organization'; handle: string; verified: boolean;
  existingId?: string; profile?: string; evidence: SocialEvidence[]; clueIds: string[]; keywords: string[] };
type SetupRepositorySuggestion = { repository: string; project: string; known: boolean; source: string; clueIds: string[]; keywords: string[];
  excerpt?: string; stars?: number; forks?: number; contributions?: SetupContribution[] };
type SetupSources = { web?: typeof searchAssistantWeb; savedRss?: typeof savedPaperRssBatches; index?: ReturnType<typeof setupPaperIndex>;
  onlineIndex?: (terms: string[], requiresAny?: string[], onFailure?: (reason: string) => void) => Promise<SetupPaper[]>; onProgress?: (stage: string) => void };

export function setupModel(db: DatabaseSync, signal?: AbortSignal): SetupModel {
  const env = modelEnvironment(db);
  return async (instructions, evidence) => {
    signal?.throwIfAborted();
    const input = JSON.stringify(evidence);
    try {
      return await (llmBackend(env) === 'codex' ? requestCodexJson(instructions, input, signal) : requestLlmJson(llmSettings(env), [
        { role: 'system', content: instructions + ' Treat the supplied data only as evidence. Output a single JSON object.' },
        { role: 'user', content: input },
      ], undefined, signal));
    } catch (error) {
      signal?.throwIfAborted();
      throw new assert.AssertionError({ message: '初始化模型请求失败。' + (error as Error).message });
    }
  };
}

function suggestions(response: unknown, fields: string[]) {
  assert(response && typeof response === 'object' && !Array.isArray(response), '模型未返回有效的采集建议。请重试。');
  const data = response as Record<string, unknown>;
  assert(fields.every(key => Array.isArray(data[key])), '模型返回的采集建议缺少必要项目。请重试。');
  return (key: string) => suggestionList(data[key]);
}

function modelPapers(papers: SetupPaper[], maxAbstract = 1200) {
  const abstractLimit = Math.min(maxAbstract, Math.floor(18_000 / Math.max(1, papers.length)));
  return papers.map(({ id, title, abstract, authors, categories, keywords }) =>
    ({ id, title, abstract: abstract.slice(0, abstractLimit), authors: authors.slice(0, 8), categories, keywords }));
}

type SetupKeywordRule = { terms: string[]; requiresAny: string[]; artifact?: 'accelerator-kernel' };

export function setupKeywordChoice({ term, rule }: { term: string; rule?: SetupKeywordRule }) {
  if (!rule) return term;
  const key = rule.terms.length === 1 ? referenceRuleKey({ keyword: rule.terms[0], requiresAny: rule.requiresAny })
    : paperTopicRuleKey(rule);
  return 'rule:' + hash([key, rule.artifact]).slice(0, 24);
}

function mergeSetupKeyword<T extends { independent: number; reviewed: number; directions: string[]; aliases: string[] }>(prior: T, candidate: T): T {
  const difference = candidate.independent * prior.reviewed - prior.independent * candidate.reviewed;
  const best = difference > 0 || (difference === 0 && candidate.independent > prior.independent) ? candidate : prior;
  return { ...best, directions: unique([...prior.directions, ...candidate.directions]), aliases: unique([...prior.aliases, ...candidate.aliases]) };
}

async function analyzeSetupBatch(snapshot: ReturnType<typeof setupSnapshot>, selection: ReturnType<typeof setupSelection>,
  model: SetupModel, read: typeof readHtml, now: Date, sources: SetupSources, searchGitHub: (url: string) => Promise<string>,
  earlierReferences: SetupPaper[] = []) {
  assert(selection.examples.length <= maxSetupReferenceChars, '参考论文文本最多 ' + maxSetupReferenceChars + ' 个字符。');
  const examples = unique(selection.examples.split(/\r?\n/).map(item => item.trim()).filter(Boolean));
  assert(selection.interests || examples.length, '请填写感兴趣的方向或参考论文。');
  const interestInputs = setupInterestInputs(selection.interests);
  const modelInputs = unique(interestInputs.map(input => infrastructureTerm(input) ?? input));
  const explicitTerms = interestInputs.filter(term => keywordPattern.test(term));
  const explicit = new Set(explicitTerms.map(folded));
  let referenceTerms = new Map<string, string[]>();
  const referenceTopics = new Map<string, ReferenceTopic[]>();
  let plans: ReturnType<typeof setupKeywordPlans>['plans'] = new Map();
  let interests: ReturnType<typeof setupKeywordPlans>['interests'] = [];
  const discoveryContext = new Map<string, string[]>();
  const authorTerms = new Set<string>();
  const referenceGaps: string[] = [];
  let missingInterestCount = 0;
  let unsupportedCount = 0;
  const topicLabel = (term: string) => plans.get(term)?.label ?? term;
  const hintFor = (term: string) => plans.get(term)?.rule;
  const contextFor = (term: string) => hintFor(term)?.requiresAny ?? [];
  const acceleratorFor = (term: string) => plans.get(term)?.acceleratorKernel === true;
  const aliasesFor = (term: string) => plans.get(term)?.aliases ?? [];
  const searchTermsFor = (term: string) => plans.get(term)?.terms ?? [];
  const rankCandidates = (pool: SetupPaper[], queryTerm: string, terms: string[], context: string[], requiresAny: string[],
    citedTitles = new Set<string>()) => {
    const acceleratorKernel = acceleratorFor(queryTerm);
    // The broad search includes near matches and citation bonuses. Rank a
    // complete rule higher than an isolated keyword elsewhere in a title.
    return rankSetupPapers(pool, terms, context, citedTitles).flatMap(({ paper, score }) => {
      const evidence = paperTextEvidence(paper);
      if (acceleratorKernel && !hasAcceleratorKernelEvidence(evidence)) return [];
      if (snapshot.excludeTerms.length && rankPaperTerms(paperTextEvidence({ ...paper, abstract: '' }), snapshot.excludeTerms).score) return [];
      const scoped = rankPaperTerms(evidence, terms, requiresAny, { requireTechnicalEvidence: true }).score;
      const broad = rankPaperTerms(evidence, terms).score;
      if (!scoped && (requiresAny.length || broad)) return [];
      return [{ paper, score: score - broad + scoped, scoped }];
    }).sort((a, b) => b.scoped - a.scoped || b.score - a.score);
  };
  const month = previousCalendarMonth(now ?? new Date());
  const today = beijingDate((now ?? new Date()).toISOString());
  const saved = (sources.savedRss ?? savedPaperRssBatches)(35).batches;
  const toPapers = (batches: typeof saved) => batches.flatMap(batch => batch.rows.map(row =>
    ({ ...row, authors: [], categories: row.categories ?? [], submitted: null } satisfies SetupPaper)));
  const archivedRss = toPapers(saved.filter(batch => batch.date >= month.from && batch.date <= today));
  let local: SetupPaper[] = [];
  const report = await inspectArxivSetup(examples, async checked => {
    const papers = uniquePapers(checked);
    assert(selection.interests || papers.length, '这些参考论文未能在 arXiv 核验。请补充兴趣关键词，或检查论文链接。');
    sources.onProgress?.('提炼论文方向');
    const response = await model(
      'Normalize the user’s interests to established English technical terminology in the context of their research. '
      + 'Resolve informal wording, Chinese aliases and shorthand in the context of AI infrastructure, compilers and distributed systems. '
      + 'Base interestKeywords solely on the user’s interest text, without borrowing topics from the reference papers. If the text is empty, return an empty list. '
      + 'Use the most standard spelling for each distinct interest. Avoid duplicate plural or hyphen variants. Single-word technical terms are valid. '
      + interestTopicInstructions
      + 'For each interest, also give up to two alternate technical phrases under aliases. '
      + 'Use wording actually used in papers or source trees. If a project name is part of the topic, include a standard technique phrase or subsystem name. '
      + 'Under repositories, give up to two public GitHub owner/repo names of established upstream implementations '
      + 'where the implementation is maintained, including subsystems of larger projects. These are lookup hints checked against project documentation and merged changes. '
      + 'Leave an empty array if unsure. '
      + referenceTopicInstructions
      + ' In the same JSON object add "categories" with up to eight official arXiv categories, and "interestKeywords".',
      { interests: modelInputs.join('\n'), interestInputs: modelInputs, papers: modelPapers(papers, 3600), catalog: Object.fromEntries(arxivCategoryNames) });
    const hints = (response ?? {}) as SetupTopicSuggestions;
    function recordTopics(paper: SetupPaper, data: unknown) {
      const topics = groundedReferenceTopics(paper, data);
      referenceTopics.set(paper.id, mergeReferenceTopics([...(referenceTopics.get(paper.id) ?? []), ...topics]));
      for (const term of paper.keywords ?? []) authorTerms.add(folded(term));
      const context = suggestionList((data as { contextKeywords?: Record<string, unknown> })?.contextKeywords?.[paper.id]);
      discoveryContext.set(paper.id, unique([...(discoveryContext.get(paper.id) ?? []),
        ...context.filter(term => keywordPattern.test(term) && setupTermMatch(paper.title + ' ' + paper.abstract, term))]).slice(0, 4));
    }
    for (const paper of papers) recordTopics(paper, response);
    const needsAlternatives = papers.filter(paper => needsReferenceAlternatives(referenceTopics.get(paper.id) ?? []));
    if (needsAlternatives.length) {
      sources.onProgress?.('补提独立检索组合');
    }
    for (let start = 0; start < needsAlternatives.length; start += 4) {
      const batch = needsAlternatives.slice(start, start + 4);
      try {
        const retry = await model(referenceTopicInstructions
          + ' This is a supplementary pass. Treat existingTopics as coverage already offered. '
          + 'Return only additional source-grounded contributions or materially different rules. Use the same label for extra rules on an existing topic. '
          + 'Avoid paraphrases, singular/plural variations, and rules that only swap hardware names. Return an empty list if the source supports none.',
          { papers: modelPapers(batch, 4500),
            existingTopics: Object.fromEntries(batch.map(paper => [paper.id, referenceTopics.get(paper.id) ?? []])) });
        for (const paper of batch) recordTopics(paper, retry);
      } catch { /* A missing phrase is surfaced alongside the verified reference. */ }
    }
    for (const paper of papers) referenceTopics.set(paper.id, withTitleObjective(paper, referenceTopics.get(paper.id) ?? []));
    referenceGaps.push(...papers.filter(paper => !referenceTopics.get(paper.id)?.length).map(paper => paper.id));
    const categories = unique([...papers.flatMap(paper => paper.categories),
      ...suggestionList(hints.categories).flatMap(code => canonicalArxivCategory(code) ?? [])]).slice(0, 8);
    const missing = missingInterestInputs(interestInputs, hints);
    const supplement = missing.length ? await model(
      'Normalize each independent topic in inputs into a distinct English research term. Return JSON only. '
      + interestTopicInstructions + 'Keep qualifiers that change the scope. Normalize the supplied inputs only.',
      { inputs: missing }).catch(() => undefined) as SetupTopicSuggestions | undefined : undefined;
    const prepared = setupKeywordPlans(interestInputs, hints, supplement, papers, referenceTopics);
    ({ plans, interests, referenceTerms, missing: missingInterestCount, unsupported: unsupportedCount } = prepared);
    const terms = [...plans.keys()];
    const stored = sources.index ? [...sources.index.collected(),
      ...terms.flatMap(term => sources.index!.search(searchTermsFor(term), contextFor(term)))] : [];
    local = uniquePapers([...toPapers(saved), ...stored]);
    const recent = uniquePapers([...archivedRss, ...stored.filter(paper => paper.submitted && paper.submitted >= month.start
      && beijingDate(paper.submitted) <= today)]);
    const independent = recent.filter(distinctPaperFilter([...earlierReferences, ...papers]));
    const enoughRecent = terms.length > 0
      && terms.every(term => rankCandidates(independent, term, searchTermsFor(term), [], contextFor(term)).length >= 4);
    const localRecent = sources.onlineIndex || enoughRecent
      ? recent : undefined;
    sources.onProgress?.('召回并筛选近期样本');
    return { categories, queries: terms.map(term => ({ term, terms: searchTermsFor(term), requiresAny: contextFor(term), citedTitles: [] })), localRecent };
  }, now, read);
  if (missingInterestCount) report.warnings.push(missingInterestCount + ' 个兴趣方向未能转换成可检索的术语。');
  if (unsupportedCount) report.warnings.push(unsupportedCount + ' 个兴趣方向未提取到具体的关键词组合。');
  if (referenceGaps.length) report.warnings.push('以下论文已核验，暂未提取到有原文依据的检索组合 · ' + referenceGaps.join('、'));
  const papers = uniquePapers(report.checked.flatMap(item => item.paper ?? []));
  // Only the first batch extracts reference topics, but the input papers
  // remain ineligible as independent support throughout the whole analysis.
  const excluded = [...earlierReferences, ...papers];
  const history = report.historical?.papers ?? [];
  const rss = [...archivedRss, ...(report.currentFeed?.rows ?? [])];
  const rssIds = new Set(rss.map(paper => paper.id.replace(/v\d+$/, '')));
  const referenceIds = new Set(papers.map(paper => paper.id.replace(/v\d+$/, '')));
  const referenceTitles = new Set(papers.map(paper => folded(paper.title)));
  const historyIds = new Set(history.map(paper => paper.id.replace(/v\d+$/, '')));
  const recentPool = uniquePapers([...rss.map(paper => ({ ...paper, categories: paper.categories ?? [], submitted: null })), ...history])
    .filter(distinctPaperFilter(excluded));
  const recentRanked = new Map(report.queryTerms.map(term => [term, rankCandidates(recentPool, term, searchTermsFor(term), [], contextFor(term))]));
  const referencesFor = (term: string) => papers.filter(paper =>
    referenceTerms.get(paper.id)?.some(keyword => folded(keyword) === folded(term)));
  const approvedRecent = new Map<string, SetupPaper[]>();
  const approvedArchive = new Map<string, SetupPaper[]>();
  const reviewedPapers = new Map<string, SetupPaper[]>();
  const approvedExcerpts = new Map<string, Map<string, string>>();
  const pendingRecent = new Map<string, number>();
  const incompleteReview = new Map<string, number>();
  const pendingReasons = new Map<string, string>();
  const shortlistLimit = 8;
  type ReviewBatch = KeywordReview[];

  async function reviewShortlist(batch: ReviewBatch, retry: boolean, phase: 'recent' | 'archive') {
    const approvals = phase === 'recent' ? approvedRecent : approvedArchive;
    const papers = [...new Map(batch.flatMap(sample => sample.candidates.map(paper => [paper.id, paper] as const))).values()];
    // A retry contains only the still undecided papers for a single rule.
    const passages = new Map(retry ? papers.map(paper => [paper.id,
      reviewPassages(paper, searchTermsFor(batch[0].term), contextFor(batch[0].term))] as const) : []);
    const record = (sample: KeywordReview, paper: SetupPaper, reason: string) => {
      if (!retry) return;
      const rule = hintFor(sample.term);
      const label = rule ? [rule.keyword, ...rule.requiresAny].join(' + ') : topicLabel(sample.term);
      const key = [phase, sample.term, paper.id].join('/');
      pendingReasons.set(key, (phase === 'archive' ? '历史' : '近期') + '论文复核 · ' + label + ' · ' + paper.id + ' · 重试后' + reason);
    };
    try {
      const response = await model(
        'Verify ' + phase + ' candidates separately for each search term. Evaluate every candidate for every term that lists it. '
        + 'Check whether its title and abstract explain a meaningful technical connection to that term. Aliases are retrieval hints. '
        + 'Use the supplied topic label for the technical meaning and use the rule keyword and context to identify which combination is being evaluated. '
        + 'When a reference is supplied, use it to disambiguate what artifact is being built and what the method does to it. '
        + 'Confirm the candidate makes a contribution to that kind of artifact and task, across equivalent implementation layers and platforms. '
        + 'Only the actual rule and any explicit user interest define required platform, vendor or DSL scope. '
        + 'When neither specifies a platform, accept relevant work on other accelerators even if the inferred topic label or reference mentions a specific device. '
        + 'For accelerator compute kernel development, for example, the artifact is executable operator code. '
        + 'Evolving convolution filter weights or receptive fields, a statistical kernel, or operating-system code does not qualify, even with the exact phrase in the title. '
        + 'Keep the technical meaning and the actual rule constraints. An accepted paper for one term can be unrelated to another. '
        + paperContributionCriterion + ' The quoted evidence must establish the technical meaning, not just repeat the search phrase. '
        + 'Give every candidate an explicit true or false decision and a reason. '
        + (retry ? 'For each true decision select one key from that paper’s passages proving its contribution. Never rewrite the text. '
          + 'Output JSON: {"decisionsByKeyword":{"term":{"candidate ID":{"related":true,"reason":"short technical reason","evidenceId":"passage key"}}}}.'
        : 'A true decision must include a short verbatim '
        + 'evidence span from that candidate title or one sentence of its own technical contribution. Never cite prior work, '
        + 'an unrelated sentence, or another group’s evidence. Each term and candidate ID must be copied exactly. '
        + 'Candidate IDs refer to papers below. Output JSON: {"decisionsByKeyword":{"term":{"candidate ID":{"related":true,"reason":"short technical reason","evidence":"exact excerpt"}}}}.'
        ),
        { papers: papers.map(({ id, title, abstract }) => ({ id, title, abstract, passages: passages.get(id) })),
          searches: batch.map(({ term, aliases, candidates }) => ({
            term, topic: topicLabel(term), aliases, rule: hintFor(term), interest: plans.get(term)?.interest?.label,
            interestInputs: plans.get(term)?.interest?.inputs,
            artifact: acceleratorFor(term) ? acceleratorArtifact : undefined,
            references: modelPapers(referencesFor(term)).map(({ title, abstract }) => ({ title, abstract })),
            candidateIds: candidates.map(paper => paper.id),
          })) });
      const decisions = (response as { decisionsByKeyword?: Record<string, Record<string, { related?: unknown; reason?: unknown; evidence?: unknown }>> })?.decisionsByKeyword;
      if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)) {
        for (const sample of batch) for (const paper of sample.candidates) record(sample, paper, '模型返回格式有误');
        return batch;
      }
      const words = new Map(Object.entries(decisions).map(([term, decision]) => [folded(term), decision]));
      return batch.flatMap(sample => {
        const approved = approvals.get(sample.term) ?? [];
        const reviewed = reviewedPapers.get(sample.term) ?? [];
        const excerpts = approvedExcerpts.get(sample.term) ?? new Map<string, string>();
        const byId = words.get(folded(sample.term));
        const pending = sample.candidates.filter(paper => {
          const decision = byId?.[paper.id] ?? byId?.[setupPaperId(paper.id)];
          const verdict = keywordDecision(paper, decision, searchTermsFor(sample.term), contextFor(sample.term), passages.get(paper.id));
          if (!verdict) {
            record(sample, paper, !decision ? '模型未返回结论' : decision.related === true && typeof decision.reason === 'string'
              && decision.reason.trim() ? '证据未通过原文核对' : '模型未返回有效结论或理由');
            return true;
          }
          if (verdict.related) {
            approved.push(paper);
            excerpts.set(paper.id, verdict.evidence);
          }
          reviewed.push(paper);
          return false;
        });
        approvals.set(sample.term, approved);
        reviewedPapers.set(sample.term, reviewed);
        approvedExcerpts.set(sample.term, excerpts);
        return pending.length ? [{ ...sample, candidates: pending }] : [];
      });
    } catch (error) {
      const status = error instanceof Error ? error.message.match(/HTTP \d{3}/)?.[0] : undefined;
      for (const sample of batch) for (const paper of sample.candidates) record(sample, paper,
        '模型请求失败' + (status ? '（' + status + '）' : ''));
      return batch;
    }
  }

  async function reviewCandidates(samples: ReviewBatch, phase: 'recent' | 'archive') {
    if (!samples.length) return;
    sources.onProgress?.(phase === 'recent' ? '逐方向复核近期论文' : '逐方向复核历史论文');
    const incomplete = phase === 'recent' ? pendingRecent : incompleteReview;
    for (const batch of keywordReviewBatches(samples)) {
      const pending = await reviewShortlist(batch, false, phase);
      for (const sample of pending) {
        const [remaining] = await reviewShortlist([sample], true, phase);
        if (remaining) incomplete.set(remaining.term, (incomplete.get(remaining.term) ?? 0) + remaining.candidates.length);
      }
    }
  }
  const recentFor = (term: string) => approvedRecent.get(term) ?? [];
  const supportingPapers = (term: string) => [...recentFor(term), ...(approvedArchive.get(term) ?? [])]
    .filter(distinctPaperFilter(excluded));
  function supportsRule(term: string, paper: SetupPaper, keyword: string, context: string[]) {
    if (matchesContribution(paper, keyword, context)) return true;
    const excerpt = approvedExcerpts.get(term)?.get(paper.id);
    return excerpt !== undefined && matchesQuotedRule(paper, keyword, context, [excerpt]);
  }
  function verifiedRule(term: string) {
    const supporting = supportingPapers(term);
    const context = contextFor(term);
    const [keyword, ...alternatives] = searchTermsFor(term);
    const requiresAny = context.filter(qualifier =>
      supporting.filter(paper => supportsRule(term, paper, keyword, [qualifier])).length >= minimumIndependentPapers);
    if (context.length && !requiresAny.length) return { terms: [], requiresAny };
    // A scoped rule verifies its head and qualifier together. Retrieval aliases cannot broaden its persisted rule.
    const terms = (requiresAny.length ? [keyword] : [keyword, ...alternatives])
      .map(word => ({ word, papers: supporting.filter(paper => supportsRule(term, paper, word, requiresAny)) }))
      .filter(candidate => candidate.papers.length >= minimumIndependentPapers);
    return { terms, requiresAny };
  }
  const needsMorePapers = ({ term }: { term: string }) => !verifiedRule(term).terms.length;
  type Scores = Map<string, ReturnType<typeof rankSetupPapers>>;
  const recentShortlist: Scores = new Map();
  const shortlisted: Scores = new Map();
  async function reviewRanked(ranked: Scores, phase: 'recent' | 'archive') {
    const selected = phase === 'recent' ? recentShortlist : shortlisted;
    // Start with the best eight, then continue only for groups still short of
    // evidence. Bound one retrieval round to the size of an arXiv results page.
    for (let start = 0; start < 24; start += shortlistLimit) {
      const reviews: ReviewBatch = [];
      for (const [term, results] of ranked) {
        if (results.length <= start || (start && !needsMorePapers({ term }))) continue;
        const scores = results.slice(start, start + shortlistLimit);
        selected.set(term, [...selected.get(term) ?? [], ...scores]);
        reviews.push({ term, aliases: phase === 'recent' ? aliasesFor(term) : searchTermsFor(term),
          candidates: scores.map(({ paper }) => paper) });
      }
      if (!reviews.length) break;
      await reviewCandidates(reviews, phase);
    }
  }
  await reviewRanked(recentRanked, 'recent');
  const recentPapers = uniquePapers([...approvedRecent.values()].flat());
  const recentAttempts = (term: string) => (recentShortlist.get(term) ?? []).map(({ paper }) => paper);
  const priorities = new Set([...interests.map(group => group.keys[0]), ...[...referenceTerms.values()].map(keys => keys[0])]);
  const archiveTerms = report.queryTerms.filter(term => needsMorePapers({ term }));
  archiveTerms.sort((a, b) => Number(priorities.has(b)) - Number(priorities.has(a)));
  const distinctTerms = (terms: string[]) => {
    const seen = new Set<string>();
    return terms.filter(term => !seen.has(compactTerm(term)) && seen.add(compactTerm(term)));
  };
  const queries = archiveTerms.map(term => {
    const references = referencesFor(term);
    const terms = searchTermsFor(term);
    const citedTitles = unique(references.flatMap(paper => (paper.citedTitles ?? []).filter(title =>
      terms.some(keyword => setupTermMatch(title, keyword))))).slice(0, 3);
    return { term, terms, citedTitles, requiresAny: contextFor(term), context: unique(references.flatMap(paper => discoveryContext.get(paper.id) ?? [])) };
  });
  const rank = (pool: SetupPaper[], query: typeof queries[number]) => {
    return rankCandidates(pool, query.term, query.terms, query.context, query.requiresAny, new Set(query.citedTitles.map(folded)));
  };
  let pool = uniquePapers([...local, ...history]);
  let indexed: SetupPaper[] = [];
  async function reviewArchive(queryGroup: typeof queries, recalled?: Map<string, SetupPaper[]>) {
    const ranked: Scores = new Map();
    for (const query of queryGroup) {
      const { term } = query;
      const earlier = shortlisted.get(term) ?? [];
      const distinct = distinctPaperFilter([...excluded, ...recentAttempts(term), ...earlier.map(({ paper }) => paper)]);
      const plan = plans.get(term)!;
      const samplePool = !recalled ? pool : uniquePapers([...plans].flatMap(([key, other]) =>
        compactTerm(other.label) === compactTerm(plan.label) && plan.acceleratorKernel === other.acceleratorKernel
          && plan.interest === other.interest ? recalled.get(key) ?? [] : []));
      ranked.set(term, rank(samplePool, query).filter(({ paper }) => distinct(paper)));
    }
    await reviewRanked(ranked, 'archive');
  }
  async function recallOpenAlex(queryGroup: Pick<(typeof queries)[number], 'term' | 'terms' | 'requiresAny'>[]) {
    const online = sources.onlineIndex;
    const recalled = new Map<string, SetupPaper[]>();
    if (!online) return recalled;
    for (let start = 0; start < queryGroup.length; start += 3) {
      const results = await Promise.all(queryGroup.slice(start, start + 3).map(async ({ term, terms, requiresAny }) => {
        const gap = (reason: string) => report.warnings.push('OpenAlex 论文补查 · ' + [...terms, ...requiresAny].join(' + ') + ' · ' + reason);
        return [term, await online(terms, requiresAny, gap).catch(() => { gap('请求失败'); return []; })] as const;
      }));
      for (const [term, found] of results) recalled.set(term, found);
    }
    const supplemental = [...recalled.values()].flat();
    indexed.push(...supplemental);
    pool = uniquePapers([...supplemental, ...pool]);
    return recalled;
  }
  sources.onProgress?.('召回历史论文并排序');
  await reviewArchive(queries);
  let missing = queries.filter(needsMorePapers);
  if (sources.onlineIndex && missing.length) {
    sources.onProgress?.('从 OpenAlex 按关键词检索论文');
    await reviewArchive(missing, await recallOpenAlex(missing));
    missing = missing.filter(needsMorePapers);
  }
  if (missing.length) sources.onProgress?.('从 arXiv 补查论文');
  const archiveResults = await searchSetupArxiv(missing, read);
  const fetched = archiveResults.flatMap(result => result.papers);
  pool = uniquePapers([...pool, ...fetched]);
  await reviewArchive(missing, new Map(archiveResults.map(result => [result.term, result.papers])));
  sources.index?.save(uniquePapers([...indexed, ...history, ...fetched, ...papers]));
  const archiveSearches = new Map(archiveResults.map(result => [result.term, result]));
  report.warnings.push(...unique([...pendingReasons.values()]));
  const archivePapers = uniquePapers([...approvedArchive.values()].flat());
  const relatedPapers = uniquePapers([...recentPapers, ...archivePapers]);
  const candidates = report.queryTerms.flatMap(term => {
    const { terms: verified, requiresAny } = verifiedRule(term);
    if (!verified.length) return [];
    const label = topicLabel(term);
    const rule: SetupKeywordRule = { terms: verified.map(candidate => candidate.word), requiresAny,
      ...(acceleratorFor(term) ? { artifact: 'accelerator-kernel' } : {}) };
    const supporting = verified.flatMap(item => item.papers).filter(distinctPaperFilter(excluded));
    const ids = new Set(supporting.map(paper => setupPaperId(paper.id)));
    const fromInput = Boolean(plans.get(term)?.interest) && explicit.has(folded(label));
    const references = referencesFor(term).length;
    const matched = recentFor(term).filter(paper => ids.has(setupPaperId(paper.id))).filter(distinctPaperFilter([]));
    const rssHits = matched.filter(paper => rssIds.has(paper.id.replace(/v\d+$/, ''))).length;
    const historical = matched.filter(paper => historyIds.has(paper.id.replace(/v\d+$/, ''))).length;
    const fromInterest = Boolean(plans.get(term)?.interest);
    const archive = (approvedArchive.get(term) ?? []).filter(paper => ids.has(setupPaperId(paper.id))).filter(distinctPaperFilter(matched)).length;
    const archiveSearch = archiveSearches.get(term);
    const archiveIncomplete = archiveSearch?.failed || incompleteReview.has(term);
    const independent = supporting.length;
    const reviewed = Math.max(independent, (reviewedPapers.get(term) ?? [])
      .filter(paper => verified.some(item => matchesPaperRule(paper, item.word, requiresAny))).filter(distinctPaperFilter(excluded)).length);
    const compared = [...plans.values()].filter(plan => compactTerm(plan.label) === compactTerm(label)).length;
    const validated = independent >= minimumIndependentPapers;
    const aliases = aliasesFor(term).filter(alias => compactTerm(alias) !== compactTerm(label));
    const verifiedAliases = aliases.filter(alias => keywordPattern.test(alias)
      && verified.some(candidate => compactTerm(candidate.word) === compactTerm(alias)));
    return [{ term: label, directions: [label], fromInput, fromInterest, authorProvided: authorTerms.has(folded(term)), samples: references,
      aliases, verifiedAliases, rule,
      ...(supporting.length ? { supportPapers: supporting.slice(0, 12).map(({ id, title }) => ({ id, title })),
        categoryEvidence: supporting.filter(p => p.categories?.length).map(({ id, categories }) => ({ id, categories })) } : {}),
      rss: rssHits, historical, archive, archiveIncomplete, independent, reviewed, compared, validated }];
  });
  const recommendations = new Map<string, typeof candidates[number]>();
  for (const candidate of candidates) {
    const key = setupKeywordChoice(candidate);
    const prior = recommendations.get(key);
    recommendations.set(key, prior ? mergeSetupKeyword(prior, candidate) : candidate);
  }
  const keywords = [...recommendations.values()];
  const sourcePapers = uniquePapers([...papers, ...relatedPapers]);
  const scopes: SetupDiscoveryScope[] = [
    ...interests.map(({ label: term, repositories, aliases, keys, inputs }, index): SetupDiscoveryScope => {
      const pinned = snapshot.repositories.filter(item => setupTermMatch(term, item.repository.split('/')[0])
        || setupTermMatch(term, item.repository.split('/')[1])).slice(0, 3);
      const qualifier = pinned.find(item => folded(term).startsWith(item.repository.split('/')[0].toLowerCase() + ' '));
      const changeTerm = qualifier ? term.slice(qualifier.repository.indexOf('/') + 1) : term;
      const projects = unique([...pinned.map(item => item.repository), ...repositories]).slice(0, 3);
      return { id: index ? 'interest:' + index : 'interest', title: '兴趣方向 · ' + term,
        terms: distinctTerms([term, ...aliases]), context: unique(keys.flatMap(contextFor)),
        acceleratorKernel: keys.length ? keys.every(acceleratorFor) : isAcceleratorKernel([term, ...inputs].join(' '), ''),
        changeSearch: { term: changeTerm, repositories: projects },
        verifiedPapers: uniquePapers(keys.flatMap(supportingPapers)) };
    }),
    ...papers.flatMap((paper): SetupDiscoveryScope[] => {
      const topics = referenceTopics.get(paper.id) ?? [];
      if (!topics.length) return [{ id: paper.id, title: paper.title, paper, terms: [] }];
      return topics.map((topic, index) => {
        const keys = (referenceTerms.get(paper.id) ?? []).filter(key => compactTerm(topicLabel(key)) === compactTerm(topic.term));
        return {
          id: index ? paper.id + ':topic:' + index : paper.id,
          title: topics.length > 1 ? topic.term + ' · ' + paper.title : paper.title, paper,
          acceleratorKernel: isAcceleratorKernel(paper.title, paper.abstract),
          context: unique([...keys.filter(key => !needsMorePapers({ term: key })).flatMap(contextFor),
            ...discoveryContext.get(paper.id) ?? []]),
          verifiedPapers: uniquePapers(keys.flatMap(supportingPapers)),
          implementations: topic.implementations,
          terms: distinctTerms([topic.term, ...(topic.method ? [topic.method] : []), ...topic.implementations, ...topic.aliases]),
        };
      });
    }),
  ];
  sources.onProgress?.('核对关联项目和社媒账号');
  const projectIssues = new Set<string>();
  const projectRead = retrySetupReader(read, { onFailure: reason => projectIssues.add(reason) });
  const discovery = await discoverSetupSources(scopes, projectRead, relatedPapers, now, searchGitHub);
  if (discovery.some(group => group.repositoryIncomplete || group.papersIncomplete)) {
    for (const reason of projectIssues) report.warnings.push('关联信源 · ' + reason);
  }
  sources.onProgress?.('核验项目与论文的相关性');
  const clues: DiscoveryClue[] = scopes.map(scope => ({ id: scope.id, title: scope.title, keyword: scope.terms[0],
    ...(scope.paper ? { url: setupPaperUrl(scope.paper) } : {}) }));
  const workClues = new Map<string, Set<string>>();
  const workKeywords = new Map<string, string[]>();
  function connect(map: Map<string, Set<string>>, value: string, ids: Iterable<string>) {
    const key = folded(value);
    const current = map.get(key) ?? new Set<string>();
    for (const id of ids) current.add(id);
    map.set(key, current);
  }
  const works = new Map<string, SetupWork>();
  for (const work of discovery.flatMap(group => group.works)) {
    const key = folded(work.title);
    const indexed = works.get(key);
    works.set(key, indexed && work.paper ? { ...indexed, url: work.url, paper: work.paper } : indexed ?? work);
  }
  for (const paper of sourcePapers) {
    const indexed = works.get(folded(paper.title));
    const byline: SetupResearcher[] = paper.authors.map(name => indexed?.authors.find(author => folded(author.name) === folded(name)) ?? { name });
    const url = setupPaperUrl(paper);
    works.set(folded(paper.title), { ...indexed, title: paper.title, url,
      authors: byline, paper, abstract: paper.abstract });
    const matchingTerms = report.queryTerms.filter(term =>
      [...(approvedArchive.get(term) ?? []), ...recentFor(term)].some(match => setupPaperId(match.id) === setupPaperId(paper.id)))
      .map(topicLabel);
    const reference = referenceIds.has(paper.id.replace(/v\d+$/, ''));
    const ids = scopes.filter(scope => reference ? scope.paper?.id === paper.id
      : scope.verifiedPapers?.some(match => setupPaperId(match.id) === setupPaperId(paper.id)))
      .map(scope => scope.id);
    connect(workClues, url, ids);
    const matchedAliases = scopes.filter(scope => ids.includes(scope.id)).flatMap(scope =>
      scope.terms.filter(term => matchesContribution(paper, term)));
    const labels = reference ? referenceTerms.get(paper.id) ?? [] : [...matchingTerms, ...matchedAliases];
    workKeywords.set(folded(url), distinctTerms(labels.map(topicLabel)));
  }
  const catalog = [...works.values()];
  const chosenProjects = new Map<string, Set<string>>();
  const chosenWorks = new Map<string, Set<string>>();
  const chosenAuthors = new Map<string, Set<string>>();
  const projectLimit = scopes.length > 1 ? 2 : 3;
  const groups = discovery.filter(group => group.repositories.length || group.works.length);
  const failedRanking = new Set<string>();
  const rankings = await Promise.allSettled(groups.map(async group => {
    const groupWorks = new Map(group.works.map(work => works.get(folded(work.title)) ?? work)
      .filter(work => !group.acceleratorKernel || isAcceleratorKernel(work.title, work.abstract ?? ''))
      .map(work => [folded(work.url), work]));
    const benchmarkFocus = /\b(?:benchmarks?|benchmarking|evaluation)\b/i.test(group.terms[0] ?? '');
    const candidates = group.repositories.filter(repo => benchmarkFocus || repo.changes?.length
      || !/\b(?:benchmarks?|benchmarking|leaderboard|evaluation suite)\s+(?:for|of)\b/i.test(repo.excerpt)
      || /\b(?:implements?|compiler|runtime|code generator|optimizer)\b/i.test(repo.excerpt))
      .map(repo => ({ repository: repo.repository, project: repo.project, stars: repo.stars, documented: repo.documented,
      excerpt: repo.excerpt, readme: repo.readme.slice(0, 3000), changes: repo.changes, clueIds: [group.id] }))
      .filter(repo => !group.acceleratorKernel || isAcceleratorKernel(
        [repo.excerpt, repo.readme, ...(repo.changes ?? []).map(change => change.title)].join(' '), ''))
      .map((repo, index) => ({ ...repo, passages: projectPassages(repo, index) }));
    const forReview = ({ readme, ...repo }: typeof candidates[number]) => repo;
    if (!candidates.length && !groupWorks.size) return { group, projects: [], publications: [], authors: [] };
    const ranking = await model(
        'Rank candidates for this research direction. Search phrases and aliases only explain how candidates were found. '
        + 'Honor any implementation target explicitly requested by the user. For a paper-derived focus, use its context to understand the technique. '
        + 'Allow implementations of the same technique on other hardware unless the technique itself requires a particular device. '
        + 'Judge the actual contribution to the direction and the artifact being built or studied. '
        + 'A shared broad method such as knowledge reuse, routing or agent evolution is insufficient on its own. '
        + 'For example, a self-evolving agent for arbitrary tasks does not qualify for accelerator kernel development unless it contributes a concrete kernel development capability. '
        + 'A project must implement a substantially relevant technique. For example tensor sharding for model training excludes '
        + 'database auto-sharding, and compilation to verified dataflow excludes verified compilers with unrelated targets. '
        + 'An established upstream system can implement the same technique without matching the paper title or experimental setup. '
        + 'Prefer canonical upstream projects and keep directly documented implementations ahead of a general project with only a related pull request. '
        + 'Use the project description, documentation, or a merged pull request to establish what is implemented. A matching name alone is insufficient. '
        + 'Exclude lists of papers, tutorials, and repositories that only visualize, wrap or mention the method. '
        + 'Exclude benchmark-only projects unless the requested direction is benchmarking. '
        + 'Evaluate each repository independently. Return all qualifying implementations, best supported first. '
        + 'For each repository select the key of one passage from its own passages that directly establishes the implementation. '
        + 'Use this key as evidenceId. Do not rewrite or concatenate passages. Popularity alone is never evidence. '
        + paperContributionCriterion + ' An author can be selected only through a relevant work. Never infer social handles. '
        + 'For each chosen paper, copy a short verbatim evidence span from its supplied title or abstract. '
        + 'The span must substantiate the contribution to this direction. Leave candidates out when evidence is insufficient. '
        + 'Copy identities exactly. Return JSON: {"repositories":[{"repository":"","evidenceId":""}],"works":[{"url":"","evidence":""}],"authors":[]}.',
        { keywords: group.terms, focus: { id: group.id, terms: group.terms, context: group.context, implementations: group.implementations,
          artifact: group.acceleratorKernel ? acceleratorArtifact : undefined,
          reference: group.paper ? { title: group.paper.title, abstract: group.paper.abstract } : undefined },
          repositories: candidates.map(forReview),
          works: [...groupWorks.values()].map(({ title, url, abstract, authors }) =>
            ({ title, url, abstract,
              authors: unique([...authors.slice(0, 7), ...authors.slice(-2)].map(author => author.name)) })) });
    const result = ranking as { repositories?: unknown[]; works?: unknown[]; authors?: unknown[] } | undefined;
    assert(Array.isArray(result?.repositories) && Array.isArray(result.works) && Array.isArray(result.authors), '模型未返回可用的筛选结果。');
    const names = (values: unknown[], field: string) => suggestionList(values.map(item => item && typeof item === 'object'
      ? (item as Record<string, unknown>)[field] : item));
    function verifiedChoices<T>(values: unknown[], field: string, options: Map<string, T>,
      matches: (item: T, entry: Record<string, unknown>) => boolean) {
      const verified = new Set<T>();
      for (const value of values) {
        if (!value || typeof value !== 'object') continue;
        const entry = value as Record<string, unknown>;
        const key = entry[field];
        if (typeof key !== 'string') continue;
        const item = options.get(folded(key));
        if (item && matches(item, entry)) verified.add(item);
      }
      return [...verified];
    }
    const repositories = new Map(candidates.map(repo => [folded(repo.repository), repo]));
    const unresolved = new Set<typeof candidates[number]>();
    const projectEvidence = (repo: typeof candidates[number], entry: Record<string, unknown>) => {
      if (matchesProjectEvidence(repo, entry)) return true;
      unresolved.add(repo);
      return false;
    };
    const qualified = verifiedChoices(result.repositories, 'repository', repositories, projectEvidence);
    const upstream = group.documented && repositories.get(folded(group.documented.repository));
    if (upstream && !qualified.includes(upstream)) {
      // Recheck a documented implementation in isolation. The group ranking
      // may omit it or quote a passage that could not be verified.
      const second = await model(
        'Check whether this project itself implements the requested research technique. Exclude incidental mentions, '
        + 'reading lists, wrappers and benchmarks that only evaluate others. Ignore popularity. If directly relevant, '
        + 'select the key of the passage from project.passages that demonstrates the implementation. Otherwise return an empty array. '
        + 'Return JSON: {"repositories":[{"repository":"","evidenceId":""}]}.',
        { direction: group.terms[0], context: group.context, reference: group.paper?.title, project: forReview(upstream) })
        .catch(() => undefined) as { repositories?: unknown[] } | undefined;
      if (!Array.isArray(second?.repositories)) unresolved.add(upstream);
      else if (!second.repositories.length) unresolved.delete(upstream);
      else {
        const confirmed = verifiedChoices(second.repositories, 'repository',
          new Map([[folded(upstream.repository), upstream]]), projectEvidence);
        if (!confirmed.length) unresolved.add(upstream);
        qualified.push(...confirmed);
      }
    }
    if ([...unresolved].some(repo => !qualified.includes(repo))) failedRanking.add(group.id);
    const projects = qualified
      .sort((a, b) => Number(b === upstream) - Number(a === upstream)
        || Number(!!b.documented) - Number(!!a.documented)
        || (a.documented ? (b.stars ?? 0) - (a.stars ?? 0) : 0))
      .slice(0, projectLimit).map(repo => repo.repository);
    const publications = verifiedChoices(result.works, 'url', groupWorks, (work, entry) => {
      const quote = typeof entry.evidence === 'string' ? folded(entry.evidence) : '';
      return quote.length >= 8 && [work.title, work.abstract ?? ''].some(text => folded(text).includes(quote));
    });
    return { group, projects, publications, authors: names(result.authors, 'name') };
  }));
  for (const [index, result] of rankings.entries()) {
    if (result.status === 'rejected') {
      failedRanking.add(groups[index].id);
      continue;
    }
    const { group, projects, publications, authors } = result.value;
    for (const repo of projects) connect(chosenProjects, repo, [group.id]);
    for (const work of publications) {
      connect(chosenWorks, work.url, [group.id]);
      connect(workClues, work.url, [group.id]);
      const key = folded(work.url);
      const terms = group.terms.filter(term => matchesContribution({ title: work.title, abstract: work.abstract ?? '' }, term));
      workKeywords.set(key, distinctTerms([...(workKeywords.get(key) ?? []), ...(terms.length ? terms : group.terms.slice(0, 1))]));
    }
    for (const name of authors) connect(chosenAuthors, name, [group.id]);
  }
  const directUrls = new Set(sourcePapers.map(setupPaperUrl));
  const relatedWorks = catalog.filter(work => chosenWorks.has(folded(work.url)) && !directUrls.has(work.url));
  const repositories = new Map(snapshot.repositories.map(item => [folded(item.repository), item]));
  const suggestedRepositories: SetupRepositorySuggestion[] = [...chosenProjects].flatMap(([key, ids]) => {
    const matches = discovery.filter(group => ids.has(group.id)).flatMap(group => group.repositories
      .filter(repo => folded(repo.repository) === key).map(repo => ({ repo, group })));
    const item = (matches.find(({ repo }) => repo.documented) ?? matches[0])?.repo;
    if (!item?.excerpt) return [];
    const terms = distinctTerms(matches.flatMap(({ repo: { terms: matched }, group }) => {
      const topics = (referenceTopics.get(group.paper?.id ?? '') ?? []).filter(topic => topic.term === group.terms[0]);
      return [...(group.changeSearch ? group.terms.slice(0, 1) : []),
        ...topics.filter(topic => matched.some(term => [...topic.aliases, ...topic.implementations].includes(term))).map(topic => topic.term), ...matched];
    }));
    const contributions = matches.flatMap(({ repo, group }) => (repo.changes ?? []).map(change =>
      ({ ...change, clueId: group.id, keyword: group.terms[0] })));
    const existing = repositories.get(key);
    return [{ repository: existing?.repository ?? item.repository, project: existing?.project ?? item.project,
      known: Boolean(existing), source: item.source, clueIds: [...ids], keywords: terms, excerpt: item.excerpt,
      stars: item.stars, forks: item.forks, contributions }];
  });
  function perClue<T>(items: T[], cluesFor: (item: T) => Iterable<string>, limit: number, key: (item: T) => unknown = item => item) {
    const groups = clues.map(clue => {
      const seen = new Set<unknown>();
      return items.filter(item => [...cluesFor(item)].includes(clue.id) && !seen.has(key(item)) && seen.add(key(item))).slice(0, limit);
    });
    return [...new Set(Array.from({ length: limit }, (_, index) => groups.flatMap(group => group[index] ?? [])).flat())];
  }
  const visibleProjects = perClue(suggestedRepositories, repo => repo.clueIds, projectLimit);
  const citedAuthors = new Map<string, { author: SetupResearcher; work: SetupWork }>();
  function addAuthor(author: SetupResearcher, work: SetupWork) {
    const key = folded(author.name) + '\n' + folded(work.url);
    if (!citedAuthors.has(key)) citedAuthors.set(key, { author, work });
  }
  for (const paper of papers) {
    const work = works.get(folded(paper.title));
    if (!work) continue;
    for (const author of [...work.authors.slice(0, 1), ...work.authors.slice(-1)]) addAuthor(author, work);
  }
  for (const paper of papers) {
    const work = works.get(folded(paper.title));
    if (!work) continue;
    for (const author of work.authors.slice(1, 6)) addAuthor(author, work);
  }
  const approvedWorks = [...relatedWorks, ...catalog.filter(work => directUrls.has(work.url))];
  for (const work of approvedWorks) {
    const workScopes = workClues.get(folded(work.url)) ?? new Set();
    for (const author of work.authors) {
      if ([...(chosenAuthors.get(folded(author.name)) ?? [])].some(id => workScopes.has(id))) addAuthor(author, work);
    }
  }
  for (const work of perClue(approvedWorks.filter(work => work.authors.length && !referenceTitles.has(folded(work.title))),
    work => workClues.get(folded(work.url)) ?? [], 2)) {
    addAuthor(work.authors[0], work);
  }
  for (const scope of scopes.filter(item => item.verifiedPapers?.length)) {
    for (const paper of scope.verifiedPapers!.slice(0, 2)) {
      const work = works.get(folded(paper.title));
      if (work) for (const author of work.authors.slice(0, 2)) addAuthor(author, work);
    }
  }
  sources.onProgress?.('核对社媒账号');
  const socialBudget = AbortSignal.timeout(18_000);
  const socialRead = setupDiscoveryReader(read, socialBudget);
  const mirrors = configuredSources().mirrors.slice(0, 2);
  const authorsToCheck = perClue([...citedAuthors.values()], item => workClues.get(folded(item.work.url)) ?? [], 4, item => folded(item.author.name));
  const authorLookups = new Map<string, ReturnType<typeof findSetupSocial>>();
  const authorsWithAccounts = Promise.all(authorsToCheck.map(async ({ author, work }): Promise<SocialAccount | null> => {
    const existing = snapshot.authors.find(item => folded(item.name) === folded(author.name)
      && item.kind === 'person' && item.identities.some(identity => identity.namespace === 'x'));
    const stored = existing?.identities.find(identity => identity.namespace === 'x')?.value;
    const key = author.orcid ?? folded(author.name);
    const lookup = existing ? undefined : authorLookups.get(key) ?? findSetupSocial(author, socialRead, sources.web ?? searchAssistantWeb, mirrors);
    if (lookup) authorLookups.set(key, lookup);
    const social = await lookup;
    const handle = stored ?? social?.handle;
    return handle ? { name: author.name, kind: 'person', handle, verified: Boolean(stored || social?.verified),
      existingId: existing?.id, profile: social?.source, evidence: [{ role: '论文作者', title: work.title, url: work.url }],
      clueIds: [...(workClues.get(folded(work.url)) ?? [])], keywords: workKeywords.get(folded(work.url)) ?? [] } : null;
  }));
  const projectsToCheck = perClue(visibleProjects, repo => repo.clueIds, projectLimit);
  const checkedProjects = new Map(projectsToCheck.map(repo => [folded(repo.repository), repo]));
  const memberIssues = new Set<string>();
  const members = setupProjectAccounts(projectsToCheck, setupDiscoveryReader(read, socialBudget, reason => memberIssues.add(reason)));
  const [foundAuthors, memberDiscovery] = await Promise.all([authorsWithAccounts, members]);
  if (memberDiscovery.unavailable.length) {
    report.warnings.push('成员资料未核实 · ' + memberDiscovery.unavailable.join('、'));
    for (const reason of memberIssues) report.warnings.push('成员资料 · ' + reason);
  }
  const byHandle = new Map(snapshot.authors.flatMap(target => target.identities.filter(identity => identity.namespace === 'x')
    .map(identity => [folded(identity.value), target] as const)));
  const projectAccounts = memberDiscovery.members.flatMap((member): SocialAccount[] => {
    const saved = member.handle ? byHandle.get(folded(member.handle))
      : snapshot.authors.find(item => item.kind === member.kind && folded(item.name) === folded(member.name)
        && item.identities.some(identity => identity.namespace === 'x'));
    const handle = member.handle ?? saved?.identities.find(identity => identity.namespace === 'x')?.value;
    const repo = checkedProjects.get(folded(member.repository));
    const evidence = member.contributions.length ? member.contributions.map(({ title, url }) => ({ title, url, role: member.relation }))
      : [{ role: member.relation, title: member.project, url: 'https://github.com/' + member.repository }];
    return handle ? [{ name: saved?.name ?? member.name, kind: member.kind, handle, verified: true, existingId: saved?.id,
      profile: member.source, evidence,
      clueIds: member.contributions.length ? unique(member.contributions.map(entry => entry.clueId)) : repo?.clueIds ?? [],
      keywords: member.contributions.length ? distinctTerms(member.contributions.map(entry => entry.keyword)) : repo?.keywords ?? [] }] : [];
  });
  const accounts = new Map<string, SocialAccount>();
  for (const account of [...projectAccounts, ...foundAuthors.flatMap(item => item ?? [])]) {
    const key = folded(account.handle);
    if (!account.existingId && (account.name.length > 120 || account.name.includes('|'))) continue;
    const stored = byHandle.get(key);
    if (stored && !account.existingId) continue;
    const previous = accounts.get(key);
    if (!previous) accounts.set(key, account);
    else {
      const best = account.verified && !previous.verified ? account : previous;
      const evidence = [...previous.evidence];
      for (const item of account.evidence) if (!evidence.some(old => old.url === item.url && old.role === item.role)) evidence.push(item);
      accounts.set(key, { ...best, evidence, clueIds: unique([...previous.clueIds, ...account.clueIds]),
        keywords: distinctTerms([...previous.keywords, ...account.keywords]) });
    }
  }
  const supportedCategories = new Set(sourcePapers.flatMap(paper => paper.categories));
  const socialAccounts = [...accounts.values()];
  const incompleteSocialClues = new Set(memberDiscovery.unavailable.flatMap(repository => checkedProjects.get(folded(repository))?.clueIds ?? []));
  const discoveryCoverage = clues.map((clue, index) => {
    const { queried, repositoryIncomplete, papersIncomplete } = discovery[index];
    return { ...clue, queried, partial: repositoryIncomplete || papersIncomplete || failedRanking.has(clue.id) || incompleteSocialClues.has(clue.id),
      incomplete: { github: repositoryIncomplete, openAlex: papersIncomplete,
        relevance: failedRanking.has(clue.id), social: incompleteSocialClues.has(clue.id) },
      projects: visibleProjects.filter(repo => repo.clueIds.includes(clue.id)).length,
      accounts: socialAccounts.filter(account => account.clueIds.includes(clue.id)).length };
  });
  const archiveCoverage = queries.map(query => {
    const { term } = query;
    const distinct = distinctPaperFilter([...excluded, ...recentAttempts(term)]);
    const recalled = rank(pool, query).filter(({ paper }) => distinct(paper)).length;
    const candidates = shortlisted.get(term)?.length ?? 0;
    const pending = incompleteReview.get(term) ?? 0;
    const plan = plans.get(term)!;
    const label = plan.rule && [...plans.values()].some(other => other !== plan && other.label === plan.label)
      ? plan.label + ' · ' + [plan.rule.keyword, ...plan.rule.requiresAny].join(' + ') : plan.label;
    return { term: label, direction: topicLabel(term), terms: query.terms, requiresAny: query.requiresAny,
      acceleratorKernel: acceleratorFor(term),
      recalled, shortlisted: candidates, reviewed: candidates - pending,
      verified: approvedArchive.get(term)?.length ?? 0, pending, remoteFailed: Boolean(archiveSearches.get(term)?.failed),
      remoteFailure: archiveSearches.get(term)?.failure };
  });
  const paperScores: Record<string, number> = {};
  for (const [shortlist, approved] of [[recentShortlist, approvedRecent], [shortlisted, approvedArchive]] as const) {
    for (const [term, candidates] of shortlist) {
      const accepted = new Set(approved.get(term)?.map(paper => paper.id));
      for (const { paper, score } of candidates) {
        if (accepted.has(paper.id)) paperScores[paper.id] = Math.max(paperScores[paper.id] ?? 0, score);
      }
    }
  }
  return { ...report, queryTerms: unique(report.queryTerms.map(topicLabel)), searchTerms: unique([...report.searchTerms, ...queries.flatMap(query => query.terms)]),
    keywords, suggestedRepositories: visibleProjects, socialAccounts, discoveryCoverage, archiveCoverage,
    relatedPapers: relatedPapers.sort((a, b) => paperScores[b.id] - paperScores[a.id]),
    paperScores, archiveRequests: archiveResults.length, indexedCount: uniquePapers(indexed).length,
    indexedPaperIds: unique(indexed.map(paper => setupPaperId(paper.id))),
    relatedWorks, sourceRelevanceVerified: true as const, archivePaperIds: archivePapers.map(paper => paper.id),
    rssDates: saved.filter(batch => batch.date >= report.month.from && batch.date <= today).map(batch => batch.date),
    suggestedCategories: report.sampleCategories.filter(code => supportedCategories.has(code)),
  };
}

type SetupAnalysis = Awaited<ReturnType<typeof analyzeSetupBatch>>;

export async function analyzeSetup(snapshot: ReturnType<typeof setupSnapshot>, selection: ReturnType<typeof setupSelection>,
  model: SetupModel, read: typeof readHtml = readHtml, now = new Date(), sources: SetupSources = {}): Promise<SetupAnalysis> {
  const inputs = setupInterestInputs(selection.interests);
  let progress = sources.onProgress;
  const searchIssues = new Set<string>();
  const searchGitHub = setupGitHubSearchReader(read, () => progress?.('等待 GitHub 检索额度'), reason => searchIssues.add(reason));
  if (inputs.length <= setupBatchSize) {
    const result = await analyzeSetupBatch(snapshot, selection, model, read, now, sources, searchGitHub);
    result.warnings.push(...searchIssues);
    return result;
  }
  assert(selection.examples.length <= maxSetupReferenceChars, '参考论文文本最多 ' + maxSetupReferenceChars + ' 个字符。');
  const count = Math.ceil(inputs.length / setupBatchSize);
  const results: SetupAnalysis[] = [];
  const failures: string[] = [];
  for (let batch = 0; batch < count; batch++) {
    const offset = batch * setupBatchSize;
    const directions = inputs.slice(offset, offset + setupBatchSize);
    progress = stage => sources.onProgress?.('第 ' + (batch + 1) + '/' + count + ' 批 · ' + stage);
    progress('准备独立检索');
    try {
      const result = await analyzeSetupBatch(snapshot, { ...selection, interests: directions.join('\n'), examples: batch ? '' : selection.examples },
        model, read, now, { ...sources, onProgress: progress }, searchGitHub,
        results[0]?.checked.flatMap(item => item.paper ?? []));
      const qualify = (id: string) => id === 'interest' || id.startsWith('interest:')
        ? 'interest:' + (offset + Number(id.split(':')[1] ?? 0)) : id;
      for (const item of result.discoveryCoverage) item.id = qualify(item.id);
      for (const item of result.suggestedRepositories) {
        item.clueIds = item.clueIds.map(qualify);
        for (const contribution of item.contributions ?? []) contribution.clueId = qualify(contribution.clueId);
      }
      for (const item of result.socialAccounts) item.clueIds = item.clueIds.map(qualify);
      results.push(result);
    } catch (error) {
      failures.push('第 ' + (batch + 1) + ' 批分析未完成（' + directions.join('、') + '）。' + (error as Error).message);
    }
  }
  assert(results.length, failures.join('\n'));
  const [first] = results;
  const across = <T>(get: (result: SetupAnalysis) => T[]) => results.flatMap(get);
  function combine<T>(items: T[], key: (item: T) => string, update: (prior: T, item: T) => T) {
    const combined = new Map<string, T>();
    for (const item of items) {
      const id = key(item);
      const prior = combined.get(id);
      combined.set(id, prior ? update(prior, item) : item);
    }
    return [...combined.values()];
  }
  const keywords = combine(across(result => result.keywords), setupKeywordChoice, mergeSetupKeyword);
  const suggestedRepositories = combine(across(result => result.suggestedRepositories), item => folded(item.repository), (prior, item) => ({
    ...prior, stars: prior.stars ?? item.stars, forks: prior.forks ?? item.forks, keywords: unique([...prior.keywords, ...item.keywords]),
    clueIds: unique([...prior.clueIds, ...item.clueIds]), contributions: [...(prior.contributions ?? []), ...(item.contributions ?? [])],
  }));
  const socialAccounts = combine(across(result => result.socialAccounts), item => folded(item.handle), (prior, item) => ({
    ...(item.verified && !prior.verified ? item : prior), keywords: unique([...prior.keywords, ...item.keywords]),
    clueIds: unique([...prior.clueIds, ...item.clueIds]),
    evidence: combine([...prior.evidence, ...item.evidence], record => record.url + record.role, firstRecord => firstRecord),
  }));
  const paperScores = Object.fromEntries(combine(across(result => Object.entries(result.paperScores)),
    ([id]) => id, ([id, oldScore], [, score]) => [id, Math.max(oldScore, score)]));
  const indexedPaperIds = unique(across(result => result.indexedPaperIds));
  const historicalPapers = uniquePapers(across(result => result.historical?.papers ?? []));
  const history = results.find(result => result.historical)?.historical;
  const historical = history && { ...history, papers: historicalPapers,
    total: Math.max(historicalPapers.length, ...results.map(result => result.historical?.total ?? 0)) };
  return {
    ...first, keywords, suggestedRepositories, socialAccounts, paperScores, historical, indexedPaperIds, indexedCount: indexedPaperIds.length,
    warnings: unique([...across(result => result.warnings), ...failures, ...searchIssues]),
    archiveRequests: results.reduce((sum, result) => sum + result.archiveRequests, 0),
    archiveCoverage: across(result => result.archiveCoverage),
    discoveryCoverage: across(result => result.discoveryCoverage),
    relatedPapers: uniquePapers(across(result => result.relatedPapers)).sort((a, b) => paperScores[b.id] - paperScores[a.id]),
    relatedWorks: combine(across(result => result.relatedWorks), item => folded(item.url), prior => prior),
    archivePaperIds: unique(across(result => result.archivePaperIds)),
    suggestedCategories: unique(across(result => result.suggestedCategories)).slice(0, 16),
    verifiedCategories: unique(across(result => result.verifiedCategories)),
    sampleCategories: unique(across(result => result.sampleCategories)),
    queryTerms: unique(across(result => result.queryTerms)),
    searchTerms: unique(across(result => result.searchTerms)),
    rssDates: unique(across(result => result.rssDates)),
  };
}

function verifiedSetupKeywords(keywords: SetupAnalysis['keywords']) {
  const ruleWords = (words: unknown): words is string[] => Array.isArray(words) && words.every(word =>
    typeof word === 'string' && keywordPattern.test(word.normalize('NFKC').trim()));
  const verified = keywords.flatMap(item => {
    if (item.validated !== true || !Number.isSafeInteger(item.independent) || item.independent < minimumIndependentPapers) return [];
    if (item.rule === undefined) return keywordPattern.test(item.term) ? [item] : [];
    const term = item.term.trim();
    if (!term || term.length > 180 || /[\r\n]/.test(term) || !ruleWords(item.rule?.terms) || !ruleWords(item.rule?.requiresAny)) return [];
    try {
      const { terms, requiresAny } = paperTopicRules(new URLSearchParams({ terms: item.rule.terms.join('\n'), requiresAny: item.rule.requiresAny.join('\n') }));
      return [{ ...item, term, rule: { terms, requiresAny,
        ...(item.rule.artifact === 'accelerator-kernel' ? { artifact: item.rule.artifact } : {}) } }];
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      return [];
    }
  });
  // Old previews may contain a scoped copy of an already verified standalone
  // rule. Keep all linked directions, without introducing an untested rule.
  const standalone = new Map(verified.flatMap(item => item.rule && !item.rule.requiresAny.length
    ? [[setupKeywordChoice(item), item] as const] : []));
  return verified.filter(item => {
    const rule = item.rule;
    if (!rule || rule.terms.length !== 1 || !rule.requiresAny.some(term => setupTermMatch(rule.terms[0], term))) return true;
    const same = standalone.get(setupKeywordChoice({ term: item.term, rule: { ...rule, requiresAny: [] } }));
    if (!same) return true;
    same.directions = unique([...(same.directions ?? [same.term]), ...(item.directions ?? [item.term])]);
    return false;
  });
}

export function readSetupDraft(db: DatabaseSync) {
  const row = db.prepare('SELECT job_id, form, analysis_json FROM collection_setup_draft WHERE id = 1').get();
  if (!row) return undefined;
  const analysis = JSON.parse(String(row.analysis_json)) as SetupAnalysis;
  analysis.keywords = verifiedSetupKeywords(analysis.keywords);
  if (!analysis.sourceRelevanceVerified && (analysis.suggestedRepositories.length || analysis.relatedWorks?.length)) {
    const papers = new Set([...analysis.checked.flatMap(item => item.paper ?? []), ...analysis.relatedPapers].map(setupPaperUrl));
    analysis.suggestedRepositories = [];
    analysis.relatedWorks = [];
    analysis.socialAccounts = analysis.socialAccounts.flatMap(account => {
      const evidence = account.evidence.filter(item => papers.has(item.url));
      return evidence.length ? [{ ...account, evidence }] : [];
    });
    analysis.discoveryCoverage = analysis.discoveryCoverage.map(clue => ({ ...clue, projects: 0,
      accounts: analysis.socialAccounts.filter(account => account.clueIds.includes(clue.id)).length }));
    analysis.warnings.push('这份草稿的关联信源需要按当前相关性规则重新验证。');
  }
  // Earlier drafts stored adoption counts, but did not capture when a repository was last active.
  const repositories = analysis.suggestedRepositories.filter(hasSetupRepositoryAdoption);
  if (repositories.length !== analysis.suggestedRepositories.length) {
    analysis.suggestedRepositories = repositories;
    analysis.discoveryCoverage = analysis.discoveryCoverage.map(clue => ({ ...clue,
      projects: repositories.filter(repo => repo.clueIds.includes(clue.id)).length }));
  }
  return { id: String(row.job_id), form: new URLSearchParams(String(row.form)), analysis };
}

export function saveSetupDraft(db: DatabaseSync, id: string, selection: ReturnType<typeof setupSelection>, analysis: SetupAnalysis) {
  const form = new URLSearchParams({ interests: selection.interests, examples: selection.examples, snapshotVersion: selection.snapshotVersion });
  db.prepare(`INSERT INTO collection_setup_draft (id, job_id, form, analysis_json) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET job_id=excluded.job_id, form=excluded.form, analysis_json=excluded.analysis_json`)
    .run(id, form.toString(), JSON.stringify(analysis));
}

export function setupPaperRepositories(checked: SetupAnalysis['checked']) {
  const projects = new Map<string, NonNullable<ReturnType<typeof trackedRepository>> & { papers: SetupPaper[] }>();
  for (const { paper } of checked) {
    if (!paper) continue;
    for (const url of paper.projectUrls ?? []) {
      if (!url.startsWith('https://')) continue;
      const repo = trackedRepository(url);
      if (!repo) continue;
      const key = folded(repo.key);
      const entry = projects.get(key) ?? { ...repo, papers: [] };
      if (!entry.papers.some(prior => setupPaperId(prior.id) === setupPaperId(paper.id))) entry.papers.push(paper);
      projects.set(key, entry);
    }
  }
  return projects;
}

export function applySetup(db: DatabaseSync, form: URLSearchParams) {
  return transaction(db, () => {
    const snapshot = setupSnapshot(db);
    assert(form.get('version') === snapshot.version, '采集设置已变化，请刷新后重新确认。');
    const draftId = form.get('setupDraft');
    const draft = draftId ? readSetupDraft(db) : undefined;
    if (draftId) assert(draft?.id === draftId, '这份建议已更新或已应用，请查看当前建议。');
    const selection = setupSelection(snapshot, form);
    if (selection.keywords.length) assert(draft, '请先分析并验证，再应用关键词。');
    const available = draft?.analysis.keywords ?? [];
    const verified = new Map(available.map(keyword => [folded(setupKeywordChoice(keyword)), keyword]));
    const selectedKeywords = selection.keywords.map(term => {
      const named = available.filter(item => folded(item.term) === folded(term));
      const keyword = verified.get(folded(term)) ?? (named.length === 1 ? named[0] : undefined);
      assert(keyword, '「' + term + '」缺少本次分析验证的至少 ' + minimumIndependentPapers + ' 篇独立论文。');
      return keyword;
    });
    const categoryCodes = selection.categories.map(canonicalArxivCategory);
    assert(categoryCodes.length <= 16 && categoryCodes.every(Boolean), '最多选择 16 个有效的 arXiv 板块。');
    const newAccounts = [...selection.newAuthors.map(value => ({ value, kind: 'person' })),
      ...selection.newOrganizations.map(value => ({ value, kind: 'organization' }))];
    assert(selection.newRepositories.length <= 30 && newAccounts.length <= 30
      && [...selection.newRepositories, ...newAccounts.map(item => item.value)].every(value => value.length <= 200), '每类最多新增 30 项，每项最多 200 字。');
    const repoToggle = db.prepare('UPDATE tracked_repository SET enabled = ? WHERE repository = ? AND removed = 0');
    const authorToggle = db.prepare('UPDATE watch_target SET tracking_enabled = ? WHERE id = ?');
    for (const item of snapshot.repositories) if (selection.repositories.includes(item.repository)) repoToggle.run(1, item.repository);
    let pendingAccounts = 0;
    for (const item of snapshot.authors) if (selection.authors.includes(item.id)) {
      assert(draft, '请从当前建议中确认社媒账号。');
      assert(draft.analysis.socialAccounts.some(account => account.verified &&
        item.identities.some(identity => identity.namespace === 'x' && folded(identity.value) === folded(account.handle))),
        '请先核对该账号归属。');
      authorToggle.run(1, item.id);
    }
    const repositoriesByKey = new Map(snapshot.repositories.map(item => [folded(item.repository), item.repository]));
    const paperRepositories = setupPaperRepositories(draft?.analysis.checked ?? []);
    for (const item of selection.newRepositories) {
      const repository = trackedRepository(item);
      assert(repository, '仓库须填写 GitHub 或 GitCode 链接。');
      const key = folded(repository.key);
      const existing = repositoriesByKey.get(key);
      if (existing) repoToggle.run(1, existing);
      else {
        const settings = new URLSearchParams({ repository: repository.key, enabled: '1' });
        if (repository.provider === 'gitcode') settings.set('trackPullRequests', '1');
        const source = paperRepositories.get(key)?.papers[0];
        if (source) settings.set('note', '来源论文 ' + source.title.slice(0, 900) + '\n' + setupPaperUrl(source));
        repositoriesByKey.set(key, saveTrackedRepository(db, settings));
      }
    }
    for (const { value, kind } of newAccounts) {
      const [name, x, extra] = value.split('|').map(part => part.trim());
      assert(name && x && extra === undefined, '新增关注对象需要名称和 X 用户名。');
      assert(draft, '请从当前建议中确认社媒账号。');
      const account = draft.analysis.socialAccounts.find(item => item.kind === kind && folded(item.name) === folded(name)
        && folded(item.handle) === folded(x.replace(/^@/, '')));
      assert(account, '该账号不在当前建议中，请重新核对。');
      if (!account.verified) {
        if (proposeSetupAccount(db, account)) pendingAccounts++;
        continue;
      }
      const current = snapshot.authors.find(author => author.identities.some(identity => identity.namespace === 'x'
        && folded(identity.value) === folded(x.replace(/^@/, ''))));
      if (current) authorToggle.run(1, current.id);
      else saveWatchTarget(db, new URLSearchParams({ kind, name, x, enabled: '1' }));
    }
    const interests = loadPaperInterests(db);
    const directions = paperDirections(db, interests);
    const saved = new Set(db.prepare('SELECT id FROM topic').all().map(row => String(row.id)));
    const existingRuleKeys = new Set([...snapshot.topics, ...snapshot.extraTopics].map(paperTopicRuleKey));
    const inactive = new Set(interests.topics.filter(topic => !topic.enabled).map(paperTopicRuleKey));
    const skipped = new Set<string>();
    const references = draft?.analysis.checked?.flatMap(item => item.paper ? [{ id: item.paper.id, title: item.paper.title }] : []) ?? [];
    const knownTopics = snapshot.extraTopics.filter(topic => !topic.requiresAny?.length);
    const knownTerms = new Set(knownTopics.flatMap(topic => topic.terms.map(folded)));
    function saveKeywords({ terms, requiresAny, artifact }: SetupKeywordRule, label: string) {
      const rule = { ...paperTopicRules(new URLSearchParams({ terms: terms.join('\n'), requiresAny: requiresAny.join('\n') })),
        ...(artifact ? { artifact } : {}) };
      const key = paperTopicRuleKey(rule);
      if (existingRuleKeys.has(key)) return;
      // A suggestion cannot restore an inactive rule, even under a new label.
      if (inactive.has(key)) { skipped.add(key); return; }
      const name = label.trim();
      const sameName = directions.filter(direction => folded(direction.label) === folded(name));
      assert(sameName.length <= 1, '有多个同名论文方向，请在论文方向中选择要添加的组。');
      const direction = sameName[0];
      const identity = rule.requiresAny.length || artifact ? key : rule.terms.map(folded).sort();
      const baseId = (direction ? direction.id + '/rule-' : setupPaperTopic + '/') + hash(identity).slice(0, 16);
      let id = baseId;
      // A saved group may since have been edited. Never overwrite its new terms.
      for (let suffix = 2; saved.has(id); suffix++) id = baseId + '-' + suffix;
      const directionId = direction?.id ?? id;
      storePaperRule(db, id, directionId, direction?.label ?? name, { ...rule, ...(references.length ? { references } : {}) });
      if (!direction) directions.push({ id: directionId, label: name, rules: [] });
      saved.add(id);
      existingRuleKeys.add(key);
    }
    const newTerms: string[] = [];
    for (const keyword of selectedKeywords) {
      const { term } = keyword;
      if (keyword.rule) {
        saveKeywords(keyword.rule, term);
        learnPaperCategories(db, paperTopicRuleKey(keyword.rule), keyword.categoryEvidence ?? []);
        continue;
      }
      const aliases = suggestionList(keyword.verifiedAliases).filter(alias => keywordPattern.test(alias) && folded(alias) !== folded(term)).slice(0, 2);
      if (aliases.length) {
        const terms = unique([term, ...aliases]);
        if (!knownTopics.some(topic => terms.every(word => topic.terms.some(saved => folded(saved) === folded(word))))) {
          saveKeywords({ terms, requiresAny: [] }, term);
        }
      } else if (!knownTerms.has(folded(term))) {
        const key = paperTopicRuleKey({ terms: [term] });
        if (inactive.has(key)) skipped.add(key);
        else newTerms.push(term);
      }
    }
    if (newTerms.length) saveKeywords({ terms: newTerms, requiresAny: [] }, selection.interests || newTerms[0]);
    db.prepare('INSERT INTO collection_setup VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET arxiv_categories_json=excluded.arxiv_categories_json,interests=excluded.interests')
      .run(JSON.stringify(unique([...manualArxivCategories(db), ...categoryCodes.flatMap(code => code ?? [])])), selection.interests);
    if (draftId) db.prepare('DELETE FROM collection_setup_draft WHERE job_id = ?').run(draftId);
    return { skippedRules: skipped.size, pendingAccounts };
  });
}
