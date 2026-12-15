import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { textKey, titleKey } from './paper-award-matching.mjs';
import { matchesAwardByline } from './award-coverage.mjs';

const decode = new MarkdownIt().utils.unescapeAll;
const plain = html => decode(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
const blocks = html => [...html.matchAll(/<(h[1-6]|p)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
  .map(([, tag, body]) => ({ tag, body, text: plain(body) })).filter(x => x.text);
const names = byline => byline.split(byline.includes(';') ? ';' : ',')
  .map(s => s.trim().replace(/^and\s+/i, '').replace(/\.$/, '')).filter(Boolean);
const forum = /href=["'](https:\/\/openreview\.net\/forum\?id=[\w-]+)["']/i;
const aaai = 'https://aaai.org/about-aaai/aaai-awards/aaai-conference-paper-awards-and-recognition/';
const blogs = {
  NeurIPS: { host: 'blog.neurips.cc', title: /best paper awards?/i },
  ICML: { host: 'blog.icml.cc', title: /(?:outstanding papers?|awards)/i },
  ICLR: { host: 'blog.iclr.cc', title: /outstanding papers?/i },
};
export const venues = [...Object.keys(blogs), 'AAAI'];

function checked(rows) {
  assert(rows.length, '公告中未识别到奖项');
  const titles = new Set();
  for (const row of rows) {
    const key = titleKey(row.title) + '/' + textKey(row.award.replace(/^Best Paper.*$/i, 'Best Paper'));
    assert(titleKey(row.title) && !titles.has(key), '重复或冲突的论文奖项');
    assert(row.authors.length && row.authors.every(x => x.length <= 120 && /\p{L}/u.test(x)
      && !/[<>]|https?:\/\/|\bet al\b/i.test(x)), '论文署名不完整');
    titles.add(key);
  }
  return rows;
}

const numbers = ['zero','one','two','three','four','five','six','seven','eight','nine','ten'];
function announcedCount(intro, pattern) {
  for (const [, word] of intro.toLowerCase().matchAll(new RegExp(pattern, 'g'))) {
    const count = /^\d+$/.test(word) ? Number(word) : numbers.indexOf(word);
    if (count >= 0) return count;
  }
}

function neurips(items) {
  const rows = [];
  const intro = items.slice(0, 4).map(x => x.text).join(' ');
  const best = announcedCount(intro, /(\w+)\s+best paper(?:s| awards?)?\b(?! runner)/);
  const runners = announcedCount(intro, /(\w+)\s+(?:best paper )?runner[s]?[- ]up/);
  // Some years group winners before a single "Runners Up" heading.
  const grouped = items.some(x => /^runners?[- ]up$/i.test(x.text));
  let track = '', category = grouped ? 'Best Paper Award' : '';
  for (const [i, { text, body, tag }] of items.entries()) {
    if (/^h/.test(tag) && / Track$/i.test(text)) {
      const label = text.replace(/^\d+[.)]\s*/, '');
      track = /^Main Track$/i.test(label) ? '' : ' (' + label + ')';
    }
    if (/^Best Paper(?: Award)?$/i.test(text)) category = 'Best Paper Award';
    if (/^(?:Best Paper )?Runners?[- ]Up$/i.test(text)) category = 'Best Paper Runner-Up';
    const paperUrl = body.match(forum)?.[1];
    if (!paperUrl) continue;
    assert(category && items[i + 1]?.body.includes('openreview.net/profile?'), '未识别获奖类别或作者行');
    rows.push({ award: category + track, title: text, authors: names(items[i + 1].text), paperUrl });
    if (!grouped) category = '';
  }
  const count = rows.filter(r => r.award.startsWith('Best Paper Award')).length;
  assert(count > 0 && (best === undefined || count === best) && (runners === undefined || rows.length - count === runners),
    '解析的最佳论文或亚军数量与公告不符');
  assert(!grouped || (best !== undefined && runners !== undefined), '缺少分组获奖数量');
  return checked(rows);
}

function iclr(items) {
  const rows = [];
  let award;
  for (const { text, body, tag } of items) {
    if (/^h/.test(tag)) {
      if (/^Outstanding Papers?$/i.test(text)) award = 'Outstanding Paper Award';
      else if (/^Honorable Mentions?$/i.test(text)) award = 'Honorable Mention';
      else award = undefined;
    }
    const paperUrl = body.match(forum)?.[1];
    if (!paperUrl || !award) continue;
    const title = plain(body.split(/<\/a>/i)[0]);
    const rest = text.slice(title.length);
    assert(/^,?\s+by\s+/i.test(rest), 'ICLR 署名格式变化');
    rows.push({ title, authors: names(rest.replace(/^,?\s+by\s+/i, '')), award, paperUrl });
  }
  assert(rows.some(r => r.award === 'Outstanding Paper Award'), '缺少 ICLR 杰出论文');
  return checked(rows);
}

function icml(items, year) {
  const rows = [];
  let award;
  for (const { text, body, tag } of items) {
    // The subsequent selection rationale repeats the list.
    if (tag === 'h2' && rows.length) break;
    if (text.startsWith('ICML ' + year + ' ') && text.endsWith(':')) {
      award = text.slice(10, -1).trim();
      assert(award === 'Test of Time Award' || /^Outstanding (?:Position )?Paper (?:Award|Honorable Mention)$/.test(award), '未识别 ICML 奖项');
    } else if (award) {
      const [title, byline] = body.split(/<br\s*\/?>/i).map(plain);
      const paperUrl = award === 'Test of Time Award'
        ? body.match(/href=["'](https:\/\/proceedings\.mlr\.press\/[^"']+)["']/)?.[1]
        : body.match(/href=["'](https:\/\/icml\.cc\/virtual\/\d{4}\/(?:oral|poster)\/\d+)["']/)?.[1];
      assert(paperUrl && (award === 'Test of Time Award' || paperUrl.includes('/' + year + '/')) && byline, '未识别 ICML 题录');
      rows.push({ title, authors: names(byline), award, paperUrl });
    }
  }
  assert(rows.some(r => r.award === 'Outstanding Paper Award'), '缺少 ICML 杰出论文');
  return checked(rows);
}

function parseAaai(html, year) {
  const items = blocks(html);
  assert(items.some(x => /^h/.test(x.tag) && /^AAAI-\d\d /.test(x.text)), '未识别 AAAI 获奖年度列表');
  const prefix = 'AAAI-' + String(year).slice(-2) + ' ';
  const rows = [];
  let award;
  for (let i = 0; i < items.length; i++) {
    const { tag, text, body } = items[i];
    if (/^h/.test(tag)) {
      award = text.startsWith(prefix) && /^(Outstanding|Best) Paper Awards?\b/.test(text.slice(prefix.length))
        ? text.slice(prefix.length).replace(/\bAwards\b/, 'Award') : undefined;
    } else if (award) {
      const title = body.match(/<strong\b[^>]*>([\s\S]+?)<\/strong>/i)?.[1];
      assert(title, 'AAAI 论文标题格式变化');
      const byline = text.slice(plain(title).length).trim() || (items[i + 1]?.tag === 'p' && items[++i].text);
      assert(byline, 'AAAI 作者行缺失');
      rows.push({ venue: 'AAAI', year, award, title: plain(title), authors: names(byline), sourceUrl: aaai });
    }
  }
  if (!rows.length && !items.some(x => x.text.startsWith(prefix))) return [];
  return checked(rows);
}

function timeAwards(items, venue) {
  const rows = [];
  for (const [i, {body}] of items.entries()) {
    const url = body.match(/href=["'](https:\/\/(?:proceedings\.neurips\.cc\/paper[^"'?]+|arxiv\.org\/(?:abs|pdf)\/[\d.]+))/)?.[1];
    if (!url || !/^\s*(?:<strong>)?<a /i.test(body)) continue;
    const [title, inline] = body.split(/<br\s*\/?>/i).map(plain);
    const byline = inline || items[i+1]?.text;
    assert(byline && !/[.!?]$/.test(byline), '时间检验奖署名缺失');
    rows.push({title, authors: names(byline), paperUrl: url, award: venue === 'ICLR' ? 'Test of Time' : 'Test of Time Award'});
  }
  return checked(rows);
}

export function parseAnnouncements(venue, year, data) {
  if (venue === 'AAAI') return parseAaai(data, year);
  const blog = blogs[venue];
  assert(blog && Array.isArray(data), '未知的会议或公告格式');
  const rows = [];
  for (const post of data) {
    const title = plain(post.title.rendered);
    const time = /test of time/i.test(title);
    if (!title.includes(venue) || !(time ? post.date.startsWith(year + '-') : title.includes(String(year)) && blog.title.test(title))) continue;
    const announcedOn = post.date.slice(0, 10);
    const sourceUrl = post.link;
    const url = new URL(sourceUrl);
    assert(url.origin === 'https://' + blog.host && !url.username && !url.password
      && announcedOn.startsWith(year + '-') && url.pathname.startsWith('/' + announcedOn.replaceAll('-', '/') + '/'),
    '官方公告的来源或日期不符');
    const items = blocks(post.content.rendered);
    const papers = time ? timeAwards(items, venue) : ({ NeurIPS: neurips, ICML: icml, ICLR: iclr })[venue](items, year);
    for (const paper of papers) {
      rows.push({ venue, year, ...paper, sourceUrl, announcedOn });
    }
  }
  return rows.length ? checked(rows) : [];
}

export async function fetchAwards(venue, year, request = fetch) {
  assert(venues.includes(venue) && Number.isInteger(year) && year >= 2000 && year <= 2100);
  const url = venue === 'AAAI' ? new URL(aaai) : new URL('https://' + blogs[venue].host + '/wp-json/wp/v2/posts');
  if (venue !== 'AAAI') url.search = new URLSearchParams({ after: year + '-01-01T00:00:00',
    before: (year + 1) + '-01-01T00:00:00', search: 'award', per_page: '100', _fields: 'date,link,title,content' });
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(18000) });
  assert(response.ok && Number(response.headers.get('x-wp-totalpages') ?? 1) <= 1, '请求失败或公告列表不完整 HTTP ' + response.status);
  const body = await response.text();
  assert(body.length > 1 && body.length < 12_000_000, '公告长度异常');
  return parseAnnouncements(venue, year, venue === 'AAAI' ? body : JSON.parse(body));
}

// Retain reviewed identity anchors. A changed category or author order needs review.
export function reconcileAwards(saved, rows) {
  const conflicts = [], accepted = [];
  for (const row of rows) {
    const existing = saved.filter(r => r.venue === row.venue && r.year === row.year &&
      (titleKey(r.title) === titleKey(row.title) || (row.paperUrl && r.paperUrl === row.paperUrl)));
    // Older grouped lists omit track names. An explicit new track must agree with the stored award.
    const hasTrack = /\([^)]*Track\)$/i.test(row.award);
    const kind = award => textKey((hasTrack ? award : award.replace(/\s*\([^)]*Track\)$/i, ''))
      .replace(/\s+Award\b/i, ''));
    const same = existing.filter(r => kind(r.award) === kind(row.award));
    const [old] = same;
    const family = name => kind(name.split(' (')[0].replace(/ (Runner[- ]Up|Honorable Mention)$/i, ''));
    if (!old && !existing.some(r => family(r.award) === family(row.award))) {
      accepted.push(row);
      continue;
    }
    if (!old || same.length > 1 || titleKey(old.title) !== titleKey(row.title)
      || old.authors?.length && !matchesAwardByline(old, row)) {
      conflicts.push({ venue: row.venue, year: row.year, title: row.title });
      continue;
    }
    accepted.push({ ...row, title: old.title, award: old.award, authors: old.authors ?? row.authors,
      paperUrl: old.paperUrl ?? row.paperUrl });
  }
  return { conflicts, accepted };
}
