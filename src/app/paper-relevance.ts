type PaperText = { title: string; abstract: string };
export const minimumIndependentPapers = 3;

const contribution = /\b(?:we (?:(?:thus|therefore|also|here|first) |are the first to )?(?:present|propose|introduce|develop|design|build|demonstrate|evaluate|investigate|show|find|report|provide|implement)|our (?:compiler|approach|method|framework|system|evaluation|results)|this (?:paper|work|study) (?:presents|proposes|introduces|develops|evaluates|investigates|demonstrates))\b/i;
const background = /^(?:existing|prior|previous|earlier|related) (?:work|works|studies|approaches|methods|systems|compilers|research)\b|\b(?:as a baseline|(?:compare|compared) (?:with|against|to))\b/i;
const compilerTerms = /\b(?:compilers?|compilation|compil(?:e|ed|es|ing))\b/i;
const representationTerms = /\bintermediate[\s\p{Pd}]+representations?\b/iu;
const compilerEvidence = [
  /\b(?:LLVM|MLIR|Clang|GCC|CompCert|Yosys|XLA|PJRT)\b/i,
  /\b(?:instruction (?:sets?|selection|scheduling)|register allocation|static single assignment|closure conversion|binary (?:lifting|rewriting|translation))\b/i,
  /\b(?:(?:machine|native|assembly) code|bytecode|(?:source|target|functional|programming|executable|kernel) languages?|(?:source|target) programs?|program transformations?)\b/i,
  /\b(?:(?:DL|deep learning|tensor) compilers?|compiler (?:correctness|optimizations?|passes?|backends?)|(?:optimization|lowering) passes?|(?:tensor|GPU) (?:programs?|kernels?)|statically[- ]scheduled accelerators?)\b/i,
  /\b(?:verified|retargetable|just[- ]in[- ]time|ahead[- ]of[- ]time) compilation\b/i,
];
const hasCompilerEvidence = (text: string) => compilerEvidence.some(pattern => pattern.test(text));
const acceleratorCode = /\b(?:GPUs?|NPUs?|TPUs?|FPGAs?|CUDA|ROCm|PTX|Ascend|AscendC|CANN|Triton|OpenCL|HIP|compiler[-\s\p{Pd}]+agent|accelerator kernels?)\b/iu;
const kernelArtifact = /\b(?:kernels?|operators?)\b/i;
const isBroadCompilerTerm = (term: string) => {
  const text = term.normalize('NFKC').trim();
  return compilerTerms.exec(text)?.[0] === text || representationTerms.exec(text)?.[0] === text;
};

function splitEvidence({ title, abstract }: PaperText, includeBackground = false) {
  const sentences = abstract.trim().replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  const ownWork = sentences.filter(sentence => contribution.test(sentence));
  return [
    { kind: 'title', score: 10, sections: [title] },
    { kind: 'contribution', score: 8, sections: ownWork },
    { kind: 'abstract', score: 6, sections: sentences.filter(sentence => !contribution.test(sentence)
      && (includeBackground || !ownWork.length || !background.test(sentence))) },
  ] as const;
}

// A replay tests the same objects against many different groups. Keep only
// the sentence split, never a decision made under a previous rule.
const evidenceByPaper = new WeakMap<PaperText, PaperText & { evidence: ReturnType<typeof splitEvidence> }>();
export function paperTextEvidence(paper: PaperText, includeBackground = false) {
  if (includeBackground) return splitEvidence(paper, true);
  const { title, abstract } = paper;
  if (!abstract) return splitEvidence(paper);
  const prior = evidenceByPaper.get(paper);
  if (prior && prior.title === title && prior.abstract === abstract) return prior.evidence;
  const evidence = splitEvidence(paper);
  evidenceByPaper.set(paper, { title, abstract, evidence });
  return evidence;
}

export function hasAcceleratorKernelEvidence([title, contribution]: ReturnType<typeof paperTextEvidence>) {
  const ownWork = [...title.sections, ...contribution.sections];
  return ownWork.some(section => acceleratorCode.test(section)) && ownWork.some(section => kernelArtifact.test(section));
}

// Repeated replays use the same non-global expressions for thousands of papers.
const phrasePatterns = new Map<string, RegExp>();
function phrasePattern(term: string) {
  const cached = phrasePatterns.get(term);
  if (cached) return cached;
  const phrase = term.normalize('NFKC').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[\s\p{Pd}]+/gu, '[\\s\\p{Pd}]+');
  const variants = /[a-z]{3,}$/i.test(term) && !/s$/i.test(term) ? '(?:s|es)?' : '';
  const pattern = new RegExp('(?:^|[^a-z0-9])' + phrase + variants + '(?=$|[^a-z0-9])', 'iu');
  if (phrasePatterns.size >= 1024) phrasePatterns.clear();
  phrasePatterns.set(term, pattern);
  return pattern;
}

export function rankPaperTerms(evidence: ReturnType<typeof paperTextEvidence>, terms: string[], context: string[] = [],
  { requireTechnicalEvidence = false, acceptSection }: { requireTechnicalEvidence?: boolean; acceptSection?: (section: string) => boolean } = {}) {
  const phrases = terms.map(term => ({ term, pattern: phrasePattern(term),
    requireCompilerEvidence: requireTechnicalEvidence && isBroadCompilerTerm(term) }));
  const qualifiers = context.map(phrasePattern);
  const requiresCompilerEvidence = phrases.some(phrase => phrase.requireCompilerEvidence);
  const [title, ownWork] = evidence;
  const compilerFocus = requiresCompilerEvidence && [...title.sections, ...ownWork.sections].some(section =>
    compilerTerms.test(section) || (representationTerms.test(section) && hasCompilerEvidence(section)));
  // A title may name the contribution without explaining its technical scope.
  const titleCorroborated = requiresCompilerEvidence && ownWork.sections.some(hasCompilerEvidence);
  const matches = new Set<string>();
  const rejectedCompilerTerms = new Set<string>();
  let strongest: (Pick<(typeof evidence)[number], 'kind' | 'score'> & { section: string }) | undefined;
  for (const { kind, score, sections } of evidence) {
    for (const section of sections) {
      if (acceptSection && !acceptSection(section)) continue;
      const text = section.normalize('NFKC');
      if (qualifiers.length && !qualifiers.some(pattern => pattern.test(text))) continue;
      for (const { term, pattern, requireCompilerEvidence } of phrases) {
        if (!pattern.test(text)) continue;
        if (requireCompilerEvidence && !hasCompilerEvidence(text) && !(kind === 'title' && titleCorroborated)) continue;
        if (requireCompilerEvidence && !compilerFocus) {
          rejectedCompilerTerms.add(term);
          continue;
        }
        matches.add(term);
        strongest ??= { kind, score, section };
      }
    }
  }
  return { score: strongest?.score ?? 0, evidence: strongest?.kind ?? null, section: strongest?.section, terms: [...matches],
    rejectedCompilerTerms: [...rejectedCompilerTerms] };
}

export const paperContributionCriterion = 'Judge relevance by what the paper itself develops, applies, evaluates, or technically analyzes. '
  + 'Use the full title and abstract, including equivalent wording. An incidental mention, field label, or baseline alone is insufficient.';
