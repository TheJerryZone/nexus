import { formatClock, formatDay, formatMonth } from './format.ts';
import type { Candle } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface Span {
  readonly ms: number;
  readonly months: number;
}

const SPANS: readonly Span[] = [
  ...[1, 5, 15, 30].map((m) => ({ ms: m * MINUTE, months: 0 })),
  ...[1, 2, 3, 6, 12].map((h) => ({ ms: h * HOUR, months: 0 })),
  ...[1, 2, 7, 14].map((d) => ({ ms: d * DAY, months: 0 })),
  ...[1, 3, 6, 12].map((months) => ({ ms: months * 30 * DAY, months })),
];

export interface TimeTick {
  readonly index: number;
  readonly time: number;
  readonly label: string;
  readonly major: boolean;
}

function localOffset(time: number): number {
  return new Date(time).getTimezoneOffset() * MINUTE;
}

function spanKey(time: number, span: Span): number {
  if (span.months > 0) {
    const d = new Date(time);
    return Math.floor((d.getFullYear() * 12 + d.getMonth()) / span.months);
  }
  return Math.floor((time - localOffset(time)) / span.ms);
}

function label(prev: number | null, time: number): { label: string; major: boolean } {
  const d = new Date(time);
  const p = prev === null ? null : new Date(prev);
  if (!p || p.getFullYear() !== d.getFullYear()) {
    if (d.getMonth() === 0 && d.getDate() <= 7) return { label: String(d.getFullYear()), major: true };
  }
  if (!p || p.getMonth() !== d.getMonth()) {
    if (d.getDate() <= 7 && d.getHours() === 0 && d.getMinutes() === 0) return { label: formatMonth(time), major: true };
  }
  if (!p || p.getDate() !== d.getDate()) {
    if (d.getHours() === 0 && d.getMinutes() === 0) return { label: formatDay(time), major: true };
    if (!p) return { label: formatDay(time), major: true };
  }
  return { label: formatClock(time), major: false };
}

export function buildTimeTicks(
  candles: readonly Candle[],
  firstIndex: number,
  barSpacing: number,
  intervalMs: number,
  minLabelSpacingPx = 90,
): TimeTick[] {
  if (candles.length === 0) return [];
  const targetMs = (minLabelSpacingPx / barSpacing) * intervalMs;
  const span = SPANS.find((s) => s.ms >= targetMs && s.ms >= intervalMs) ?? SPANS[SPANS.length - 1];
  const ticks: TimeTick[] = [];
  let prevKey: number | null = null;
  let prevTime: number | null = null;
  let lastIndex = Number.NEGATIVE_INFINITY;
  const minBars = minLabelSpacingPx / barSpacing / 1.6;
  for (let i = 0; i < candles.length; i++) {
    const t = candles[i].time;
    const key = spanKey(t, span);
    if (prevKey !== null && key !== prevKey && i + firstIndex - lastIndex >= minBars) {
      const { label: text, major } = label(prevTime, t);
      const dayLevel = intervalMs >= DAY;
      ticks.push({
        index: i + firstIndex,
        time: t,
        label: dayLevel && !major ? formatDay(t) : text,
        major,
      });
      lastIndex = i + firstIndex;
    }
    prevKey = key;
    prevTime = t;
  }
  return ticks;
}
