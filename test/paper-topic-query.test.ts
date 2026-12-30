import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arxivSearchPhrases } from '../src/collectors/arxiv-atom.js';
import { qualifiedSearchUrl, topicAtomUrl, topicSearchUrl } from '../src/collectors/paper-topic-query.js';

const lower = '2026-12-25T01:40:00+08:00';
const until = '2026-12-31T21:05:00-08:00';
const phrases = '"C++" OR "GPU profiling" OR "I/O"';
const qualified = arxivSearchPhrases(['kernel']) + ' AND ' + arxivSearchPhrases(['GPU', 'C++', 'memory AND threads']);

test('advanced topic search sends the quoted group and UTC dates as form fields', () => {
  const url = new URL(topicSearchUrl(phrases, lower, until, 100, 50));
  assert.equal(url.origin + url.pathname, 'https://arxiv.org/search/advanced');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    advanced: '', 'terms-0-field': 'all', 'terms-0-term': phrases, 'terms-0-operator': 'AND',
    'date-filter_by': 'date_range', 'date-date_type': 'submitted_date',
    'date-from_date': '2026-12-24', 'date-to_date': '2027-01-01',
    order: '-submitted_date', abstracts: 'show', size: '50', start: '100',
  });
});

test('Atom search applies the UTC minute range to the whole group and preserves field-qualified expressions', () => {
  for (const [input, expression] of [[phrases, '(all:"C++" OR all:"GPU profiling" OR all:"I/O")'], [qualified, qualified]]) {
    const url = new URL(topicAtomUrl(input, lower, until, 50, 25));
    assert.equal(url.origin + url.pathname, 'https://export.arxiv.org/api/query');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      search_query: expression + ' AND submittedDate:[202612241740 TO 202701010505]',
      start: '50', max_results: '25', sortBy: 'submittedDate', sortOrder: 'descending',
    });
  }
});

test('advanced search keeps context alternatives together and requires the keyword on the same page offset', () => {
  const url = new URL(qualifiedSearchUrl(qualified, lower, until, 25, 25));
  assert.equal(url.origin + url.pathname, 'https://arxiv.org/search/advanced');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    advanced: '', 'terms-0-field': 'all', 'terms-0-term': '"kernel"', 'terms-0-operator': 'AND',
    'terms-1-field': 'all', 'terms-1-term': '"GPU" OR "C++" OR "memory AND threads"', 'terms-1-operator': 'AND',
    'date-filter_by': 'date_range', 'date-date_type': 'submitted_date',
    'date-from_date': '2026-12-24', 'date-to_date': '2027-01-01',
    order: '-submitted_date', abstracts: 'show', size: '25', start: '25',
  });
  assert.throws(() => qualifiedSearchUrl(arxivSearchPhrases(['kernel']), lower, until, 0, 50));
});
