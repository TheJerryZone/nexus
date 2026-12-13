import { isScheduledClosure, type Candle, type MarketSession } from '../core/index.ts';
import { correlation } from './analog.ts';

export interface DatasetGap {
  readonly afterIndex: number;
  readonly from: number;
  readonly to: number;
  readonly missing: number;
}

export interface DatasetReport {
  readonly count: number;
  readonly firstTime: number | null;
  readonly lastTime: number | null;
  readonly gaps: readonly DatasetGap[];
  readonly missing: number;
  readonly closures: number;
  readonly complete: boolean;
  readonly volume: 'all' | 'some' | 'none';
}

function joinKind(candles: readonly Candle[], i: number, intervalMs: number, session: MarketSession): 'ok' | 'closure' | 'gap' {
  const prev = candles[i - 1].time;
  const t = candles[i].time;
  if (t - prev <= intervalMs * 1.5) return 'ok';
  return isScheduledClosure(session, prev + intervalMs, t, intervalMs) ? 'closure' : 'gap';
}

export function inspectDataset(candles: readonly Candle[], intervalMs: number, session: MarketSession = 'continuous', upto: number = candles.length - 1): DatasetReport {
  const end = Math.min(upto, candles.length - 1);
  const gaps: DatasetGap[] = [];
  let missing = 0;
  let closures = 0;
  let withVolume = 0;
  for (let i = 0; i <= end; i++) {
    if (candles[i].volume !== null) withVolume++;
    if (i === 0) continue;
    const kind = joinKind(candles, i, intervalMs, session);
    if (kind === 'closure') closures++;
    else if (kind === 'gap') {
      const n = Math.max(1, Math.round((candles[i].time - candles[i - 1].time) / intervalMs) - 1);
      missing += n;
      gaps.push({ afterIndex: i - 1, from: candles[i - 1].time + intervalMs, to: candles[i].time, missing: n });
    }
  }
  const count = end + 1;
  return {
    count: Math.max(0, count),
    firstTime: count > 0 ? candles[0].time : null,
    lastTime: count > 0 ? candles[end].time : null,
    gaps,
    missing,
    closures,
    complete: gaps.length === 0,
    volume: count <= 0 || withVolume === 0 ? 'none' : withVolume === count ? 'all' : 'some',
  };
}

export interface ReplayStats {
  readonly startIndex: number;
  readonly index: number;
  readonly startTime: number;
  readonly time: number;
  readonly elapsed: number;
  readonly durationMs: number;
  readonly startPrice: number;
  readonly price: number;
  readonly change: number;
  readonly changePct: number;
  readonly high: number;
  readonly highTime: number;
  readonly low: number;
  readonly lowTime: number;
  readonly mfePct: number;
  readonly maePct: number;
  readonly rangePct: number;
  readonly gaps: number;
}

export function replayStats(candles: readonly Candle[], startIndex: number, index: number, intervalMs = 0, session: MarketSession = 'continuous'): ReplayStats | null {
  if (!candles.length) return null;
  const a = Math.max(0, Math.min(candles.length - 1, startIndex));
  const b = Math.max(0, Math.min(candles.length - 1, index));
  if (b < a) return null;
  const startPrice = candles[a].close;
  let high = startPrice;
  let low = startPrice;
  let highTime = candles[a].time;
  let lowTime = candles[a].time;
  let gaps = 0;
  for (let i = a + 1; i <= b; i++) {
    const c = candles[i];
    if (c.high > high) {
      high = c.high;
      highTime = c.time;
    }
    if (c.low < low) {
      low = c.low;
      lowTime = c.time;
    }
    if (intervalMs > 0 && joinKind(candles, i, intervalMs, session) === 'gap') gaps++;
  }
  const price = candles[b].close;
  const pct = (v: number) => (startPrice > 0 ? ((v - startPrice) / startPrice) * 100 : 0);
  return {
    startIndex: a,
    index: b,
    startTime: candles[a].time,
    time: candles[b].time,
    elapsed: b - a,
    durationMs: candles[b].time - candles[a].time,
    startPrice,
    price,
    change: price - startPrice,
    changePct: pct(price),
    high,
    highTime,
    low,
    lowTime,
    mfePct: pct(high),
    maePct: pct(low),
    rangePct: startPrice > 0 ? ((high - low) / startPrice) * 100 : 0,
    gaps,
  };
}

export interface PeriodStats {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly from: number;
  readonly to: number;
  readonly candles: number;
  readonly durationMs: number;
  readonly basePrice: number;
  readonly returnPct: number;
  readonly highPct: number;
  readonly lowPct: number;
  readonly rangePct: number;
  readonly volatilityPct: number | null;
  readonly avgCandleRangePct: number;
  readonly maxCandleRangePct: number;
  readonly efficiency: number;
  readonly trend: 'up' | 'down' | 'sideways';
  readonly upCandles: number;
  readonly downCandles: number;
  readonly largestMovePct: number;
  readonly maxRunupPct: number;
  readonly maxDrawdownPct: number;
  readonly runupCandles: number;
  readonly drawdownCandles: number;
  readonly volume: number | null;
  readonly gaps: number;
  readonly normalized: readonly number[];
}

export function periodStats(candles: readonly Candle[], fromIndex: number, toIndex: number, intervalMs = 0, session: MarketSession = 'continuous'): PeriodStats | null {
  const a = Math.max(0, Math.min(fromIndex, toIndex));
  const b = Math.min(candles.length - 1, Math.max(fromIndex, toIndex));
  if (!candles.length || b <= a) return null;
  const base = candles[a].open;
  if (!(base > 0)) return null;
  const pct = (v: number) => ((v - base) / base) * 100;
  let high = -Infinity;
  let low = Infinity;
  let sumRange = 0;
  let maxRange = 0;
  let path = 0;
  let up = 0;
  let down = 0;
  let largest = 0;
  let volume: number | null = 0;
  let gaps = 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  let peak = base;
  let peakAt = a;
  let trough = base;
  let troughAt = a;
  let maxDrawdown = 0;
  let maxRunup = 0;
  let drawdownCandles = 0;
  let runupCandles = 0;
  const normalized: number[] = [];
  for (let i = a; i <= b; i++) {
    const c = candles[i];
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
    const range = c.close > 0 ? ((c.high - c.low) / c.close) * 100 : 0;
    sumRange += range;
    if (range > maxRange) maxRange = range;
    if (c.volume === null) volume = null;
    else if (volume !== null) volume += c.volume;
    const prevClose = i === a ? c.open : candles[i - 1].close;
    const move = prevClose > 0 ? ((c.close - prevClose) / prevClose) * 100 : 0;
    if (Math.abs(move) > Math.abs(largest)) largest = move;
    path += Math.abs(c.close - prevClose);
    if (c.close > prevClose) up++;
    else if (c.close < prevClose) down++;
    if (i > a) {
      if (intervalMs > 0 && joinKind(candles, i, intervalMs, session) === 'gap') gaps++;
      if (prevClose > 0 && c.close > 0) {
        const r = Math.log(c.close / prevClose);
        sum += r;
        sumSq += r * r;
        n++;
      }
    }
    const dd = ((c.close - peak) / peak) * 100;
    if (dd < maxDrawdown) {
      maxDrawdown = dd;
      drawdownCandles = i - peakAt + 1;
    }
    const ru = ((c.close - trough) / trough) * 100;
    if (ru > maxRunup) {
      maxRunup = ru;
      runupCandles = i - troughAt + 1;
    }
    if (c.close > peak) {
      peak = c.close;
      peakAt = i + 1;
    }
    if (c.close < trough) {
      trough = c.close;
      troughAt = i + 1;
    }
    normalized.push(pct(c.close));
  }
  const last = candles[b].close;
  const net = last - base;
  const efficiency = path > 0 ? Math.abs(net) / path : 0;
  const variance = n > 1 ? Math.max(0, (sumSq - (sum * sum) / n) / (n - 1)) : Number.NaN;
  return {
    fromIndex: a,
    toIndex: b,
    from: candles[a].time,
    to: candles[b].time,
    candles: b - a + 1,
    durationMs: candles[b].time - candles[a].time,
    basePrice: base,
    returnPct: pct(last),
    highPct: pct(high),
    lowPct: pct(low),
    rangePct: ((high - low) / base) * 100,
    volatilityPct: Number.isFinite(variance) ? Math.sqrt(variance) * 100 : null,
    avgCandleRangePct: sumRange / (b - a + 1),
    maxCandleRangePct: maxRange,
    efficiency,
    trend: efficiency < 0.15 ? 'sideways' : net > 0 ? 'up' : 'down',
    upCandles: up,
    downCandles: down,
    largestMovePct: largest,
    maxRunupPct: maxRunup,
    maxDrawdownPct: maxDrawdown,
    runupCandles,
    drawdownCandles,
    volume,
    gaps,
    normalized,
  };
}

export interface PeriodDifference {
  readonly index: number;
  readonly returnDiff: number;
  readonly volatilityRatio: number | null;
  readonly rangeRatio: number | null;
  readonly durationRatio: number;
  readonly pathCorrelation: number | null;
  readonly sameTrend: boolean;
  readonly volumeRatio: number | null;
}

export interface PeriodComparison {
  readonly periods: readonly PeriodStats[];
  readonly differences: readonly PeriodDifference[];
  readonly volumeComparable: boolean;
  readonly notes: readonly string[];
}

function steps(series: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < series.length; i++) out.push(series[i] - series[i - 1]);
  return out;
}

export function comparePeriods(periods: readonly PeriodStats[]): PeriodComparison {
  const notes: string[] = [];
  const differences: PeriodDifference[] = [];
  const ref = periods[0];
  const volumeComparable = periods.length > 0 && periods.every((p) => p.volume !== null);
  if (ref) {
    for (let i = 1; i < periods.length; i++) {
      const p = periods[i];
      const n = Math.min(ref.normalized.length, p.normalized.length);
      const corr = n >= 4 ? correlation(steps(ref.normalized.slice(0, n)), steps(p.normalized.slice(0, n))) : null;
      differences.push({
        index: i,
        returnDiff: p.returnPct - ref.returnPct,
        volatilityRatio: ref.volatilityPct && p.volatilityPct !== null ? p.volatilityPct / ref.volatilityPct : null,
        rangeRatio: ref.avgCandleRangePct > 0 ? p.avgCandleRangePct / ref.avgCandleRangePct : null,
        durationRatio: p.candles / ref.candles,
        pathCorrelation: corr,
        sameTrend: p.trend === ref.trend,
        volumeRatio: volumeComparable && ref.volume ? (p.volume as number) / ref.volume : null,
      });
    }
  }
  if (periods.length > 1 && new Set(periods.map((p) => p.candles)).size > 1) notes.push('The periods have different lengths, so totals such as return and volume are not like for like.');
  if (periods.some((p) => p.gaps > 0)) notes.push('At least one period contains missing intervals.');
  if (periods.length > 0 && !volumeComparable) notes.push('Volume is left out because it is not provided for every candle in every period.');
  return { periods, differences, volumeComparable, notes };
}

export function regimeTransitions(regimes: readonly { readonly from: number; readonly confirmedAt: number }[], from: number, to: number, asOf: number = Number.POSITIVE_INFINITY): number {
  let n = 0;
  for (const r of regimes) if (r.from > from && r.from <= to && r.confirmedAt <= asOf) n++;
  return n;
}

export interface CandleInvestigation {
  readonly index: number;
  readonly candle: Candle;
  readonly previous: Candle | null;
  readonly changePct: number | null;
  readonly rangePct: number;
  readonly bodyShare: number;
  readonly direction: 'up' | 'down' | 'flat';
  readonly lookback: number;
  readonly avgRangePct: number | null;
  readonly rangeRatio: number | null;
  readonly return5Pct: number | null;
  readonly return20Pct: number | null;
  readonly efficiency: number | null;
  readonly positionInRange: number | null;
  readonly streak: number;
  readonly openGapPct: number | null;
  readonly join: 'ok' | 'closure' | 'gap' | 'first';
  readonly missingBefore: number;
  readonly volumeRatio: number | null;
  readonly notable: readonly string[];
}

const LOOKBACK = 20;

export function candleRangeRatio(candles: readonly Candle[], index: number, lookback = LOOKBACK): number | null {
  if (index < lookback) return null;
  let sum = 0;
  for (let i = index - lookback; i < index; i++) sum += candles[i].high - candles[i].low;
  const avg = sum / lookback;
  return avg > 0 ? (candles[index].high - candles[index].low) / avg : null;
}

export function investigateCandle(candles: readonly Candle[], index: number, intervalMs: number, session: MarketSession = 'continuous'): CandleInvestigation | null {
  const c = candles[index];
  if (!c) return null;
  const prev = index > 0 ? candles[index - 1] : null;
  const range = c.high - c.low;
  const lookback = Math.min(LOOKBACK, index);
  let sumRange = 0;
  let hi = -Infinity;
  let lo = Infinity;
  let path = 0;
  let sumVol: number | null = 0;
  for (let i = index - lookback; i < index; i++) {
    const x = candles[i];
    sumRange += x.close > 0 ? ((x.high - x.low) / x.close) * 100 : 0;
    if (x.high > hi) hi = x.high;
    if (x.low < lo) lo = x.low;
    if (i > index - lookback) path += Math.abs(x.close - candles[i - 1].close);
    if (x.volume === null) sumVol = null;
    else if (sumVol !== null) sumVol += x.volume;
  }
  const enough = lookback === LOOKBACK;
  const avgRangePct = enough ? sumRange / lookback : null;
  const rangePct = c.close > 0 ? (range / c.close) * 100 : 0;
  const rangeRatio = candleRangeRatio(candles, index);
  const ret = (n: number) => (index >= n && candles[index - n].close > 0 ? ((c.close - candles[index - n].close) / candles[index - n].close) * 100 : null);
  let efficiency: number | null = null;
  if (enough && prev) {
    const total = path + Math.abs(c.close - prev.close);
    efficiency = total > 0 ? Math.abs(c.close - candles[index - lookback].close) / total : 0;
  }
  let streak = 0;
  for (let i = index; i > 0; i--) {
    const d = Math.sign(candles[i].close - candles[i - 1].close);
    if (d === 0) break;
    if (streak === 0) streak = d;
    else if (Math.sign(streak) === d) streak += d;
    else break;
  }
  const join = index === 0 ? 'first' : joinKind(candles, index, intervalMs, session);
  const missingBefore = join === 'gap' && prev ? Math.max(1, Math.round((c.time - prev.time) / intervalMs) - 1) : 0;
  const openGapPct = prev && prev.close > 0 ? ((c.open - prev.close) / prev.close) * 100 : null;
  const volumeRatio = enough && sumVol !== null && sumVol > 0 && c.volume !== null ? c.volume / (sumVol / lookback) : null;
  const notable: string[] = [];
  if (rangeRatio !== null && rangeRatio >= 2) notable.push(`Its high-to-low range is ${rangeRatio.toFixed(1)} times the average of the ${LOOKBACK} candles before it.`);
  if (enough && c.high > hi) notable.push(`It set a new high for the previous ${LOOKBACK} candles.`);
  if (enough && c.low < lo) notable.push(`It set a new low for the previous ${LOOKBACK} candles.`);
  if (openGapPct !== null && avgRangePct !== null && avgRangePct > 0 && Math.abs(openGapPct) >= avgRangePct) notable.push(`It opened ${Math.abs(openGapPct).toFixed(2)}% ${openGapPct > 0 ? 'above' : 'below'} the previous close.`);
  if (Math.abs(streak) >= 5) notable.push(`It is the ${Math.abs(streak)}th consecutive ${streak > 0 ? 'higher' : 'lower'} close.`);
  if (volumeRatio !== null && volumeRatio >= 2.5) notable.push(`Its volume is ${volumeRatio.toFixed(1)} times the average of the ${LOOKBACK} candles before it.`);
  if (join === 'gap') notable.push(`${missingBefore} interval${missingBefore === 1 ? ' is' : 's are'} missing immediately before it.`);
  return {
    index,
    candle: c,
    previous: prev,
    changePct: prev && prev.close > 0 ? ((c.close - prev.close) / prev.close) * 100 : null,
    rangePct,
    bodyShare: range > 0 ? Math.abs(c.close - c.open) / range : 0,
    direction: c.close > c.open ? 'up' : c.close < c.open ? 'down' : 'flat',
    lookback,
    avgRangePct,
    rangeRatio,
    return5Pct: ret(5),
    return20Pct: ret(20),
    efficiency,
    positionInRange: enough && hi > lo ? Math.max(0, Math.min(100, ((c.close - lo) / (hi - lo)) * 100)) : null,
    streak,
    openGapPct,
    join,
    missingBefore,
    volumeRatio,
    notable,
  };
}

export function previousNotable(candles: readonly Candle[], before: number, threshold = 2): number {
  for (let i = Math.min(before, candles.length) - 1; i >= LOOKBACK; i--) {
    const r = candleRangeRatio(candles, i);
    if (r !== null && r >= threshold) return i;
  }
  return -1;
}

export type BookmarkKind = 'candle' | 'start' | 'range';

export interface Bookmark {
  readonly id: string;
  readonly kind: BookmarkKind;
  readonly label: string;
  readonly symbol: string;
  readonly interval: string;
  readonly time: number;
  readonly to: number | null;
  readonly createdAt: number;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const BOOKMARK_STORAGE_KEY = 'nexus.time-machine.bookmarks.v1';
export const MAX_BOOKMARKS = 200;
const MAX_LABEL = 80;
const KINDS: readonly BookmarkKind[] = ['candle', 'start', 'range'];

function cleanLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
}

function validBookmark(v: unknown): v is Bookmark {
  if (!v || typeof v !== 'object') return false;
  const b = v as Record<string, unknown>;
  return (
    typeof b.id === 'string' &&
    KINDS.includes(b.kind as BookmarkKind) &&
    typeof b.label === 'string' &&
    typeof b.symbol === 'string' &&
    typeof b.interval === 'string' &&
    typeof b.time === 'number' &&
    Number.isFinite(b.time) &&
    (b.to === null || (typeof b.to === 'number' && Number.isFinite(b.to))) &&
    typeof b.createdAt === 'number' &&
    (b.kind !== 'range' || (typeof b.to === 'number' && b.to > b.time))
  );
}

export class BookmarkStore {
  private readonly storage: KeyValueStore | null;
  private readonly key: string;
  private items: Bookmark[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private failed = false;

  constructor(storage: KeyValueStore | null, key: string = BOOKMARK_STORAGE_KEY) {
    this.storage = storage;
    this.key = key;
    this.load();
  }

  get persistent(): boolean {
    return this.storage !== null && !this.failed;
  }

  list(symbol?: string, interval?: string): readonly Bookmark[] {
    return this.items.filter((b) => (symbol === undefined || b.symbol === symbol) && (interval === undefined || b.interval === interval));
  }

  get(id: string): Bookmark | null {
    return this.items.find((b) => b.id === id) ?? null;
  }

  add(input: { kind: BookmarkKind; label: string; symbol: string; interval: string; time: number; to?: number | null }, now: number = Date.now()): Bookmark | null {
    const to = input.kind === 'range' ? (input.to ?? null) : null;
    const candidate = { id: `b${now.toString(36)}-${this.nextId++}`, kind: input.kind, label: cleanLabel(input.label) || 'Untitled', symbol: input.symbol, interval: input.interval, time: input.time, to, createdAt: now };
    if (!validBookmark(candidate)) return null;
    this.items = [candidate, ...this.items].slice(0, MAX_BOOKMARKS);
    this.save();
    return candidate;
  }

  rename(id: string, label: string): boolean {
    const next = cleanLabel(label);
    const i = this.items.findIndex((b) => b.id === id);
    if (i < 0 || !next) return false;
    this.items = this.items.map((b, k) => (k === i ? { ...b, label: next } : b));
    this.save();
    return true;
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((b) => b.id !== id);
    if (this.items.length === before) return false;
    this.save();
    return true;
  }

  on(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const seen = new Set<string>();
      this.items = parsed.filter((b): b is Bookmark => validBookmark(b) && !seen.has(b.id) && !!seen.add(b.id)).slice(0, MAX_BOOKMARKS);
      this.nextId = this.items.length + 1;
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    if (this.storage) {
      try {
        this.storage.setItem(this.key, JSON.stringify(this.items));
        this.failed = false;
      } catch {
        this.failed = true;
      }
    }
    for (const l of [...this.listeners]) l();
  }
}
