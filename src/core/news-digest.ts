import type { TimeEvidence } from './time.js';

const beijingClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
});

export function exactPublication(published: TimeEvidence) {
  return published.precision === 'instant' && Number.isFinite(Date.parse(published.utc))
    ? beijingClock.format(new Date(published.utc)) : '';
}

const paperDate = String.raw`(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日\s+\d{2}:\d{2}(?::\d{2})?`;
const paperAction = '(?:首次提交|提交修订|提交|首投|修订|更新)';
const paperLead = new RegExp(
  String.raw`^\s*(?:近期补充[，,]\s*)?(?:arXiv\s+(?:v\d+\s+)?)?(?:`
  + paperDate + String.raw`\s*` + paperAction + String.raw`(?:\s*v\d+)?(?:[，,]\s*` + paperDate + String.raw`\s*` + paperAction + String.raw`(?:\s*v\d+)?)?`
  + '|' + String.raw`(?:论文)?` + paperAction + String.raw`\s*(?:于|[:：])\s*` + paperDate + String.raw`)(?=\s*(?:[。．|｜]|\r?\n|$))`,
  'i',
);
const clock = String.raw`\d{2}:\d{2}:\d{2}`;
const bulletinLead = new RegExp(String.raw`^\s*(?:近期补充[，,]\s*)?(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(` + clock + ')(?!\\d)');
const timeRange = new RegExp(String.raw`^\s*(?:[–—~-]|至|到|、)\s*` + clock);
const nextBulletinTime = new RegExp(String.raw`([，,；;。]\s*)` + clock + String.raw`\s*(?=(?:合入|发布|更新|公开|提交|部署))`, 'g');

export function displayDigest(text: string, published: TimeEvidence, kind?: string, affiliations: string[] = []) {
  if (kind === 'paper') {
    // Legacy digests often copied submission metadata before structured dates were available.
    const lead = paperLead.exec(text);
    if (lead) {
      let remainder = text.slice(lead[0].length).trimStart();
      const separated = /^[|｜]/.test(remainder);
      remainder = remainder.replace(/^[。．|｜]\s*/, '');
      const byline = /^(?:(?:论文)?(?:署名)?(?:单位|机构)\s*[:：]\s*)?([^。；;\r\n]+)(?:[。；;]|(?=\r?\n|$))/.exec(remainder);
      if (byline && (separated || /^(?:论文)?(?:署名)?(?:单位|机构)\s*[:：]/.test(byline[0]))) {
        const key = (value: string) => value.normalize('NFKC').trim().toLowerCase();
        const names = byline[1].split(/[、＋+]/).map(key);
        const known = new Set(affiliations.map(key));
        if (names.every(name => known.has(name))) remainder = remainder.slice(byline[0].length).trimStart();
      }
      if (remainder.trim()) return remainder;
    }
  }
  const stamp = exactPublication(published);
  if (!stamp) return text;
  const lead = bulletinLead.exec(text);
  if (!lead) return text;
  const [, year, month, day, time] = lead;
  const calendar = (year ?? stamp.slice(0, 4)) + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
  if (stamp !== calendar + ' ' + time) return text;
  const remainder = text.slice(lead[0].length).replace(timeRange, '').trimStart()
    .replace(/^(?:(?:正式发布|发布|合入(?:主线)?|公开|提交|首投|修订|更新)[。．]|[，,|｜])\s*/, '')
    .replace(nextBulletinTime, '$1');
  return remainder.trim() ? remainder : text;
}

export function paperDigestParts(text: string) {
  const background: string[] = [];
  const work: string[] = [];
  const label = /^(?:作者及代表作|作者与研究背景|作者背景|作者与单位|单位与作者|作者与背景|作者代表作)\s*[:：]\s*/;
  const authorLead = /^(?:(?:共同)?一作|第一作者|第二作者|二作|通讯作者|末作|独立署名作者|论文署名|作者署名|单位[：:]|作者为|四位作者均署名)/;
  for (const line of text.split(/\r?\n/)) {
    const prose = line.trim();
    if (!prose) continue;
    if (label.test(prose)) {
      background.push(prose.replace(label, ''));
      continue;
    }
    const technical: string[] = [];
    for (const sentence of prose.split(/(?<=[。！？])\s*/)) {
      if (authorLead.test(sentence) || /^[^。！？]{1,90}[；;]\s*(?:共同一作|一作|第一作者)\s/.test(sentence)
        || /^[A-Z][A-Za-z.'’ -]{2,60}\s*(?:此前|曾在|曾任|曾参与|是.{1,35}(?:一作|作者))/.test(sentence)) {
        background.push(sentence);
      } else technical.push(sentence);
    }
    if (technical.length) work.push(technical.join(''));
  }
  return { background: background.join('\n\n'), work: work.join('\n\n') };
}
