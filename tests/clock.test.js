'use strict';

const { clientDateMiddleware, today, nowHHMM, addDays, sanitizeClientDate } = require('../services/clock');

const utcToday = () => new Date().toISOString().slice(0, 10);

function runWith(headers, fn) {
  return new Promise((resolve, reject) => {
    clientDateMiddleware({ headers }, {}, async () => {
      try { resolve(await fn()); } catch (err) { reject(err); }
    });
  });
}

describe('clock — kitchen-local date', () => {
  test('falls back to the server UTC date outside a request', () => {
    expect(today()).toBe(utcToday());
  });

  test('uses the client date when it is within a day of the server date', async () => {
    const yesterday = addDays(utcToday(), -1);
    await runWith({ 'x-client-date': yesterday, 'x-client-time': '21:45' }, async () => {
      expect(today()).toBe(yesterday);
      expect(nowHHMM()).toBe('21:45');
      // Survives async hops, so services called from a route see it too.
      await new Promise((r) => setTimeout(r, 5));
      expect(today()).toBe(yesterday);
    });
  });

  test('ignores malformed or implausible client dates', async () => {
    expect(sanitizeClientDate("2026-01-01'; DROP TABLE tasks;--")).toBeNull();
    expect(sanitizeClientDate('14/11/2026')).toBeNull();
    expect(sanitizeClientDate(addDays(utcToday(), 5))).toBeNull();
    expect(sanitizeClientDate(undefined)).toBeNull();
    await runWith({ 'x-client-date': '1999-01-01', 'x-client-time': '25:99' }, () => {
      expect(today()).toBe(utcToday());
      expect(nowHHMM()).toMatch(/^\d{2}:\d{2}$/);
    });
  });

  test('addDays crosses month and year boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-11-09', 7)).toBe('2026-11-16');
  });
});

describe('clock — kitchen timezone (Claude connector)', () => {
  const { clockInTimeZone, runWithClock, isValidTimeZone } = require('../services/clock');

  test('gives the local date and time in a timezone', () => {
    // 02:30 UTC on 8 Dec is still the evening of 7 Dec in New York
    const at = new Date('2026-12-08T02:30:00Z');
    expect(clockInTimeZone('America/New_York', at)).toEqual({ date: '2026-12-07', time: '21:30' });
    expect(clockInTimeZone('Asia/Tokyo', at)).toEqual({ date: '2026-12-08', time: '11:30' });
  });

  test('unknown zones give no clock, so callers fall back to UTC', () => {
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
    expect(clockInTimeZone('Mars/Olympus')).toEqual({ date: null, time: null });
  });

  test('runWithClock makes today() and nowHHMM() answer from that clock', async () => {
    await runWithClock({ date: '2026-12-07', time: '21:30' }, async () => {
      await Promise.resolve();
      expect(today()).toBe('2026-12-07');
      expect(nowHHMM()).toBe('21:30');
    });
  });
});
