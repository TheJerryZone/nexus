import { describe, expect, it } from 'vitest';
import { ChartEngine, EventProcessor, INTERVALS, intervalById, SeriesStore, tradeEvent, type TradeEvent } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');
const END = Date.UTC(2026, 0, 5, 12);

function makeEngine(count: number) {
  const engine = new ChartEngine({}, { requestFrame: () => 0, now: () => END + 30_000 }, interval);
  engine.resize(1200, 640);
  const candles = generateCandles({ interval, count, endTime: END });
  engine.setSeries(SYNTHETIC_META, interval, candles);
  return { engine, candles };
}

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('stress and performance', () => {
  it('loads 250,000 candles and renders only the visible window quickly', () => {
    const t0 = performance.now();
    const { engine } = makeEngine(250_000);
    const loadMs = performance.now() - t0;
    expect(engine.store.length).toBe(250_000);
    expect(loadMs).toBeLessThan(3000);
    const t1 = performance.now();
    let drawn = 0;
    for (let i = 0; i < 200; i++) {
      engine.panBy(i % 2 ? 37 : -31);
      drawn = Math.max(drawn, engine.buildScene().candles.length);
    }
    const perFrame = (performance.now() - t1) / 200;
    expect(perFrame).toBeLessThan(8);
    expect(drawn).toBeLessThan(1200 / 2);
  });

  it('absorbs 50,000 live trades with consistent counters and candles', () => {
    const engine = new ChartEngine({}, { requestFrame: () => 0, now: () => END + 90_000 }, interval);
    engine.setSeries(SYNTHETIC_META, interval, generateCandles({ interval, count: 500, endTime: END }));
    const last = { ...engine.store.last()!, time: END + 60_000 };
    let price = last.close;
    const rand = seeded(7);
    const events: TradeEvent[] = [];
    for (let i = 0; i < 50_000; i++) {
      price = Math.round(price * (1 + (rand() - 0.5) * 0.001) * 100) / 100;
      const t = last.time + Math.floor((i / 50_000) * 25_000);
      events.push(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', t, t, price, 1, `s${i}`));
    }
    const start = { ...engine.processor.counters };
    const t0 = performance.now();
    for (let i = 0; i < events.length; i += 500) engine.pushEvents(events.slice(i, i + 500));
    expect(performance.now() - t0).toBeLessThan(4000);
    const c = engine.processor.counters;
    const d = (k: keyof typeof c) => c[k] - start[k];
    expect(d('received')).toBe(50_000);
    expect(d('accepted') + d('duplicates') + d('rejected') + d('superseded')).toBe(50_000);
    const tail = engine.store.last()!;
    expect(tail.close).toBe(price);
    expect(tail.high).toBeGreaterThanOrEqual(Math.max(tail.open, tail.close));
    expect(tail.low).toBeLessThanOrEqual(Math.min(tail.open, tail.close));
  });

  it('produces identical candles regardless of delivery order across many seeds', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rand = seeded(seed);
      const base = END - 10 * 60_000;
      const trades: TradeEvent[] = [];
      for (let i = 0; i < 400; i++) {
        const t = base + Math.floor(rand() * 9 * 60_000);
        trades.push(tradeEvent('X', 'synthetic', t, END, Math.round((100 + rand() * 5) * 100) / 100, 1 + Math.floor(rand() * 4), `t${i}`));
      }
      const sorted = [...trades].sort((a, b) => a.eventTime - b.eventTime || ((a.id ?? '') < (b.id ?? '') ? -1 : 1));
      const shuffled = [...trades].sort(() => rand() - 0.5);
      const run = (list: TradeEvent[]) => {
        const store = new SeriesStore();
        const p = new EventProcessor(store, { interval, maxLateBuckets: 60, fillGaps: false }, () => END);
        for (const e of list) p.process(e);
        return store.toArray().map((k) => [k.time, k.open, k.high, k.low, k.close, k.volume].join('|'));
      };
      expect(run(shuffled)).toEqual(run(sorted));
      const withDupes = [...shuffled, ...shuffled.slice(0, 50)];
      expect(run(withDupes)).toEqual(run(sorted));
    }
  });

  it('keeps subscription counts stable under heavy churn', () => {
    const { engine } = makeEngine(200);
    const baseline = engine.subscriptionCount;
    const offs: (() => void)[] = [];
    for (let i = 0; i < 10_000; i++) offs.push(engine.on(i % 2 ? 'data' : 'viewport', () => undefined));
    expect(engine.subscriptionCount).toBe(baseline + 10_000);
    for (const off of offs) off();
    for (const off of offs) off();
    expect(engine.subscriptionCount).toBe(baseline);
  });

  it('survives repeated timeframe switching without stale data or leaks', () => {
    const { engine } = makeEngine(1000);
    const baseline = engine.subscriptionCount;
    for (let round = 0; round < 5; round++) {
      for (const iv of INTERVALS) {
        engine.setTimeframe(iv);
        expect(engine.state.interval.id).toBe(iv.id);
        engine.setSeries(SYNTHETIC_META, iv, generateCandles({ interval: iv, count: 300, endTime: END }));
        expect(engine.store.length).toBe(300);
        expect(engine.buildScene().candles.length).toBeGreaterThan(0);
      }
    }
    expect(engine.subscriptionCount).toBe(baseline);
  });

  it('clamps extreme zoom and pan to the data and spacing limits', () => {
    const { engine } = makeEngine(5000);
    for (let i = 0; i < 500; i++) engine.zoomAt(600, 1.5);
    const zin = engine.visibleRange()!;
    expect(zin.to - zin.from).toBeGreaterThan(0);
    for (let i = 0; i < 1000; i++) engine.zoomAt(600, 0.5);
    const zout = engine.visibleRange()!;
    expect(zout.to - zout.from).toBeGreaterThan(zin.to - zin.from);
    for (let i = 0; i < 2000; i++) engine.panBy(5000);
    expect(engine.buildScene().candles.length).toBeGreaterThan(0);
    for (let i = 0; i < 2000; i++) engine.panBy(-5000);
    expect(engine.buildScene().candles.length).toBeGreaterThan(0);
    engine.resize(0, 0);
    expect(() => engine.buildScene()).not.toThrow();
  });
});

describe('alignCandles', () => {
  it('snaps provider bars onto engine buckets and merges collisions', async () => {
    const { alignCandles, bucketStart } = await import('../src/core/index.ts');
    const week = intervalById('1week');
    const thursday = Date.UTC(2026, 0, 1);
    const bars = [0, 1, 2].map((i) => ({ time: thursday + i * 7 * 86_400_000, open: 10 + i, high: 12 + i, low: 9 + i, close: 11 + i, volume: 100 }));
    const aligned = alignCandles(bars, week);
    expect(aligned).toHaveLength(3);
    for (const c of aligned) expect(bucketStart(c.time, week)).toBe(c.time);
    const merged = alignCandles([{ time: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }, { time: 30_000, open: 1.5, high: 3, low: 1, close: 2, volume: 2 }], interval);
    expect(merged).toEqual([{ time: 0, open: 1, high: 3, low: 0.5, close: 2, volume: 3 }]);
  });
});
