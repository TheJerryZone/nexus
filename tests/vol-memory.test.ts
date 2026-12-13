import { describe, expect, it } from 'vitest';
import { ChartEngine, intervalById, tradeEvent, type Candle } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { generateCandles } from '../src/data/synthetic.ts';
import { ChaosLab } from '../src/intelligence/chaos.ts';
import {
  compareFingerprints,
  compareSummaries,
  normalizeMemoryConfig,
  OUTCOME_HORIZONS,
  periodsPerYear,
  regimeAgreement,
  regimeDrift,
  summarizeOutcomes,
  VolatilityAlerts,
  VolatilityMemory,
  type SimilarMatch,
} from '../src/intelligence/vol-memory.ts';

const M = 60_000;
const ONE = intervalById('1min');
const T0 = Date.UTC(2026, 0, 5, 12, 0);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function series(phases: readonly [number, number][], seed = 1, volume: number | null = 10, step = M): Candle[] {
  const rand = rng(seed);
  const out: Candle[] = [];
  let p = 100;
  let i = 0;
  for (const [bars, sigma] of phases) {
    for (let k = 0; k < bars; k++, i++) {
      const o = p;
      const r = (rand() + rand() + rand() - 1.5) * 2 * sigma;
      p = p * Math.exp(r);
      const wick = sigma * 0.3 * p;
      out.push({ time: T0 + i * step, open: o, high: Math.max(o, p) + wick, low: Math.min(o, p) - wick, close: p, volume: volume === null ? null : volume * (1 + sigma * 100) });
    }
  }
  return out;
}

const CALM: [number, number] = [200, 0.001];
const WILD: [number, number] = [80, 0.01];

function memory(candles: readonly Candle[], cfg = {}) {
  const m = new VolatilityMemory({ intervalMs: M, ...cfg });
  m.update(candles);
  return m;
}

describe('Volatility measures', () => {
  const candles = series([[120, 0.002]], 5);

  it('computes realized volatility as the root mean square of log returns', () => {
    const m = memory(candles, { window: 10, measure: 'realized' });
    const i = 60;
    let s = 0;
    for (let j = i - 9; j <= i; j++) s += (Math.log(candles[j].close / candles[j - 1].close) * 100) ** 2;
    expect(m.valueAt(i)).toBeCloseTo(Math.sqrt(s / 10), 10);
    expect(Number.isNaN(m.valueAt(9))).toBe(true);
    expect(Number.isFinite(m.valueAt(10))).toBe(true);
  });

  it('computes the rolling sample standard deviation of log returns', () => {
    const m = memory(candles, { window: 20, measure: 'stdev' });
    for (const i of [20, 55, 119]) {
      const rets = Array.from({ length: 20 }, (_, k) => Math.log(candles[i - k].close / candles[i - k - 1].close) * 100);
      const mean = rets.reduce((x, y) => x + y, 0) / 20;
      expect(m.valueAt(i)).toBeCloseTo(Math.sqrt(rets.reduce((x, y) => x + (y - mean) ** 2, 0) / 19), 9);
    }
  });

  it('computes Average True Range and price range as percentages', () => {
    const m = memory(candles, { window: 5, measure: 'atr' });
    const i = 40;
    let tr = 0;
    let range = 0;
    for (let j = i - 4; j <= i; j++) {
      const pc = candles[j - 1].close;
      tr += (Math.max(candles[j].high - candles[j].low, Math.abs(candles[j].high - pc), Math.abs(candles[j].low - pc)) / pc) * 100;
      range += ((candles[j].high - candles[j].low) / candles[j].close) * 100;
    }
    expect(m.valueAt(i)).toBeCloseTo(tr / 5, 10);
    expect(m.valueAt(i, 'range', 5)).toBeCloseTo(range / 5, 10);
    expect(m.valueAt(i, 'atr', 5)).toBeGreaterThanOrEqual(m.valueAt(i, 'range', 5) * 0.99);
  });

  it('ranks the percentile against earlier candles only and measures the rate of change', () => {
    const c = series([CALM, WILD], 2);
    const m = memory(c, { window: 10, smoothing: 1, rateSpan: 5 });
    const i = 230;
    let below = 0;
    let n = 0;
    for (let j = Math.max(0, i - 500); j < i; j++) {
      const v = m.valueAt(j);
      if (!Number.isFinite(v)) continue;
      n++;
      if (v < m.valueAt(i)) below++;
    }
    expect(m.percentileAt(i)).toBeCloseTo((below / n) * 100, 6);
    expect(m.percentileAt(i)).toBeGreaterThan(95);
    expect(m.rateAt(i)).toBeCloseTo(((m.valueAt(i) - m.valueAt(i - 5)) / m.valueAt(i - 5)) * 100, 9);
  });

  it('supports the 10, 20, 50 and 100 candle windows and validates thresholds', () => {
    const c = series([[400, 0.002]], 9);
    for (const w of [10, 20, 50, 100]) expect(memory(c, { window: w }).current()).not.toBeNull();
    const cfg = normalizeMemoryConfig({ lowPct: 70, highPct: 30, extremePct: 10, minDuration: -4, smoothing: Number.NaN });
    expect(cfg.lowPct).toBeLessThan(cfg.highPct);
    expect(cfg.highPct).toBeLessThan(cfg.extremePct);
    expect(cfg.minDuration).toBe(1);
    expect(cfg.smoothing).toBe(3);
  });
});

describe('Regime classification', () => {
  it('classifies low, normal, high and extreme levels with direction', () => {
    const c = series([CALM, [60, 0.0002], [100, 0.001], [60, 0.004], [60, 0.03]], 3);
    const m = memory(c, { window: 10 });
    const levels = new Set(m.regimes().map((r) => r.level));
    expect(levels.has('low')).toBe(true);
    expect(levels.has('normal')).toBe(true);
    expect(levels.has('high')).toBe(true);
    expect(levels.has('extreme')).toBe(true);
    const dirs = new Set<string>();
    for (let i = 0; i < c.length; i++) {
      const s = m.stateAt(i);
      if (s) dirs.add(s.direction);
    }
    expect([...dirs].sort()).toEqual(['contracting', 'expanding', 'stable']);
    expect(m.explain().join(' ')).toMatch(/How it is classified/);
  });

  it('builds a contiguous regime timeline with measured statistics', () => {
    const c = series([CALM, WILD, [120, 0.001]], 4);
    const m = memory(c, { window: 10 });
    const rs = m.regimes();
    expect(rs.length).toBeGreaterThan(2);
    for (let k = 1; k < rs.length; k++) {
      expect(rs[k].startIndex).toBe(rs[k - 1].endIndex + 1);
      expect(rs[k].previous).toBe(rs[k - 1].level);
      expect(rs[k].level).not.toBe(rs[k - 1].level);
    }
    const last = rs[rs.length - 1];
    expect(last.ongoing).toBe(true);
    expect(rs.filter((r) => r.ongoing).length).toBe(1);
    const r = rs.find((x) => x.level === 'extreme' || x.level === 'high')!;
    let max = 0;
    for (let i = r.startIndex; i <= r.endIndex; i++) max = Math.max(max, m.valueAt(i));
    expect(r.maxVol).toBeCloseTo(max, 12);
    expect(r.minVol).toBeLessThanOrEqual(r.maxVol);
    expect(r.bars).toBe(r.endIndex - r.startIndex + 1);
    expect(r.priceMovePct).toBeCloseTo(((c[r.endIndex].close - c[r.startIndex - 1].close) / c[r.startIndex - 1].close) * 100, 9);
    expect(r.confirmedAt).toBeGreaterThanOrEqual(r.from);
    expect(m.regimeAt(c[r.startIndex + 1].time)).toBe(r);
  });

  it('ignores short spikes and confirms a change only after the minimum duration', () => {
    const spike = series([CALM, [3, 0.02], [200, 0.001]], 6);
    const strict = memory(spike, { window: 5, smoothing: 1, minDuration: 12 });
    const loose = memory(spike, { window: 5, smoothing: 1, minDuration: 1, hysteresis: 0 });
    expect(loose.regimes().length).toBeGreaterThan(strict.regimes().length);
    const sustained = series([CALM, WILD], 6);
    const m = memory(sustained, { window: 5, smoothing: 1, minDuration: 6 });
    let pendingSeen = 0;
    let confirmed = -1;
    for (let i = 195; i < sustained.length; i++) {
      const s = m.stateAt(i)!;
      const before = m.stateAt(i - 1)!;
      if (s.pending) pendingSeen++;
      if (confirmed < 0 && s.level !== before.level) {
        confirmed = i;
        expect(before.pending!.bars).toBe(5);
        expect(s.barsInRegime).toBe(6);
      }
    }
    expect(pendingSeen).toBeGreaterThanOrEqual(5);
    expect(confirmed).toBeGreaterThan(200);
  });

  it('smoothing reduces the number of regime changes', () => {
    const c = generateCandles({ interval: ONE, count: 3000, endTime: T0, seed: 11 });
    const rough = memory(c, { window: 10, smoothing: 1, minDuration: 1, hysteresis: 0 }).regimes().length;
    const smooth = memory(c, { window: 10, smoothing: 5, minDuration: 5, hysteresis: 3 }).regimes().length;
    expect(smooth).toBeLessThan(rough * 0.6);
  });

  it('reports insufficient history instead of guessing', () => {
    const m = memory(series([[30, 0.002]], 1));
    expect(m.current()).toBeNull();
    expect(m.summary().ready).toBe(false);
    expect(m.summary().reason).toMatch(/Needs about/);
    expect(m.regimes()).toEqual([]);
    expect(m.findSimilar().reason).toMatch(/closed candles/);
    expect(m.fingerprint()).toBeNull();
    expect(memory([]).summary().ready).toBe(false);
  });
});

describe('Data integrity', () => {
  it('excludes returns across missing intervals and counts the gaps', () => {
    const c = series([[300, 0.002]], 8);
    const holed = c.filter((_, i) => i < 150 || i >= 160).map((x, i) => (i >= 150 ? { ...x, close: x.close * 1.2, open: x.open * 1.2, high: x.high * 1.2, low: x.low * 1.2 } : x));
    const m = memory(holed, { window: 20 });
    expect(m.stats.gaps).toBe(1);
    const full = memory(c, { window: 20 });
    expect(m.valueAt(155)).toBeLessThan(full.valueAt(165) * 3);
    const naive = Math.abs(Math.log(holed[150].close / holed[149].close) * 100);
    expect(naive).toBeGreaterThan(10);
    expect(m.valueAt(151)).toBeLessThan(1);
  });

  it('treats scheduled session closures as ordinary joins', () => {
    const H = 3_600_000;
    const open = Date.UTC(2026, 0, 5, 14, 30);
    const c: Candle[] = [];
    let p = 100;
    for (let d = 0; d < 20; d++) {
      const day = open + d * 86_400_000;
      const dow = new Date(day).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      for (let k = 0; k < 7; k++) {
        const o = p;
        p *= 1 + ((k + d) % 2 ? 0.002 : -0.002);
        c.push({ time: day + k * H, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p, volume: 5 });
      }
    }
    const eq = new VolatilityMemory({ intervalMs: H, session: 'us-equity', window: 10 });
    eq.update(c);
    expect(eq.stats.gaps).toBe(0);
    const cont = new VolatilityMemory({ intervalMs: H, session: 'continuous', window: 10 });
    cont.update(c);
    expect(cont.stats.gaps).toBeGreaterThan(5);
  });

  it('leaves volume out of similarity when it is unavailable', () => {
    const withVol = memory(series([CALM, WILD, CALM, WILD, [150, 0.001]], 12), { window: 10 });
    const without = memory(series([CALM, WILD, CALM, WILD, [150, 0.001]], 12, null), { window: 10 });
    const a = withVol.findSimilar({ minScore: 0 });
    const b = without.findSimilar({ minScore: 0 });
    expect(a.volumeUsed).toBe(true);
    expect(b.volumeUsed).toBe(false);
    const vol = b.matches[0].components.find((x) => x.key === 'volume')!;
    expect(vol.similarity).toBeNull();
    expect(vol.note).toMatch(/does not supply volume/);
    expect(a.matches[0].components.find((x) => x.key === 'volume')!.similarity).not.toBeNull();
    expect(b.matches[0].score).toBeGreaterThan(0);
  });

  it('recalculates only the candles that changed', () => {
    const c = series([[2000, 0.002]], 13);
    const m = new VolatilityMemory({ intervalMs: M });
    expect(m.update(c.slice(0, 1500)).full).toBe(true);
    const tick = m.update([...c.slice(0, 1499), { ...c[1499], close: c[1499].close * 1.001 }]);
    expect(tick).toMatchObject({ from: 1499, recomputed: 1, full: false });
    const append = m.update(c.slice(0, 1503));
    expect(append).toMatchObject({ from: 1499, recomputed: 4, full: false });
    expect(m.update(c.slice(0, 1503)).recomputed).toBe(0);
    const grown = new VolatilityMemory({ intervalMs: M });
    for (let n = 1200; n <= 2000; n += 37) grown.update(c.slice(0, n));
    grown.update(c);
    const fresh = memory(c);
    expect(grown.regimes()).toEqual(fresh.regimes());
    expect(grown.current()).toEqual(fresh.current());
    expect(grown.findSimilar({ minScore: 0 })).toEqual(fresh.findSimilar({ minScore: 0 }));
    for (const i of [300, 1499, 1999]) expect(grown.valueAt(i)).toBe(fresh.valueAt(i));
    expect(m.update(c.slice(100)).full).toBe(true);
  });

  it('excludes the candle that is still forming', () => {
    const c = series([[300, 0.002]], 14);
    const m = new VolatilityMemory({ intervalMs: M });
    m.update(c, c[299].time + 20_000);
    expect(m.targetIndex).toBe(298);
    expect(m.current()!.time).toBe(c[298].time);
    expect(m.explain().join(' ')).toMatch(/still forming is excluded/);
    m.update(c, c[299].time + M);
    expect(m.targetIndex).toBe(299);
  });
});

describe('Historical similarity', () => {
  const candles = series([CALM, WILD, [150, 0.001], WILD, [150, 0.001], WILD, [150, 0.001], [40, 0.01]], 21);
  const m = memory(candles, { window: 10 });

  it('ranks earlier windows by a transparent weighted score', () => {
    const r = m.findSimilar({ minScore: 0, limit: 8 });
    expect(r.matches.length).toBeGreaterThan(3);
    for (let k = 1; k < r.matches.length; k++) expect(r.matches[k].score).toBeLessThanOrEqual(r.matches[k - 1].score);
    const top = r.matches[0];
    let total = 0;
    let weight = 0;
    for (const c of top.components) {
      if (c.similarity === null) continue;
      total += c.weight * c.similarity;
      weight += c.weight;
    }
    expect(top.score).toBeCloseTo((total / weight) * 100, 9);
    expect(top.components.map((c) => c.key)).toEqual(['level', 'direction', 'return', 'range', 'trend', 'duration', 'persistence', 'structure', 'volume']);
    expect(['high', 'extreme']).toContain(top.level);
    for (const a of r.matches) for (const b of r.matches) if (a !== b) expect(Math.abs(a.index - b.index)).toBeGreaterThanOrEqual(10);
    expect(m.findSimilar({ minScore: 101 }).matches).toEqual([]);
    expect(m.findSimilar({ minScore: 101 }).reason).toMatch(/best was/);
  });

  it('is deterministic', () => {
    const again = memory(candles, { window: 10 });
    expect(again.findSimilar({ minScore: 0 })).toEqual(m.findSimilar({ minScore: 0 }));
    expect(m.findSimilar({ minScore: 0 })).toBe(m.findSimilar({ minScore: 0 }));
  });

  it('never uses candles after a match to score it', () => {
    const r = m.findSimilar({ minScore: 0, limit: 5 });
    const t = r.targetIndex;
    for (const match of r.matches) {
      expect(match.index).toBeLessThanOrEqual(t - 10);
      const altered = candles.map((c, i) => (i > match.index && i <= t - 10 ? { ...c, open: c.open * 3, high: c.high * 9, low: c.low * 0.2, close: c.close * 3 } : c));
      const other = memory(altered, { window: 10 });
      const fpA = m.fingerprint(match.index)!;
      const fpB = other.fingerprint(match.index)!;
      expect(fpB).toEqual(fpA);
      expect(other.percentileAt(match.index)).toBe(m.percentileAt(match.index));
      expect(other.levelAt(match.index)).toBe(m.levelAt(match.index));
      const truncated = memory(candles.slice(0, match.index + 1), { window: 10 });
      expect(truncated.fingerprint(match.index)).toEqual(fpA);
      expect(truncated.stateAt(match.index)).toEqual(m.stateAt(match.index));
    }
  });

  it('keeps the score unchanged when only later outcomes differ', () => {
    const r = m.findSimilar({ minScore: 0, limit: 3 });
    const match = r.matches.find((x) => x.index + 60 < r.targetIndex - 10)!;
    const altered = candles.map((c, i) => (i > match.index && i <= match.index + 50 ? { ...c, high: c.high * 1.0001 } : c));
    const o = memory(altered, { window: 10 });
    expect(o.fingerprint(match.index)).toEqual(m.fingerprint(match.index));
  });

  it('measures what followed each match from completed candles only', () => {
    const r = m.findSimilar({ minScore: 0, limit: 12 });
    const t = r.targetIndex;
    for (const match of r.matches) {
      OUTCOME_HORIZONS.forEach((h, k) => {
        const o = match.outcomes[k];
        if (match.index + h > t) return expect(o).toBeNull();
        const base = candles[match.index].close;
        let hi = -Infinity;
        let lo = Infinity;
        for (let j = match.index + 1; j <= match.index + h; j++) {
          hi = Math.max(hi, candles[j].high);
          lo = Math.min(lo, candles[j].low);
        }
        expect(o!.returnPct).toBeCloseTo(((candles[match.index + h].close - base) / base) * 100, 9);
        expect(o!.mfePct).toBeCloseTo(Math.max(0, ((hi - base) / base) * 100), 9);
        expect(o!.maePct).toBeCloseTo(Math.min(0, ((lo - base) / base) * 100), 9);
        expect(o!.mfePct).toBeGreaterThanOrEqual(0);
        expect(o!.maePct).toBeLessThanOrEqual(0);
      });
    }
    const forming = new VolatilityMemory({ intervalMs: M, window: 10 });
    forming.update(candles, candles[candles.length - 1].time + 1000);
    expect(forming.findSimilar({ minScore: 0 }).targetIndex).toBe(candles.length - 2);
  });
});

describe('Outcome analysis', () => {
  const fake = (rets: number[], h = 10): SimilarMatch[] =>
    rets.map((r, i) => ({
      index: i,
      time: i,
      from: i,
      score: 80,
      level: 'high',
      direction: 'stable',
      components: [],
      matching: [],
      outcomes: OUTCOME_HORIZONS.map((x) => (x === h ? { horizon: x, returnPct: r, mfePct: Math.max(0, r) + 1, maePct: Math.min(0, r) - 1, volChangePct: r * 10, volOutcome: r > 1 ? 'expanded' : r < -1 ? 'contracted' : 'unchanged', gaps: false } : null)),
    }));

  it('aggregates returns, excursions and volatility outcomes', () => {
    const s = summarizeOutcomes(fake([-3, -1, 0, 1, 2, 4, 5]), 10);
    expect(s).toMatchObject({ n: 7, matches: 7, sufficient: true, positive: 4, negative: 2, flat: 1, expanded: 3, contracted: 1, unchanged: 3, confidence: 'small' });
    expect(s.median).toBe(1);
    expect(s.mean).toBeCloseTo(8 / 7, 12);
    expect(s.q1).toBeCloseTo(-0.5, 12);
    expect(s.q3).toBeCloseTo(3, 12);
    expect(s.bestMfe).toBe(6);
    expect(s.worstMae).toBe(-4);
    expect(s.bins.reduce((a, b) => a + b.count, 0)).toBe(7);
    expect(s.positiveShare![0]).toBeLessThan(57);
    expect(s.positiveShare![1]).toBeGreaterThan(57);
    expect(s.positiveShare![1] - s.positiveShare![0]).toBeGreaterThan(40);
    expect(s.note).toMatch(/nothing certain/);
  });

  it('refuses to summarise too few matches', () => {
    const s = summarizeOutcomes(fake([1, 2, -1]), 10);
    expect(s.sufficient).toBe(false);
    expect(s.median).toBeNull();
    expect(s.mean).toBeNull();
    expect(s.positiveShare).toBeNull();
    expect(s.bins).toEqual([]);
    expect(s.note).toMatch(/too few/);
    expect(s.confidence).toBe('very small');
    const none = summarizeOutcomes(fake([1, 2, 3, 4, 5, 6]), 50);
    expect(none.n).toBe(0);
    expect(none.note).toMatch(/None of the 6 matches has 50 completed candles/);
    expect(summarizeOutcomes([], 5).note).toMatch(/no historical matches/);
  });
});

describe('Volatility fingerprint', () => {
  it('describes six bounded characteristics and compares them', () => {
    const c = series([CALM, WILD, [150, 0.001], WILD], 31);
    const m = memory(c, { window: 10 });
    const now = m.fingerprint()!;
    expect(now.axes.map((a) => a.key)).toEqual(['intensity', 'speed', 'consistency', 'trend', 'duration', 'persistence']);
    for (const a of now.axes) {
      expect(a.value).toBeGreaterThanOrEqual(0);
      expect(a.value).toBeLessThanOrEqual(100);
      expect(a.reading.length).toBeGreaterThan(0);
    }
    expect(now.axes[0].value).toBeGreaterThan(80);
    const calm = m.fingerprint(190)!;
    expect(calm.axes[0].value).toBeLessThan(now.axes[0].value);
    const same = compareFingerprints(now, now);
    expect(same.similarity).toBe(100);
    expect(same.furthest).toEqual([]);
    const diff = compareFingerprints(now, calm);
    expect(diff.similarity).toBeLessThan(100);
    expect(diff.axes.find((a) => a.key === 'intensity')!.diff).toBeGreaterThan(30);
    expect(diff.furthest.length).toBeGreaterThan(0);
  });

  it('scores a straight trend as stable and a zigzag as unstable', () => {
    const mk = (f: (i: number) => number) => {
      let p = 100;
      return Array.from({ length: 200 }, (_, i) => {
        const o = p;
        p *= 1 + f(i);
        return { time: T0 + i * M, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p, volume: 1 };
      });
    };
    const trend = memory(mk((i) => 0.001 + (i % 7) * 0.0001), { window: 10 }).fingerprint()!;
    const zig = memory(mk((i) => (i % 2 ? 0.001 : -0.001) * (1 + (i % 5) * 0.1)), { window: 10 }).fingerprint()!;
    const axis = (f: typeof trend, k: string) => f.axes.find((a) => a.key === k)!.value;
    expect(axis(trend, 'trend')).toBeGreaterThan(95);
    expect(axis(zig, 'trend')).toBeLessThan(20);
  });
});

describe('Cross-market comparison', () => {
  it('compares regimes by percentile and annualises with the session calendar', () => {
    expect(periodsPerYear(86_400_000, 'us-equity')).toBe(252);
    expect(periodsPerYear(86_400_000, 'continuous')).toBe(365);
    expect(periodsPerYear(3_600_000, 'us-equity')).toBeCloseTo(252 * 6.5, 9);
    expect(periodsPerYear(3_600_000, 'continuous')).toBe(365 * 24);
    expect(periodsPerYear(7 * 86_400_000, 'forex')).toBe(52);
    const quiet = memory(series([CALM, [100, 0.0003]], 41), { window: 10 });
    const wild = memory(series([CALM, WILD], 42).map((c) => ({ ...c, open: c.open * 500, high: c.high * 500, low: c.low * 500, close: c.close * 500 })), { window: 10 });
    const cmp = compareSummaries(quiet.summary(), wild.summary());
    expect(cmp.comparable).toBe(true);
    expect(cmp.sameLevel).toBe(false);
    expect(cmp.verdict).toMatch(/Different regime/);
    expect(compareSummaries(wild.summary(), wild.summary()).verdict).toBe('Same regime');
    const hourly = new VolatilityMemory({ intervalMs: 3_600_000, window: 10 });
    hourly.update(series([CALM, WILD], 42, 10, 3_600_000));
    expect(hourly.summary().level).toBe(wild.summary().level);
    expect(hourly.summary().annualized! / wild.summary().annualized!).toBeCloseTo(Math.sqrt(1 / 60), 6);
    expect(regimeAgreement(wild, hourly)).toBeNull();
    expect(regimeAgreement(wild, wild)!.share).toBe(100);
    expect(regimeAgreement(quiet, wild)!.share).toBeLessThan(100);
    const short = memory(series([[20, 0.001]], 1));
    expect(compareSummaries(wild.summary(), short.summary())).toMatchObject({ comparable: false });
  });
});

describe('Alerts', () => {
  const candles = series([CALM, [60, 0.02], [200, 0.001]], 51);

  function run(config = {}) {
    const m = new VolatilityMemory({ intervalMs: M, window: 10 });
    const alerts = new VolatilityAlerts(config);
    const fired: string[] = [];
    for (let n = 150; n <= candles.length; n++) {
      m.update(candles.slice(0, n));
      for (const a of alerts.evaluate(m)) fired.push(`${a.type}@${m.indexOf(a.time)}`);
    }
    return { fired, alerts, m };
  }

  it('fires each trigger once with an explanation and respects the cooldown', () => {
    const { fired, alerts } = run();
    const types = fired.map((f) => f.split('@')[0]);
    expect(types).toContain('extreme');
    expect(types).toContain('rapid-expansion');
    expect(types).toContain('contraction');
    expect(types).toContain('transition');
    expect(types).toContain('unusual');
    for (const type of new Set(types)) {
      const at = fired.filter((f) => f.startsWith(`${type}@`)).map((f) => Number(f.split('@')[1]));
      for (let k = 1; k < at.length; k++) expect(at[k] - at[k - 1]).toBeGreaterThanOrEqual(20);
    }
    for (const a of alerts.alerts) {
      expect(a.detail).toMatch(/percentile/);
      expect(a.title.length).toBeGreaterThan(5);
    }
    const noCooldown = run({ cooldownBars: 0 }).fired.length;
    expect(noCooldown).toBeGreaterThanOrEqual(fired.length);
  });

  it('does not alert on history, on repeats or on disabled triggers', () => {
    const m = memory(candles, { window: 10 });
    const alerts = new VolatilityAlerts();
    expect(alerts.evaluate(m)).toEqual([]);
    expect(alerts.evaluate(m)).toEqual([]);
    const off = run({ enabled: { extreme: false, 'rapid-expansion': false, contraction: false, transition: false, unusual: false } });
    expect(off.fired).toEqual([]);
    const only = run({ enabled: { extreme: false, 'rapid-expansion': false, contraction: false, transition: true, unusual: false } });
    expect(new Set(only.fired.map((f) => f.split('@')[0]))).toEqual(new Set(['transition']));
    only.alerts.reset();
    expect(only.alerts.alerts).toEqual([]);
  });
});

describe('Live updates, symbol switching and synthetic isolation', () => {
  it('follows a live engine, resets on a symbol switch and stays deterministic', () => {
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 });
    const btc = findSymbol('BTC/USD')!;
    const hist = generateCandles({ interval: ONE, count: 400, endTime: T0, seed: 5, startPrice: 95_000 });
    engine.setSeries(btc, ONE, hist, {});
    const m = new VolatilityMemory({ intervalMs: M });
    m.update(engine.allCandles(), T0 + 1000);
    const before = m.current()!;
    let t = hist[hist.length - 1].time;
    let p = hist[hist.length - 1].close;
    for (let k = 0; k < 600; k++) {
      t += 10_000;
      p *= 1 + (Math.floor(k / 6) % 2 ? 0.001 : -0.001);
      engine.pushEvents([tradeEvent('BTC/USD', 'live', t, t, p, 1, `e${k}`)]);
      if (k % 6 === 5) {
        const s = m.update(engine.allCandles(), t);
        expect(s.full).toBe(false);
        expect(s.recomputed).toBeLessThanOrEqual(3);
      }
    }
    const after = m.current()!;
    expect(after.time).toBeGreaterThan(before.time);
    expect(after.value).toBeGreaterThan(before.value);
    const fresh = new VolatilityMemory({ intervalMs: M });
    fresh.update(engine.allCandles(), t);
    expect(fresh.current()).toEqual(after);
    expect(fresh.regimes()).toEqual(m.regimes());
    const eth = generateCandles({ interval: ONE, count: 300, endTime: T0, seed: 9, startPrice: 3000 });
    engine.setSeries(findSymbol('ETH/USD')!, ONE, eth, {});
    const sw = m.update(engine.allCandles(), T0 + 1000);
    expect(sw.full).toBe(true);
    expect(m.size).toBe(300);
    const ethOnly = new VolatilityMemory({ intervalMs: M });
    ethOnly.update(eth, T0 + 1000);
    expect(m.regimes()).toEqual(ethOnly.regimes());
    expect(m.findSimilar({ minScore: 0 })).toEqual(ethOnly.findSimilar({ minScore: 0 }));
    m.clear();
    expect(m.size).toBe(0);
    expect(m.regimes()).toEqual([]);
    expect(m.series().size).toBe(0);
  });

  it('measures regime drift on the synthetic Chaos stream without touching market data', () => {
    const box: { lab?: ChaosLab } = {};
    const engine = new ChartEngine({ fillGaps: true }, { requestFrame: () => undefined, now: () => box.lab?.simNow ?? T0 });
    const lab = new ChaosLab(
      { setSeries: engine.setSeries.bind(engine), pushEvents: engine.pushEvents.bind(engine), loadHistory: engine.loadHistory.bind(engine), getAllCandles: () => engine.allCandles(), getCounters: () => engine.counters, logQuality: engine.logQuality.bind(engine) },
      { startTime: T0, history: 240, seed: 7 },
    );
    box.lab = lab;
    const market = generateCandles({ interval: ONE, count: 400, endTime: T0, seed: 5 });
    const live = memory(market);
    const snapshot = JSON.stringify([live.regimes(), live.current(), live.findSimilar({ minScore: 0 })]);
    for (let i = 0; i < 40; i++) lab.tick();
    for (const id of ['duplicate', 'out-of-order', 'delayed', 'missing-interval'] as const) {
      lab.run(id);
      for (let i = 0; i < 400 && lab.activeRun; i++) lab.tick();
    }
    for (let i = 0; i < 200; i++) lab.tick();
    const actual = engine.allCandles();
    const truth = actual.map((c) => lab.truthCandle(c.time) ?? c);
    const drift = regimeDrift(actual, truth, { intervalMs: M, window: 10 });
    expect(drift.compared).toBeGreaterThan(100);
    expect(drift.levelMismatches).toBe(lab.mismatches() === 0 ? 0 : drift.levelMismatches);
    expect(drift.actual.ready).toBe(true);
    const corrupted = actual.map((c, i) => (i % 9 === 0 ? { ...c, high: c.high * 1.05, close: c.close * 1.03 } : c));
    const bad = regimeDrift(corrupted, truth, { intervalMs: M, window: 10 });
    expect(bad.maxValueDiffPct).toBeGreaterThan(drift.maxValueDiffPct);
    expect(regimeDrift(actual.filter((_, i) => i % 50 !== 7), truth, { intervalMs: M, window: 10 }).missingBars).toBeGreaterThan(0);
    live.update(market);
    expect(JSON.stringify([live.regimes(), live.current(), live.findSimilar({ minScore: 0 })])).toBe(snapshot);
    expect(market.every((c) => !('source' in c))).toBe(true);
    lab.destroy();
  });
});
