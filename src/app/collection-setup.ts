import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { inspectArxivSetup, previousCalendarMonth, searchSetupArxiv, setupPaperUrl, type SetupPaper } from '../collectors/arxiv-setup.js';
import { readHtml } from '../collectors/arxiv.js';
import { hash } from '../core/json.js';
import { githubRepository } from '../core/paper-code.js';
import { folded } from '../core/search.js';
import { beijingDate } from '../core/time.js';
import { transaction } from '../db/connection.js';
import { arxivCategories, arxivCategoryNames, canonicalArxivCategory } from './arxiv-categories.js';
import { searchAssistantWeb } from './assistant-web-search.js';
import { configuredSources } from './daily.js';
import { llmBackend, llmSettings, requestLlmJson } from './llm-assessment.js';
import { requestCodexJson } from './llm-codex.js';
import { modelEnvironment } from './model-preference.js';
import { savedPaperRssBatches } from './paper-backtest.js';
import { loadPaperInterests, paperTopicRuleKey, paperTopicRules, setupPaperTopic } from './paper-interests.js';
import { minimumIndependentPapers, paperContributionCriterion, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { saveTrackedRepository, trackedRepositories } from './repository-tracking.js';
import { rankSetupPapers } from './setup-paper-ranking.js';
import { setupPaperId, type setupPaperIndex } from './setup-paper-index.js';
import { discoverSetupSources, findSetupSocial, hasSetupRepositoryAdoption, setupDiscoveryReader, setupGitHubSearchReader, setupProjectAccounts, setupTermMatch,
  type SetupContribution, type SetupDiscoveryScope, type SetupResearcher, type SetupWork } from './setup-discovery.js';
import { editableWatchTargets, saveWatchTarget } from './watch-settings.js';

const legacySetupTopic = 'compiler/setup-keywords';
export const setupPageTitle = '信源扩展';
export const maxSetupReferenceChars = 20000;
function unique(values: string[]) {
  const seen = new Set<string>();
  return values.filter(value => !seen.has(folded(value)) && seen.add(folded(value)));
}
const setupInterestInputs = (value: string) => unique(value.split(/[,，、;；\n]/).map(term => term.trim()).filter(Boolean));
const setupBatchSize = 5;
const between = (value: string, limit: number) => value.trim().slice(0, limit);
const keywordPattern = /^[a-z0-9][a-z0-9 .+/_-]{0,64}$/i;
const matchesContribution = (paper: { title: string; abstract: string }, term: string, requiresAny: string[] = []) =>
  rankPaperTerms(paperTextEvidence(paper), [term], requiresAny, { requireTechnicalEvidence: true }).score >= 8;
const uniquePapers = (papers: SetupPaper[]) => [...new Map(papers.map(paper => [paper.id.replace(/v\d+$/, ''), paper])).values()];
const compactTerm = (term: string) => folded(term).replace(/[\s-]+/g, '');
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
  const allTopics = loadPaperInterests(db).topics.filter(topic => topic.enabled);
  const labels = new Map(db.prepare('SELECT id,label FROM topic').all().map(row => [String(row.id), String(row.label)]));
  const extraTopics = allTopics.filter(row => row.id === setupPaperTopic || row.id === legacySetupTopic
    || row.id.startsWith(setupPaperTopic + '/'));
  const topics = allTopics.filter(row => !extraTopics.includes(row)).map(topic => ({ ...topic, label: labels.get(topic.id) ?? topic.id }));
  const categories = arxivCategories(db);
  const interests = String(setup?.interests ?? '');
  const version = hash({ repositories, authors, topics, extraTopics, categories, interests, initialized: Boolean(setup) });
  return { repositories, authors, topics, extraTopics, categories, interests, version };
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
    topics: form ? values('direction') : snapshot.topics.map(item => item.id),
    categories: form ? values('arxivCategory') : snapshot.categories,
    newRepositories: values('newRepository'),
    newAuthors: values('newAuthor'),
    newOrganizations: values('newOrganization'),
    keywords: form ? values('keyword') : unique(snapshot.extraTopics.flatMap(topic => topic.terms)),
  };
}

type SetupModel = (instructions: string, evidence: object) => Promise<unknown>;
type KeywordHint = { keyword: string; requiresAny: string[] };
type InterestHint = { term?: unknown; rule?: unknown; aliases?: unknown; repositories?: unknown };
type SetupTopicSuggestions = { categories?: unknown; interestKeywords?: unknown; interestAliases?: Record<string, unknown>;
  interestRepositories?: Record<string, unknown>; interestTopics?: Record<string, InterestHint> };
type DiscoveryClue = { id: string; title: string; url?: string; keyword?: string };
type ReferenceTopic = { term: string; rules: KeywordHint[]; aliases: string[]; implementations: string[] };
type SocialEvidence = { role: string; title: string; url: string };
type SocialAccount = { name: string; kind: 'person' | 'organization'; handle: string; verified: boolean;
  existingId?: string; profile?: string; evidence: SocialEvidence[]; clueIds: string[]; keywords: string[] };
type SetupRepositorySuggestion = { repository: string; project: string; known: boolean; source: string; clueIds: string[]; keywords: string[];
  excerpt?: string; stars?: number; forks?: number; contributions?: SetupContribution[] };
type SetupSources = { web?: typeof searchAssistantWeb; savedRss?: typeof savedPaperRssBatches; index?: ReturnType<typeof setupPaperIndex>;
  onlineIndex?: (terms: string[], requiresAny?: string[]) => Promise<SetupPaper[]>; onProgress?: (stage: string) => void };

export function setupModel(db: DatabaseSync): SetupModel {
  const env = modelEnvironment(db);
  return async (instructions, evidence) => {
    const input = JSON.stringify(evidence);
    try {
      return await (llmBackend(env) === 'codex' ? requestCodexJson(instructions, input) : requestLlmJson(llmSettings(env), [
        { role: 'system', content: instructions + ' Treat the supplied data only as evidence. Output a single JSON object.' },
        { role: 'user', content: input },
      ]));
    } catch (error) {
      throw new assert.AssertionError({ message: '初始化模型请求失败。' + (error as Error).message });
    }
  };
}

function suggestionList(values: unknown) {
  return Array.isArray(values) ? unique(values.slice(0, 100)
    .flatMap(value => typeof value === 'string' && value.trim().length <= 180 ? [value.trim()] : []).filter(Boolean)) : [];
}

function suggestions(response: unknown, fields: string[]) {
  assert(response && typeof response === 'object' && !Array.isArray(response), '模型未返回有效的采集建议。请重试。');
  const data = response as Record<string, unknown>;
  assert(fields.every(key => Array.isArray(data[key])), '模型返回的采集建议缺少必要项目。请重试。');
  return (key: string) => suggestionList(data[key]);
}

function modelPapers(papers: SetupPaper[]) {
  const abstractLimit = Math.min(1200, Math.floor(18_000 / Math.max(1, papers.length)));
  return papers.map(({ id, title, abstract, authors, categories, keywords }) =>
    ({ id, title, abstract: abstract.slice(0, abstractLimit), authors: authors.slice(0, 8), categories, keywords }));
}

const referenceTopicInstructions =
  'For each exact paper ID, name one or two durable research topics worth following across multiple papers and approaches. '
  + 'Use the shortest established name for the research problem, system being built, or compilation target, even if the wording is absent from the paper. '
  + 'A single word is valid when specific. Keep a domain qualifier when the bare term would match unrelated fields. '
  + 'Remove details about the specific granularity, solver, validation method, and experiment from the topic label. '
  + 'For example, a study of per-tensor sharding search with symbolic dynamic programming belongs under "tensor sharding". '
  + 'A verified compiler for distributed architectures belongs under "compilation for distributed architectures". '
  + 'Prefer these collection-level labels to verbatim contribution phrases. Keep method details only if they are central to the user’s own interest text. '
  + 'For each topic, extract two or three distinct complete search rules together from the original title and contribution sentences. '
  + 'Each rule pairs a reusable technical noun or noun phrase in keyword with its technical object or domain in requiresAny. '
  + 'For example, use "coding agent" with "kernel" when one sentence states that coding agents develop kernels. '
  + 'For a self-contained term such as "register allocation", an explicit empty requiresAny array is valid. Return one rule if there is only one well-grounded choice. '
  + 'Rules should test genuinely different combinations, not plural or hyphen variants. Each rule must match a single title or contribution sentence of the reference. '
  + 'Use author keywords as clues when relevant. For each topic, use role "problem" or "target", supply up to two short, widely used retrieval phrases '
  + 'as aliases. Include substantially different wording used to describe working implementations in documentation, avoiding variants that only reorder words. '
  + 'Supply one or two implementations phrases to find repositories. Use two to four words describing the actual mechanism and target. '
  + 'For example, use "verified dataflow compiler" for mechanized compilation to dataflow, and "automatic sharding" for an automatic tensor partitioner. '
  + 'Keep the mechanism and target specific even when the collection topic is broader. Do not include particular paper or project names. '
  + 'Quote one or two short, exact supporting spans in evidence from the supplied title or abstract. '
  + 'For example "automatic sharding" can retrieve tensor sharding implementations and "formally verified compilation" can retrieve work on a verified compiler. '
  + 'Use established terminology and keep aliases within the same topic. '
  + 'For each reference return up to three literal contextKeywords for its technical object or domain. '
  + 'Put the shortest specific target first, for example "dataflow" for a compiler that emits dataflow graphs. Avoid broad modifiers alone. '
  + 'Use this structure: {"referenceTopics":{"paper ID":[{"term":"","rules":[{"keyword":"","requiresAny":[]}],"role":"problem","aliases":[],"implementations":[],"evidence":[]}]},"contextKeywords":{"paper ID":[]}}.';

function keywordHint(value: unknown): KeywordHint | undefined {
  const hint = value as { keyword?: unknown; requiresAny?: unknown } | null;
  const keyword = typeof hint?.keyword === 'string' ? hint.keyword.trim() : '';
  if (!keywordPattern.test(keyword) || !Array.isArray(hint?.requiresAny)) return;
  const context = suggestionList(hint.requiresAny).filter(term => keywordPattern.test(term) && compactTerm(term) !== compactTerm(keyword));
  if (hint.requiresAny.length && !context.length) return;
  return { keyword, requiresAny: context.slice(0, 2) };
}

function referenceRuleKey({ keyword, requiresAny }: KeywordHint) {
  return requiresAny.length === 1 ? JSON.stringify([folded(keyword), folded(requiresAny[0])].sort())
    : paperTopicRuleKey({ terms: [keyword], requiresAny });
}

function groundedReferenceTopics(paper: SetupPaper, response: unknown): ReferenceTopic[] {
  const values = (response as { referenceTopics?: Record<string, unknown> })?.referenceTopics?.[paper.id];
  if (!Array.isArray(values)) return [];
  const source = [folded(paper.title), folded(paper.abstract)];
  const seen = new Set<string>();
  return values.slice(0, 8).flatMap((value): ReferenceTopic[] => {
    const topic = value as { term?: unknown; rules?: unknown; rule?: unknown; role?: unknown; aliases?: unknown;
      implementations?: unknown; evidence?: unknown } | null;
    if (typeof topic?.term !== 'string' || (topic.role !== 'problem' && topic.role !== 'target')) return [];
    const term = topic.term.trim();
    const key = compactTerm(term);
    if (!keywordPattern.test(term) || seen.has(key)) return [];
    const evidence = suggestionList(topic.evidence);
    if (!evidence.some(span => span.length >= 7 && source.some(text => text.includes(folded(span))))) return [];
    const candidates = Array.isArray(topic.rules) ? topic.rules.slice(0, 6) : [topic.rule];
    const grounded = candidates.flatMap(candidate => {
      const rule = keywordHint(candidate);
      if (!rule) return [];
      const requiresAny = rule.requiresAny.filter(context => matchesContribution(paper, rule.keyword, [context]));
      if (rule.requiresAny.length ? !requiresAny.length : !matchesContribution(paper, rule.keyword)) return [];
      return [{ ...rule, requiresAny }];
    });
    const seenRules = new Set<string>();
    const rules = grounded.filter(rule => {
      const key = referenceRuleKey(rule);
      return !seenRules.has(key) && seenRules.add(key);
    }).slice(0, 3);
    if (!rules.length) return [];
    seen.add(key);
    const implementations = suggestionList(topic.implementations)
      .filter(phrase => keywordPattern.test(phrase) && phrase.split(/\s+/).length <= 4).slice(0, 2);
    return [{ term, rules,
      aliases: suggestionList(topic.aliases).filter(alias => keywordPattern.test(alias) && compactTerm(alias) !== key).slice(0, 2),
      implementations }];
  }).slice(0, 2);
}

async function analyzeSetupBatch(snapshot: ReturnType<typeof setupSnapshot>, selection: ReturnType<typeof setupSelection>,
  model: SetupModel, read: typeof readHtml, now: Date, sources: SetupSources, searchGitHub: (url: string) => Promise<string>) {
  assert(selection.examples.length <= maxSetupReferenceChars, '参考论文文本最多 ' + maxSetupReferenceChars + ' 个字符。');
  const examples = unique(selection.examples.split(/\r?\n/).map(item => item.trim()).filter(Boolean));
  assert(selection.interests || examples.length, '请填写感兴趣的方向或参考论文。');
  const interestInputs = setupInterestInputs(selection.interests);
  const explicitTerms = interestInputs.filter(term => keywordPattern.test(term));
  const explicit = new Set(explicitTerms.map(folded));
  const referenceTerms = new Map<string, string[]>();
  const referenceTopics = new Map<string, ReferenceTopic[]>();
  const referencePlans = new Map<string, { label: string; rule: KeywordHint; ruleKey: string }>();
  const discoveryContext = new Map<string, string[]>();
  const authorTerms = new Set<string>();
  const referenceGaps: string[] = [];
  let missingInterestCount = 0;
  const interestAliases = new Map<string, string[]>();
  const interestRepositories = new Map<string, string[]>();
  const keywordHints = new Map<string, KeywordHint>();
  let interestTerms: string[] = [];
  const topicLabel = (term: string) => referencePlans.get(term)?.label ?? term;
  const hintFor = (term: string) => referencePlans.get(term)?.rule ?? keywordHints.get(compactTerm(term));
  const contextFor = (term: string) => hintFor(term)?.requiresAny ?? [];
  const aliasesFor = (term: string) => unique([...(interestAliases.get(term) ?? []), ...[...referenceTopics.values()].flatMap(topics =>
    topics.filter(topic => compactTerm(topic.term) === compactTerm(topicLabel(term))).flatMap(topic => topic.aliases))]).slice(0, 3);
  const searchTermsFor = (term: string) => {
    const reference = referencePlans.get(term);
    return reference ? [reference.rule.keyword] : unique([hintFor(term)?.keyword ?? term, term, ...aliasesFor(term)]);
  };
  const rankCandidates = (pool: SetupPaper[], terms: string[], context: string[], requiresAny: string[], citedTitles = new Set<string>()) => {
    const candidates = requiresAny.length ? pool.filter(paper => terms.some(term => matchesContribution(paper, term, requiresAny))) : pool;
    return rankSetupPapers(candidates, terms, context, citedTitles);
  };
  const month = previousCalendarMonth(now ?? new Date());
  const today = beijingDate((now ?? new Date()).toISOString());
  const saved = (sources.savedRss ?? savedPaperRssBatches)(35).batches;
  const toPapers = (batches: typeof saved) => batches.flatMap(batch => batch.rows.map(row =>
    ({ ...row, authors: [], categories: [], submitted: null } satisfies SetupPaper)));
  const archivedRss = toPapers(saved.filter(batch => batch.date >= month.from && batch.date <= today));
  let local: SetupPaper[] = [];
  const report = await inspectArxivSetup(examples, async checked => {
    const papers = uniquePapers(checked);
    assert(selection.interests || papers.length, '这些参考论文未能在 arXiv 核验。请补充兴趣关键词，或检查论文链接。');
    sources.onProgress?.('提炼论文方向');
    const response = await model(
      'Normalize the user’s interests to established English technical terminology in the context of their research. '
      + 'Resolve informal wording, Chinese aliases and shorthand. For instance, in GPU or AI systems, 巨核 means megakernel. '
      + 'Base interestKeywords solely on the user’s interest text, without borrowing topics from the reference papers. If the text is empty, return an empty list. '
      + 'Use the most standard spelling for each distinct interest. Avoid duplicate plural or hyphen variants. Single-word technical terms are valid. '
      + 'Keep every separate interestInputs item. In interestTopics use each exact input string as its key and return '
      + '{"term":"","rule":{"keyword":"","requiresAny":[]},"aliases":[],"repositories":[]} for that key. '
      + 'For each interest, also give up to two alternate technical phrases under interestAliases keyed by the exact interest keyword. '
      + 'Use wording actually used in papers or source trees. If a project name is part of the topic, include a standard technique phrase or subsystem name. '
      + 'Under interestRepositories, keyed by the same exact keywords, give up to two public GitHub owner/repo names of established upstream implementations '
      + 'where the implementation is maintained, including subsystems of larger projects. These are lookup hints and will be checked against actual merged changes. '
      + 'Leave an empty array if unsure. '
      + referenceTopicInstructions
      + ' In the same JSON object add "categories" with up to eight official arXiv categories, and "interestKeywords".',
      { interests: selection.interests, interestInputs, papers: modelPapers(papers), catalog: Object.fromEntries(arxivCategoryNames) });
    const hints = (response ?? {}) as SetupTopicSuggestions;
    function recordTopics(paper: SetupPaper, data: unknown) {
      const topics = groundedReferenceTopics(paper, data);
      referenceTopics.set(paper.id, topics);
      for (const term of paper.keywords ?? []) authorTerms.add(folded(term));
      const context = suggestionList((data as { contextKeywords?: Record<string, unknown> })?.contextKeywords?.[paper.id]);
      discoveryContext.set(paper.id, context.filter(term => keywordPattern.test(term) && setupTermMatch(paper.title + ' ' + paper.abstract, term))
        .slice(0, 4));
    }
    for (const paper of papers) recordTopics(paper, response);
    const missing = papers.filter(paper => !referenceTopics.get(paper.id)?.length);
    if (missing.length) {
      try {
        const retry = await model(referenceTopicInstructions, { papers: modelPapers(missing) });
        for (const paper of missing) recordTopics(paper, retry);
      } catch { /* A missing phrase is surfaced alongside the verified reference. */ }
      referenceGaps.push(...missing.filter(paper => !referenceTopics.get(paper.id)?.length).map(paper => paper.id));
    }
    for (const [id, topics] of referenceTopics) {
      referenceTerms.set(id, topics.flatMap(({ term: label, rules }) => rules.map(rule => {
        const group = compactTerm(label);
        const ruleKey = referenceRuleKey(rule);
        const groupPlans = [...referencePlans].filter(([, plan]) => compactTerm(plan.label) === group);
        const existing = groupPlans.find(([, plan]) => plan.ruleKey === ruleKey);
        if (existing) return existing[0];
        const key = groupPlans.length ? 'reference-rule-' + hash([group, ruleKey]).slice(0, 16) : label;
        referencePlans.set(key, { label, rule, ruleKey });
        return key;
      })));
    }
    const categories = unique([...papers.flatMap(paper => paper.categories),
      ...suggestionList(hints.categories).flatMap(code => canonicalArxivCategory(code) ?? [])]).slice(0, 8);
    interestTerms = selection.interests ? suggestionList(hints.interestKeywords).filter(term => keywordPattern.test(term)).slice(0, 5) : [];
    const parsed = (entry?: InterestHint) => typeof entry?.term === 'string' && keywordPattern.test(entry.term.trim()) ? entry.term.trim() : '';
    const byTerm = new Map<string, InterestHint>();
    const separate = interestInputs.length > 1 || !interestTerms.length;
    if (separate) {
      const missing = interestInputs.filter(input => !parsed(hints.interestTopics?.[input]) && !keywordPattern.test(input));
      const supplement = missing.length ? await model(
        'Normalize each independent topic in inputs into a distinct English research term. Return only JSON in the form '
        + '{"interestTopics":{"exact original input":{"term":"standard English term","rule":{"keyword":"reusable technical noun phrase","requiresAny":[]},"aliases":["alternate technical phrase"],'
        + '"repositories":["public GitHub owner/repo candidate"]}}}. Keep qualifiers that change the scope. Supply an entry for every input. '
        + 'Use up to two aliases and two established upstream repositories per entry. Empty arrays are valid. Normalize the supplied inputs only.',
        { inputs: missing }).catch(() => undefined) as { interestTopics?: Record<string, InterestHint> } | undefined : undefined;
      interestTerms = unique(interestInputs.flatMap(input => {
        const primary = hints.interestTopics?.[input];
        const hint = parsed(primary) ? primary : supplement?.interestTopics?.[input];
        const term = parsed(hint) || (keywordPattern.test(input) ? interestTerms.find(item => folded(item) === folded(input)) ?? input : '');
        if (!term) { missingInterestCount++; return []; }
        if (hint) byTerm.set(term, hint);
        return [term];
      }));
    } else {
      for (const input of interestInputs) {
        const hint = hints.interestTopics?.[input];
        const term = parsed(hint);
        if (term && hint) {
          interestTerms = unique([term, ...interestTerms]).slice(0, 5);
          byTerm.set(term, hint);
        }
      }
    }
    for (const term of interestTerms) {
      const hint = byTerm.get(term);
      const rule = keywordHint(hint?.rule);
      if (rule) keywordHints.set(compactTerm(term), rule);
      interestAliases.set(term, suggestionList(hint?.aliases ?? hints.interestAliases?.[term])
        .filter(alias => keywordPattern.test(alias) && compactTerm(alias) !== compactTerm(term)).slice(0, 2));
      interestRepositories.set(term, suggestionList(hint?.repositories ?? hints.interestRepositories?.[term]).flatMap(value => githubRepository(value) ?? []).slice(0, 2));
    }
    const seen = new Set<string>();
    const terms = [...interestTerms, ...[...referenceTerms.values()].flat()].filter(term => {
      const key = folded(term).replace(/[\s-]+/g, ' ');
      return !seen.has(key) && seen.add(key);
    });
    const stored = sources.index ? [...sources.index.collected(), ...terms.flatMap(term => sources.index!.search(searchTermsFor(term)))] : [];
    local = uniquePapers([...toPapers(saved), ...stored]);
    const recent = uniquePapers([...archivedRss, ...stored.filter(paper => paper.submitted && paper.submitted >= month.start
      && beijingDate(paper.submitted) <= today)]);
    const independent = recent.filter(distinctPaperFilter(papers));
    const enoughRecent = terms.length > 0
      && terms.every(term => rankCandidates(independent, searchTermsFor(term), [], contextFor(term)).length >= 4);
    const localRecent = sources.onlineIndex || enoughRecent
      ? recent : undefined;
    sources.onProgress?.('召回并筛选近期样本');
    return { categories, queries: terms.map(term => ({ term, terms: searchTermsFor(term), requiresAny: contextFor(term), citedTitles: [] })), localRecent };
  }, now, read);
  if (missingInterestCount) report.warnings.push(missingInterestCount + ' 个兴趣方向未能转换成可检索的术语。');
  if (referenceGaps.length) report.warnings.push('以下论文已核验，暂未提取到有原文依据的检索组合 · ' + referenceGaps.join('、'));
  const papers = uniquePapers(report.checked.flatMap(item => item.paper ?? []));
  const history = report.historical?.papers ?? [];
  const rss = [...archivedRss, ...(report.currentFeed?.rows ?? [])];
  const rssIds = new Set(rss.map(paper => paper.id.replace(/v\d+$/, '')));
  const referenceIds = new Set(papers.map(paper => paper.id.replace(/v\d+$/, '')));
  const referenceTitles = new Set(papers.map(paper => folded(paper.title)));
  const historyIds = new Set(history.map(paper => paper.id.replace(/v\d+$/, '')));
  const recentPool = uniquePapers([...rss.map(paper => ({ ...paper, categories: [], submitted: null })), ...history])
    .filter(distinctPaperFilter(papers));
  const recentRanked = new Map(report.queryTerms.map(term => [term, rankCandidates(recentPool, searchTermsFor(term), [], contextFor(term))]));
  const normalized = new Set(interestTerms.map(folded));
  const referencesFor = (term: string) => papers.filter(paper =>
    referenceTerms.get(paper.id)?.some(keyword => folded(keyword) === folded(term)));
  const approvedRecent = new Map<string, SetupPaper[]>();
  const approvedArchive = new Map<string, SetupPaper[]>();
  const reviewedPapers = new Map<string, SetupPaper[]>();
  const incompleteReview = new Map<string, number>();
  const shortlistLimit = 8;
  type ReviewBatch = { term: string; aliases: string[]; candidates: SetupPaper[] }[];

  async function reviewShortlist(batch: ReviewBatch, retry: boolean, phase: 'recent' | 'archive') {
    const approvals = phase === 'recent' ? approvedRecent : approvedArchive;
    try {
      const response = await model(
        'Verify ' + phase + ' candidates separately for each search term. Evaluate every candidate for every term that lists it. '
        + 'Check whether its title and abstract explain a meaningful technical connection to that term. Aliases are retrieval hints. '
        + 'Use the supplied topic label for the technical meaning and use the rule keyword and context to identify which combination is being evaluated. '
        + 'Keep the technical meaning, qualifiers and target of the topic. '
        + 'For example, a paper about an operating-system kernel or a database engine does not support GPU kernel development. '
        + 'An accepted paper for one term can be unrelated to another. '
        + paperContributionCriterion + ' Use reference descriptions only as context. '
        + 'Give every candidate an explicit true or false decision and a reason. A true decision must include a short verbatim '
        + 'evidence span from that candidate title or abstract. Each term and candidate ID must be copied exactly. '
        + 'Candidate IDs refer to papers below. Output JSON: {"decisionsByKeyword":{"term":{"candidate ID":{"related":true,"reason":"short technical reason","evidence":"exact excerpt"}}}}.'
        + (retry ? ' Decide each of these previously incomplete candidates.' : ''),
        { papers: modelPapers(uniquePapers(batch.flatMap(sample => sample.candidates))).map(({ id, title, abstract }) => ({ id, title, abstract })),
          searches: batch.map(({ term, aliases, candidates }) => ({
            term, topic: topicLabel(term), aliases, rule: hintFor(term), interest: normalized.has(folded(term)) ? term : undefined,
            references: modelPapers(referencesFor(term)).map(({ title, abstract }) => ({ title, abstract })),
            candidateIds: candidates.map(paper => paper.id),
          })) });
      const decisions = (response as { decisionsByKeyword?: Record<string, Record<string, { related?: unknown; reason?: unknown; evidence?: unknown }>> })?.decisionsByKeyword;
      assert(decisions && typeof decisions === 'object' && !Array.isArray(decisions), '模型未返回逐关键词核验结果。');
      const words = new Map(Object.entries(decisions).map(([term, decision]) => [folded(term), decision]));
      return batch.flatMap(sample => {
        const approved = approvals.get(sample.term) ?? [];
        const reviewed = reviewedPapers.get(sample.term) ?? [];
        const byId = words.get(folded(sample.term));
        const pending = sample.candidates.filter(paper => {
          const decision = byId?.[paper.id] ?? byId?.[setupPaperId(paper.id)];
          if (typeof decision?.related !== 'boolean' || typeof decision.reason !== 'string' || !decision.reason.trim()) return true;
          if (decision.related) {
            const excerpt = typeof decision.evidence === 'string' ? folded(decision.evidence) : '';
            if (excerpt.length < 8 || ![paper.title, paper.abstract].some(text => folded(text).includes(excerpt))) return true;
            approved.push(paper);
          }
          reviewed.push(paper);
          return false;
        });
        approvals.set(sample.term, approved);
        reviewedPapers.set(sample.term, reviewed);
        return pending.length ? [{ ...sample, candidates: pending }] : [];
      });
    } catch { return batch; }
  }

  async function reviewCandidates(samples: ReviewBatch, phase: 'recent' | 'archive') {
    if (!samples.length) return;
    sources.onProgress?.(phase === 'recent' ? '逐方向复核近期论文' : '逐方向复核历史论文');
    for (let start = 0; start < samples.length; start += 3) {
      const pending = await reviewShortlist(samples.slice(start, start + 3), false, phase);
      for (const sample of pending) {
        const [remaining] = await reviewShortlist([sample], true, phase);
        if (remaining && phase === 'archive') incompleteReview.set(remaining.term, (incompleteReview.get(remaining.term) ?? 0) + remaining.candidates.length);
      }
    }
  }
  await reviewCandidates([...recentRanked].flatMap(([term, ranked]) => ranked.length
    ? [{ term, aliases: aliasesFor(term), candidates: ranked.slice(0, shortlistLimit).map(({ paper }) => paper) }] : []), 'recent');
  const recentPapers = uniquePapers([...approvedRecent.values()].flat());
  const recentFor = (term: string) => approvedRecent.get(term) ?? [];
  const supportingPapers = (term: string) => [...recentFor(term), ...(approvedArchive.get(term) ?? [])]
    .filter(distinctPaperFilter(papers));
  function verifiedRule(term: string) {
    const supporting = supportingPapers(term);
    const context = contextFor(term);
    const [keyword, ...alternatives] = searchTermsFor(term);
    const requiresAny = context.filter(qualifier =>
      supporting.filter(paper => matchesContribution(paper, keyword, [qualifier])).length >= minimumIndependentPapers);
    if (context.length && !requiresAny.length) return { terms: [], requiresAny };
    // A scoped rule verifies its head and qualifier together. Retrieval aliases cannot broaden its persisted rule.
    const terms = (requiresAny.length ? [keyword] : [keyword, ...alternatives])
      .map(word => ({ word, papers: supporting.filter(paper => matchesContribution(paper, word, requiresAny)) }))
      .filter(candidate => candidate.papers.length >= minimumIndependentPapers);
    return { terms, requiresAny };
  }
  const needsMorePapers = ({ term }: { term: string }) => !verifiedRule(term).terms.length;
  const priorities = new Set([interestTerms[0], ...[...referenceTerms.values()].map(terms => terms[0])].filter(Boolean).map(folded));
  const archiveTerms = report.queryTerms.filter(term =>
    (referencesFor(term).length || normalized.has(folded(term))) && needsMorePapers({ term }));
  archiveTerms.sort((a, b) => Number(priorities.has(folded(b))) - Number(priorities.has(folded(a))));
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
    return rankCandidates(pool, query.terms, query.context, query.requiresAny, new Set(query.citedTitles.map(folded)));
  };
  let pool = uniquePapers([...local, ...history]);
  let indexed: SetupPaper[] = [];
  const shortlisted = new Map<string, ReturnType<typeof rankSetupPapers>>();
  async function reviewArchive(queryGroup: typeof queries, recalled?: Map<string, SetupPaper[]>) {
    const reviews: ReviewBatch = [];
    for (const query of queryGroup) {
      const { term, terms: aliases } = query;
      const earlier = shortlisted.get(term) ?? [];
      const distinct = distinctPaperFilter([...papers, ...recentFor(term), ...earlier.map(({ paper }) => paper)]);
      const plan = referencePlans.get(term);
      const samplePool = !recalled ? pool : plan ? uniquePapers([...referencePlans].flatMap(([key, other]) =>
        compactTerm(other.label) === compactTerm(plan.label) ? recalled.get(key) ?? [] : [])) : recalled.get(term) ?? [];
      const scores = rank(samplePool, query)
        .filter(({ paper }) => distinct(paper)).slice(0, shortlistLimit);
      shortlisted.set(term, [...earlier, ...scores]);
      if (scores.length) reviews.push({ term, aliases, candidates: scores.map(({ paper }) => paper) });
    }
    await reviewCandidates(reviews, 'archive');
  }
  async function recallOpenAlex(queryGroup: Pick<(typeof queries)[number], 'term' | 'terms' | 'requiresAny'>[]) {
    const online = sources.onlineIndex;
    const recalled = new Map<string, SetupPaper[]>();
    if (!online) return recalled;
    for (let start = 0; start < queryGroup.length; start += 3) {
      const results = await Promise.all(queryGroup.slice(start, start + 3).map(async ({ term, terms, requiresAny }) =>
        [term, await online(terms, requiresAny).catch(() => [])] as const));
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
  if (incompleteReview.size) report.warnings.push('部分不限日期的论文结果未完成相关性核验。');
  const archivePapers = uniquePapers([...approvedArchive.values()].flat());
  const relatedPapers = uniquePapers([...recentPapers, ...archivePapers]);
  const candidates = report.queryTerms.flatMap(term => {
    const { terms: verified, requiresAny } = verifiedRule(term);
    if (!verified.length) return [];
    const label = topicLabel(term);
    const rule = { terms: verified.map(candidate => candidate.word), requiresAny };
    const supporting = verified[0].papers;
    const ids = new Set(supporting.map(paper => setupPaperId(paper.id)));
    const fromInput = explicit.has(folded(term));
    const references = referencesFor(term).length;
    const matched = recentFor(term).filter(paper => ids.has(setupPaperId(paper.id))).filter(distinctPaperFilter([]));
    const rssHits = matched.filter(paper => rssIds.has(paper.id.replace(/v\d+$/, ''))).length;
    const historical = matched.filter(paper => historyIds.has(paper.id.replace(/v\d+$/, ''))).length;
    const fromInterest = normalized.has(folded(term));
    const archive = (approvedArchive.get(term) ?? []).filter(paper => ids.has(setupPaperId(paper.id))).filter(distinctPaperFilter(matched)).length;
    const archiveSearch = archiveSearches.get(term);
    const archiveIncomplete = archiveSearch?.failed || incompleteReview.has(term);
    const independent = supporting.length;
    const reviewed = Math.max(independent, (reviewedPapers.get(term) ?? [])
      .filter(paper => matchesContribution(paper, verified[0].word, requiresAny)).filter(distinctPaperFilter(papers)).length);
    const compared = referencePlans.has(term) ? [...referencePlans.values()].filter(plan => compactTerm(plan.label) === compactTerm(label)).length : 1;
    const validated = independent >= minimumIndependentPapers;
    const aliases = aliasesFor(term).filter(alias => compactTerm(alias) !== compactTerm(label));
    const verifiedAliases = aliases.filter(alias => keywordPattern.test(alias)
      && verified.some(candidate => compactTerm(candidate.word) === compactTerm(alias)));
    return [{ term: label, fromInput, fromInterest, authorProvided: authorTerms.has(folded(term)), samples: references,
      aliases, verifiedAliases, rule,
      rss: rssHits, historical, archive, archiveIncomplete, independent, reviewed, compared, validated }];
  });
  const winners = new Map<string, typeof candidates[number]>();
  for (const candidate of candidates) {
    const key = compactTerm(candidate.term);
    const prior = winners.get(key);
    const difference = prior ? candidate.independent * prior.reviewed - prior.independent * candidate.reviewed : 0;
    if (!prior || difference > 0 || (difference === 0 && candidate.independent > prior.independent)) winners.set(key, candidate);
  }
  const keywords = [...winners.values()];
  const sourcePapers = uniquePapers([...papers, ...relatedPapers]);
  const scopes: SetupDiscoveryScope[] = [
    ...interestTerms.map((term, index): SetupDiscoveryScope => {
      const pinned = snapshot.repositories.filter(item => setupTermMatch(term, item.repository.split('/')[0])
        || setupTermMatch(term, item.repository.split('/')[1])).slice(0, 3);
      const qualifier = pinned.find(item => folded(term).startsWith(item.repository.split('/')[0].toLowerCase() + ' '));
      const changeTerm = qualifier ? term.slice(qualifier.repository.indexOf('/') + 1) : term;
      const projects = unique([...pinned.map(item => item.repository), ...(interestRepositories.get(term) ?? [])]).slice(0, 3);
      return { id: index ? 'interest:' + index : 'interest', title: '兴趣方向 · ' + term,
        terms: distinctTerms([term, ...aliasesFor(term)]), context: contextFor(term),
        changeSearch: { term: changeTerm, repositories: projects },
        verifiedPapers: uniquePapers([...recentFor(term), ...(approvedArchive.get(term) ?? [])]) };
    }),
    ...papers.flatMap((paper): SetupDiscoveryScope[] => {
      const topics = referenceTopics.get(paper.id) ?? [];
      if (!topics.length) return [{ id: paper.id, title: paper.title, paper, terms: [] }];
      return topics.map((topic, index) => ({
        id: index ? paper.id + ':topic:' + index : paper.id,
        title: topics.length > 1 ? topic.term + ' · ' + paper.title : paper.title, paper,
        context: unique([...winners.get(compactTerm(topic.term))?.rule.requiresAny ?? [], ...discoveryContext.get(paper.id) ?? []]),
        implementations: topic.implementations,
        terms: distinctTerms([topic.term, ...topic.implementations, ...topic.aliases]),
      }));
    }),
  ];
  sources.onProgress?.('核对关联项目和社媒账号');
  const discovery = await discoverSetupSources(scopes, read, relatedPapers, now, searchGitHub);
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
      authors: byline, paper, abstract: paper.abstract.slice(0, 900) });
    const matchingTerms = report.queryTerms.filter(term =>
      [...(approvedArchive.get(term) ?? []), ...recentFor(term)].some(match => setupPaperId(match.id) === setupPaperId(paper.id)))
      .map(topicLabel);
    const reference = referenceIds.has(paper.id.replace(/v\d+$/, ''));
    const ids = scopes.filter(scope => reference ? scope.paper?.id === paper.id
      : scope.verifiedPapers?.some(match => setupPaperId(match.id) === setupPaperId(paper.id)) || scope.terms.some(term => matchingTerms.includes(term)))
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
  const rankings = await Promise.allSettled(groups.map(async group => {
    const groupWorks = new Map(group.works.map(work => {
      const item = works.get(folded(work.title)) ?? work;
      return [folded(item.url), item] as const;
    }));
    const ranking = await model(
        'Rank candidates for the supplied focus. Use its keywords and aliases to establish relevance, in their stated technical context. '
        + 'Treat implementation phrases and the technical context as requirements on what the candidate implements whenever they are supplied. '
        + 'Reject candidates that only match a broad keyword while using a materially different computational model or compilation target. '
        + 'A project must implement a substantially relevant technique in the same technical context. For example tensor sharding for model training excludes '
        + 'database auto-sharding, and compilation to verified dataflow excludes verified compilers with unrelated targets. '
        + 'An established upstream system can implement the same technique without matching the paper title or experimental setup. '
        + 'Prefer canonical upstream projects and keep directly documented implementations ahead of a general project with only a related pull request. Treat stars and forks as secondary signals. '
        + 'Use the project description, documentation, or a merged pull request to establish what is implemented. A matching name alone is insufficient. '
        + 'Exclude lists of papers, tutorials, and repositories that only visualize, wrap or mention the method. List up to '
        + projectLimit + ' repositories for this focus, best supported first. '
        + 'Use the works list to select closely related papers and their authors. Cite counts only after checking relevance. Never infer social handles. '
        + 'Copy exact repo, paper URL and author names. Return JSON with string arrays: {"repositories":[],"works":[],"authors":[]}.',
        { keywords: group.terms, focus: { id: group.id, terms: group.terms, context: group.context, implementations: group.implementations },
          repositories: group.repositories.map(({ readme, ...repo }) => ({ ...repo, clueIds: [group.id] })),
          works: [...groupWorks.values()].map(({ title, url, abstract, year, citations, authors }) =>
            ({ title, url, abstract: abstract?.slice(0, 900), year, citations,
              authors: unique([...authors.slice(0, 7), ...authors.slice(-2)].map(author => author.name)) })) });
    const result = ranking as { repositories?: unknown[]; works?: unknown[]; authors?: unknown[] } | undefined;
    assert(Array.isArray(result?.repositories) && Array.isArray(result.works) && Array.isArray(result.authors), '模型未返回可用的筛选结果。');
    const names = (values: unknown[], field: string) => suggestionList(values.map(item => item && typeof item === 'object'
      ? (item as Record<string, unknown>)[field] : item));
    const repositories = new Set(group.repositories.map(repo => folded(repo.repository)));
    const ranked = names(result.repositories, 'repository').filter(repo => repositories.has(folded(repo)));
    const projects = unique([...(group.documented ? [group.documented.repository] : []), ...ranked]).slice(0, projectLimit);
    const publications = names(result.works, 'url').flatMap(url => groupWorks.get(folded(url)) ?? []);
    return { group, projects, publications, authors: names(result.authors, 'name') };
  }));
  const failedRanking = new Set<string>();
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
  if (failedRanking.size) report.warnings.push('部分线索的联网候选未完成相关性核验。');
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
  const socialRead = setupDiscoveryReader(read, AbortSignal.timeout(18_000));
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
  const members = setupProjectAccounts(projectsToCheck, socialRead);
  const [foundAuthors, memberDiscovery] = await Promise.all([authorsWithAccounts, members]);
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
  const discoveryCoverage = clues.map((clue, index) => ({ ...clue, queried: discovery[index].queried,
    partial: discovery[index].partial || failedRanking.has(clue.id) || incompleteSocialClues.has(clue.id),
    projects: visibleProjects.filter(repo => repo.clueIds.includes(clue.id)).length,
    accounts: socialAccounts.filter(account => account.clueIds.includes(clue.id)).length }));
  const archiveCoverage = queries.map(query => {
    const { term } = query;
    const distinct = distinctPaperFilter([...papers, ...recentFor(term)]);
    const recalled = rank(pool, query).filter(({ paper }) => distinct(paper)).length;
    const candidates = shortlisted.get(term)?.length ?? 0;
    const pending = incompleteReview.get(term) ?? 0;
    const plan = referencePlans.get(term);
    const label = plan && [...referencePlans.values()].some(item => item !== plan && item.label === plan.label)
      ? plan.label + ' · ' + [plan.rule.keyword, ...plan.rule.requiresAny].join(' + ') : topicLabel(term);
    return { term: label, recalled, shortlisted: candidates, reviewed: candidates - pending,
      verified: approvedArchive.get(term)?.length ?? 0, pending, remoteFailed: Boolean(archiveSearches.get(term)?.failed) };
  });
  const paperScores = Object.fromEntries(relatedPapers.map(paper => [paper.id,
    Math.max(0, ...[...shortlisted.values()].flatMap(scores => scores.filter(item => item.paper.id === paper.id).map(item => item.score)),
      ...[...recentRanked.values()].flatMap(list => list.filter(item => item.paper.id === paper.id).map(item => item.score)))]));
  return { ...report, queryTerms: unique(report.queryTerms.map(topicLabel)), searchTerms: unique([...report.searchTerms, ...queries.flatMap(query => query.terms)]),
    keywords, suggestedRepositories: visibleProjects, socialAccounts, discoveryCoverage, archiveCoverage,
    relatedPapers: relatedPapers.sort((a, b) => paperScores[b.id] - paperScores[a.id]),
    paperScores, archiveRequests: archiveResults.length, indexedCount: uniquePapers(indexed).length,
    indexedPaperIds: unique(indexed.map(paper => setupPaperId(paper.id))),
    relatedWorks, archivePaperIds: archivePapers.map(paper => paper.id),
    rssDates: saved.filter(batch => batch.date >= report.month.from && batch.date <= today).map(batch => batch.date),
    suggestedCategories: report.sampleCategories.filter(code => supportedCategories.has(code)),
  };
}

type SetupAnalysis = Awaited<ReturnType<typeof analyzeSetupBatch>>;

export async function analyzeSetup(snapshot: ReturnType<typeof setupSnapshot>, selection: ReturnType<typeof setupSelection>,
  model: SetupModel, read: typeof readHtml = readHtml, now = new Date(), sources: SetupSources = {}): Promise<SetupAnalysis> {
  const inputs = setupInterestInputs(selection.interests);
  let progress = sources.onProgress;
  const searchGitHub = setupGitHubSearchReader(read, () => progress?.('等待 GitHub 检索额度'));
  if (inputs.length <= setupBatchSize) return analyzeSetupBatch(snapshot, selection, model, read, now, sources, searchGitHub);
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
        model, read, now, { ...sources, onProgress: progress }, searchGitHub);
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
  const keywords = combine(across(result => result.keywords), item => folded(item.term), (prior, item) => {
    const strongest = item.independent > prior.independent ? item : prior;
    const sameRule = paperTopicRuleKey(prior.rule) === paperTopicRuleKey(item.rule);
    return { ...strongest, aliases: sameRule ? unique([...prior.aliases, ...item.aliases]) : strongest.aliases,
      samples: Math.max(prior.samples, item.samples) };
  });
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
    warnings: unique([...across(result => result.warnings), ...failures]),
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
  return keywords.flatMap(item => {
    if (item.validated !== true || !Number.isSafeInteger(item.independent) || item.independent < minimumIndependentPapers) return [];
    if (item.rule === undefined) return keywordPattern.test(item.term) ? [item] : [];
    const term = item.term.trim();
    if (!term || term.length > 180 || /[\r\n]/.test(term) || !ruleWords(item.rule?.terms) || !ruleWords(item.rule?.requiresAny)) return [];
    try {
      const { terms, requiresAny } = paperTopicRules(new URLSearchParams({ terms: item.rule.terms.join('\n'), requiresAny: item.rule.requiresAny.join('\n') }));
      return [{ ...item, term, rule: { terms, requiresAny } }];
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      return [];
    }
  });
}

export function readSetupDraft(db: DatabaseSync) {
  const row = db.prepare('SELECT job_id, form, analysis_json FROM collection_setup_draft WHERE id = 1').get();
  if (!row) return undefined;
  const analysis = JSON.parse(String(row.analysis_json)) as SetupAnalysis;
  analysis.keywords = verifiedSetupKeywords(analysis.keywords);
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

export function applySetup(db: DatabaseSync, form: URLSearchParams) {
  return transaction(db, () => {
    const snapshot = setupSnapshot(db);
    assert(form.get('version') === snapshot.version, '采集设置已变化，请刷新后重新确认。');
    const draftId = form.get('setupDraft');
    const draft = draftId ? readSetupDraft(db) : undefined;
    if (draftId) assert(draft?.id === draftId, '这份建议已更新或已应用，请查看当前建议。');
    // The current form can display an older saved analysis with today's snapshot version.
    const canRestoreTopic = !draft || draft.form.get('snapshotVersion') === snapshot.version;
    const selection = setupSelection(snapshot, form);
    if (selection.keywords.length) assert(draft, '请先分析并验证，再应用关键词。');
    const verified = new Map(draft?.analysis.keywords.map(keyword => [folded(keyword.term), keyword]));
    const selectedKeywords = selection.keywords.map(term => {
      const keyword = verified.get(folded(term));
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
    for (const item of snapshot.authors) if (selection.authors.includes(item.id)) authorToggle.run(1, item.id);
    const repositoriesByKey = new Map(snapshot.repositories.map(item => [folded(item.repository), item.repository]));
    for (const item of selection.newRepositories) {
      const repository = githubRepository(item);
      assert(repository, '仓库须填写 GitHub 链接或 owner/repo。');
      const key = folded(repository);
      const existing = repositoriesByKey.get(key);
      if (existing) repoToggle.run(1, existing);
      else repositoriesByKey.set(key, saveTrackedRepository(db, new URLSearchParams({ repository, enabled: '1' })));
    }
    for (const { value, kind } of newAccounts) {
      const [name, x, extra] = value.split('|').map(part => part.trim());
      assert(name && x && !extra, '新增关注对象需要名称和 X 用户名。');
      const current = snapshot.authors.find(author => author.identities.some(identity => identity.namespace === 'x'
        && folded(identity.value) === folded(x.replace(/^@/, ''))));
      if (current) authorToggle.run(1, current.id);
      else saveWatchTarget(db, new URLSearchParams({ kind, name, x, enabled: '1' }));
    }
    const rules = db.prepare(`INSERT INTO paper_topic_setting (topic_id,rules_json) VALUES (?,?)
      ON CONFLICT(topic_id) DO UPDATE SET rules_json=excluded.rules_json
      WHERE ? = 1 OR json_extract(paper_topic_setting.rules_json, '$.enabled') <> 0`);
    const ruleAt = db.prepare('SELECT rules_json FROM paper_topic_setting WHERE topic_id = ?');
    const existingRuleKeys = new Set([...snapshot.topics, ...snapshot.extraTopics].map(paperTopicRuleKey));
    const topicLabels = new Map(db.prepare('SELECT id,label FROM topic').all().map(row => [String(row.id), String(row.label)]));
    const labelKeys = new Set([...topicLabels.values()].map(folded));
    const knownTopics = snapshot.extraTopics.filter(topic => !topic.requiresAny?.length);
    const knownTerms = new Set(knownTopics.flatMap(topic => topic.terms.map(folded)));
    function saveKeywords(terms: string[], label: string, requiresAny: string[] = []) {
      const rule = paperTopicRules(new URLSearchParams({ terms: terms.join('\n'), requiresAny: requiresAny.join('\n') }));
      const key = paperTopicRuleKey(rule);
      if (existingRuleKeys.has(key)) return;
      db.prepare("INSERT INTO topic (id,parent_id,label) VALUES (?, NULL,'研究兴趣') ON CONFLICT(id) DO NOTHING").run(setupPaperTopic);
      const identity = rule.requiresAny.length ? key : rule.terms.map(folded).sort();
      const baseId = setupPaperTopic + '/' + hash(identity).slice(0, 16);
      let id = baseId;
      // A direction can be edited after its ID was derived from the original terms.
      for (let suffix = 2; ; suffix++) {
        const previous = ruleAt.get(id);
        if (!previous || paperTopicRuleKey(JSON.parse(String(previous.rules_json))) === key) break;
        id = baseId + '-' + suffix;
      }
      if (!topicLabels.has(id)) {
        const stem = label.slice(0, 36).trimEnd();
        let distinctLabel = stem;
        for (let suffix = 2; labelKeys.has(folded(distinctLabel)); suffix++) {
          const marker = '（' + suffix + '）';
          distinctLabel = stem.slice(0, 36 - marker.length).trimEnd() + marker;
        }
        db.prepare('INSERT INTO topic (id,parent_id,label) VALUES (?,?,?)').run(id, setupPaperTopic, distinctLabel);
        topicLabels.set(id, distinctLabel);
        labelKeys.add(folded(distinctLabel));
      }
      rules.run(id, JSON.stringify(rule), Number(canRestoreTopic));
      existingRuleKeys.add(key);
    }
    const newTerms: string[] = [];
    for (const keyword of selectedKeywords) {
      const { term } = keyword;
      if (keyword.rule) {
        saveKeywords(keyword.rule.terms, term, keyword.rule.requiresAny);
        continue;
      }
      const aliases = suggestionList(keyword.verifiedAliases).filter(alias => keywordPattern.test(alias) && folded(alias) !== folded(term)).slice(0, 2);
      if (aliases.length) {
        const terms = unique([term, ...aliases]);
        if (!knownTopics.some(topic => terms.every(word => topic.terms.some(saved => folded(saved) === folded(word))))) {
          saveKeywords(terms, term);
        }
      } else if (!knownTerms.has(folded(term))) newTerms.push(term);
    }
    if (newTerms.length) saveKeywords(newTerms, selection.interests || newTerms[0]);
    db.prepare('INSERT INTO collection_setup VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET arxiv_categories_json=excluded.arxiv_categories_json,interests=excluded.interests')
      .run(JSON.stringify(unique([...snapshot.categories, ...categoryCodes.flatMap(code => code ?? [])])), selection.interests);
    if (draftId) db.prepare('DELETE FROM collection_setup_draft WHERE job_id = ?').run(draftId);
  });
}
