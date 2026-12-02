import assert from 'node:assert/strict';

export type TimeEvidence =
  | { precision: 'instant'; utc: string }
  | { precision: 'date'; calendarDate: string }
  | { precision: 'unknown' };

const DAY = 86_400_000;
const BEIJING = 8 * 3_600_000;
const FIRST_AFTERNOON_ISSUE = '2026-12-03';

export function dateOnly(value: string): string {
  assert.match(value, /^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
  const date = new Date(value + 'T00:00:00Z');
  assert.equal(date.toISOString().slice(0, 10), value, 'Invalid calendar date');
  return value;
}

export function utcInstant(value: string): string {
  assert.match(value, /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)(?:\s+\d{4})?$/i, 'Timestamp needs an explicit offset');
  return new Date(value).toISOString();
}

export function beijingDate(utc: string): string {
  return new Date(Date.parse(utc) + BEIJING).toISOString().slice(0, 10);
}

export function issueWindow(issue: string) {
  const day = Date.parse(dateOnly(issue) + 'T00:00:00Z');
  const cutoffOffset = (issue >= FIRST_AFTERNOON_ISSUE ? 5 : 1) * 3_600_000;
  // The first afternoon edition starts at the preceding morning cutoff.
  const startOffset = issue === FIRST_AFTERNOON_ISSUE ? 3_600_000 : cutoffOffset;
  return {
    issue,
    timeZone: 'Asia/Shanghai',
    from: new Date(day - DAY + startOffset).toISOString(),
    until: new Date(day + cutoffOffset).toISOString(),
  };
}

export function sectionFor(published: TimeEvidence, window: ReturnType<typeof issueWindow>) {
  if (published.precision === 'instant') {
    if (published.utc >= window.until) return 'future';
    if (published.utc >= window.from) return 'new';
  }
  if (published.precision === 'date' && published.calendarDate > window.issue) return 'future';
  return 'recent';
}

export function effectiveDate(time: TimeEvidence): string | null {
  if (time.precision === 'instant') return beijingDate(time.utc);
  return time.precision === 'date' ? time.calendarDate : null;
}

export function compareTime(a: TimeEvidence, b: TimeEvidence): number {
  if (a.precision === 'unknown') return b.precision === 'unknown' ? 0 : 1;
  if (b.precision === 'unknown') return -1;
  if (a.precision === 'instant' && b.precision === 'instant') return a.utc.localeCompare(b.utc);
  const aDate = a.precision === 'instant' ? beijingDate(a.utc) : a.calendarDate;
  const bDate = b.precision === 'instant' ? beijingDate(b.utc) : b.calendarDate;
  return aDate.localeCompare(bDate) || Number(a.precision === 'date') - Number(b.precision === 'date');
}
