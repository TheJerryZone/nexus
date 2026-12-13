import type { Candle } from '../core/index.ts';

export type VolRegime = 'expansion' | 'contraction' | 'normal';

export interface VolPoint {
  readonly time: number;
  readonly index: number;
  readonly value: number;
  readonly percentile: number;
  readonly regime: VolRegime;
}

export interface VolSegment {
  readonly kind: Exclude<VolRegime, 'normal'>;
  readonly from: number;
  readonly to: number;
  readonly bars: number;
  readonly peak: number;
}

export interface VolAnalog {
  readonly time: number;
  readonly value: number;
  readonly forwardMovePct: number;
  readonly forwardRangePct: number;
  readonly nextRegime: VolRegime;
}

export interface VolatilityAnalysis {
  readonly window: number;
  readonly longWindow: number;
  readonly horizon: number;
  readonly points: readonly VolPoint[];
  readonly values: ReadonlyMap<number, number>;
  readonly low: number;
  readonly high: number;
  readonly median: number;
  readonly segments: readonly VolSegment[];
  readonly current: VolPoint | null;
  readonly regimeBars: number;
  readonly longValue: number | null;
  readonly ratio: number | null;
  readonly analogs: readonly VolAnalog[];
  readonly explanation: readonly string[];
}

export interface VolatilityOptions {
  readonly window?: number;
  readonly longWindow?: number;
  readonly horizon?: number;
  readonly lowPct?: number;
  readonly highPct?: number;
  readonly minSegment?: number;
}

export function rollingVolatility(candles: readonly Candle[], window: number): Float64Array {
  const out = new Float64Array(candles.length).fill(Number.NaN);
  let sum = 0;
  let sq = 0;
  const r = new Float64Array(candles.length);
  for (let i = 1; i < candles.length; i++) {
    r[i] = Math.log(candles[i].close / candles[i - 1].close) * 100;
    sum += r[i];
    sq += r[i] * r[i];
    if (i > window) {
      sum -= r[i - window];
      sq -= r[i - window] * r[i - window];
    }
    if (i >= window) {
      const mean = sum / window;
      out[i] = Math.sqrt(Math.max(0, sq / window - mean * mean) * (window / Math.max(1, window - 1)));
    }
  }
  return out;
}

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function rank(sorted: readonly number[], v: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return sorted.length ? (lo / sorted.length) * 100 : 0;
}

function ordinal(n: number): string {
  const r = Math.round(n);
  const s = r % 100 >= 11 && r % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][r % 10] ?? 'th';
  return `${r}${s}`;
}

export function analyzeVolatility(candles: readonly Candle[], options: VolatilityOptions = {}): VolatilityAnalysis {
  const window = options.window ?? 20;
  const longWindow = options.longWindow ?? 100;
  const horizon = options.horizon ?? 10;
  const minSegment = options.minSegment ?? 3;
  const vol = rollingVolatility(candles, window);
  const longVol = rollingVolatility(candles, longWindow);
  const finite: number[] = [];
  for (const v of vol) if (Number.isFinite(v)) finite.push(v);
  const sorted = finite.slice().sort((a, b) => a - b);
  const low = quantile(sorted, options.lowPct ?? 0.2);
  const high = quantile(sorted, options.highPct ?? 0.8);
  const median = quantile(sorted, 0.5);
  const points: VolPoint[] = [];
  const values = new Map<number, number>();
  for (let i = 0; i < candles.length; i++) {
    const v = vol[i];
    if (!Number.isFinite(v)) continue;
    const regime: VolRegime = v >= high ? 'expansion' : v <= low ? 'contraction' : 'normal';
    points.push({ time: candles[i].time, index: i, value: v, percentile: rank(sorted, v), regime });
    values.set(candles[i].time, v);
  }

  const segments: VolSegment[] = [];
  let runStart = 0;
  for (let k = 1; k <= points.length; k++) {
    if (k < points.length && points[k].regime === points[runStart].regime && points[k].index === points[k - 1].index + 1) continue;
    const kind = points[runStart]?.regime;
    const bars = k - runStart;
    if (kind && kind !== 'normal' && bars >= minSegment) {
      let peak = points[runStart].value;
      for (let j = runStart; j < k; j++) peak = kind === 'expansion' ? Math.max(peak, points[j].value) : Math.min(peak, points[j].value);
      segments.push({ kind, from: points[runStart].time, to: points[k - 1].time, bars, peak });
    }
    runStart = k;
  }

  const current = points[points.length - 1] ?? null;
  let regimeBars = 0;
  if (current) for (let k = points.length - 1; k >= 0 && points[k].regime === current.regime; k--) regimeBars++;
  const lastLong = candles.length ? longVol[candles.length - 1] : Number.NaN;
  const longValue = Number.isFinite(lastLong) ? lastLong : null;
  const ratio = current && longValue ? current.value / longValue : null;

  const analogs: VolAnalog[] = [];
  if (current) {
    const cutoff = current.index - horizon - window;
    const candidates = points
      .filter((p) => p.index <= cutoff && p.index + horizon < candles.length && p.regime === current.regime && Math.abs(p.value - current.value) <= current.value * 0.15)
      .sort((a, b) => Math.abs(a.value - current.value) - Math.abs(b.value - current.value));
    for (const p of candidates) {
      if (analogs.length >= 3) break;
      if (analogs.some((a) => Math.abs(candles.findIndex((c) => c.time === a.time) - p.index) < window)) continue;
      const base = candles[p.index].close;
      let hi = base;
      let lo = base;
      for (let j = p.index + 1; j <= p.index + horizon; j++) {
        hi = Math.max(hi, candles[j].high);
        lo = Math.min(lo, candles[j].low);
      }
      const after = points.find((q) => q.index === p.index + horizon);
      analogs.push({
        time: p.time,
        value: p.value,
        forwardMovePct: ((candles[p.index + horizon].close - base) / base) * 100,
        forwardRangePct: ((hi - lo) / base) * 100,
        nextRegime: after?.regime ?? 'normal',
      });
    }
  }

  const explanation: string[] = [];
  if (!current) {
    explanation.push(`At least ${window + 1} candles are needed to measure volatility.`);
  } else {
    const label = current.regime === 'expansion' ? 'expanding' : current.regime === 'contraction' ? 'contracting' : 'within its normal band';
    explanation.push(`Volatility is ${label}: σ${window} is ${current.value.toFixed(3)}% per bar, the ${ordinal(current.percentile)} percentile of the ${points.length} measured bars.`);
    if (current.regime !== 'normal') explanation.push(`This ${current.regime} has lasted ${regimeBars} bar${regimeBars === 1 ? '' : 's'}.`);
    const prev = [...segments].reverse().find((s) => s.to < current.time - 0 && s.kind !== current.regime);
    if (prev) explanation.push(`The previous ${prev.kind} lasted ${prev.bars} bars, with σ reaching ${prev.peak.toFixed(3)}%.`);
    if (ratio !== null) {
      const word = ratio > 1.15 ? 'above' : ratio < 0.87 ? 'below' : 'in line with';
      explanation.push(`Short-term σ${window} is ${ratio.toFixed(2)}× the longer σ${longWindow}, so recent movement is ${word} the longer baseline.`);
    }
    if (analogs.length) {
      const avgRange = analogs.reduce((a, b) => a + b.forwardRangePct, 0) / analogs.length;
      const ups = analogs.filter((a) => a.forwardMovePct > 0).length;
      explanation.push(`In ${analogs.length} similar past episode${analogs.length === 1 ? '' : 's'}, the next ${horizon} bars spanned ${avgRange.toFixed(2)}% on average, and price ended higher in ${ups}.`);
    } else {
      explanation.push('No comparable earlier episode was found in the loaded history.');
    }
  }

  return { window, longWindow, horizon, points, values, low, high, median, segments, current, regimeBars, longValue, ratio, analogs, explanation };
}
