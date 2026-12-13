import { describe, expect, it, vi } from 'vitest';
import { ChartEngine, intervalById, tradeEvent, type Candle } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';
import { correlation, findAnalog } from '../src/intelligence/analog.ts';
import { buildAutopsy } from '../src/intelligence/autopsy.ts';
import { FlightRecorder } from '../src/intelligence/flight-recorder.ts';
import { ReplayController } from '../src/intelligence/replay.ts';
import { analyzeVolatility, rollingVolatility } from '../src/intelligence/volatility.ts';

const M = 60_000;
const ONE = intervalById('1min');
const T0 = Date.UTC(2026, 0, 5, 12, 0);

function walk(rets: number[], start = 100): Candle[] {
  let p = start;
  return rets.map((r, i) => {
    const o = p;
    p = p * (1 + r);
    return { time: T0 + i * M, open: o, high: Math.max(o, p) * 1.0005, low: Math.min(o, p) * 0.9995, close: p, volume: 1 };
  });
}

describe('Volatility Memory', () => {
  it('computes rolling standard deviation of log returns', () => {
    const candles = walk([0, 0.01, -0.01, 0.01, -0.01, 0.01]);
    const vol = rollingVolatility(candles, 4);
    expect(Number.isNaN(vol[3])).toBe(true);
    expect(vol[4]).toBeGreaterThan(1);
    expect(vol[5]).toBeCloseTo(vol[4], 1);
  });

  it('detects expansion and contraction regimes and explains them', () => {
    const rets = [...Array(150).fill(0).map((_, i) => (i % 2 ? 0.001 : -0.001)), ...Array(60).fill(0).map((_, i) => (i % 2 ? 0.02 : -0.02))];
    const a = analyzeVolatility(walk(rets), { window: 10, longWindow: 50 });
    expect(a.current!.regime).toBe('expansion');
    expect(a.segments.some((s) => s.kind === 'contraction')).toBe(true);
    expect(a.segments.at(-1)!.kind).toBe('expansion');
    expect(a.ratio!).toBeGreaterThan(1);
    expect(a.explanation[0]).toMatch(/expanding/);
    expect(a.values.size).toBe(a.points.length);
  });

  it('finds historical analogs with forward outcomes', () => {
    const candles = generateCandles({ interval: ONE, count: 1500, endTime: T0, seed: 3 });
    const a = analyzeVolatility(candles, { window: 20 });
    for (const an of a.analogs) {
      expect(an.time).toBeLessThan(a.current!.time);
      expect(an.forwardRangePct).toBeGreaterThan(0);
    }
  });

  it('handles short histories', () => {
    const a = analyzeVolatility(walk([0, 0.01]), { window: 20 });
    expect(a.current).toBeNull();
    expect(a.explanation[0]).toMatch(/At least/);
  });
});

describe('Analog search', () => {
  it('correlates identical shapes perfectly', () => {
    expect(correlation([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(correlation([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
  });

  it('locates a repeated pattern', () => {
    const motif = Array.from({ length: 20 }, (_, i) => Math.sin(i / 2) * 0.01);
    const noise = (n: number, s: number) => Array.from({ length: n }, (_, i) => Math.sin(i * 12.9898 + s) * 0.002);
    const rets = [...noise(40, 1), ...motif, ...noise(80, 2), ...motif];
    const candles = walk(rets);
    const m = findAnalog(candles, candles.length - 1, 19, 20)!;
    expect(m.correlation).toBeGreaterThan(0.95);
    expect(Math.abs(m.startIndex - 40)).toBeLessThanOrEqual(1);
    expect(m.closes.length).toBe(m.endIndex - m.startIndex + 21);
  });
});

describe('Time Machine replay', () => {
  it('scrubs, plays at speed and returns to live', () => {
    vi.useFakeTimers();
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 });
    engine.resize(800, 400);
    engine.setSeries(SYNTHETIC_META, ONE, generateCandles({ interval: ONE, count: 200, endTime: T0 }));
    const target = { setReplayCursor: (t: number | null) => engine.setReplayCursor(t), getAllCandles: () => engine.allCandles() };
    const replay = new ReplayController(target);
    replay.start(50);
    expect(engine.displayCount()).toBe(51);
    replay.setSpeed(10);
    replay.play();
    vi.advanceTimersByTime(1000);
    expect(replay.state.index).toBe(60);
    replay.setSpeed(60);
    vi.advanceTimersByTime(1000);
    expect(replay.state.index).toBe(120);
    replay.pause();
    replay.step(-5);
    expect(replay.state.index).toBe(115);
    replay.seekTime(engine.allCandles()[10].time + 30_000);
    expect(replay.state.index).toBe(10);
    replay.play();
    vi.advanceTimersByTime(10_000);
    expect(replay.state.playing).toBe(false);
    expect(replay.state.index).toBe(199);
    replay.exit();
    expect(engine.displayCount()).toBe(200);
    expect(replay.state.active).toBe(false);
    replay.destroy();
    vi.useRealTimers();
  });
});

describe('Flight Recorder', () => {
  function setup() {
    let now = T0;
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => now });
    const rec = new FlightRecorder();
    engine.on('reset', () => rec.reset());
    engine.on('record', (r) => rec.record(r));
    engine.on('quality', (q) => rec.quality(q));
    engine.setSeries(SYNTHETIC_META, ONE, generateCandles({ interval: ONE, count: 5, endTime: T0 - M }), { asOf: T0 - 1 });
    return { engine, rec, tick: (t: number, p: number, id: string) => { now = t + 10; return engine.pushEvent(tradeEvent('NXS/SIM', 'synthetic', t, now, p, 1, id)); } };
  }

  it('records every outcome and reconstructs past candle states', () => {
    const { engine, rec, tick } = setup();
    expect(rec.size).toBe(5);
    tick(T0 + 1000, 100, 'a');
    tick(T0 + 2000, 105, 'b');
    tick(T0 + 2000, 105, 'b');
    tick(T0 + 1500, 90, 'c');
    expect(rec.outcomeCounts()).toMatchObject({ created: 6, updated: 1, duplicate: 1, 'out-of-order': 1 });
    const seqAfterFirst = rec.forCandle(T0)[0].seq;
    expect(rec.candleAt(T0, seqAfterFirst)!.close).toBe(100);
    expect(rec.candleAt(T0, seqAfterFirst - 1)).toBeNull();
    const final = rec.candleAt(T0, Infinity)!;
    expect(final).toEqual(engine.allCandles().at(-1));
    expect(final.low).toBe(90);
    expect(rec.reconstruct(seqAfterFirst - 1)).toHaveLength(5);
    expect(rec.reconstruct(Infinity)).toEqual(engine.allCandles());
    expect(rec.qualityFor(T0).map((q) => q.kind)).toEqual(expect.arrayContaining(['duplicate', 'out-of-order']));
    const tl = rec.timeline(4);
    expect(tl.reduce((a, b) => a + b.total, 0)).toBe(rec.size);
    expect(rec.bySeq(seqAfterFirst)!.outcome).toBe('created');
  });

  it('resets with the series and bounds memory', () => {
    const { engine, rec } = setup();
    engine.setTimeframe(intervalById('5min'));
    expect(rec.size).toBe(0);
    const small = new FlightRecorder(100);
    for (let i = 1; i <= 500; i++) small.record({ seq: i, event: tradeEvent('X', 'live', i, i, 1, 1), outcome: 'updated', candleTime: i % 7, before: null, after: null, reason: '', processedAt: i });
    expect(small.size).toBeLessThanOrEqual(110);
    expect(small.droppedRecords).toBeGreaterThan(0);
    expect(small.complete).toBe(false);
  });
});

describe('Flight Recorder completeness', () => {
  function run(capacity: number) {
    let now = T0;
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => now });
    const rec = new FlightRecorder(capacity);
    engine.on('record', (r) => rec.record(r));
    engine.setSeries(SYNTHETIC_META, ONE, []);
    let last = 0;
    for (let i = 0; i < 600; i++) {
      now = T0 + i * 1000 + 5;
      last = engine.pushEvent(tradeEvent('NXS/SIM', 'synthetic', T0 + i * 1000, now, 100 + (i % 17), 1, `r-${i}`))!.seq;
    }
    return { engine, rec, last };
  }

  it('reports a complete reconstruction only while every record is retained', () => {
    const { engine, rec, last } = run(10_000);
    const full = rec.reconstruction(last);
    expect(full.complete).toBe(true);
    expect(full.droppedRecords).toBe(0);
    expect(full.candles).toEqual(engine.allCandles());
  });

  it('marks the reconstruction partial once older records are discarded', () => {
    const { engine, rec, last } = run(100);
    const partial = rec.reconstruction(last);
    expect(rec.complete).toBe(false);
    expect(partial.complete).toBe(false);
    expect(partial.droppedRecords).toBeGreaterThan(0);
    expect(partial.firstRetainedSeq).toBeGreaterThan(1);
    expect(partial.candles.length).toBeLessThan(engine.allCandles().length);
  });
});

describe('Candle Autopsy', () => {
  it('summarizes construction, corrections and context', () => {
    const { engine, rec, tick } = (() => {
      let now = T0;
      const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => now });
      const rec = new FlightRecorder();
      engine.on('record', (r) => rec.record(r));
      engine.on('quality', (q) => rec.quality(q));
      engine.setSeries(SYNTHETIC_META, ONE, generateCandles({ interval: ONE, count: 40, endTime: T0 - M }));
      return { engine, rec, tick: (t: number, p: number, delay = 10) => { now = t + delay; return engine.pushEvent(tradeEvent('NXS/SIM', 'synthetic', t, now, p, 2)); } };
    })();
    tick(T0 + 1000, 100);
    tick(T0 + 5000, 104);
    tick(T0 + 3000, 98, 4000);
    engine.loadHistory([{ time: T0, open: 100, high: 106, low: 97, close: 103, volume: 9 }], { asOf: T0 + 4000, reconcile: true });
    const info = engine.candleInfo(T0)!;
    const vol = analyzeVolatility(engine.allCandles(), { window: 10 });
    const a = buildAutopsy(info.candle, info.previous, ONE, info.meta, rec.forCandle(T0), rec.qualityFor(T0), vol, T0 + 10_000);
    expect(a.status).toBe('forming');
    expect(a.lateUpdates).toHaveLength(1);
    expect(a.revisions).toHaveLength(1);
    expect(a.verdict).toBe('corrected');
    expect(a.maxDelayMs).toBe(4000);
    expect(a.volatility?.time).toBe(T0);
    expect(a.bodyPct + a.upperWickPct + a.lowerWickPct).toBeCloseTo(100);
    expect(a.narrative.join(' ')).toMatch(/Revised 1 time/);
  });
});
