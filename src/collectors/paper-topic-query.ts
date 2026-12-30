import assert from 'node:assert/strict';
import { arxivApiQuery } from './arxiv-atom.js';

const utcDay = (value: string) => new Date(value).toISOString().slice(0, 10);
const utcMinute = (value: string) => new Date(value).toISOString().slice(0, 16).replace(/\D/g, '');

function advancedSearchUrl(groups: string[], lower: string, until: string, start: number, size: number) {
  // Advanced search includes the entire end date. The collector checks the
  // precise version timestamp against the issue cutoff after discovery.
  const params = new URLSearchParams({
    advanced: '', 'date-filter_by': 'date_range', 'date-date_type': 'submitted_date',
    'date-from_date': utcDay(lower), 'date-to_date': utcDay(until),
    order: '-submitted_date', abstracts: 'show', size: String(size), start: String(start),
  });
  for (const [index, term] of groups.entries()) {
    const prefix = 'terms-' + index + '-';
    params.set(prefix + 'field', 'all');
    params.set(prefix + 'term', term);
    params.set(prefix + 'operator', 'AND');
  }
  return 'https://arxiv.org/search/advanced?' + params;
}

export function topicSearchUrl(query: string, lower: string, until: string, start: number, size: number): string {
  return advancedSearchUrl([query], lower, until, start, size);
}

export function topicAtomUrl(query: string, lower: string, until: string, start: number, size: number): string {
  // Group the whole OR expression so the date filter applies to every phrase.
  // Qualified groups already contain the field prefixes and parentheses.
  const expression = query.startsWith('"') ? '(' + query.replace(/"[^"]+"/g, 'all:$&') + ')' : query;
  return arxivApiQuery({
    search_query: expression + ' AND submittedDate:[' + utcMinute(lower) + ' TO ' + utcMinute(until) + ']',
    sortBy: 'submittedDate', sortOrder: 'descending', start: String(start), max_results: String(size),
  });
}

export function qualifiedSearchUrl(query: string, lower: string, until: string, start: number, size: number): string {
  // arxivSearchPhrases repeats each keyword for title and abstract. Keep the
  // keyword and its required context in separate AND rows in the web form.
  const groups = query.split(') AND (').map(group => {
    const terms = [...group.matchAll(/(?:ti|abs):("[^"]+")/g)].map(match => match[1]);
    return [...new Set(terms)].join(' OR ');
  });
  assert(groups.length === 2 && groups.every(Boolean), 'Expected an arXiv keyword group and its context');
  return advancedSearchUrl(groups, lower, until, start, size);
}
