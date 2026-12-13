import { formatDateTime, isScheduledClosure, ordinal, type Candle, type MarketSession } from '../core/index.ts';
import { correlation } from './analog.ts';

export type VolMeasure = 'realized' | 'stdev' | 'atr' | 'range';
export type VolLevel = 'low' | 'normal' | 'high' | 'extreme';
export type VolDirection = 'expanding' | 'contracting' | 'stable';

export const VOL_LEVELS: readonly VolLevel[] = ['low', 'normal', 'high', 'extreme'];
export const VOL_WINDOWS: readonly number[] = [10, 20, 50, 100];
export const OUTCOME_HORIZONS: readonly number[] = [5, 10, 20, 50];

export const MEASURES: readonly { readonly id: VolMeasure; readonly label: string; readonly short: string; readonly definition: string }[] = [
  { id: 'realized', label: 'Realized volatility', short: 'RV', definition: 'Root mean square of candle-to-candle log returns over the window, in percent per candle.' },
  { id: 'stdev', label: 'Rolling standard deviation', short: 'σ', definition: 'Sample standard deviation of candle-to-candle log returns over the window, in percent per candle.' },
  { id: 'atr', label: 'Average True Range', short: 'ATR', definition: 'Mean true range (high, low and previous close) over the window, as a percent of the previous close.' },
  { id: 'range', label: 'Price range', short: 'Range', definition: 'Mean high-to-low range over the window, as a percent of the close.' },
];

export interface MemoryConfig {
  readonly window: number;
  readonly longWindow: number;
  readonly measure: VolMeasure;
  readonly lookback: number;
  readonly minHistory: number;
  readonly lowPct: number;
  readonly highPct: number;
  readonly extremePct: number;
  readonly hysteresis: number;
  readonly smoothing: number;
  readonly minDuration: number;
  readonly rateSpan: number;
  readonly rateThreshold: number;
  readonly intervalMs: number;
  readonly session: MarketSession;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  window: 20,
  longWindow: 100,
  measure: 'realized',
  lookback: 500,
  minHistory: 40,
  lowPct: 20,
  highPct: 80,
  extremePct: 95,
  hysteresis: 3,
  smoothing: 3,
  minDuration: 5,
  rateSpan: 5,
  rateThreshold: 15,
  intervalMs: 60_000,
  session: 'continuous',
};

export function normalizeMemoryConfig(patch: Partial<MemoryConfig>, base: MemoryConfig = DEFAULT_MEMORY_CONFIG): MemoryConfig {
  const c = { ...base, ...patch };
  const int = (v: number, lo: number, hi: number, d: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
  const num = (v: number, lo: number, hi: number, d: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const window = int(c.window, 2, 500, base.window);
  const lowPct = num(c.lowPct, 1, 49, base.lowPct);
  const highPct = num(c.highPct, Math.max(51, lowPct + 2), 98, base.highPct);
  const extremePct = num(c.extremePct, highPct + 1, 99.5, Math.min(99.5, Math.max(base.extremePct, highPct + 1)));
  return {
    window,
    longWindow: int(c.longWindow, window + 1, 5000, Math.max(window * 5, 100)),
    measure: MEASURES.some((m) => m.id === c.measure) ? c.measure : base.measure,
    lookback: int(c.lookback, 20, 20_000, base.lookback),
    minHistory: int(c.minHistory, 10, 5000, base.minHistory),
    lowPct,
    highPct,
    extremePct,
    hysteresis: num(c.hysteresis, 0, 15, base.hysteresis),
    smoothing: int(c.smoothing, 1, 50, base.smoothing),
    minDuration: int(c.minDuration, 1, 200, base.minDuration),
    rateSpan: int(c.rateSpan, 1, 200, base.rateSpan),
    rateThreshold: num(c.rateThreshold, 1, 500, base.rateThreshold),
    intervalMs: c.intervalMs > 0 ? c.intervalMs : base.intervalMs,
    session: c.session,
  };
}

export interface VolState {
  readonly index: number;
  readonly time: number;
  readonly value: number;
  readonly smoothed: number;
  readonly percentile: number;
  readonly sample: number;
  readonly rate: number | null;
  readonly level: VolLevel;
  readonly direction: VolDirection;
  readonly barsInRegime: number;
  readonly regimeStart: number;
  readonly pending: { readonly level: VolLevel; readonly bars: number; readonly needed: number } | null;
  readonly longValue: number | null;
  readonly ratio: number | null;
  readonly rangeRatio: number | null;
}

export interface Regime {
  readonly id: string;
  readonly level: VolLevel;
  readonly previous: VolLevel | null;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly from: number;
  readonly to: number;
  readonly confirmedAt: number;
  readonly bars: number;
  readonly ongoing: boolean;
  readonly maxVol: number;
  readonly minVol: number;
  readonly avgPercentile: number;
  readonly endPercentile: number;
  readonly priceMovePct: number;
  readonly priceRangePct: number;
  readonly expandingBars: number;
  readonly contractingBars: number;
  readonly significant: boolean;
}

export interface UpdateStats {
  readonly total: number;
  readonly from: number;
  readonly recomputed: number;
  readonly full: boolean;
  readonly gaps: number;
}

export interface FingerprintAxis {
  readonly key: 'intensity' | 'speed' | 'consistency' | 'trend' | 'duration' | 'persistence';
  readonly label: string;
  readonly value: number;
  readonly reading: string;
  readonly hint: string;
}

export interface Fingerprint {
  readonly index: number;
  readonly time: number;
  readonly axes: readonly FingerprintAxis[];
}

export interface FingerprintComparison {
  readonly similarity: number;
  readonly axes: readonly { readonly key: FingerprintAxis['key']; readonly label: string; readonly a: number; readonly b: number; readonly diff: number }[];
  readonly closest: readonly string[];
  readonly furthest: readonly string[];
}

export interface SimilarityComponent {
  readonly key: string;
  readonly label: string;
  readonly weight: number;
  readonly similarity: number | null;
  readonly current: string;
  readonly match: string;
  readonly note?: string;
}

export interface HorizonOutcome {
  readonly horizon: number;
  readonly returnPct: number;
  readonly mfePct: number;
  readonly maePct: number;
  readonly volChangePct: number | null;
  readonly volOutcome: 'expanded' | 'contracted' | 'unchanged' | null;
  readonly gaps: boolean;
}

export interface SimilarMatch {
  readonly index: number;
  readonly time: number;
  readonly from: number;
  readonly score: number;
  readonly level: VolLevel;
  readonly direction: VolDirection;
  readonly components: readonly SimilarityComponent[];
  readonly matching: readonly string[];
  readonly outcomes: readonly (HorizonOutcome | null)[];
}

export interface SimilarityOptions {
  readonly limit?: number;
  readonly minScore?: number;
  readonly targetIndex?: number;
  readonly weights?: Partial<Record<string, number>>;
}

export interface SimilarityResult {
  readonly targetIndex: number;
  readonly targetTime: number;
  readonly considered: number;
  readonly minScore: number;
  readonly matches: readonly SimilarMatch[];
  readonly volumeUsed: boolean;
  readonly reason: string | null;
}

export interface OutcomeSummary {
  readonly horizon: number;
  readonly matches: number;
  readonly n: number;
  readonly sufficient: boolean;
  readonly confidence: 'none' | 'very small' | 'small' | 'moderate';
  readonly note: string;
  readonly positive: number;
  readonly negative: number;
  readonly flat: number;
  readonly mean: number | null;
  readonly median: number | null;
  readonly q1: number | null;
  readonly q3: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly positiveShare: readonly [number, number] | null;
  readonly bestMfe: number | null;
  readonly medianMfe: number | null;
  readonly worstMae: number | null;
  readonly medianMae: number | null;
  readonly expanded: number;
  readonly contracted: number;
  readonly unchanged: number;
  readonly bins: readonly { readonly from: number; readonly to: number; readonly count: number }[];
}

export interface RegimeSummary {
  readonly ready: boolean;
  readonly reason: string | null;
  readonly candles: number;
  readonly gaps: number;
  readonly time: number | null;
  readonly level: VolLevel | null;
  readonly direction: VolDirection | null;
  readonly percentile: number | null;
  readonly value: number | null;
  readonly annualized: number | null;
  readonly rate: number | null;
  readonly barsInRegime: number | null;
  readonly pending: VolLevel | null;
}

const MIN_OUTCOME_SAMPLE = 5;
const AXIS_LABEL: Record<FingerprintAxis['key'], string> = {
  intensity: 'Intensity',
  speed: 'Expansion speed',
  consistency: 'Range consistency',
  trend: 'Trend stability',
  duration: 'Regime duration',
  persistence: 'Persistence',
};

function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function periodsPerYear(intervalMs: number, session: MarketSession): number {
  const DAY = 86_400_000;
  if (intervalMs >= 7 * DAY) return 52;
  const days = session === 'us-equity' ? 252 : session === 'forex' ? 260 : 365;
  if (intervalMs >= DAY) return days;
  const hours = session === 'us-equity' ? 6.5 : 24;
  return (days * hours * 3_600_000) / intervalMs;
}

export class VolatilityMemory {
  private cfg: MemoryConfig;
  private n = 0;
  private cap = 0;
  private time = new Float64Array(0);
  private open = new Float64Array(0);
  private high = new Float64Array(0);
  private low = new Float64Array(0);
  private close = new Float64Array(0);
  private volume = new Float64Array(0);
  private ret = new Float64Array(0);
  private valid = new Uint8Array(0);
  private pValid = new Float64Array(0);
  private pR = new Float64Array(0);
  private pR2 = new Float64Array(0);
  private pAbs = new Float64Array(0);
  private pTR = new Float64Array(0);
  private pRange = new Float64Array(0);
  private pRange2 = new Float64Array(0);
  private pVol = new Float64Array(0);
  private pVolMissing = new Float64Array(0);
  private vol = new Float64Array(0);
  private smooth = new Float64Array(0);
  private pct = new Float64Array(0);
  private sample = new Int32Array(0);
  private rate = new Float64Array(0);
  private known = new Int8Array(0);
  private cand = new Int8Array(0);
  private candCount = new Int32Array(0);
  private candStart = new Int32Array(0);
  private startOf = new Int32Array(0);
  private dir = new Int8Array(0);
  private durScore = new Float32Array(0);
  private completions: { index: number; bars: number }[] = [];
  private regimeList: Regime[] = [];
  private seriesMap = new Map<number, number>();
  private target = -1;
  private last: UpdateStats = { total: 0, from: 0, recomputed: 0, full: true, gaps: 0 };
  private rev = 0;
  private simCache: { key: string; result: SimilarityResult } | null = null;

  constructor(config: Partial<MemoryConfig> = {}) {
    this.cfg = normalizeMemoryConfig(config);
  }

  get config(): MemoryConfig {
    return this.cfg;
  }

  get size(): number {
    return this.n;
  }

  get stats(): UpdateStats {
    return this.last;
  }

  get revision(): number {
    return this.rev;
  }

  get targetIndex(): number {
    return this.target;
  }

  get minimumCandles(): number {
    return this.cfg.window + this.cfg.smoothing + this.cfg.minHistory;
  }

  configure(patch: Partial<MemoryConfig>): boolean {
    const next = normalizeMemoryConfig(patch, this.cfg);
    if ((Object.keys(next) as (keyof MemoryConfig)[]).every((k) => next[k] === this.cfg[k])) return false;
    this.cfg = next;
    this.clear();
    return true;
  }

  clear(): void {
    this.n = 0;
    this.target = -1;
    this.completions = [];
    this.regimeList = [];
    this.seriesMap.clear();
    this.simCache = null;
    this.rev++;
    this.last = { total: 0, from: 0, recomputed: 0, full: true, gaps: 0 };
  }

  private grow(n: number): void {
    if (n <= this.cap) return;
    const cap = Math.max(n + 64, Math.ceil(this.cap * 1.5), 512);
    const f64 = (a: Float64Array) => {
      const b = new Float64Array(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    const i32 = (a: Int32Array) => {
      const b = new Int32Array(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    const i8 = (a: Int8Array) => {
      const b = new Int8Array(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    this.time = f64(this.time);
    this.open = f64(this.open);
    this.high = f64(this.high);
    this.low = f64(this.low);
    this.close = f64(this.close);
    this.volume = f64(this.volume);
    this.ret = f64(this.ret);
    this.pValid = f64(this.pValid);
    this.pR = f64(this.pR);
    this.pR2 = f64(this.pR2);
    this.pAbs = f64(this.pAbs);
    this.pTR = f64(this.pTR);
    this.pRange = f64(this.pRange);
    this.pRange2 = f64(this.pRange2);
    this.pVol = f64(this.pVol);
    this.pVolMissing = f64(this.pVolMissing);
    this.vol = f64(this.vol);
    this.smooth = f64(this.smooth);
    this.pct = f64(this.pct);
    this.rate = f64(this.rate);
    this.sample = i32(this.sample);
    this.candCount = i32(this.candCount);
    this.candStart = i32(this.candStart);
    this.startOf = i32(this.startOf);
    this.known = i8(this.known);
    this.cand = i8(this.cand);
    this.dir = i8(this.dir);
    const valid = new Uint8Array(cap);
    valid.set(this.valid.subarray(0, this.n));
    this.valid = valid;
    const dur = new Float32Array(cap);
    dur.set(this.durScore.subarray(0, this.n));
    this.durScore = dur;
    this.cap = cap;
  }

  private firstDifference(candles: readonly Candle[]): number {
    const m = Math.min(this.n, candles.length);
    if (m === 0 || candles[0].time !== this.time[0]) return 0;
    for (let i = 0; i < m; i++) {
      const c = candles[i];
      const v = c.volume === null ? Number.NaN : c.volume;
      if (c.time !== this.time[i] || c.close !== this.close[i] || c.high !== this.high[i] || c.low !== this.low[i] || c.open !== this.open[i] || !(v === this.volume[i] || (Number.isNaN(v) && Number.isNaN(this.volume[i])))) return i;
    }
    return m;
  }

  update(candles: readonly Candle[], now: number = Number.POSITIVE_INFINITY): UpdateStats {
    const d = this.firstDifference(candles);
    const n = candles.length;
    const prevTarget = this.target;
    const lastTime = n ? candles[n - 1].time : 0;
    const target = n === 0 ? -1 : now < lastTime + this.cfg.intervalMs ? n - 2 : n - 1;
    if (d === n && n === this.n) {
      if (target !== prevTarget) {
        this.target = target;
        this.rev++;
      }
      this.last = { total: n, from: n, recomputed: 0, full: false, gaps: this.last.gaps };
      return this.last;
    }
    this.grow(n);
    for (let i = d; i < n; i++) {
      const c = candles[i];
      this.time[i] = c.time;
      this.open[i] = c.open;
      this.high[i] = c.high;
      this.low[i] = c.low;
      this.close[i] = c.close;
      this.volume[i] = c.volume === null ? Number.NaN : c.volume;
    }
    for (let i = n; i < this.n; i++) this.seriesMap.delete(this.time[i]);
    this.n = n;
    this.target = target;
    this.computeMeasures(d);
    this.classify(d);
    let gaps = 0;
    for (let i = 1; i < n; i++) if (!this.valid[i]) gaps++;
    if (d <= target || target !== prevTarget || gaps !== this.last.gaps) {
      this.buildRegimes(d);
      this.rev++;
      this.simCache = null;
    }
    this.last = { total: n, from: d, recomputed: n - d, full: d === 0, gaps };
    return this.last;
  }

  private joinValid(i: number): boolean {
    const prev = this.time[i - 1];
    const t = this.time[i];
    const step = this.cfg.intervalMs;
    if (!(this.close[i - 1] > 0) || !(this.close[i] > 0)) return false;
    if (t - prev <= step * 1.5) return true;
    return isScheduledClosure(this.cfg.session, prev + step, t, step);
  }

  private windowMeasure(i: number, w: number, measure: VolMeasure): number {
    if (i < w) return Number.NaN;
    if (measure === 'range') return (this.pRange[i] - this.pRange[i - w]) / w;
    const k = this.pValid[i] - this.pValid[i - w];
    if (k < Math.max(2, Math.ceil(w * 0.8))) return Number.NaN;
    if (measure === 'atr') return (this.pTR[i] - this.pTR[i - w]) / k;
    const s2 = this.pR2[i] - this.pR2[i - w];
    if (measure === 'realized') return Math.sqrt(Math.max(0, s2 / k));
    const mean = (this.pR[i] - this.pR[i - w]) / k;
    return Math.sqrt(Math.max(0, s2 / k - mean * mean) * (k / (k - 1)));
  }

  private computeMeasures(d: number): void {
    const { window, smoothing, lookback, minHistory, rateSpan, measure } = this.cfg;
    const n = this.n;
    for (let i = d; i < n; i++) {
      const prev = i > 0 ? i - 1 : 0;
      const ok = i > 0 && this.joinValid(i);
      const r = ok ? Math.log(this.close[i] / this.close[i - 1]) * 100 : 0;
      const pc = ok ? this.close[i - 1] : this.close[i];
      const tr = ok ? (Math.max(this.high[i] - this.low[i], Math.abs(this.high[i] - pc), Math.abs(this.low[i] - pc)) / pc) * 100 : 0;
      const range = this.close[i] > 0 ? ((this.high[i] - this.low[i]) / this.close[i]) * 100 : 0;
      const base = i > 0 ? 1 : 0;
      this.ret[i] = r;
      this.valid[i] = ok ? 1 : 0;
      this.pValid[i] = base * this.pValid[prev] + (ok ? 1 : 0);
      this.pR[i] = base * this.pR[prev] + r;
      this.pR2[i] = base * this.pR2[prev] + r * r;
      this.pAbs[i] = base * this.pAbs[prev] + Math.abs(r);
      this.pTR[i] = base * this.pTR[prev] + tr;
      this.pRange[i] = base * this.pRange[prev] + range;
      this.pRange2[i] = base * this.pRange2[prev] + range * range;
      const v = this.volume[i];
      this.pVol[i] = base * this.pVol[prev] + (Number.isNaN(v) ? 0 : v);
      this.pVolMissing[i] = base * this.pVolMissing[prev] + (Number.isNaN(v) ? 1 : 0);
      const value = this.windowMeasure(i, window, measure);
      this.vol[i] = value;
      if (Number.isFinite(value)) this.seriesMap.set(this.time[i], value);
      else this.seriesMap.delete(this.time[i]);
    }
    for (let i = d; i < n; i++) {
      let s = 0;
      let ok = i >= smoothing - 1;
      for (let j = i - smoothing + 1; ok && j <= i; j++) {
        if (Number.isFinite(this.vol[j])) s += this.vol[j];
        else ok = false;
      }
      this.smooth[i] = ok ? s / smoothing : Number.NaN;
    }
    for (let i = d; i < n; i++) {
      const v = this.smooth[i];
      let below = 0;
      let equal = 0;
      let count = 0;
      if (Number.isFinite(v)) {
        for (let j = Math.max(0, i - lookback); j < i; j++) {
          const x = this.smooth[j];
          if (!Number.isFinite(x)) continue;
          count++;
          if (x < v) below++;
          else if (x === v) equal++;
        }
      }
      this.sample[i] = count;
      this.pct[i] = count >= minHistory ? ((below + equal * 0.5) / count) * 100 : Number.NaN;
      const b = i >= rateSpan ? this.smooth[i - rateSpan] : Number.NaN;
      this.rate[i] = Number.isFinite(v) && Number.isFinite(b) && b > 0 ? ((v - b) / b) * 100 : Number.NaN;
    }
  }

  private rawLevel(pct: number, current: number): number {
    const h = this.cfg.hysteresis;
    const bounds = [this.cfg.lowPct, this.cfg.highPct, this.cfg.extremePct];
    let level = 0;
    for (let j = 0; j < bounds.length; j++) {
      const b = current < 0 ? bounds[j] : j < current ? Math.max(0.1, bounds[j] - h) : Math.min(99.9, bounds[j] + h);
      if (pct >= b) level = j + 1;
    }
    return level;
  }

  private classify(d: number): void {
    const { minDuration, rateThreshold } = this.cfg;
    this.completions = this.completions.filter((c) => c.index < d);
    const sorted = this.completions.map((c) => c.bars).sort((a, b) => a - b);
    for (let i = d; i < this.n; i++) {
      let known = i > 0 ? this.known[i - 1] : -1;
      let cand = i > 0 ? this.cand[i - 1] : -1;
      let count = i > 0 ? this.candCount[i - 1] : 0;
      let cStart = i > 0 ? this.candStart[i - 1] : 0;
      let start = i > 0 ? this.startOf[i - 1] : 0;
      const p = this.pct[i];
      if (Number.isFinite(p)) {
        const raw = this.rawLevel(p, known);
        if (known < 0) {
          known = raw;
          start = i;
          cand = -1;
          count = 0;
        } else if (raw === known) {
          cand = -1;
          count = 0;
        } else {
          if (cand >= 0 && Math.sign(raw - known) === Math.sign(cand - known)) count++;
          else {
            count = 1;
            cStart = i;
          }
          cand = raw;
          if (count >= minDuration) {
            const bars = cStart - start;
            if (bars > 0) {
              this.completions.push({ index: i, bars });
              let k = sorted.length;
              while (k > 0 && sorted[k - 1] > bars) k--;
              sorted.splice(k, 0, bars);
            }
            known = cand;
            start = cStart;
            cand = -1;
            count = 0;
          }
        }
      }
      this.known[i] = known;
      this.cand[i] = cand;
      this.candCount[i] = count;
      this.candStart[i] = cStart;
      this.startOf[i] = start;
      const r = this.rate[i];
      this.dir[i] = Number.isFinite(r) ? (r >= rateThreshold ? 1 : r <= -rateThreshold ? -1 : 0) : 0;
      const bars = i - start + 1;
      const med = sorted.length ? quantile(sorted, 0.5) : minDuration * 4;
      this.durScore[i] = known < 0 ? Number.NaN : (100 * bars) / (bars + med);
    }
  }

  private makeRegime(s: number, e: number, level: number, ongoing: boolean): Regime {
    let maxVol = Number.NEGATIVE_INFINITY;
    let minVol = Number.POSITIVE_INFINITY;
    let pSum = 0;
    let pN = 0;
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    let exp = 0;
    let con = 0;
    let confirmed = e;
    for (let i = s; i <= e; i++) {
      const v = this.vol[i];
      if (Number.isFinite(v)) {
        if (v > maxVol) maxVol = v;
        if (v < minVol) minVol = v;
      }
      if (Number.isFinite(this.pct[i])) {
        pSum += this.pct[i];
        pN++;
      }
      if (this.high[i] > hi) hi = this.high[i];
      if (this.low[i] < lo) lo = this.low[i];
      if (this.dir[i] > 0) exp++;
      else if (this.dir[i] < 0) con++;
    }
    for (let i = s; i <= e; i++) {
      if (this.known[i] === level && this.startOf[i] === s) {
        confirmed = i;
        break;
      }
    }
    const base = s > 0 && this.valid[s] ? this.close[s - 1] : this.open[s];
    return {
      id: `${this.time[s]}:${VOL_LEVELS[level]}`,
      level: VOL_LEVELS[level],
      previous: null,
      startIndex: s,
      endIndex: e,
      from: this.time[s],
      to: this.time[e],
      confirmedAt: this.time[confirmed],
      bars: e - s + 1,
      ongoing,
      maxVol: Number.isFinite(maxVol) ? maxVol : Number.NaN,
      minVol: Number.isFinite(minVol) ? minVol : Number.NaN,
      avgPercentile: pN ? pSum / pN : Number.NaN,
      endPercentile: this.pct[e],
      priceMovePct: base > 0 ? ((this.close[e] - base) / base) * 100 : 0,
      priceRangePct: base > 0 ? ((hi - lo) / base) * 100 : 0,
      expandingBars: exp,
      contractingBars: con,
      significant: false,
    };
  }

  private buildRegimes(d: number): void {
    const fresh: Regime[] = [];
    let keep = 0;
    let i = this.target;
    while (i >= 0 && this.known[i] < 0) i--;
    const lastIndex = i;
    while (i >= 0 && this.known[i] >= 0) {
      const s = this.startOf[i];
      const level = this.known[i];
      if (i < d) {
        let lo = 0;
        let hi = this.regimeList.length - 1;
        let found = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const r = this.regimeList[mid];
          if (r.startIndex === s) {
            found = mid;
            break;
          }
          if (r.startIndex < s) lo = mid + 1;
          else hi = mid - 1;
        }
        const r = found >= 0 ? this.regimeList[found] : null;
        if (r && r.endIndex === i && r.level === VOL_LEVELS[level] && !r.ongoing && r.from === this.time[s]) {
          keep = found + 1;
          break;
        }
      }
      fresh.push(this.makeRegime(s, i, level, i === lastIndex));
      i = s - 1;
    }
    const list = this.regimeList.slice(0, keep);
    for (let k = fresh.length - 1; k >= 0; k--) {
      const prev = list[list.length - 1];
      const r = fresh[k];
      const previous = prev ? prev.level : null;
      const jump = previous ? Math.abs(VOL_LEVELS.indexOf(r.level) - VOL_LEVELS.indexOf(previous)) : 0;
      list.push({ ...r, previous, significant: previous !== null && (jump >= 2 || r.level === 'extreme' || previous === 'extreme') });
    }
    this.regimeList = list;
  }

  series(): ReadonlyMap<number, number> {
    return this.seriesMap;
  }

  regimes(): readonly Regime[] {
    return this.regimeList;
  }

  regimeAt(time: number): Regime | null {
    let lo = 0;
    let hi = this.regimeList.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = this.regimeList[mid];
      if (time < r.from) hi = mid - 1;
      else if (time > r.to) lo = mid + 1;
      else return r;
    }
    return null;
  }

  indexOf(time: number): number {
    let lo = 0;
    let hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.time[mid] < time) lo = mid + 1;
      else if (this.time[mid] > time) hi = mid - 1;
      else return mid;
    }
    return -1;
  }

  timeAt(index: number): number {
    return index >= 0 && index < this.n ? this.time[index] : Number.NaN;
  }

  valueAt(index: number, measure: VolMeasure = this.cfg.measure, window: number = this.cfg.window): number {
    if (index < 0 || index >= this.n) return Number.NaN;
    return measure === this.cfg.measure && window === this.cfg.window ? this.vol[index] : this.windowMeasure(index, window, measure);
  }

  levelAt(index: number): VolLevel | null {
    return index >= 0 && index < this.n && this.known[index] >= 0 ? VOL_LEVELS[this.known[index]] : null;
  }

  percentileAt(index: number): number {
    return index >= 0 && index < this.n ? this.pct[index] : Number.NaN;
  }

  rateAt(index: number): number {
    return index >= 0 && index < this.n ? this.rate[index] : Number.NaN;
  }

  stateAt(index: number): VolState | null {
    if (index < 0 || index >= this.n || this.known[index] < 0 || !Number.isFinite(this.pct[index])) return null;
    const long = this.windowMeasure(index, this.cfg.longWindow, this.cfg.measure);
    const rl = index >= this.cfg.longWindow ? (this.pRange[index] - this.pRange[index - this.cfg.longWindow]) / this.cfg.longWindow : Number.NaN;
    const rs = (this.pRange[index] - this.pRange[index - this.cfg.window]) / this.cfg.window;
    return {
      index,
      time: this.time[index],
      value: this.vol[index],
      smoothed: this.smooth[index],
      percentile: this.pct[index],
      sample: this.sample[index],
      rate: Number.isFinite(this.rate[index]) ? this.rate[index] : null,
      level: VOL_LEVELS[this.known[index]],
      direction: this.dir[index] > 0 ? 'expanding' : this.dir[index] < 0 ? 'contracting' : 'stable',
      barsInRegime: index - this.startOf[index] + 1,
      regimeStart: this.time[this.startOf[index]],
      pending: this.cand[index] >= 0 ? { level: VOL_LEVELS[this.cand[index]], bars: this.candCount[index], needed: this.cfg.minDuration } : null,
      longValue: Number.isFinite(long) ? long : null,
      ratio: Number.isFinite(long) && long > 0 ? this.vol[index] / long : null,
      rangeRatio: Number.isFinite(rl) && rl > 0 ? rs / rl : null,
    };
  }

  current(): VolState | null {
    return this.stateAt(this.target);
  }

  thresholds(index: number = this.target): { low: number; high: number; extreme: number; sample: number } | null {
    if (index < 0 || index >= this.n) return null;
    const vals: number[] = [];
    for (let j = Math.max(0, index - this.cfg.lookback); j < index; j++) if (Number.isFinite(this.smooth[j])) vals.push(this.smooth[j]);
    if (vals.length < this.cfg.minHistory) return null;
    vals.sort((a, b) => a - b);
    return { low: quantile(vals, this.cfg.lowPct / 100), high: quantile(vals, this.cfg.highPct / 100), extreme: quantile(vals, this.cfg.extremePct / 100), sample: vals.length };
  }

  private rangeConsistency(i: number): number {
    const w = this.cfg.window;
    if (i < w) return Number.NaN;
    const mean = (this.pRange[i] - this.pRange[i - w]) / w;
    if (!(mean > 0)) return 100;
    const variance = Math.max(0, (this.pRange2[i] - this.pRange2[i - w]) / w - mean * mean);
    return 100 * clamp(1 - Math.sqrt(variance) / mean, 0, 1);
  }

  private efficiency(i: number): number {
    const w = this.cfg.window;
    if (i < w) return Number.NaN;
    const path = this.pAbs[i] - this.pAbs[i - w];
    return path > 0 ? 100 * clamp(Math.abs(this.pR[i] - this.pR[i - w]) / path, 0, 1) : 0;
  }

  private signedReturn(i: number): number {
    const w = this.cfg.window;
    if (i < w) return Number.NaN;
    const s2 = this.pR2[i] - this.pR2[i - w];
    return s2 > 0 ? (this.pR[i] - this.pR[i - w]) / Math.sqrt(s2) : 0;
  }

  private persistence(i: number): number {
    const span = Math.max(this.cfg.window * 2, 30);
    if (i < span) return Number.NaN;
    const a: number[] = [];
    const b: number[] = [];
    for (let j = i - span + 2; j <= i; j++) {
      if (!this.valid[j] || !this.valid[j - 1]) continue;
      a.push(Math.abs(this.ret[j - 1]));
      b.push(Math.abs(this.ret[j]));
    }
    return a.length >= 8 ? correlation(a, b) : Number.NaN;
  }

  private rangeRatio(i: number): number {
    const { window: w, longWindow: l } = this.cfg;
    if (i < l) return Number.NaN;
    const long = (this.pRange[i] - this.pRange[i - l]) / l;
    return long > 0 ? (this.pRange[i] - this.pRange[i - w]) / w / long : Number.NaN;
  }

  private volumeRatio(i: number): number {
    const { window: w, longWindow: l } = this.cfg;
    if (i < l || this.pVolMissing[i] - this.pVolMissing[i - l] > 0) return Number.NaN;
    const long = (this.pVol[i] - this.pVol[i - l]) / l;
    return long > 0 ? (this.pVol[i] - this.pVol[i - w]) / w / long : Number.NaN;
  }

  private speedScore(i: number): number {
    const r = this.rate[i];
    return Number.isFinite(r) ? 50 + 50 * clamp(r / (this.cfg.rateThreshold * 3), -1, 1) : Number.NaN;
  }

  fingerprint(index: number = this.target): Fingerprint | null {
    if (index < 0 || index >= this.n || this.known[index] < 0 || !Number.isFinite(this.pct[index])) return null;
    const persistence = this.persistence(index);
    const rate = this.rate[index];
    const bars = index - this.startOf[index] + 1;
    const axis = (key: FingerprintAxis['key'], value: number, reading: string, hint: string): FingerprintAxis => ({ key, label: AXIS_LABEL[key], value: Number.isFinite(value) ? clamp(value, 0, 100) : 0, reading, hint });
    return {
      index,
      time: this.time[index],
      axes: [
        axis('intensity', this.pct[index], `${ordinal(this.pct[index])} percentile`, 'How high volatility is against its own recent history. 100 is the highest seen in the lookback.'),
        axis('speed', this.speedScore(index), Number.isFinite(rate) ? `${rate >= 0 ? '+' : ''}${rate.toFixed(0)}% over ${this.cfg.rateSpan} candles` : 'not measurable', '50 is steady. Above 50 volatility is expanding, below 50 it is contracting.'),
        axis('consistency', this.rangeConsistency(index), `${this.rangeConsistency(index).toFixed(0)} of 100`, 'How uniform candle ranges are. 100 means every candle had the same range; low values mean a few candles did most of the moving.'),
        axis('trend', this.efficiency(index), `${this.efficiency(index).toFixed(0)}% of movement was net`, 'Net price change divided by total movement over the window. 100 is a straight line, 0 is pure back-and-forth.'),
        axis('duration', this.durScore[index], `${bars} candle${bars === 1 ? '' : 's'} in regime`, 'How long the current regime has lasted against earlier regimes. 50 equals the median earlier regime.'),
        axis('persistence', Number.isFinite(persistence) ? (persistence + 1) * 50 : Number.NaN, Number.isFinite(persistence) ? `autocorrelation ${persistence.toFixed(2)}` : 'not measurable', 'Whether big moves follow big moves. Above 50, volatility clusters; near 50, each candle is independent.'),
      ],
    };
  }

  private windowReturns(i: number): number[] {
    const out: number[] = [];
    for (let j = i - this.cfg.window + 1; j <= i; j++) out.push(this.ret[j]);
    return out;
  }

  private outcome(i: number, horizon: number, limit: number): HorizonOutcome | null {
    if (i + horizon > limit) return null;
    const base = this.close[i];
    if (!(base > 0)) return null;
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    let gaps = false;
    for (let j = i + 1; j <= i + horizon; j++) {
      if (this.high[j] > hi) hi = this.high[j];
      if (this.low[j] < lo) lo = this.low[j];
      if (!this.valid[j]) gaps = true;
    }
    const v0 = this.vol[i];
    const v1 = this.vol[i + horizon];
    const change = Number.isFinite(v0) && Number.isFinite(v1) && v0 > 0 ? ((v1 - v0) / v0) * 100 : null;
    return {
      horizon,
      returnPct: ((this.close[i + horizon] - base) / base) * 100,
      mfePct: Math.max(0, ((hi - base) / base) * 100),
      maePct: Math.min(0, ((lo - base) / base) * 100),
      volChangePct: change,
      volOutcome: change === null ? null : change >= 10 ? 'expanded' : change <= -10 ? 'contracted' : 'unchanged',
      gaps,
    };
  }

  outcomesAt(index: number, limit: number = this.target): (HorizonOutcome | null)[] {
    return OUTCOME_HORIZONS.map((h) => this.outcome(index, h, limit));
  }

  findSimilar(options: SimilarityOptions = {}): SimilarityResult {
    const t = options.targetIndex ?? this.target;
    const limit = options.limit ?? 12;
    const minScore = options.minScore ?? 55;
    const key = `${this.rev}|${t}|${limit}|${minScore}|${JSON.stringify(options.weights ?? {})}`;
    if (this.simCache?.key === key) return this.simCache.result;
    const w = this.cfg.window;
    const empty = (reason: string): SimilarityResult => ({ targetIndex: t, targetTime: t >= 0 && t < this.n ? this.time[t] : 0, considered: 0, minScore, matches: [], volumeUsed: false, reason });
    const done = (result: SimilarityResult) => {
      this.simCache = { key, result };
      return result;
    };
    if (t < 0 || t >= this.n || this.known[t] < 0 || !Number.isFinite(this.pct[t])) return done(empty(`At least ${this.minimumCandles} closed candles without gaps are needed before the current state can be compared.`));
    const weight = (k: string, d: number) => options.weights?.[k] ?? d;
    const target = {
      pct: this.pct[t],
      speed: this.speedScore(t),
      ret: this.signedReturn(t),
      range: this.rangeRatio(t),
      trend: this.efficiency(t),
      dur: this.durScore[t],
      pers: this.persistence(t),
      volume: this.volumeRatio(t),
      path: this.windowReturns(t),
    };
    const volumeUsed = Number.isFinite(target.volume);
    const sim = (a: number, b: number, scale: number) => (Number.isFinite(a) && Number.isFinite(b) ? clamp(1 - Math.abs(a - b) / scale, 0, 1) : null);
    const scored: { i: number; score: number }[] = [];
    const first = Math.max(w, this.cfg.rateSpan);
    const scoreAt = (i: number, detail: boolean): { score: number; components: SimilarityComponent[] } | null => {
      if (this.known[i] < 0 || !Number.isFinite(this.pct[i])) return null;
      if (this.pValid[i] - this.pValid[i - w] < w) return null;
      const pers = this.persistence(i);
      const vr = volumeUsed ? this.volumeRatio(i) : Number.NaN;
      const rr = this.rangeRatio(i);
      const parts: [string, string, number, number | null, string, string, string?][] = [
        ['level', 'Volatility level', weight('level', 2), sim(target.pct, this.pct[i], 50), `${ordinal(target.pct)} pct`, `${ordinal(this.pct[i])} pct`],
        ['direction', 'Volatility direction', weight('direction', 1.5), sim(target.speed, this.speedScore(i), 50), fmtRate(this.rate[t]), fmtRate(this.rate[i])],
        ['return', 'Recent price return', weight('return', 1), sim(target.ret, this.signedReturn(i), 3), fmtSigned(target.ret), fmtSigned(this.signedReturn(i))],
        ['range', 'Candle range behaviour', weight('range', 1), sim(target.range, rr, 1), fmtRatio(target.range), fmtRatio(rr), Number.isFinite(target.range) ? undefined : `Needs ${this.cfg.longWindow} candles of history`],
        ['trend', 'Trend strength', weight('trend', 1), sim(target.trend, this.efficiency(i), 60), `${target.trend.toFixed(0)}%`, `${this.efficiency(i).toFixed(0)}%`],
        ['duration', 'Regime duration', weight('duration', 0.75), sim(target.dur, this.durScore[i], 60), `${t - this.startOf[t] + 1} candles`, `${i - this.startOf[i] + 1} candles`],
        ['persistence', 'Volatility persistence', weight('persistence', 0.75), sim(target.pers, pers, 1), fmtCorr(target.pers), fmtCorr(pers)],
        ['structure', 'Price structure', weight('structure', 1.5), (correlation(target.path, this.windowReturns(i)) + 1) / 2, 'candle returns', `correlation ${correlation(target.path, this.windowReturns(i)).toFixed(2)}`],
        ['volume', 'Volume', weight('volume', 0.75), volumeUsed ? sim(target.volume, vr, 1) : null, volumeUsed ? fmtRatio(target.volume) : 'not provided', volumeUsed ? fmtRatio(vr) : 'not provided', volumeUsed ? undefined : 'Excluded: the provider does not supply volume for the whole window'],
      ];
      let total = 0;
      let wsum = 0;
      for (const p of parts) {
        if (p[3] === null || p[2] <= 0) continue;
        total += p[2] * p[3];
        wsum += p[2];
      }
      if (wsum <= 0) return null;
      return { score: (total / wsum) * 100, components: detail ? parts.map(([k, label, wt, s, cur, match, note]) => ({ key: k, label, weight: wt, similarity: s, current: cur, match, note })) : [] };
    };
    for (let i = first; i <= t - w; i++) {
      const s = scoreAt(i, false);
      if (s) scored.push({ i, score: s.score });
    }
    if (!scored.length) return done({ ...empty('The loaded history is too short to hold an earlier, non-overlapping window to compare with.'), volumeUsed });
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    const picked: { i: number; score: number }[] = [];
    for (const s of scored) {
      if (s.score < minScore || picked.length >= limit) break;
      if (picked.some((p) => Math.abs(p.i - s.i) < w)) continue;
      picked.push(s);
    }
    const matches: SimilarMatch[] = picked.map(({ i, score }) => {
      const components = scoreAt(i, true)!.components;
      return {
        index: i,
        time: this.time[i],
        from: this.time[i - w + 1],
        score,
        level: VOL_LEVELS[this.known[i]],
        direction: this.dir[i] > 0 ? 'expanding' : this.dir[i] < 0 ? 'contracting' : 'stable',
        components,
        matching: components.filter((c) => c.similarity !== null && c.similarity >= 0.8).map((c) => c.label),
        outcomes: this.outcomesAt(i, t),
      };
    });
    return done({
      targetIndex: t,
      targetTime: this.time[t],
      considered: scored.length,
      minScore,
      matches,
      volumeUsed,
      reason: matches.length ? null : `No earlier window scored ${minScore}% or more against the current state (best was ${scored[0].score.toFixed(0)}%).`,
    });
  }

  summary(): RegimeSummary {
    const s = this.current();
    if (!s) {
      const need = this.minimumCandles;
      return {
        ready: false,
        reason: this.n < need ? `Needs about ${need} closed candles; ${Math.max(0, this.target + 1)} loaded.` : 'Too many missing candles in the measurement window.',
        candles: this.n,
        gaps: this.last.gaps,
        time: null,
        level: null,
        direction: null,
        percentile: null,
        value: null,
        annualized: null,
        rate: null,
        barsInRegime: null,
        pending: null,
      };
    }
    const sd = this.windowMeasure(s.index, this.cfg.window, 'stdev');
    return {
      ready: true,
      reason: null,
      candles: this.n,
      gaps: this.last.gaps,
      time: s.time,
      level: s.level,
      direction: s.direction,
      percentile: s.percentile,
      value: s.value,
      annualized: Number.isFinite(sd) ? sd * Math.sqrt(periodsPerYear(this.cfg.intervalMs, this.cfg.session)) : null,
      rate: s.rate,
      barsInRegime: s.barsInRegime,
      pending: s.pending?.level ?? null,
    };
  }

  explain(): string[] {
    const c = this.cfg;
    const s = this.current();
    const m = MEASURES.find((x) => x.id === c.measure)!;
    if (!s) return [this.summary().reason ?? 'Not enough data.', `Classification compares ${m.label.toLowerCase()} over ${c.window} candles with the previous ${c.lookback} closed candles, so it needs at least ${this.minimumCandles}.`];
    const out: string[] = [];
    const dirWord = s.direction === 'expanding' ? 'and expanding' : s.direction === 'contracting' ? 'and contracting' : 'and steady';
    out.push(`${cap(s.level)} volatility ${dirWord}. ${m.label} over ${c.window} candles is ${s.value.toFixed(3)}% per candle, the ${ordinal(s.percentile)} percentile of the previous ${s.sample} closed candles.`);
    const regime = this.regimeAt(s.time);
    if (regime) {
      const entered = regime.previous ? `It entered from ${regime.previous} volatility on ${formatDateTime(regime.from, c.intervalMs)}` : `It has been measured since ${formatDateTime(regime.from, c.intervalMs)}`;
      out.push(`${entered} and has lasted ${regime.bars} candle${regime.bars === 1 ? '' : 's'}; price moved ${regime.priceMovePct >= 0 ? '+' : ''}${regime.priceMovePct.toFixed(2)}% over that time.`);
    }
    if (s.rate !== null) out.push(`The smoothed reading changed ${s.rate >= 0 ? '+' : ''}${s.rate.toFixed(0)}% over the last ${c.rateSpan} candles; a change of ${c.rateThreshold}% or more counts as expanding or contracting.`);
    if (s.pending) out.push(`Transition in progress: the last ${s.pending.bars} candle${s.pending.bars === 1 ? '' : 's'} read ${s.pending.level}. ${Math.max(0, s.pending.needed - s.pending.bars)} more are needed before the regime changes.`);
    if (s.ratio !== null) out.push(`The ${c.window}-candle reading is ${s.ratio.toFixed(2)}× the ${c.longWindow}-candle reading${s.rangeRatio !== null ? `, and candle ranges are ${s.rangeRatio.toFixed(2)}× their longer average` : ''}.`);
    out.push(`How it is classified: below the ${ordinal(c.lowPct)} percentile is low, from the ${ordinal(c.highPct)} high and from the ${ordinal(c.extremePct)} extreme. Readings are averaged over ${c.smoothing} candle${c.smoothing === 1 ? '' : 's'}, must pass a threshold by ${c.hysteresis} points, and must hold for ${c.minDuration} candles before a new regime is confirmed.`);
    if (this.target < this.n - 1) out.push('The candle still forming is excluded from every figure here.');
    if (this.last.gaps) out.push(`${this.last.gaps} missing interval${this.last.gaps === 1 ? ' was' : 's were'} found; returns across them are left out of the windows.`);
    return out;
  }
}

function cap(s: string): string {
  return s[0].toUpperCase() + s.slice(1);
}

function fmtRate(r: number): string {
  return Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(0)}%` : 'n/a';
}

function fmtSigned(v: number): string {
  return Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}σ` : 'n/a';
}

function fmtRatio(v: number): string {
  return Number.isFinite(v) ? `${v.toFixed(2)}× average` : 'n/a';
}

function fmtCorr(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2) : 'n/a';
}

export function compareFingerprints(a: Fingerprint, b: Fingerprint): FingerprintComparison {
  const axes = a.axes.map((x, i) => ({ key: x.key, label: x.label, a: x.value, b: b.axes[i].value, diff: Math.abs(x.value - b.axes[i].value) }));
  const sorted = axes.slice().sort((x, y) => x.diff - y.diff);
  return {
    similarity: 100 - axes.reduce((s, x) => s + x.diff, 0) / axes.length,
    axes,
    closest: sorted.slice(0, 2).map((x) => x.label),
    furthest: sorted.slice(-2).reverse().filter((x) => x.diff >= 10).map((x) => x.label),
  };
}

function wilson(k: number, n: number): [number, number] {
  const z = 1.96;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, ((centre - margin) / denom) * 100), Math.min(100, ((centre + margin) / denom) * 100)];
}

export function summarizeOutcomes(matches: readonly SimilarMatch[], horizon: number): OutcomeSummary {
  const idx = OUTCOME_HORIZONS.indexOf(horizon);
  const rows = matches.map((m) => (idx >= 0 ? m.outcomes[idx] : null)).filter((o): o is HorizonOutcome => o !== null);
  const n = rows.length;
  const rets = rows.map((r) => r.returnPct).sort((a, b) => a - b);
  const mfe = rows.map((r) => r.mfePct).sort((a, b) => a - b);
  const mae = rows.map((r) => r.maePct).sort((a, b) => a - b);
  const positive = rows.filter((r) => r.returnPct > 0).length;
  const negative = rows.filter((r) => r.returnPct < 0).length;
  const sufficient = n >= MIN_OUTCOME_SAMPLE;
  const confidence = n === 0 ? 'none' : n < MIN_OUTCOME_SAMPLE ? 'very small' : n < 15 ? 'small' : 'moderate';
  const missing = matches.length - n;
  const note =
    n === 0
      ? matches.length
        ? `None of the ${matches.length} matches has ${horizon} completed candles after it yet.`
        : 'There are no historical matches to summarise.'
      : !sufficient
        ? `Only ${n} match${n === 1 ? ' has' : 'es have'} ${horizon} completed candles after ${n === 1 ? 'it' : 'them'}. That is too few to summarise, so only the individual results are listed.`
        : `${n} match${n === 1 ? '' : 'es'}${missing ? ` (${missing} more lack ${horizon} completed candles)` : ''}. A ${confidence} sample: these figures describe what happened before and say nothing certain about what happens next.`;
  const bins: { from: number; to: number; count: number }[] = [];
  if (sufficient) {
    const lo = rets[0];
    const hi = rets[n - 1];
    const span = Math.max(Math.abs(lo), Math.abs(hi), 1e-9);
    const count = 8;
    const step = (span * 2) / count;
    for (let b = 0; b < count; b++) bins.push({ from: -span + b * step, to: -span + (b + 1) * step, count: 0 });
    for (const r of rets) bins[Math.min(count - 1, Math.max(0, Math.floor((r + span) / step)))].count++;
  }
  return {
    horizon,
    matches: matches.length,
    n,
    sufficient,
    confidence,
    note,
    positive,
    negative,
    flat: n - positive - negative,
    mean: sufficient ? rets.reduce((a, b) => a + b, 0) / n : null,
    median: sufficient ? quantile(rets, 0.5) : null,
    q1: sufficient ? quantile(rets, 0.25) : null,
    q3: sufficient ? quantile(rets, 0.75) : null,
    min: n ? rets[0] : null,
    max: n ? rets[n - 1] : null,
    positiveShare: sufficient ? wilson(positive, n) : null,
    bestMfe: n ? mfe[n - 1] : null,
    medianMfe: sufficient ? quantile(mfe, 0.5) : null,
    worstMae: n ? mae[0] : null,
    medianMae: sufficient ? quantile(mae, 0.5) : null,
    expanded: rows.filter((r) => r.volOutcome === 'expanded').length,
    contracted: rows.filter((r) => r.volOutcome === 'contracted').length,
    unchanged: rows.filter((r) => r.volOutcome === 'unchanged').length,
    bins,
  };
}

export interface RegimeComparison {
  readonly comparable: boolean;
  readonly sameLevel: boolean;
  readonly sameDirection: boolean;
  readonly percentileGap: number | null;
  readonly verdict: string;
}

export function compareSummaries(a: RegimeSummary, b: RegimeSummary): RegimeComparison {
  if (!a.ready || !b.ready) return { comparable: false, sameLevel: false, sameDirection: false, percentileGap: null, verdict: (!b.ready ? b.reason : a.reason) ?? 'Not enough data to compare.' };
  const sameLevel = a.level === b.level;
  const sameDirection = a.direction === b.direction;
  const gap = Math.abs(a.percentile! - b.percentile!);
  const verdict = sameLevel && sameDirection ? 'Same regime' : sameLevel ? `Same level, but ${b.direction} instead of ${a.direction}` : gap <= 15 ? `Close: ${b.level} against ${a.level}, ${gap.toFixed(0)} percentile points apart` : `Different regime: ${b.level} against ${a.level}`;
  return { comparable: true, sameLevel, sameDirection, percentileGap: gap, verdict };
}

export function regimeAgreement(a: VolatilityMemory, b: VolatilityMemory): { readonly shared: number; readonly agree: number; readonly share: number } | null {
  if (a.config.intervalMs !== b.config.intervalMs) return null;
  let shared = 0;
  let agree = 0;
  for (let i = 0; i <= a.targetIndex; i++) {
    const la = a.levelAt(i);
    if (!la) continue;
    const j = b.indexOf(a.timeAt(i));
    if (j < 0 || j > b.targetIndex) continue;
    const lb = b.levelAt(j);
    if (!lb) continue;
    shared++;
    if (la === lb) agree++;
  }
  return shared ? { shared, agree, share: (agree / shared) * 100 } : null;
}

export interface RegimeDrift {
  readonly compared: number;
  readonly levelMismatches: number;
  readonly maxValueDiffPct: number;
  readonly missingBars: number;
  readonly actual: RegimeSummary;
  readonly truth: RegimeSummary;
}

export function regimeDrift(actual: readonly Candle[], truth: readonly Candle[], config: Partial<MemoryConfig> = {}): RegimeDrift {
  const a = new VolatilityMemory(config);
  const t = new VolatilityMemory(config);
  a.update(actual);
  t.update(truth);
  let compared = 0;
  let mismatches = 0;
  let maxDiff = 0;
  let missing = 0;
  for (let i = 0; i < t.size; i++) {
    const j = a.indexOf(t.timeAt(i));
    if (j < 0) {
      missing++;
      continue;
    }
    const lt = t.levelAt(i);
    const la = a.levelAt(j);
    if (!lt || !la) continue;
    compared++;
    if (lt !== la) mismatches++;
    const vt = t.valueAt(i);
    const va = a.valueAt(j);
    if (Number.isFinite(vt) && Number.isFinite(va) && vt > 0) maxDiff = Math.max(maxDiff, (Math.abs(va - vt) / vt) * 100);
  }
  return { compared, levelMismatches: mismatches, maxValueDiffPct: maxDiff, missingBars: missing, actual: a.summary(), truth: t.summary() };
}

export type AlertType = 'extreme' | 'rapid-expansion' | 'contraction' | 'transition' | 'unusual';

export const ALERT_TYPES: readonly { readonly id: AlertType; readonly label: string; readonly description: string }[] = [
  { id: 'extreme', label: 'Extreme regime', description: 'Volatility is confirmed in the extreme regime.' },
  { id: 'rapid-expansion', label: 'Rapid expansion', description: 'The smoothed reading rises faster than the rapid-expansion rate.' },
  { id: 'contraction', label: 'Significant contraction', description: 'The smoothed reading falls faster than the contraction rate.' },
  { id: 'transition', label: 'Regime transition', description: 'A change of regime has held for the minimum duration and is confirmed.' },
  { id: 'unusual', label: 'Historically unusual', description: 'The reading is beyond the unusual percentile of its lookback, at either end.' },
];

export interface AlertConfig {
  readonly enabled: Readonly<Record<AlertType, boolean>>;
  readonly cooldownBars: number;
  readonly rapidRate: number;
  readonly contractionRate: number;
  readonly unusualPct: number;
}

export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  enabled: { extreme: true, 'rapid-expansion': true, contraction: true, transition: true, unusual: true },
  cooldownBars: 20,
  rapidRate: 40,
  contractionRate: 30,
  unusualPct: 99,
};

export interface VolAlert {
  readonly id: number;
  readonly type: AlertType;
  readonly time: number;
  readonly level: VolLevel;
  readonly title: string;
  readonly detail: string;
}

export class VolatilityAlerts {
  private cfg: AlertConfig;
  private lastTime: number | null = null;
  private fired = new Map<AlertType, number>();
  private log: VolAlert[] = [];
  private seq = 0;
  private readonly max: number;

  constructor(config: Partial<AlertConfig> = {}, max = 50) {
    this.cfg = { ...DEFAULT_ALERT_CONFIG, ...config, enabled: { ...DEFAULT_ALERT_CONFIG.enabled, ...config.enabled } };
    this.max = max;
  }

  get config(): AlertConfig {
    return this.cfg;
  }

  get alerts(): readonly VolAlert[] {
    return this.log;
  }

  configure(patch: Partial<AlertConfig>): void {
    this.cfg = { ...this.cfg, ...patch, enabled: { ...this.cfg.enabled, ...patch.enabled } };
  }

  reset(): void {
    this.lastTime = null;
    this.fired.clear();
    this.log = [];
  }

  dismiss(id?: number): void {
    this.log = id === undefined ? [] : this.log.filter((a) => a.id !== id);
  }

  evaluate(memory: VolatilityMemory): VolAlert[] {
    const t = memory.targetIndex;
    if (t < 0) return [];
    if (this.lastTime === null) {
      this.lastTime = memory.timeAt(t);
      return [];
    }
    const start = memory.indexOf(this.lastTime);
    if (start < 0 || start > t) {
      this.lastTime = memory.timeAt(t);
      return [];
    }
    const out: VolAlert[] = [];
    const c = this.cfg;
    const mc = memory.config;
    const m = MEASURES.find((x) => x.id === mc.measure)!;
    for (let i = start + 1; i <= t; i++) {
      const now = memory.stateAt(i);
      const before = memory.stateAt(i - 1);
      if (!now || !before) continue;
      const fire = (type: AlertType, title: string, detail: string) => {
        if (!c.enabled[type]) return;
        const lastFired = this.fired.get(type);
        if (lastFired !== undefined) {
          const j = memory.indexOf(lastFired);
          if (j >= 0 && i - j < c.cooldownBars) return;
        }
        this.fired.set(type, now.time);
        const alert: VolAlert = { id: ++this.seq, type, time: now.time, level: now.level, title, detail };
        out.push(alert);
        this.log.unshift(alert);
      };
      const reading = `${m.short} ${now.value.toFixed(3)}% per candle, ${ordinal(now.percentile)} percentile`;
      if (now.level !== before.level) {
        if (now.level === 'extreme' && c.enabled.extreme) fire('extreme', 'Volatility entered the extreme regime', `Held above the ${ordinal(mc.extremePct)} percentile for ${mc.minDuration} candles. ${reading}.`);
        else fire('transition', `Regime confirmed: ${before.level} to ${now.level}`, `The ${now.level} reading held for ${mc.minDuration} candles. ${reading}.`);
      }
      if (now.rate !== null && now.rate >= c.rapidRate && !(before.rate !== null && before.rate >= c.rapidRate)) fire('rapid-expansion', 'Volatility is expanding rapidly', `Up ${now.rate.toFixed(0)}% over ${mc.rateSpan} candles; the alert level is ${c.rapidRate}%. ${reading}.`);
      if (now.rate !== null && now.rate <= -c.contractionRate && !(before.rate !== null && before.rate <= -c.contractionRate)) fire('contraction', 'Volatility is contracting sharply', `Down ${Math.abs(now.rate).toFixed(0)}% over ${mc.rateSpan} candles; the alert level is ${c.contractionRate}%. ${reading}.`);
      const unusual = (s: VolState) => s.percentile >= c.unusualPct || s.percentile <= 100 - c.unusualPct;
      if (unusual(now) && !unusual(before)) fire('unusual', 'Historically unusual volatility', `${reading} of the previous ${now.sample} closed candles, beyond the ${ordinal(now.percentile >= 50 ? c.unusualPct : 100 - c.unusualPct)} percentile.`);
    }
    this.lastTime = memory.timeAt(t);
    if (this.log.length > this.max) this.log.length = this.max;
    return out;
  }
}
