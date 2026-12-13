import type { Interval } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK_ANCHOR = 4 * DAY;

export const INTERVALS: readonly Interval[] = [
  { id: '1min', label: '1m', ms: MINUTE },
  { id: '5min', label: '5m', ms: 5 * MINUTE },
  { id: '15min', label: '15m', ms: 15 * MINUTE },
  { id: '30min', label: '30m', ms: 30 * MINUTE },
  { id: '1h', label: '1H', ms: HOUR },
  { id: '4h', label: '4H', ms: 4 * HOUR },
  { id: '1day', label: '1D', ms: DAY },
  { id: '1week', label: '1W', ms: 7 * DAY },
];

export function intervalById(id: string): Interval {
  const found = INTERVALS.find((i) => i.id === id);
  if (!found) throw new Error(`Unsupported interval ${id}`);
  return found;
}

export function bucketStart(time: number, interval: Interval): number {
  const anchor = interval.ms === 7 * DAY ? WEEK_ANCHOR : 0;
  return Math.floor((time - anchor) / interval.ms) * interval.ms + anchor;
}
