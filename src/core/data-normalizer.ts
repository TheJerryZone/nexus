import type { BarEvent, Candle, DataSource, TradeEvent } from './types.ts';

export interface RawBar {
  readonly time: number | string;
  readonly open: number | string;
  readonly high: number | string;
  readonly low: number | string;
  readonly close: number | string;
  readonly volume?: number | string | null;
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : NaN;
}

export function parseTimestamp(value: number | string): number {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return parseTimestamp(Number(trimmed));
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}T00:00:00Z`
    : /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)
      ? trimmed.replace(' ', 'T')
      : `${trimmed.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

export function normalizeBar(raw: RawBar): Candle | null {
  const candle: Candle = {
    time: parseTimestamp(raw.time),
    open: num(raw.open),
    high: num(raw.high),
    low: num(raw.low),
    close: num(raw.close),
    volume: raw.volume == null || raw.volume === '' ? null : num(raw.volume),
  };
  return isValidCandle(candle) ? candle : null;
}

export function isValidCandle(c: Candle): boolean {
  return (
    Number.isFinite(c.time) &&
    [c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0) &&
    (c.volume === null || (Number.isFinite(c.volume) && c.volume >= 0)) &&
    c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close)
  );
}

export function normalizeBars(raws: readonly RawBar[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const raw of raws) {
    const c = normalizeBar(raw);
    if (c) byTime.set(c.time, c);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export function barEvent(
  candle: Candle,
  symbol: string,
  source: DataSource,
  arrivalTime: number,
  asOf: number,
  id: string | null = null,
): BarEvent {
  return { kind: 'bar', id, symbol, source, eventTime: candle.time, arrivalTime, asOf, candle };
}

export function tradeEvent(
  symbol: string,
  source: DataSource,
  eventTime: number,
  arrivalTime: number,
  price: number,
  volume: number | null,
  id: string | null = null,
): TradeEvent {
  return { kind: 'trade', id, symbol, source, eventTime, arrivalTime, price, volume };
}
