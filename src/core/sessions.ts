import type { MarketSession } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_SCAN = 5000;

function dayStart(t: number): number {
  return Math.floor(t / DAY) * DAY;
}

function weekday(t: number): number {
  return new Date(t).getUTCDay();
}

const US_EQUITY_OPEN = 9 * HOUR + 30 * MINUTE;
const US_EQUITY_CLOSE = 16 * HOUR;

function nthSunday(year: number, month: number, n: number): number {
  const first = Date.UTC(year, month, 1);
  return first + (((7 - new Date(first).getUTCDay()) % 7) + (n - 1) * 7) * DAY;
}

export function newYorkOffset(time: number): number {
  const year = new Date(time).getUTCFullYear();
  const start = nthSunday(year, 2, 2) + 7 * HOUR;
  const end = nthSunday(year, 10, 1) + 6 * HOUR;
  return time >= start && time < end ? -4 * HOUR : -5 * HOUR;
}

export function usEquitySessionBucket(time: number, intervalMs: number): number {
  const offset = newYorkOffset(time);
  const local = Math.floor((time + offset - US_EQUITY_OPEN) / intervalMs) * intervalMs + US_EQUITY_OPEN;
  const start = local - offset;
  const corrected = newYorkOffset(start);
  return corrected === offset ? start : local - corrected;
}

function overlapsUsEquity(t: number, ms: number): boolean {
  if (ms >= DAY) {
    const d = weekday(t);
    return ms > DAY || (d !== 0 && d !== 6);
  }
  const end = t + ms;
  for (let day = dayStart(t); day < end; day += DAY) {
    const d = weekday(day);
    if (d === 0 || d === 6) continue;
    const offset = newYorkOffset(day + 12 * HOUR);
    const open = day + US_EQUITY_OPEN - offset;
    const close = day + US_EQUITY_CLOSE - offset;
    if (t < close && end > open) return true;
  }
  return false;
}

function overlapsForex(t: number, ms: number): boolean {
  const end = t + ms;
  for (let day = dayStart(t); day < end; day += DAY) {
    const d = weekday(day);
    let closedFrom = -1;
    let closedTo = -1;
    if (d === 5) [closedFrom, closedTo] = [day + 22 * HOUR, day + DAY];
    else if (d === 6) [closedFrom, closedTo] = [day, day + DAY];
    else if (d === 0) [closedFrom, closedTo] = [day, day + 22 * HOUR];
    const segFrom = Math.max(t, day);
    const segTo = Math.min(end, day + DAY);
    if (segFrom >= segTo) continue;
    if (closedFrom < 0 || segFrom < closedFrom || segTo > closedTo) return true;
  }
  return false;
}

export function isInSession(session: MarketSession, time: number, intervalMs: number): boolean {
  if (session === 'us-equity') return overlapsUsEquity(time, intervalMs);
  if (session === 'forex') return overlapsForex(time, intervalMs);
  return true;
}

export function isScheduledClosure(session: MarketSession, from: number, to: number, intervalMs: number): boolean {
  if (session === 'continuous') return false;
  let scanned = 0;
  for (let t = from; t < to && scanned < MAX_SCAN; t += intervalMs, scanned++) {
    if (isInSession(session, t, intervalMs)) return false;
  }
  return true;
}
