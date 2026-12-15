import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { textKey, titleKey } from './paper-award-matching.mjs';

export const awardKey = name => textKey(name.replace(/\s+award$/i, ''));
const paperKey = r => awardKey(r.award) + '/' + titleKey(r.title);
const byline = r => (r.authors ?? []).map(textKey).join('/');
const https = value => URL.parse(value)?.protocol === 'https:';

// A review only covers this announcement and this exact pair of ordered bylines.
// Never apply an alias or permutation from one paper to another.
export function matchesAwardByline(record, announcement) {
  if (!record.authors?.length || !announcement.authors?.length) return false;
  if (byline(record) === byline(announcement)) return true;
  const review = record.bylineReview;
  return Boolean(review?.note && https(review.publicationUrl) && review.publicationUrl === record.paperUrl
    && record.sourceUrl === announcement.sourceUrl && review.announcementUrl === announcement.sourceUrl
    && record.venue === announcement.venue && record.year === announcement.year && paperKey(record) === paperKey(announcement)
    && JSON.stringify(review.announced) === JSON.stringify(announcement.authors)
    && JSON.stringify(review.published) === JSON.stringify(record.authors));
}

// The inventory must come from the announcements, never from the records being tested.
export function auditAwards(saved, {year, sources}) {
  assert(Number.isInteger(year) && Array.isArray(sources));
  const venues = new Set(saved.map(r => r.venue));
  assert(sources.every(s => venues.has(s.venue)) && new Set(sources.map(s => s.venue)).size === sources.length,
    'Unknown or repeated venue');
  const reports = [...venues].map(venue => {
    const source = sources.find(s => s.venue === venue);
    const rows = saved.filter(r => r.year === year && r.venue === venue);
    const issues = [], missing = [], conflicts = [], seen = new Set();
    const papers = source?.papers ?? [], counts = source?.counts ?? {}, links = source?.links ?? [];
    if (!links.length || !links.every(https)) issues.push('缺少来源');
    if (!source) issues.push('未检查');
    if (!papers.length && source?.status !== 'off-year') issues.push('未取得名单');
    if (source?.status === 'off-year' && (papers.length || rows.length || !source.note)) issues.push('届次待核实');
    for (const [kind, n] of Object.entries(counts)) {
      if (!Number.isInteger(n) || n < 1 || papers.filter(r => r.award === kind).length !== n)
        issues.push('数量不符 ' + kind);
    }
    for (const r of papers) {
      const key = paperKey(r);
      if (seen.has(key)) issues.push('重复 ' + r.title);
      seen.add(key);
      if (r.year !== year || r.venue !== venue || !links.includes(r.sourceUrl) || !Object.hasOwn(counts, r.award))
        issues.push('来源或类别未核实 ' + r.title);
      const matches = rows.filter(x => paperKey(x) === key);
      if (!matches.length) missing.push({ title: r.title, award: r.award });
      else if (matches.length > 1 || !matchesAwardByline(matches[0], r) ||
        ['arxivId','doi'].some(k => r[k] && matches[0][k] && r[k] !== matches[0][k])) {
        conflicts.push({ title: r.title, award: r.award, reason: !r.authors?.length ? '未取得独立署名' : '署名、编号或记录冲突' });
      }
    }
    const extra = rows.filter(r => !seen.has(paperKey(r))).map(({title,award}) => ({title,award}));
    const pending = rows.filter(r => !r.workIndex || !r.authors?.length || r.authors.some(name =>
      !r.matchedAuthors?.some(person => person.name === name && /^https:\/\/openalex.org\/A\d+$/.test(person.id))))
      .map(({title,award}) => ({title,award}));
    const clean = !issues.length && !missing.length && !conflicts.length && !extra.length;
    const status = clean && source.status === 'review' ? 'verified'
      : clean && source.status === 'off-year' ? 'off-year' : 'partial';
    return {venue, year, status, note: source?.note, links, counts, listed: papers.length, stored: rows.length,
      issues, missing, extra, conflicts, pending};
  });
  return {year, checkedAt: new Date().toISOString(), total: reports.length,
    verified: reports.filter(r => r.status === 'verified').length,
    partial: reports.filter(r => r.status === 'partial').length,
    offYear: reports.filter(r => r.status === 'off-year').length, reports};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = path => JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/, ''));
  const input = read(process.argv[2]);
  const result = auditAwards(read(new URL('../config/paper-awards.json', import.meta.url)), input);
  if (process.argv[3] === '--missing') {
    const missing = result.reports.flatMap(report => {
      if (report.issues.length || !report.missing.length) return [];
      const source = input.sources.find(s => s.venue === report.venue);
      return source.papers.filter(p => p.authors?.length && report.missing.some(r => paperKey(r) === paperKey(p)));
    });
    console.log(JSON.stringify(missing, null, 2));
    process.exit(0);
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.partial) process.exitCode = 2;
}
