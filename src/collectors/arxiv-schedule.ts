const easternCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dayMs = 86_400_000;

export function arxivRssDate(instant: string) {
  return easternCalendar.format(new Date(instant));
}

export function expectedArxivRssDates(window: { from: string; until: string }) {
  const from = Date.parse(arxivRssDate(window.from));
  const until = Date.parse(arxivRssDate(window.until));
  const dates: string[] = [];
  // Sunday–Thursday evening announcements reach RSS at the next Eastern midnight.
  // A batch at the edition cutoff is usable because its papers have their own timestamps.
  for (let day = from + dayMs; day <= until; day += dayMs) {
    const date = new Date(day);
    const weekday = date.getUTCDay();
    if (weekday >= 1 && weekday <= 5) dates.push(date.toISOString().slice(0, 10));
  }
  return dates;
}
