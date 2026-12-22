import type { SetupPaper } from '../collectors/arxiv-setup.js';
import { folded } from '../core/search.js';
import { paperTextEvidence, rankPaperTerms } from './paper-relevance.js';

export type KeywordReview = { term: string; aliases: string[]; candidates: SetupPaper[] };

// Preserve the complete abstract, including contributions described near the end.
// Papers shared by several searches are included and charged to the budget once.
export function keywordReviewBatches(samples: KeywordReview[], budget = 18_000) {
  const batches: KeywordReview[][] = [];
  let batch: KeywordReview[] = [];
  const included = new Set<string>();
  let size = 0;
  for (const sample of samples) {
    let part: KeywordReview | undefined;
    for (const paper of sample.candidates) {
      const length = paper.title.length + paper.abstract.length;
      if (batch.length && ((!part && batch.length >= 3) || (!included.has(paper.id) && size + length > budget))) {
        batches.push(batch);
        batch = [];
        part = undefined;
        included.clear();
        size = 0;
      }
      if (!part) {
        part = { ...sample, candidates: [] };
        batch.push(part);
      }
      part.candidates.push(paper);
      if (!included.has(paper.id)) size += length;
      included.add(paper.id);
    }
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function groundedReview(paper: SetupPaper, quote: string, terms: string[], context: string[]) {
  if (quote.length < 8) return false;
  if (folded(paper.title).includes(quote)) return true;
  const evidence = paperTextEvidence(paper);
  // For paraphrases, the model may cite a contribution that describes the work
  // differently from its title. A background-only excerpt cannot justify it.
  if (evidence[1].sections.some(sentence => folded(sentence).includes(quote))) return true;
  // Follow a named system introduced by the authors into a later sentence
  // describing its implementation. Do not treat a baseline as their system.
  for (const sentence of evidence[2].sections) {
    if (!folded(sentence).includes(quote)) continue;
    const name = /^([A-Z][A-Za-z0-9_-]{2,}) (?:extends|implements|introduces|enables|supports|optimizes|generates|compiles|handles)\b/.exec(sentence)?.[1];
    if (name && evidence[1].sections.some(own => own.match(/\bwe (?:propose|present|introduce|develop|build|design) ([A-Za-z0-9_-]+)\b/i)?.[1] === name)) return true;
  }
  return rankPaperTerms(evidence, terms, context, {
    requireTechnicalEvidence: true,
    acceptSection: sentence => folded(sentence).includes(quote)
      && !/^(?:prior|previous|earlier|related|existing) (?:work|approaches|methods|research|studies)\b/i.test(sentence),
  }).score > 0;
}

export function reviewPassages(paper: SetupPaper, terms: string[], context: string[]) {
  const sections = paperTextEvidence(paper).flatMap(group => [...group.sections]);
  return Object.fromEntries(sections.flatMap((text, i) => groundedReview(paper, folded(text), terms, context)
    ? [[paper.id + '#' + (i + 1), text]] : []));
}

export function keywordDecision(paper: SetupPaper, decision: unknown, terms: string[], context: string[],
  passages?: Record<string, string>) {
  if (!decision || typeof decision !== 'object') return;
  const { related, evidence, reason, evidenceId } = decision as Record<string, unknown>;
  if (typeof related !== 'boolean' || typeof reason !== 'string' || !reason.trim()) return;
  const source = evidenceId === undefined ? evidence
    : typeof evidenceId === 'string' && passages && Object.hasOwn(passages, evidenceId) ? passages[evidenceId] : undefined;
  const quote = typeof source === 'string' ? folded(source) : '';
  if (related && !groundedReview(paper, quote, terms, context)) return;
  return { related, evidence: quote, reason: reason.trim() };
}
