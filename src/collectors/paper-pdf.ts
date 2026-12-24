import { Worker } from 'node:worker_threads';
import { hash } from '../core/json.js';
import { SourceHttpError } from './arxiv.js';
import { arxivAuthorText, isAuthorNote } from './paper-author-sources.js';
import type { FirstPage } from './pdf-first-page.js';

type Paper = { title: string; authors: string[] };
type Propose = (lines: string[]) => Promise<unknown>;
export type PdfSignature = {
  url: string; method: 'layout' | 'model' | 'cached'; affiliations: string[];
  authorLine?: string;
  corresponding?: string;
  byline: { name: string; affiliations: string[]; groupEmailHashes?: string[] }[];
};
const maxBytes = 64 * 1024 * 1024;

async function download(url: string, budget?: AbortSignal) {
  const timeout = AbortSignal.timeout(45_000);
  const response = await fetch(url, { redirect: 'error', signal: budget ? AbortSignal.any([budget, timeout]) : timeout,
    headers: { 'User-Agent': 'ai-infra-news/0.2 (paper byline verification)' } });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new SourceHttpError(response.status, url, response.headers?.get('Retry-After'));
  }
  if (!response.body || Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks, size);
  if (data.toString('ascii', 0, 5) !== '%PDF-') throw new Error('Invalid arXiv PDF response');
  return data;
}

async function decode(data: Uint8Array) {
  const worker = new Worker(new URL('./pdf-first-page.js', import.meta.url), {
    workerData: data, resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<FirstPage>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('PDF extraction timed out')), 15_000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('PDF extraction stopped')));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

const normalize = (s: string) => arxivAuthorText(s.replace(/\\mu\b/g, 'μ')).normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const institutional = /\b(?:universit\p{L}*|univ|institute|institut|college|laborator(?:y|ies)|labs?|studio|research|technolog(?:y|ies)|polytechnic|academy|kaist|epfl|unist|mit|cmu|eth z[üu]rich|google|deepmind|microsoft|nvidia|amd|openai|meta|ibm|apple|amazon|lenovo|baidu|alibaba|aliyun|alicloud|qwen team|huawei|byte ?dance|volcengine|tencent|intel|qualcomm|inc|ltd)\b|大学|研究院|研究所|百度|阿里巴巴|阿里云|阿里达摩院|字节跳动|火山引擎/iu;
const prose = /\b(?:abstract|introduction|keywords?|correspondence|copyright|preprint|acknowledg\w*|funded|supported|thanks|repository|figure|table|authors?|we|this|our)\b|https?:|@|[<>{}]/i;
const marker = /^(\d{1,2}|[†‡∗*])\s*(?=\p{Lu})/u;
const startBody = /^(?:a\s*b\s*s\s*t\s*r\s*a\s*c\s*t\b|(?:1[. ]+)?introduction\b|overview\b|summary\b|figure\s+\d|keywords?\b)/i;
function withoutContacts(line: string) {
  return line.split(/(?:\b(?:correspond(?:ing|ence)|equal contributions?|e-?mail)\b|\{[^{}]*\}@|[^\s]*@|https?:\/\/)/i)[0]
    .replace(/[\s(.:*†‡∗]+$/, '').trim();
}

function footnotes(notes: string[]) {
  const found: string[] = [];
  for (let i = 0; i < notes.length; i++) {
    const line = notes[i].replace(/^[*∗†‡]?\s*equal contribution[., ]*/i, '');
    const shared = /^the authors are (?:with|at|from) (?:the )?/i;
    if (!marker.test(line) && !shared.test(line)) continue;
    let text = line.replace(shared, '');
    for (let j = 0; j < 5 && i + 1 < notes.length && !/[.@]$|correspond|@/i.test(text)
      && !/^(preprint|proceedings|copyright)/i.test(notes[i + 1]); j++) {
      const next = notes[++i];
      text = text.endsWith('-') && /^[a-z]/.test(next) ? text.slice(0, -1) + next : text + ' ' + next;
    }
    if (institutional.test(text.replace(marker, '')) || /\d\s*\p{Lu}[^.]*\d\s*\p{Lu}/u.test(text))
      found.push(withoutContacts(text));
  }
  return found;
}

function signedHeader(page: FirstPage, paper: Paper) {
  const stop = page.lines.findIndex(line => startBody.test(line));
  const lines = page.lines.slice(0, stop < 0 ? 14 : stop);
  const title = normalize(paper.title);
  const header = normalize(lines.slice(0, 8).join(' '));
  if (!title || !header.includes(title)) return;
  const names = paper.authors.map(normalize);
  const signed = normalize(lines.join(' '));
  const matching = names.filter(n => n && signed.includes(n));
  if (!names.length || !names[0]) return;
  if (matching.length < Math.ceil(names.length * 0.75) || (!matching.includes(names[0]) && matching.length < 3)) {
    // A corporate byline can establish an institution for the paper only.
    // Require an exact version stamp and an explicit contributor reference
    // or a named corresponding author from the metadata in the footnote.
    const last = lines.findLast(s => !/https?:|@/i.test(s)) ?? '';
    if (!page.stamp || matching.length) return;
    if (/^[\p{L} &.-]+ \(see contributors\)$/iu.test(last)) return [last.split(' (')[0]];
    if (/\bteam,\s+.+/i.test(last) && page.notes.some(line => /corresponding/i.test(line) && normalize(line).includes(names[0])))
      return [last.split(',').slice(1).join(',').trim()];
    return;
  }
  const first = lines.findIndex(line => normalize(line).includes(matching[0]));
  if (first < 0) return;
  return lines.slice(first);
}

function authorMarks(name: string, lines: string[]) {
  const simplify = (s: string) => arxivAuthorText(s).toLowerCase().replace(/[()]/g, '');
  const key = simplify(name);
  const source = lines.filter(line => !line.includes('@') && simplify(line).includes(key));
  if (source.length !== 1) return [];
  const text = simplify(source[0]);
  const at = text.indexOf(key);
  if (at < 0 || (at && /\p{L}/u.test(text[at - 1]))) return [];
  return text.slice(at + key.length).match(/^[\s,\d†‡∗*]+/)?.[0].match(/\d{1,2}|[†‡∗*]/g) ?? [];
}

// Some arXiv records contain only given names. Require a complete numbered
// row, in order, with exactly one additional surname for every metadata name.
export function printedAuthorNames(authors: string[], line: unknown) {
  if (typeof line !== 'string' || line.length > 1000 || authors.length < 2 ||
      !authors.some(name => /^\p{L}+$/u.test(name)) || new Set(authors.map(normalize)).size !== authors.length) return;
  const parts = line.trim().split(/\s*\d{1,2}(?:,\d{1,2})*\s*[,|]?\s*/);
  if (parts.pop() !== '' || parts.length !== authors.length) return;
  if (!parts.every((full, i) => {
    const space = full.lastIndexOf(' ');
    return space > 0 && /^[\p{L}\p{M}.'’ -]+$/u.test(full) && /^\p{Lu}[\p{L}\p{M}'’-]+$/u.test(full.slice(space + 1))
      && !institutional.test(full) && !prose.test(full) && normalize(full.slice(0, space)) === normalize(authors[i]);
  })) return;
  return parts;
}

export async function pdfSignature(key: string, page: FirstPage, paper: Paper, propose?: Propose): Promise<PdfSignature | null> {
  if (page.stamp && page.stamp !== key) return null;
  const header = signedHeader(page, paper);
  if (!header) return null;
  if (page.stamp === key && header.length === 1) {
    const authors = printedAuthorNames(paper.authors, header[0]);
    if (authors) {
      // Only deterministic layout evidence may extend a name.
      const signed = await pdfSignature(key, page, { ...paper, authors });
      if (signed?.byline.length === authors.length && signed.byline.every(p => p.affiliations.length))
        return { ...signed, authorLine: header[0] };
    }
  }
  const names = paper.authors.map(normalize);
  const containsAuthor = (s: string) => names.some(n => n && normalize(s).includes(n));
  const marks = paper.authors.map(name => authorMarks(name, header));
  const emails = [...new Set(header.flatMap(line => (line.match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi) ?? [])
    .map(address => hash(address.toLowerCase()))))];
  const url = 'https://arxiv.org/pdf/' + key;
  const valid = (s: string) => s.length >= 2 && s.length <= 180 && /\p{L}/u.test(s)
    && !containsAuthor(s) && !prose.test(s) && !isAuthorNote(s) && !/^\d|[|]/.test(s) && !normalize(paper.title).includes(normalize(s));
  // IEEE-style footnote. A funding sentence or a partial list is never
  // evidence that the entire byline shares an institution.
  if (page.stamp===key && names.length && new Set(names).size===names.length && names.every(n=>normalize(header.join(' ')).includes(n))) {
    for (const [i,line] of page.notes.entries()) {
      const match = /^(.+?)\s+(?:are|is) (?:with|at|from) (?:the )?(.+)$/i.exec(line);
      if (!match || normalize(match[1].replace(/\band\b/gi,''))!==names.join('')) continue;
      let value=match[2];
      for (const more of page.notes.slice(i+1,i+5)) {
        if (/[.]$|e-?mail|@|correspond/i.test(value) || /^[(©*†‡]|^(?:this work|funded|supported)/i.test(more)) break;
        value+=' '+more;
      }
      const org=withoutContacts(value);
      if (!valid(org) || !institutional.test(org)) continue;
      const responsible=page.notes.flatMap(s=>/^\(?corresponding author:\s*([^()]+?)\.?\)?$/i.exec(s.trim())?.[1]??[]);
      const corresponding=responsible.length===1 ? paper.authors.find(n=>normalize(n)===normalize(responsible[0])) : undefined;
      return {url,method:'layout',affiliations:[org],...(corresponding && {corresponding}),
        byline:paper.authors.map(name=>({name,affiliations:[org]}))};
    }
  }
  // Some templates print one "Name, Institution, email" line per author.
  // Only use this mapping for an exact, complete sequence of distinct names.
  const inline = header.slice(0, names.length).map((line, i) => {
    const comma = line.indexOf(',');
    if (comma < 0 || normalize(line.slice(0, comma)) !== names[i]) return '';
    const rest = withoutContacts(line.slice(comma + 1));
    return valid(rest) && institutional.test(rest) ? rest : '';
  });
  if (inline.length === names.length && new Set(names).size === names.length && inline.every(Boolean)) {
    return { url, method: 'layout', affiliations: [...new Set(inline)],
      byline: paper.authors.map((name, i) => ({ name, affiliations: [inline[i]],
        ...(emails.length ? { groupEmailHashes: emails } : {}) })) };
  }
  const candidates = header.flatMap(line => line.split(' | ')).map(withoutContacts)
    .filter(s => s && !prose.test(s) && s.length < 240 && !normalize(paper.title).includes(normalize(s)));
  const body = [...candidates, ...footnotes(page.notes).filter(s => !prose.test(s))].filter(s => !isAuthorNote(s));
  // A model may select contiguous text from the signed block, never supply
  // new institutions, authors, or identity mappings.
  const source = body.join(' ');
  const clean = (s: string) => s.replace(marker, '').trim().replace(/[.,;]+$/, '');
  const split = (s: string) => s.split(/\s+(?=(?:\d{1,2}|[†‡∗*])\s*\p{Lu})/u);
  const direct = [...new Set(body.flatMap(split)
    .map(clean).filter(s => valid(s) && institutional.test(s) && !/\d\s*\p{Lu}/u.test(s)))];
  const simple = direct.length === 1 && !marks.some(m => m.some(v => /\d/.test(v))) &&
    !body.some(s => marker.test(s)) && body.every(s => containsAuthor(s) || clean(s) === direct[0]);
  // If each numbered line is already identified and every number is
  // referenced by the authors, there is nothing for a model to select.
  const rows = body.filter(s => !containsAuthor(s)).flatMap(split);
  const referenced = new Set(marks.flat().filter(value => /^\d+$/.test(value)));
  const numbers = rows.map(row => row.match(marker)?.[1] ?? '');
  const explicit = rows.length > 0 && rows.length === referenced.size && rows.length === direct.length
    && new Set(numbers).size === rows.length && numbers.every(number => referenced.has(number))
    && rows.every(row => direct.includes(clean(row)));
  let affiliations = direct;
  let method: PdfSignature['method'] = 'layout';
  if (!simple && !explicit && propose && body.some(s => !containsAuthor(s) || institutional.test(s))) {
    const response = await propose(body).catch(error => {
      if (!direct.length) throw error;
      return null;
    }) as { affiliations?: unknown } | null;
    if (Array.isArray(response?.affiliations)) {
      const verified = [...new Set(response.affiliations.filter((s): s is string => typeof s === 'string')
        .map(clean).filter(s => {
          const i = source.indexOf(s);
          return i >= 0 && valid(s) && !/\p{L}/u.test(source[i - 1] ?? '') && !/\p{L}/u.test(source[i + s.length] ?? '')
            && !names.some(name => name.includes(normalize(s)));
        }))];
      if (verified.length || !response.affiliations.length) { affiliations = verified; method = 'model'; }
    }
  }
  const numbered = new Map<string, string[]>();
  for (const name of affiliations) {
    const index = source.indexOf(name);
    const mark = index >= 0 && source.slice(0, index).match(/(?:^|[\s,;])(\d{1,2}|[†‡∗*])\s*$/)?.[1];
    if (mark) numbered.set(mark, [...numbered.get(mark) ?? [], name]);
  }
  const byline = paper.authors.flatMap((name, i) => {
    if (!names[i] || names.indexOf(names[i]) !== names.lastIndexOf(names[i]) || !header.some(s => normalize(s).includes(names[i]))) return [];
    const linked = simple ? affiliations : marks[i].flatMap(m => numbered.get(m)?.length === 1 ? numbered.get(m)! : []);
    return [{ name, affiliations: [...new Set(linked)], ...(emails.length ? { groupEmailHashes: emails } : {}) }];
  });
  return { url, affiliations, byline, method };
}

export async function readPaperPdf(key: string, paper: Paper, propose?: Propose, budget?: AbortSignal) {
  if (!/^\d{4}\.\d{4,5}v[1-9]\d*$/.test(key) || !paper.authors.length || !paper.title) return null;
  const data = await download('https://arxiv.org/pdf/' + key, budget);
  if (!data) return null;
  budget?.throwIfAborted();
  const page = await decode(data);
  budget?.throwIfAborted();
  return pdfSignature(key, page, paper, propose);
}
