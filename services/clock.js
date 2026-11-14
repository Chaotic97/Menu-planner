// Kitchen-local "today".
//
// Due dates, service-note dates and event dates are calendar days stored as
// 'YYYY-MM-DD' strings in the kitchen's local time. The server runs on UTC, so
// `new Date().toISOString().slice(0, 10)` (or SQL CURRENT_DATE) is the wrong
// day for several hours of every evening service in the Americas.
//
// The browser sends its local date on every API request (X-Client-Date, set in
// public/js/api.js). `clientDateMiddleware` stashes it in AsyncLocalStorage so
// routes AND the services they call can ask `today()` without threading `req`
// through every function.

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Accept the client's date only if it is well-formed and within a day of the
 * server's UTC date (the most any real timezone can differ). The result is
 * therefore always a strict YYYY-MM-DD string and safe to embed in SQL.
 */
function sanitizeClientDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
  const t = Date.parse(value + 'T00:00:00Z');
  if (Number.isNaN(t)) return null;
  const serverMidnight = Date.parse(utcToday() + 'T00:00:00Z');
  if (Math.abs(t - serverMidnight) > DAY_MS) return null;
  return value;
}

function clientDateMiddleware(req, _res, next) {
  const date = sanitizeClientDate(req.headers['x-client-date']);
  const rawTime = req.headers['x-client-time'];
  const time = date && typeof rawTime === 'string' && TIME_RE.test(rawTime) ? rawTime : null;
  storage.run({ date, time }, next);
}

/** Today's date ('YYYY-MM-DD') in the requesting kitchen's local time. */
function today() {
  const store = storage.getStore();
  return (store && store.date) || utcToday();
}

/** Current wall-clock time ('HH:MM') in the requesting kitchen's local time. */
function nowHHMM() {
  const store = storage.getStore();
  return (store && store.time) || new Date().toISOString().slice(11, 16);
}

/** Add whole days to a 'YYYY-MM-DD' string. */
function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

module.exports = { clientDateMiddleware, today, nowHHMM, addDays, sanitizeClientDate };
