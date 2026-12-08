import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePaperHtml } from '../src/app/paper-reading.js';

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
    ],
    sections: [{ title: 'Introduction', anchor: 'S1' }],
  });
});
