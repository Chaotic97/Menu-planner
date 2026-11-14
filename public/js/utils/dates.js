// Calendar-date helpers.
//
// Dates in PlateStack ("due today", service-note dates, week starts) are
// kitchen-local calendar days stored as 'YYYY-MM-DD' strings. Never derive
// them with `new Date().toISOString()` — that is the UTC date, which is
// already "tomorrow" during evening service in the Americas and "yesterday"
// just after midnight in Europe/Asia.

const pad = (n) => String(n).padStart(2, '0');

/** Local calendar date of a Date object as 'YYYY-MM-DD'. */
export function toLocalDateStr(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Today's local calendar date as 'YYYY-MM-DD'. */
export function todayStr() {
  return toLocalDateStr(new Date());
}

/** Parse 'YYYY-MM-DD' as a local date (at noon, so DST shifts can't change the day). */
export function parseLocalDate(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

/** Add (or subtract) whole days to a 'YYYY-MM-DD' string. */
export function addDays(dateStr, days) {
  const d = parseLocalDate(dateStr);
  d.setDate(d.getDate() + days);
  return toLocalDateStr(d);
}
