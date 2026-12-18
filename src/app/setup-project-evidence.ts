import { folded } from '../core/search.js';

type Document = { excerpt: string; readme: string; changes?: { title: string }[] };

// Compare visible prose, keeping technical punctuation (C++, flags, etc.).
function visibleText(text: string) {
  return text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\x60([^\x60\n]+)\x60/g, '$1').trim();
}

export function projectPassages(repo: Document, index: number) {
  const sources = [repo.excerpt, ...(repo.changes ?? []).map(change => change.title),
    ...repo.readme.split(/(?<=[.!?])\s+(?=[A-Z#*])|(?=##\s)/)];
  const passages = [...new Set(sources.map(visibleText).filter(text => folded(text).length >= 8))];
  return Object.fromEntries(passages.map((text, i) => ['R' + (index + 1) + '.' + (i + 1), text]));
}

export function matchesProjectEvidence(repo: Document & { passages: Record<string, string> },
  choice: Record<string, unknown>) {
  if (choice.evidenceId !== undefined) {
    return typeof choice.evidenceId === 'string' && Object.hasOwn(repo.passages, choice.evidenceId);
  }
  // Older responses quote prose. Require every span in order in one source.
  if (typeof choice.evidence !== 'string') return false;
  const spans = folded(visibleText(choice.evidence)).split(/\s+(?:\.{3}|…)\s+/);
  if (spans.some(span => span.length < 8)) return false;
  return [repo.excerpt, repo.readme, ...(repo.changes ?? []).map(change => change.title)].some(source => {
    const text = folded(visibleText(source));
    let offset = 0;
    return spans.every(span => {
      const start = text.indexOf(span, offset);
      offset = start + span.length;
      return start >= 0;
    });
  });
}
