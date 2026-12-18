import type { SetupPaper } from '../collectors/arxiv-setup.js';
import { hash } from '../core/json.js';
import { githubRepository } from '../core/paper-code.js';
import { folded } from '../core/search.js';
import { paperTopicRuleKey } from './paper-interests.js';
import { hasAcceleratorKernelEvidence, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { setupTermMatch } from './setup-discovery.js';

export function unique(values: string[]) {
  const seen = new Set<string>();
  return values.filter(value => !seen.has(folded(value)) && seen.add(folded(value)));
}

export const keywordPattern = /^[a-z0-9][a-z0-9 .+/_-]{0,64}$/i;

export const isAcceleratorKernel = (title: string, abstract: string) => hasAcceleratorKernelEvidence(paperTextEvidence({ title, abstract }));
export const matchesContribution = (paper: { title: string; abstract: string }, term: string, requiresAny: string[] = []) =>
  rankPaperTerms(paperTextEvidence(paper), [term], requiresAny, { requireTechnicalEvidence: true }).score >= 8;

export const matchesQuotedRule = (paper: SetupPaper, keyword: string, context: string[], quotes: string[]) =>
  quotes.length > 0 && rankPaperTerms(paperTextEvidence(paper), [keyword], context, {
    requireTechnicalEvidence: true, acceptSection: section => quotes.some(quote => folded(section).includes(quote)),
  }).score > 0;

export const compactTerm = (term: string) => folded(term).replace(/[\s-]+/g, '');

export function suggestionList(values: unknown) {
  return Array.isArray(values) ? unique(values.slice(0, 100)
    .flatMap(value => typeof value === 'string' && value.trim().length <= 180 ? [value.trim()] : []).filter(Boolean)) : [];
}


type KeywordHint = { keyword: string; requiresAny: string[] };
type InterestHint = { term?: unknown; rules?: unknown; rule?: unknown; aliases?: unknown; repositories?: unknown };
export type SetupTopicSuggestions = { categories?: unknown; interestKeywords?: unknown; interestAliases?: Record<string, unknown>;
  interestRepositories?: Record<string, unknown>; interestTopics?: Record<string, InterestHint> };

export type ReferenceTopic = { term: string; method?: string; rules: KeywordHint[]; aliases: string[]; implementations: string[] };

const maxReferenceTopics = 4;
const maxReferenceRules = 6;
export const referenceTopicInstructions =
  'For each exact paper ID, identify up to four materially different contributions worth following across multiple papers. '
  + 'Identify the primary technical problem first. Treat solvers, routing, knowledge reuse and evaluation procedures as supporting mechanisms '
  + 'unless the paper explicitly presents independent advances to those mechanisms. Do not promote them to standalone research directions. '
  + 'For a title of the form "X with Y" or "X via Y", follow X. Keep Y only in a rule paired with the technical object of X. '
  + 'Keep a narrow paper focused if it really has only one contribution. '
  + 'Use the shortest established name for the research problem, system being built, or compilation target, even if the wording is absent from the paper. '
  + 'A single word is valid when specific. Keep a domain qualifier when the bare term would match unrelated fields. '
  + 'Remove details about the specific granularity, solver, validation method, and experiment from the topic label. '
  + 'For example, a study of per-tensor sharding search with symbolic dynamic programming belongs under "tensor sharding". '
  + 'A verified compiler for distributed architectures belongs under "compilation for distributed architectures". '
  + 'Use collection-level labels and retain method details when they distinguish a contribution. '
  + 'For each topic, extract two to four distinct complete search rules together from the original title and contribution sentences. '
  + 'Include the shortest specific problem phrase from the title as its own rule, even when a longer phrase describes the experiment. '
  + 'Use different technical objects, mechanisms or useful scopes to retrieve papers each rule would miss. '
  + 'Each rule pairs a reusable technical noun or noun phrase in keyword with its technical object or domain in requiresAny. '
  + 'Put one context per rule. Test distinct contexts as separate rules even when they use the same keyword. '
  + 'Also return method, the shortest exact multiword phrase from the title or contribution sentences that names what the work does, '
  + 'without the project name, hardware vendor, or benchmark. Include a rule for that method so it can find related work across platforms. '
  + 'For example, a study of collaborative agentic kernel evolution for an NPU should try "kernel evolution" across GPU and NPU work. '
  + 'A generic object paired only with a device class (such as "kernel" AND "NPU") describes the deployment, not the method. '
  + 'Prefer rules describing the method or task. Use platform constraints when they are intrinsic to the contribution, not simply because the experiments use that hardware. '
  + 'If the contribution is specific to an accelerator platform, SDK or DSL, also test a separate scoped rule. '
  + 'A named platform such as CANN, Ascend or AscendC can be the keyword or the context when paired with a concrete technique. '
  + 'Keep the actual platform name when the authors use it. A generic device class such as NPU is a separate scope. '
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
  + 'Use this structure: {"referenceTopics":{"paper ID":[{"term":"","method":"","rules":[{"keyword":"","requiresAny":[]}],"role":"problem","aliases":[],"implementations":[],"evidence":[]}]},"contextKeywords":{"paper ID":[]}}.';

function keywordHint(value: unknown, contextLimit = 2): KeywordHint | undefined {
  const hint = value as { keyword?: unknown; requiresAny?: unknown } | null;
  const keyword = typeof hint?.keyword === 'string' ? hint.keyword.trim() : '';
  if (!keywordPattern.test(keyword) || !Array.isArray(hint?.requiresAny)) return;
  const context = suggestionList(hint.requiresAny).filter(term => keywordPattern.test(term) && compactTerm(term) !== compactTerm(keyword));
  if (hint.requiresAny.length && !context.length) return;
  // Contexts are ORed. A word already in the keyword cannot narrow the match.
  return { keyword, requiresAny: context.some(term => setupTermMatch(keyword, term)) ? [] : context.slice(0, contextLimit) };
}

export function referenceRuleKey({ keyword, requiresAny }: KeywordHint) {
  const normalize = (term: string) => folded(term).replace(/[\s\p{Pd}]+/gu, ' ');
  const head = normalize(keyword);
  const context = requiresAny.map(normalize);
  return context.length === 1 ? JSON.stringify([head, context[0]].sort()) : paperTopicRuleKey({ terms: [head], requiresAny: context });
}


export function mergeReferenceTopics(topics: ReferenceTopic[]) {
  const grouped = new Map<string, ReferenceTopic>();
  for (const topic of topics) {
    const key = compactTerm(topic.term);
    const prior = grouped.get(key);
    if (!prior) {
      if (grouped.size < maxReferenceTopics) grouped.set(key, topic);
      continue;
    }
    const rules = new Map(prior.rules.map(rule => [referenceRuleKey(rule), rule]));
    for (const rule of topic.rules) {
      const key = referenceRuleKey(rule);
      if (!rules.has(key)) rules.set(key, rule);
    }
    grouped.set(key, { ...prior, method: prior.method ?? topic.method, rules: [...rules.values()].slice(0, maxReferenceRules),
      aliases: unique([...prior.aliases, ...topic.aliases]).slice(0, 2),
      implementations: unique([...prior.implementations, ...topic.implementations]).slice(0, 2) });
  }
  return [...grouped.values()];
}

const genericCodeObject = /^(?:kernels?|operators?|code|programs?)$/i;
const hardwarePlatform = /^(?:(?:nvidia|amd|ascend|huawei|intel|arm) )?(?:gpus?|npus?|cpus?|tpus?|fpgas?|accelerators?)$|^(?:cuda|rocm|cann|ascendc|ascend)$/i;
const methodCore = (term: string) => term.replace(/^(?:(?:collaborative|agentic|autonomous|multi[-\s]agent)\s+)+/i, '');

function deploymentOnlyPair(keyword: string, context: string) {
  return (genericCodeObject.test(keyword) && hardwarePlatform.test(context))
    || (hardwarePlatform.test(keyword) && genericCodeObject.test(context));
}

function deploymentOnlyPhrase(keyword: string) {
  const words = keyword.split(/[\s\p{Pd}]+/u);
  return words.slice(1).some((_, index) =>
    deploymentOnlyPair(words.slice(0, index + 1).join(' '), words.slice(index + 1).join(' ')));
}

function addNamedPlatformRules(paper: SetupPaper, topics: ReferenceTopic[]) {
  for (const platform of ['CANN', 'Ascend', 'AscendC']) {
    if (topics.some(topic => topic.rules.some(rule => [rule.keyword, ...rule.requiresAny]
      .some(term => setupTermMatch(term, platform))))) continue;
    for (const topic of topics) {
      const candidates = unique([topic.method ?? '', ...topic.rules.map(rule => rule.keyword), topic.term,
        ...topic.implementations, ...topic.aliases]).filter(term => term.includes(' ') && !setupTermMatch(term, platform));
      const keyword = candidates.find(term => matchesContribution(paper, term, [platform]));
      if (!keyword) continue;
      topic.rules.push({ keyword, requiresAny: [platform] });
      break;
    }
  }
}

const objectiveSeparator = /\s+(?:with|via|using|through|by means of)\s+/i;
function perObjectTarget(objective: string) {
  const core = /\bper[-\s\p{Pd}]([a-z]{3,}\s+[a-z]{3,}ing)\b/iu.exec(objective)?.[1];
  return core && folded(core);
}

export function groundedReferenceTopics(paper: SetupPaper, response: unknown): ReferenceTopic[] {
  const values = (response as { referenceTopics?: Record<string, unknown> })?.referenceTopics?.[paper.id];
  if (!Array.isArray(values)) return [];
  const source = [folded(paper.title), folded(paper.abstract)];
  const [objective, ...means] = paper.title.split(objectiveSeparator);
  const target = perObjectTarget(objective);
  const solverOnly = (word: string) => means.length > 0 && !setupTermMatch(objective, word)
    && means.some(part => setupTermMatch(part, word))
    && !paperTextEvidence(paper)[1].sections.some(sentence =>
      setupTermMatch(sentence.split(/\s+(?:with|via|using|through|by means of)\s+/i)[0], word));
  return mergeReferenceTopics(values.slice(0, 8).flatMap((value): ReferenceTopic[] => {
    const topic = value as { term?: unknown; method?: unknown; rules?: unknown; rule?: unknown; role?: unknown; aliases?: unknown;
      implementations?: unknown; evidence?: unknown } | null;
    if (typeof topic?.term !== 'string' || (topic.role !== 'problem' && topic.role !== 'target')) return [];
    const label = topic.term.trim();
    const term = target && folded(label).replace(/^per[-\s\p{Pd}]/u, '').replace(/ search$/, '') === target ? target : label;
    const key = compactTerm(term);
    if (!keywordPattern.test(term)) return [];
    if (solverOnly(term)) return [];
    const evidence = suggestionList(topic.evidence).map(folded).filter(span => span.length >= 7 && source.some(text => text.includes(span)));
    if (!evidence.length) return [];
    const supported = (keyword: string, context: string[] = []) =>
      matchesContribution(paper, keyword, context) || matchesQuotedRule(paper, keyword, context, evidence);
    const candidates = Array.isArray(topic.rules) ? topic.rules.slice(0, 6) : [topic.rule];
    const phrase = typeof topic.method === 'string' ? topic.method.trim() : '';
    const method = keywordPattern.test(phrase) && phrase.split(/\s+/).length > 1
      && supported(phrase) ? phrase : undefined;
    const sharedMethod = [method, ...candidates.map(candidate => keywordHint(candidate)?.keyword)].flatMap(word => {
      if (!word) return [];
      const part = methodCore(word);
      return part !== word && part.includes(' ') && supported(part) ? [part] : [];
    })[0];
    if (method) candidates.unshift({ keyword: method, requiresAny: [] });
    if (sharedMethod) candidates.unshift({ keyword: sharedMethod, requiresAny: [] });
    // A specific title phrase can be hidden inside every proposed longer rule.
    // Test it independently, using the same evidence threshold as all other rules.
    const narrower = term.includes(' ') && !generic(term) && setupTermMatch(objective, term)
      && candidates.some(candidate => {
        const rule = keywordHint(candidate, maxReferenceRules);
        return rule && compactTerm(rule.keyword) !== key && term.split(/\s+/).every(word =>
          [rule.keyword, ...rule.requiresAny].some(part => setupTermMatch(part, word)));
      });
    if (narrower) candidates.unshift({ keyword: term, requiresAny: [] });
    // Also test the technical object and operation when separated in a sentence.
    const pair = /^([a-z]{3,}) ([a-z]{3,}ing)$/i.exec(term);
    if (pair && setupTermMatch(objective, term) && !hardwarePlatform.test(pair[1]) && !generic(pair[1])) {
      candidates.splice(1, 0, { keyword: pair[2], requiresAny: [pair[1]] });
    }
    const grounded = candidates.map(candidate => {
      const rule = keywordHint(candidate, maxReferenceRules);
      if (!rule) return [];
      if (solverOnly(rule.keyword) && !rule.requiresAny.some(word => setupTermMatch(objective, word))) return [];
      const requiresAny = rule.requiresAny.filter(context => !deploymentOnlyPair(rule.keyword, context)
        && supported(rule.keyword, [context]));
      if (!rule.requiresAny.length && (genericCodeObject.test(rule.keyword) || deploymentOnlyPhrase(rule.keyword))) return [];
      if (rule.requiresAny.length ? !requiresAny.length : !supported(rule.keyword)) return [];
      return requiresAny.length ? requiresAny.map(context => ({ keyword: rule.keyword, requiresAny: [context] })) : [rule];
    });
    const seenRules = new Set<string>();
    const ordered = [...grounded.flatMap(group => group.slice(0, 1)), ...grounded.flatMap(group => group.slice(1))];
    const rules = ordered.filter(rule => {
      const key = referenceRuleKey(rule);
      return !seenRules.has(key) && seenRules.add(key);
    }).slice(0, maxReferenceRules);
    if (!rules.length) return [];
    const implementations = suggestionList(topic.implementations)
      .filter(phrase => keywordPattern.test(phrase) && phrase.split(/\s+/).length <= 4).slice(0, 2);
    return [{ term, method: sharedMethod ?? method, rules,
      aliases: suggestionList(topic.aliases).filter(alias => keywordPattern.test(alias) && compactTerm(alias) !== key).slice(0, 2),
      implementations }];
  }));
}

// Inspect both extraction passes together before adding a missing title rule.
// A granularity qualifier can leave only the reference itself in the results.
export function withTitleObjective(paper: SetupPaper, topics: ReferenceTopic[]) {
  const target = perObjectTarget(paper.title.split(objectiveSeparator)[0]);
  if (target && !generic(target.split(' ')[0]) && !deploymentOnlyPhrase(target) && matchesContribution(paper, target)) {
    const [object, operation] = target.split(' ');
    const pair = { keyword: operation, requiresAny: [object] };
    const standalone = { keyword: target, requiresAny: [] };
    const covered = new Set(topics.flatMap(topic => topic.rules.map(referenceRuleKey)));
    if (!covered.has(referenceRuleKey(pair)) && !covered.has(referenceRuleKey(standalone))) {
      return mergeReferenceTopics([{ term: target, aliases: [], implementations: [], rules: [standalone, pair] }, ...topics]);
    }
  }
  return topics;
}

export function needsReferenceAlternatives(topics: ReferenceTopic[]) {
  const coverage = new Set(topics.flatMap(topic => topic.rules.map(({ keyword, requiresAny }) =>
    referenceRuleKey({ keyword: methodCore(keyword), requiresAny: requiresAny.filter(context => !hardwarePlatform.test(context)) }))));
  return topics.length < 2 || coverage.size < 3;
}

const maxInterestRules = 4;
export const interestTopicInstructions =
  'In interestTopics use the exact input as key. Give each one English direction label and up to four independent rules: '
  + '{"term":"English topic","rules":[{"keyword":"technical phrase","requiresAny":["context phrase"]}],"aliases":[],"repositories":[]}. '
  + 'Prefer two to four complementary combinations for a broad topic. One is sufficient for a narrow topic. '
  + 'Keep the technical object and task, and any user-specified platform. The label organizes rules and is not searched. '
  + 'Use a keyword and one same-sentence context per rule. Use an empty requiresAny only for a specific standalone phrase. '
  + 'For example, for agent-assisted accelerator kernel development try coding agent with kernel, and kernel evolution as a separate rule. '
  + 'Avoid unqualified generic words, word-order swaps, plural variants, and hardware names paired only with an object. '
  + 'Put project discovery hints only in aliases and repositories. Do not use reference papers to invent new user interests. ';

const parsed = (hint?: InterestHint) => typeof hint?.term === 'string' && keywordPattern.test(hint.term.trim()) ? hint.term.trim() : '';
const legacyLabels = (hints: SetupTopicSuggestions) =>
  suggestionList(hints.interestKeywords).filter(term => keywordPattern.test(term)).slice(0, 5);

// Only resolve whole, unqualified terms. Preserve longer inputs and their scope.
export function infrastructureTerm(input: string) {
  return /^(?:巨核|mega[ -]?kernels?)$/i.test(input) ? 'megakernel' : undefined;
}

export function missingInterestInputs(inputs: string[], hints: SetupTopicSuggestions) {
  if (inputs.length === 1 && legacyLabels(hints).length) return [];
  return inputs.filter(input => !infrastructureTerm(input) && !parsed(hints.interestTopics?.[input]) && !keywordPattern.test(input));
}

type InterestGroup = {
  label: string; inputs: string[]; aliases: string[]; repositories: string[]; keys: string[];
};
type Plan = {
  label: string; rule?: KeywordHint; terms: string[]; aliases: string[]; acceleratorKernel: boolean;
  interest?: InterestGroup;
};

// Generic nouns need a methodological or technical context. Explicitly named
// platforms can still participate in a specific pair in either position.
const generic = (word: string) => genericCodeObject.test(word)
  || /^(?:agents?|models?|systems?|generation|optimization|optimisation|evolution|knowledge reuse|[cgnt]pus?|accelerators?)$/i.test(word);

function interestRules(hint: InterestHint) {
  const items = [...(Array.isArray(hint.rules) ? hint.rules.slice(0, 12) : []), hint.rule];
  const combinations = items.flatMap(item => {
    const rule = keywordHint(item, maxInterestRules);
    if (!rule) return [];
    if (!rule.requiresAny.length) return generic(rule.keyword) || deploymentOnlyPhrase(rule.keyword) ? [] : [[rule]];
    return [rule.requiresAny.filter(context => !deploymentOnlyPair(rule.keyword, context))
      .map(context => ({ keyword: rule.keyword, requiresAny: [context] }))];
  });
  return interleave(combinations);
}

function interleave<T>(items: T[][]) {
  const max = Math.max(0, ...items.map(row => row.length));
  return Array.from({ length: max }, (_, i) => items.flatMap(row => row.slice(i, i + 1))).flat();
}

// Prefer a supplied singular form only when the production matcher already
// covers its plural. Never infer a new term from a name ending in "s".
function distinctInterestRules(hints: InterestHint[]) {
  const candidates = interleave(hints.map(interestRules));
  const normalized = (term: string) => folded(term).replace(/[\s\p{Pd}]+/gu, ' ');
  const forms = new Map<string, string>();
  for (const { keyword, requiresAny } of candidates) {
    for (const term of [keyword, ...requiresAny]) forms.set(normalized(term), term);
  }
  const preferSingular = (term: string) => {
    const word = normalized(term);
    for (const ending of ['s', 'es']) {
      const singular = word.endsWith(ending) && forms.get(word.slice(0, -ending.length));
      if (singular && rankPaperTerms(paperTextEvidence({ title: word, abstract: '' }), [singular]).score) return singular;
    }
    return term;
  };
  const rules = new Map<string, { rule: KeywordHint; plurals: number }>();
  for (const candidate of candidates) {
    const rule = { keyword: preferSingular(candidate.keyword), requiresAny: candidate.requiresAny.map(preferSingular) };
    if (rule.requiresAny.some(term => normalized(term) === normalized(rule.keyword))) continue;
    const key = referenceRuleKey(rule);
    const plurals = Number(rule.keyword !== candidate.keyword)
      + Number(rule.requiresAny[0] !== candidate.requiresAny[0]);
    const prior = rules.get(key);
    if (!prior || prior.plurals > plurals) rules.set(key, { rule: candidate, plurals });
  }
  return [...rules.values()].slice(0, maxInterestRules).map(item => item.rule);
}

// IDs drive model decisions and per-rule evidence. Direction labels drive the
// project lookup and never replace the search terms of an explicit rule.
export function setupKeywordPlans(inputs: string[], hints: SetupTopicSuggestions, supplement: SetupTopicSuggestions | undefined,
  papers: SetupPaper[], topicsByPaper: Map<string, ReferenceTopic[]>) {
  const plans = new Map<string, Plan>();
  const interests: InterestGroup[] = [];
  const referenceTerms = new Map<string, string[]>();
  const labels = legacyLabels(hints);
  const grouped = new Map<string, { label: string; entries: { input: string; hint?: InterestHint }[] }>();
  let missing = 0;
  let unsupported = 0;
  for (const input of inputs) {
    const canonical = infrastructureTerm(input);
    const primary = hints.interestTopics?.[canonical ?? input] ?? hints.interestTopics?.[input];
    let hint = parsed(primary) ? primary : supplement?.interestTopics?.[input] ?? primary;
    if (canonical) {
      // A conflicting translation must not supply rules, aliases or repositories.
      const compatible = infrastructureTerm(parsed(hint)) === canonical;
      hint = { ...(compatible ? hint : {}), term: canonical };
      if (compatible && (hint.rules !== undefined || hint.rule !== undefined)) {
        hint.rules = [{ keyword: canonical, requiresAny: [] }, ...interestRules(hint)];
      }
    }
    const label = parsed(hint);
    const names = label ? [label] : inputs.length === 1 && labels.length ? labels
      : keywordPattern.test(input) ? [labels.find(term => folded(term) === folded(input)) ?? input] : [];
    if (!names.length) missing++;
    for (const name of names) {
      const key = compactTerm(name);
      const group = grouped.get(key) ?? { label: name, entries: [] };
      group.entries.push({ input: canonical ?? input, hint });
      grouped.set(key, group);
    }
  }
  const reserved = new Set<string>();
  function register(plan: Plan) {
    const group = compactTerm(plan.label);
    const key = reserved.has(group) ? 'search-' + hash([plan.label, plan.rule, plan.acceleratorKernel,
      Boolean(plan.interest)]).slice(0, 16) : plan.label;
    reserved.add(group);
    plans.set(key, plan);
    return key;
  }
  for (const { label, entries } of grouped.values()) {
    const aliases = unique(entries.flatMap(({ hint }) => suggestionList(hint?.aliases ?? hints.interestAliases?.[label])))
      .filter(alias => keywordPattern.test(alias) && !generic(alias) && compactTerm(alias) !== compactTerm(label)).slice(0, 2);
    const repositories = unique(entries.flatMap(({ hint }) => suggestionList(hint?.repositories ?? hints.interestRepositories?.[label])))
      .flatMap(value => githubRepository(value) ?? []).slice(0, 2);
    const interest: InterestGroup = { label, inputs: entries.map(entry => entry.input), repositories, aliases, keys: [] };
    interests.push(interest);
    const declared = entries.flatMap(({ hint }) => hint && (hint.rules !== undefined || hint.rule !== undefined) ? [hint] : []);
    // Give each distinct user input a chance before taking additional rules
    // from another input that normalized to the same direction.
    const candidates = declared.length ? distinctInterestRules(declared) : [undefined];
    if (!candidates.length) unsupported++;
    for (const rule of candidates) {
      const terms = rule ? [rule.keyword] : [label, ...aliases];
      const acceleratorKernel = isAcceleratorKernel([label, ...interest.inputs, rule?.keyword, ...rule?.requiresAny ?? []].join(' '), '');
      interest.keys.push(register({ label, terms, aliases, rule, acceleratorKernel, interest }));
    }
  }
  const referenceIds = new Map<string, string>();
  for (const [id, topics] of topicsByPaper) {
    const paper = papers.find(item => item.id === id);
    if (!paper) continue;
    const acceleratorKernel = isAcceleratorKernel(paper.title, paper.abstract);
    const expanded = topics.map(topic => ({ ...topic, rules: [...topic.rules] }));
    addNamedPlatformRules(paper, expanded);
    referenceTerms.set(id, expanded.flatMap(({ term: label, rules, aliases }) => rules.map(rule => {
      const identity = JSON.stringify([compactTerm(label), referenceRuleKey(rule), acceleratorKernel]);
      const existing = referenceIds.get(identity);
      if (existing) return existing;
      const key = register({ label, rule, terms: [rule.keyword], aliases, acceleratorKernel });
      referenceIds.set(identity, key);
      return key;
    })));
  }
  return { plans, interests, referenceTerms, missing, unsupported };
}
