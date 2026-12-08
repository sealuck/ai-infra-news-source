import type { SetupPaper } from '../collectors/arxiv-setup.js';
import { paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { setupTermMatch } from './setup-discovery.js';

const stopWords = new Set(['a', 'an', 'and', 'by', 'for', 'in', 'of', 'on', 'the', 'to', 'with']);
const tokens = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => !stopWords.has(word));
const stem = (word: string) => word.length > 4 ? word.replace(/(ing|ed|es|s)$/, '').replace(/e$/, '') : word;

function nearMatch(paper: SetupPaper, groups: string[][]) {
  const title = new Set(tokens(paper.title).map(stem));
  if (groups.some(words => words.every(word => title.has(word)))) return true;
  const abstract = tokens(paper.abstract).map(stem);
  return groups.some(words => abstract.some((word, offset) => words.includes(word) && words.every(token => {
    const position = abstract.indexOf(token, offset);
    return position >= 0 && position < offset + 18;
  })));
}

export function rankSetupPapers(papers: SetupPaper[], terms: string[], context: string[], citedTitles: Set<string>) {
  const contentWords = terms.map(term => [...new Set(tokens(term).map(stem))]).filter(words => words.length > 1);
  return papers.flatMap(paper => {
    const cited = citedTitles.has(paper.title.toLowerCase().replace(/\s+/g, ' ').trim());
    const match = rankPaperTerms(paperTextEvidence(paper), terms);
    const score = match.score || (contentWords.length && nearMatch(paper, contentWords) ? 4 : 0);
    if (!score && !cited) return [];
    const contextScore = Math.min(3, context.filter(term => setupTermMatch(paper.title + ' ' + paper.abstract, term)).length);
    return [{ paper, score: score + contextScore + (cited ? 5 : 0) }];
  }).sort((a, b) => b.score - a.score || a.paper.id.localeCompare(b.paper.id));
}
