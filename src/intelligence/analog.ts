import type { Candle } from '../core/index.ts';

export interface AnalogMatch {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly correlation: number;
  readonly closes: readonly number[];
  readonly forwardMovePct: number;
}

function returns(candles: readonly Candle[], from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from + 1; i <= to; i++) out.push(Math.log(candles[i].close / candles[i - 1].close));
  return out;
}

export function correlation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

export function findAnalog(candles: readonly Candle[], endIndex: number, window = 30, horizon = 30): AnalogMatch | null {
  if (endIndex - window < 0) return null;
  const target = returns(candles, endIndex - window, endIndex);
  let best: { start: number; corr: number } | null = null;
  for (let start = 0; start + window + horizon <= endIndex - window && start + window + horizon < candles.length; start++) {
    const corr = correlation(target, returns(candles, start, start + window));
    if (!best || corr > best.corr) best = { start, corr };
  }
  if (!best) return null;
  const end = best.start + window;
  const last = Math.min(candles.length - 1, end + horizon);
  const closes: number[] = [];
  for (let i = best.start; i <= last; i++) closes.push(candles[i].close);
  return {
    startIndex: best.start,
    endIndex: end,
    correlation: best.corr,
    closes,
    forwardMovePct: ((candles[last].close - candles[end].close) / candles[end].close) * 100,
  };
}
