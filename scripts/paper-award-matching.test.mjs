import assert from 'node:assert/strict';
import test from 'node:test';
import { verify } from './paper-award-matching.mjs';

const paper = {
  title: 'Darwin: up to 15,000× Acceleration',
  doi: '10.1145/555555',
  year: 2018,
  authors: ['A. B. Yıldız', 'Peter B. Stone'],
};
const work = {
  id: 'https://openalex.org/W21',
  title: 'Darwin: up to 15,000X Acceleration',
  doi: 'https://doi.org/10.1145/555555',
  publication_year: 2018,
  authorships: [
    { raw_author_name: 'Ayşe Belma Yildiz', author: { id: 'https://openalex.org/A100', display_name: 'Ayşe Yildiz' } },
    { raw_author_name: 'Peter B. Stone', author: { id: 'https://openalex.org/A200', display_name: 'Peter Stone' } },
  ],
};

test('a verified DOI connects common title typography and abbreviated bylines', () => {
  const ids = verify(paper, work)?.matchedAuthors.map(author => author.id);
  assert.deepEqual(ids, ['https://openalex.org/A100', 'https://openalex.org/A200']);
  assert.equal(verify({ ...paper, doi: '10.1145/123456' }, work), undefined);
  assert.equal(verify({ ...paper, title: 'A different paper' }, work), undefined);
});

test('a publication title alias requires an exact identifier or publisher URL', () => {
  const award = { ...paper, title: 'Darwin', paperTitle: work.title };
  assert.equal(verify(award, work)?.workIndex, work.id);
  assert.equal(verify({ ...award, doi: undefined }, work), undefined);
});

test('an old publication year is checked independently of the award year', () => {
  const record = { ...paper, year: 2026, paperYear: 2018, doi: undefined, title: work.title, authors: work.authorships.map(row => row.raw_author_name) };
  assert.equal(verify(record, work)?.workIndex, work.id);
  assert.equal(verify({ ...record, paperYear: undefined }, work), undefined);
  assert.equal(verify({ ...record, authors: [...record.authors].reverse() }, work), undefined);
});

test('an exact OpenReview forum and its PDF identify the same record', () => {
  const record = { ...paper, doi: undefined, paperUrl: 'https://openreview.net/forum?id=paper1' };
  const preprint = { ...work, doi: undefined, publication_year: 2017, locations: [{ pdf_url: 'https://openreview.net/pdf?id=paper1' }] };
  assert.equal(verify(record, preprint)?.workIndex, work.id);
  assert.equal(verify(record, { ...preprint, locations: [{ pdf_url: 'https://openreview.net/pdf?id=paper2' }] }), undefined);
});

test('only unambiguous full names survive differing bylines and conflicting IDs', () => {
  const longer = { ...paper, authors: ['Ayşe Belma Yildiz', 'P. Stone', 'Mika Green'] };
  assert.deepEqual(verify(longer, work)?.matchedAuthors.map(author => author.id), ['https://openalex.org/A100']);

  const conflict = structuredClone(work);
  conflict.authorships[0].author.orcid = 'https://orcid.org/0000-0000-0000-0002';
  conflict.authorships[0].raw_orcid = 'https://orcid.org/0000-0000-0000-0001';
  assert.deepEqual(verify(paper, conflict)?.matchedAuthors.map(author => author.id), ['https://openalex.org/A200']);

  const duplicate = structuredClone(work);
  duplicate.authorships[1].author.id = duplicate.authorships[0].author.id;
  assert.equal(verify(paper, duplicate), undefined);
});

test('an exact paper identifier permits reordered full names but not reordered initials', () => {
  const reversed = { ...work, authorships: [...work.authorships].reverse() };
  const fullNames = { ...paper, authors: ['Ayşe Belma Yildiz', 'Peter B. Stone'] };
  assert.deepEqual(verify(fullNames, reversed)?.matchedAuthors.map(author => author.id),
    ['https://openalex.org/A200', 'https://openalex.org/A100']);
  assert.deepEqual(verify(paper, reversed)?.matchedAuthors.map(author => author.id), ['https://openalex.org/A200']);
});
