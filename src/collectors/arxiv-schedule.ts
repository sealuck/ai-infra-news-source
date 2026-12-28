const easternCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dayMs = 86_400_000;

// arXiv's published no-deadline dates (Eastern), not US federal holidays.
// https://info.arxiv.org/help/availability.html#holidays
// https://blog.arxiv.org/2026/11/25/holiday-announcement-schedule/
// Leave unlisted dates on the normal schedule so an unknown outage is retried.
const holidayDeadlines = [
  '2026-01-01', '2026-01-19', '2026-06-19', '2026-07-03', '2026-09-07',
  '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-10-11', '2027-11-11', '2027-11-25',
  '2027-12-24', '2027-12-31',
];
// A Friday deadline feeds Sunday's announcement and Monday's RSS. In
// particular, Christmas on Friday does not cancel Thursday's announcement.
const skippedRssDates = new Set(holidayDeadlines.map(iso => {
  const deadline = new Date(iso);
  return deadline.getTime() + (deadline.getUTCDay() === 5 ? 3 : 1) * dayMs;
}));

export function arxivRssDate(instant: string) {
  return easternCalendar.format(new Date(instant));
}

export function arxivRssSchedule(window: { from: string; until: string }) {
  const from = Date.parse(arxivRssDate(window.from));
  const until = Date.parse(arxivRssDate(window.until));
  const dates: string[] = [];
  let holiday = false;
  // Sunday–Thursday evening announcements reach RSS at the next Eastern midnight.
  // A batch at the edition cutoff is usable because its papers have their own timestamps.
  for (let day = from + dayMs; day <= until; day += dayMs) {
    if (skippedRssDates.has(day)) {
      holiday = true;
      continue;
    }
    const date = new Date(day);
    const weekday = date.getUTCDay();
    if (weekday >= 1 && weekday <= 5) dates.push(date.toISOString().slice(0, 10));
  }
  return { dates, holiday };
}

export function expectedArxivRssDates(window: { from: string; until: string }) {
  return arxivRssSchedule(window).dates;
}
