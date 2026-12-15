/** @param {string} value */
export function folded(value) {
  return value.normalize('NFKC').toLocaleLowerCase().trim().replace(/\s+/g, ' ');
}

/** @param {string} text */
function separateScripts(text) {
  return text.replace(/(?<=\p{Script=Han})(?=[\p{Script=Latin}\d])|(?<=[\p{Script=Latin}\d])(?=\p{Script=Han})/gu, ' ');
}

/** @param {string} a @param {string} b */
function near(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const edits = [...a].flatMap((character, i) => character !== b[i] ? [i] : []);
    return edits.length === 1 || (edits.length === 2 && edits[1] === edits[0] + 1
      && a[edits[0]] === b[edits[1]] && a[edits[1]] === b[edits[0]]);
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  const index = [...short].findIndex((character, i) => character !== long[i]);
  return index < 0 || long.slice(index + 1) === short.slice(index);
}

// An identifier names an entry. A different paper that happens to cite it must not match.
export const arxivEntryId = /^(?:arxiv:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|html|pdf)\/)?(\d{4}\.\d{4,5})(v[1-9]\d*)?(?:\.pdf)?\/?(?:[?#].*)?$/i;

/** @param {string} query @param {string} title @param {string} content
 * @param {string} [eventId] @param {string} [revisionKey] @returns {number} */
export function searchScore(query, title, content, eventId = '', revisionKey = '') {
  const q = folded(query);
  if (!q) return 0;
  const arxiv = arxivEntryId.exec(q);
  if (arxiv) return eventId === 'arxiv:' + arxiv[1] && (!arxiv[2] || revisionKey === arxiv[2]) ? 5 : -1;
  const heading = separateScripts(folded(title));
  const text = separateScripts(folded(content));
  const score = (term) => {
    const phrase = separateScripts(term);
    if (heading.includes(phrase)) return 5;
    if (text.includes(phrase)) return 3;
    if (/^[a-z][a-z0-9-]{3,}$/i.test(term)) {
      if (heading.match(/[a-z][a-z0-9-]{2,}/g)?.some(word => near(term, word))) return 2;
      if (text.match(/[a-z][a-z0-9-]{2,}/g)?.some(word => near(term, word))) return 1;
    }
    return 0;
  };
  const terms = q.split(' ').map(score);
  if (terms.includes(0)) return -1;
  return terms.reduce((sum, points) => sum + points, 0);
}
