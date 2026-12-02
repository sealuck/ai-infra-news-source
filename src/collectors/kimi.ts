import assert from 'node:assert/strict';
import { decodeHtml } from './arxiv.js';

export type KimiAnswer = { number: number; question: string; answer: string };

export function kimiPaperId(key: string) {
  const id = /^(\d{4}\.\d{4,5})v[1-9]\d*$/.exec(key)?.[1];
  assert(id, 'Expected a versioned arXiv ID, e.g. 2611.13741v1');
  return id;
}

export function kimiPage(key: string) {
  return 'https://papers.cool/arxiv/' + kimiPaperId(key);
}

function cleanText(html: string) {
  return decodeHtml(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/p>|<br\s*\/?>/gi, '\n').replace(/<\/?[a-z][\w:-]*(?:\s[^<>]*?)?\/?>/gi, '')).trim();
}

export function parseKimiAnswers(html: string): KimiAnswer[] {
  const answers: KimiAnswer[] = [];
  for (const [, heading, body] of html.matchAll(/<p\b[^>]*class=["'][^"']*\bfaq-q\b[^"']*["'][^>]*>([\s\S]*?)<\/p>\s*<div\b[^>]*class=["'][^"']*\bfaq-a\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi)) {
    const match = /^Q\s*(\d+)\s*[:：]\s*(.+)$/i.exec(cleanText(heading));
    const answer = cleanText(body).slice(0, 6000);
    if (match && answer && Number(match[1]) <= 6) answers.push({ number: Number(match[1]), question: match[2], answer });
  }
  return answers;
}

export async function fetchKimiAnswers(key: string) {
  const url = 'https://papers.cool/arxiv/kimi?paper=' + kimiPaperId(key);
  const headers = { Referer: kimiPage(key), 'Accept-Language': 'zh-CN,zh;q=0.9' };
  const read = async (method: 'GET' | 'POST') => {
    const response = await fetch(url, { method, headers, signal: AbortSignal.timeout(method === 'GET' ? 15_000 : 95_000) });
    if (response.ok) return { answers: parseKimiAnswers(await response.text()), status: response.status };
    await response.body?.cancel();
    if (response.status === 429) throw new Error('Kimi HTTP 429');
    return { answers: [], status: response.status };
  };
  // GET is the site's copy button. The Kimi button itself uses POST.
  const cached = await read('GET');
  if (cached.answers.some(item => item.number === 1) && cached.answers.some(item => item.number === 3)) return cached.answers;
  if (![200, 404, 500].includes(cached.status)) throw new Error('Kimi HTTP ' + cached.status);
  const generated = await read('POST');
  assert(generated.answers.some(item => item.number === 1) && generated.answers.some(item => item.number === 3),
    'Kimi did not return a complete preview (HTTP ' + generated.status + ')');
  return generated.answers;
}
