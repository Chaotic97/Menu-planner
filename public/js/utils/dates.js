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

/**
 * Parse a server timestamp (created_at, updated_at…) into a Date.
 * PostgreSQL sends ISO strings ('2026-11-15T10:00:00.000Z'); rows written in
 * the SQLite era look like '2026-11-15 10:00:00' and are UTC. Returns null for
 * anything unreadable rather than an Invalid Date.
 */
export function parseServerTime(value) {
  if (!value) return null;
  let str = String(value).trim().replace(' ', 'T');
  if (!/(Z|[+-]d{2}:?d{2})$/i.test(str)) str += 'Z';
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}
