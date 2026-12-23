import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collectPaperByline, paperInstitutions, parsePaperHtml, paperLinks, readPaperReading,
  reconcilePaperByline } from '../src/app/paper-reading.js';
import { hash } from '../src/core/json.js';

test('group signatures supply paper institutions only, and only for a complete list of known names', () => {
  const authors = ['Jane Doe', 'John Smith', 'Alice Lee'];
  const parse = (names: string) => parsePaperHtml(
    '<article class="ltx_document"><span class="ltx_creator"><span class="ltx_personname">' + names + '</span>'
    + '<span class="ltx_role_affiliation">Example University</span>'
    + '<span class="ltx_role_email">contact@example.test</span></span></article>', authors);
  for (const names of ['Jane Doe, John Smith, and Alice Lee', 'John Smith &amp; Alice Lee', 'Jane Doe John Smith']) {
    assert.deepEqual(parse(names), { byline: [], affiliations: ['Example University'], sections: [] });
  }
  assert.deepEqual(parse('Jane Doe and Unknown Person'), { byline: [], sections: [] });
  assert.deepEqual(paperInstitutions(['Equal contributions', 'John Smith, and Alice Lee.', 'Google',
    '* Corresponding author.', 'Work done while at Apple', 'John Smith Research Institute'], authors),
  ['Google', 'John Smith Research Institute']);
});

test('nested LaTeXML numbers map authors without merging different institutions or using contribution notes', () => {
  const html = '<article class="ltx_document"><div class="ltx_creator"><span class="ltx_personname">'
    + 'Alice Lee<sup><span>1</span></sup>, and Jane Doe<sup><span>2</span></sup></span>'
    + '<span class="ltx_role_affiliation">Equal contributions</span>'
    + '<span class="ltx_role_affiliation"><sup><span>1</span></sup>Google<br><sup><span>2</span></sup>Lenovo</span>'
    + '</div></article>';
  const authors = ['Alice Lee', 'Jane Doe'];
  assert.deepEqual(parsePaperHtml(html, authors).byline, [
    { name: 'Alice Lee', affiliations: ['Google'] }, { name: 'Jane Doe', affiliations: ['Lenovo'] },
  ]);
  assert.equal(parsePaperHtml(html.replace('>2</span></sup>Lenovo', '>1</span></sup>Lenovo'), authors).byline.length, 0);
});

test('a spelling difference or a typesetting command cannot create a personal identity match', () => {
  const team = ['First Author', 'Other Author', 'Third Author', 'Last Author'];
  const byline = team.map(name => ({ name, affiliations: ['University A'] }));
  byline[1] = { name: 'Other Authro', affiliations: ['University B'] };
  const result = reconcilePaperByline({ byline, sections: [] }, team);
  assert.deepEqual(result.affiliations, ['University B']);
  assert.deepEqual(result.byline.map(p => p.name), [team[0], team[2], team[3]]);
  const tex = reconcilePaperByline({ sections: [], byline: [
    { name: '\\firstname Jane \\lastname Doe \\fnsep', affiliations: ['Example Labs'] },
  ] }, ['Jane Doe']);
  assert.deepEqual(tex, { byline: [], sections: [], affiliations: ['Example Labs'] });
});

test('partial HTML keeps its evidence unless a versioned PDF improves coverage without losing institutions', async () => {
  const links = paperLinks('arxiv:2612.12345', 'v1')!;
  const authors = ['First Author', 'Last Author'];
  const html = { byline: [{ name: authors[1], affiliations: ['North University South University'] }], sections: [] };
  const pdf = { url: 'https://arxiv.org/pdf/' + links.key, method: 'layout' as const,
    affiliations: ['North University', 'South University'],
    byline: authors.map((name, i) => ({ name, affiliations: [i ? 'South University' : 'North University'] })) };
  const good = await collectPaperByline(links, authors, { html }, { pdf: async () => pdf });
  assert.deepEqual(good.evidence.affiliations, pdf.affiliations);
  assert.equal(good.evidence.url, pdf.url);
  const conflict = { ...html, byline: [{ name: authors[1], affiliations: ['Other University'] }] };
  const kept = await collectPaperByline(links, authors, { html: conflict }, { pdf: async () => pdf });
  assert.equal(kept.evidence.url, links.html);
  assert.deepEqual(kept.evidence.affiliations, ['Other University']);
  const wrong = await collectPaperByline(links, authors, {}, { pdf: async () => ({ ...pdf, url: pdf.url + '2' }) });
  assert.equal(wrong.errors.length, 1);
  assert.deepEqual(wrong.evidence.affiliations, []);
});

test('a legacy empty PDF is retried just once with the current parser', async () => {
  const links = paperLinks('arxiv:2612.12345', 'v1')!;
  const empty = { url: 'https://arxiv.org/pdf/' + links.key, method: 'layout' as const, affiliations: [], byline: [] };
  const sources = { html: null, pdf: empty };
  let calls = 0;
  for (let i = 0; i < 2; i++) {
    await collectPaperByline(links, ['Jane Doe'], sources, { pdf: async () => { calls++; return empty; } });
  }
  assert.equal(calls, 1);
});

test('LaTeXML bylines keep nested and multiline affiliations attached to each author', () => {
  const html = `<article class="ltx_document">
    <div class="ltx_authors">
      <span class="ltx_creator ltx_role_author">
        <span class="ltx_personname"><span class="ltx_text">First Author</span><sup>1</sup></span>
        <span class="ltx_author_notes"><span class="ltx_author_notes_content">
          <span class="ltx_contact ltx_role_affiliation"><span class="ltx_contact_name">Affiliation:&nbsp;</span>
            <span class="ltx_inline-block ltx_parbox"><span class="ltx_p"><span class="ltx_text">
              College of Computer Science and Artificial Intelligence,
              <br class="ltx_break">Fudan University, Shanghai, China<br class="ltx_break">
            </span></span></span>
          </span>
          <span class="ltx_contact ltx_role_affiliation"><span class="ltx_contact_name">Affiliation:&nbsp;</span>
            Beijing Tongming Lake Information Technology Application<br class="ltx_break">Innovation Center, Beijing, China
          </span>
          <span class="ltx_contact ltx_role_affiliation"><span class="ltx_contact_name">Affiliation:&nbsp;</span>
            Institute of Systems for Advanced Computing,<br class="ltx_break">Fudan University, Shanghai, China
          </span>
        </span></span>
      </span>
      <span class="ltx_creator ltx_role_author">
        <span class="ltx_personname">Second Author</span>
        <span class="ltx_role_affiliation"><span class="ltx_contact_name">Affiliation:</span>
          <span class="ltx_affiliation_institution">School of Computer Science, Peking University</span>, Beijing, China
          <br><span class="ltx_text ltx_font_typewriter">contact@example.test<br>other@example.test<sup>*</sup></span>
          Co-corresponding authors.
        </span>
        <span class="ltx_affiliation_institution">Another Institute</span>
      </span>
      <span class="ltx_creator ltx_role_author">
        <span class="ltx_personname">Third Author</span>
        <span class="ltx_role_email">third@example.test</span>
      </span>
      <span class="ltx_role_affiliation">Unassigned affiliation</span>
    </div>
    <section class="ltx_section" id="S1"><h2>Introduction</h2></section>
  </article>`;

  assert.deepEqual(parsePaperHtml(html), {
    byline: [
      { name: 'First Author', affiliations: [
        'College of Computer Science and Artificial Intelligence, Fudan University, Shanghai, China',
        'Beijing Tongming Lake Information Technology Application Innovation Center, Beijing, China',
        'Institute of Systems for Advanced Computing, Fudan University, Shanghai, China',
      ] },
      { name: 'Second Author', affiliations: ['School of Computer Science, Peking University, Beijing, China', 'Another Institute'] },
      { name: 'Third Author', affiliations: [], emailHash: hash('third@example.test') },
    ],
    sections: [{ title: 'Introduction', anchor: 'S1' }],
  });
});

test('author names misclassified as affiliations do not enter paper credits', () => {
  const authors = ['Tingjun Chen', 'Hai "Helen" Li', 'Danyang Zhuo', 'Yiran Chen', 'John Doe'];
  const html = `<article class="ltx_document">
    <div class="ltx_authors">
      <span class="ltx_creator ltx_role_author">
        <span class="ltx_personname">Tingjun Chen</span>
        <span class="ltx_role_affiliation">Affiliation: <span class="ltx_font_bold">Hai “Helen” Li   Danyang Zhuo   Yiran Chen</span></span>
        <span class="ltx_role_affiliation">Affiliation: Duke University, Durham, North Carolina, USA</span>
      </span>
      <span class="ltx_creator ltx_role_author">
        <span class="ltx_personname">John Doe</span>
        <span class="ltx_role_affiliation">John Doe Research Institute</span>
      </span>
    </div>
    <section class="ltx_section" id="S1"><h2>Introduction</h2></section>
  </article>`;
  const expected = {
    byline: [{ name: 'John Doe', affiliations: ['John Doe Research Institute'] }],
    affiliations: ['Duke University, Durham, North Carolina, USA'],
    sections: [{ anchor: 'S1', title: 'Introduction' }],
  };
  assert.deepEqual(parsePaperHtml(html, authors), expected);

  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE paper_reading(revision_id TEXT, evidence_json TEXT, last_error TEXT)');
    const evidence = { html: parsePaperHtml(html), metadata: { title: 'Paper', abstract: 'Abstract', authors } };
    db.prepare('INSERT INTO paper_reading VALUES (?, ?, NULL)').run('cached', JSON.stringify(evidence));
    assert.deepEqual(readPaperReading(db, 'cached')?.evidence.html, expected);
  } finally {
    db.close();
  }
});
