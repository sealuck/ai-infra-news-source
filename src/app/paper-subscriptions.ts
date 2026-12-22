import type { DatabaseSync } from 'node:sqlite';
import { canonicalArxivCategory, manualArxivCategories } from './arxiv-categories.js';
import { folded } from '../core/search.js';
import type { PaperInterests } from './paper-interests.js';

export function paperTopicRuleKey({ terms, requiresAny = [], artifact }: Pick<PaperInterests['topics'][number], 'terms' | 'requiresAny' | 'artifact'>) {
  const canonical = (words: string[]) => [...new Set(words.map(folded))].sort();
  return JSON.stringify([canonical(terms), canonical(requiresAny), ...(artifact ? [artifact] : [])]);
}

type Evidence = { id: string; categories?: string[] };

// Keep evidence separate from the user's explicit subscriptions. Editing or
// pausing a rule must not pin its old categories to the next setup draft.
export function learnPaperCategories(db: DatabaseSync, ruleKey: string, papers: Evidence[], selected = false) {
  const manual = new Set(manualArxivCategories(db));
  const byCategory = new Map<string, Set<string>>();
  for (const { id, categories } of papers) {
    const base = /^(\d{4}\.\d{4,5})(?:v\d+)?$/.exec(id)?.[1];
    const primary = categories?.length && canonicalArxivCategory(categories[0]);
    // Cross-listed papers already reachable via a manual subscription do not
    // justify adding another feed.
    if (!base || !primary || categories?.some(code => manual.has(canonicalArxivCategory(code) ?? ''))) continue;
    const ids = byCategory.get(primary) ?? new Set<string>();
    ids.add(base);
    byCategory.set(primary, ids);
  }
  const insert = db.prepare('INSERT OR IGNORE INTO paper_rule_category VALUES (?,?,?)');
  for (const [category, ids] of byCategory) {
    if (!selected && ids.size < 2) continue;
    for (const id of ids) insert.run(ruleKey, category, id);
  }
}

export function effectivePaperCategories(db: DatabaseSync | undefined, policy: PaperInterests) {
  const categories = new Set(manualArxivCategories(db));
  if (!policy.channels.topics.enabled) return [...categories];
  const learned = db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='paper_rule_category'").get()
    ? db.prepare('SELECT DISTINCT category FROM paper_rule_category WHERE rule_key=? ORDER BY category') : undefined;
  for (const rule of policy.topics) {
    if (!rule.enabled) continue;
    // Bootstrap existing rules and installations without classified samples.
    for (const term of [...rule.terms, ...rule.requiresAny ?? []]) {
      if (/\b(?:auto[ -]?diff|(?:automatic|algorithmic) differentiation|(?:forward|reverse)[ -]mode AD)\b/i.test(term))
        categories.add('cs.MS');
    }
    for (const row of learned?.all(paperTopicRuleKey(rule)) ?? []) categories.add(String(row.category));
  }
  return [...categories];
}
