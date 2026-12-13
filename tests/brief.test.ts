import { describe, expect, it } from 'vitest';
import { intervalById, type Candle, type ProcessingRecord } from '../src/core/index.ts';
import { buildBrief } from '../src/intelligence/brief.ts';
import { VolatilityMemory } from '../src/intelligence/vol-memory.ts';

const M = 60_000;
const ONE = intervalById('1min');
const T0 = Date.UTC(2026, 0, 5, 12, 0);

function candles(n: number, seed = 7): Candle[] {
  let a = seed;
  const rand = () => {
    a = (a * 1664525 + 1013904223) >>> 0;
    return a / 4294967296;
  };
  const out: Candle[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const sigma = i % 200 < 100 ? 0.0005 : 0.003;
    const open = p;
    const close = open * (1 + (rand() - 0.5) * 2 * sigma);
    out.push({ time: T0 + i * M, open, high: Math.max(open, close) * (1 + rand() * sigma), low: Math.min(open, close) * (1 - rand() * sigma), close, volume: 10 });
    p = close;
  }
  return out;
}

function brief(all: readonly Candle[], from: number, to: number, records: readonly ProcessingRecord[] = []) {
  const memory = new VolatilityMemory({ intervalMs: M });
  memory.update(all);
  return buildBrief({ symbol: 'TEST/USD', precision: 2, interval: ONE, candles: all, from, to, memory, records });
}

const record = (seq: number, candleTime: number, outcome: ProcessingRecord['outcome']): ProcessingRecord =>
  ({ seq, outcome, candleTime, before: null, after: null, reason: '', processedAt: candleTime, event: { kind: 'trade', source: 'live' } }) as unknown as ProcessingRecord;

describe('move brief', () => {
  const all = candles(600);

  it('describes exactly the candles inside the window', () => {
    const b = brief(all, all[400].time, all[449].time)!;
    expect(b.candles).toBe(50);
    expect(b.from).toBe(all[400].time);
    expect(b.to).toBe(all[449].time);
    expect(b.changePct).toBeCloseTo(((all[449].close - all[400].open) / all[400].open) * 100, 10);
    expect(b.headline).toContain('TEST/USD');
    expect(b.headline).toContain('over 50 candles');
    expect(b.largest.time).toBeGreaterThanOrEqual(all[400].time);
    expect(b.largest.time).toBeLessThanOrEqual(all[449].time);
  });

  it('returns nothing for fewer than two candles', () => {
    expect(brief(all, all[10].time, all[10].time)).toBeNull();
    expect(brief(all, all[599].time + M, all[599].time + 10 * M)).toBeNull();
  });

  it('ranks the move only against earlier windows', () => {
    const later = all.map((c, i) => (i > 449 ? { ...c, open: c.open * 3, high: c.high * 3, low: c.low * 3, close: c.close * 3 } : c));
    const a = brief(all.slice(0, 450), all[400].time, all[449].time)!;
    const b = brief(later.slice(0, 450), all[400].time, all[449].time)!;
    expect(b.price.lines).toEqual(a.price.lines);
    expect(b.volatility.lines).toEqual(a.volatility.lines);
    expect(a.price.lines[3]).toMatch(/of the 351 earlier 50-candle moves/);
  });

  it('says so when too little history exists to rank the move', () => {
    const b = brief(all, all[5].time, all[30].time)!;
    expect(b.price.lines[3]).toMatch(/too few/);
    expect(b.lastLevel).toBeNull();
    expect(b.volatility.lines[0]).toMatch(/Not enough earlier candles/);
  });

  it('reports data integrity from the recorded events', () => {
    const t = all[400].time;
    expect(brief(all, t, all[449].time)!.dataVerdict).toBe('unrecorded');
    const clean = brief(all, t, all[449].time, [record(1, t, 'created'), record(2, t + M, 'created')])!;
    expect(clean.dataVerdict).toBe('clean');
    expect(clean.headline).toContain('never corrected');
    const fixed = brief(all, t, all[449].time, [record(1, t, 'created'), record(2, t, 'revised'), record(3, t, 'late-update'), record(4, t + M, 'duplicate')])!;
    expect(fixed.dataVerdict).toBe('corrected');
    expect(fixed.data.lines.join(' ')).toMatch(/1 candle changed after first being drawn/);
    expect(fixed.data.lines.join(' ')).toMatch(/1 event rejected/);
    const outside = brief(all, t, all[449].time, [record(1, t, 'created'), record(2, all[450].time, 'revised')])!;
    expect(outside.dataVerdict).toBe('clean');
    expect(outside.data.lines[0]).toBe('Built from 1 recorded event.');
  });

  it('counts missing intervals inside the window', () => {
    const gapped = all.filter((_, i) => i < 420 || i > 424);
    const b = brief(gapped, all[400].time, all[449].time)!;
    expect(b.candles).toBe(45);
    expect(b.data.lines.join(' ')).toMatch(/5 intervals between these candles had no data/);
  });
});
