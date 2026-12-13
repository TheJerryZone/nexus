import { describe, expect, it } from 'vitest';
import {
  barEvent,
  EventProcessor,
  intervalById,
  isScheduledClosure,
  SeriesStore,
  tradeEvent,
  type DataQualityEvent,
  type ProcessorOptions,
} from '../src/core/index.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 10, 0);

function setup(options: Partial<ProcessorOptions> = {}) {
  const store = new SeriesStore();
  const quality: Omit<DataQualityEvent, 'id'>[] = [];
  const processor = new EventProcessor(
    store,
    { interval: intervalById('1min'), maxLateBuckets: 2, fillGaps: false, ...options },
    () => T0 + 10 * MIN,
    { quality: (q) => quality.push(q) },
  );
  const trade = (offset: number, price: number, volume: number | null = 1, id: string | null = null) =>
    processor.process(tradeEvent('X', 'live', T0 + offset, T0 + 10 * MIN, price, volume, id));
  return { store, processor, quality, trade };
}

describe('EventProcessor', () => {
  it('aggregates trades into candles and opens new buckets', () => {
    const { store, trade } = setup();
    expect(trade(1_000, 100).outcome).toBe('created');
    expect(trade(20_000, 105).outcome).toBe('updated');
    expect(trade(40_000, 98).outcome).toBe('updated');
    expect(trade(MIN + 1_000, 99).outcome).toBe('created');
    expect(store.toArray()).toEqual([
      { time: T0, open: 100, high: 105, low: 98, close: 98, volume: 3 },
      { time: T0 + MIN, open: 99, high: 99, low: 99, close: 99, volume: 1 },
    ]);
  });

  it('rejects redelivered events by id but keeps identical trades that have distinct or no ids', () => {
    const { store, trade, processor } = setup();
    trade(1_000, 100, 1, 'a');
    expect(trade(1_000, 100, 1, 'a').outcome).toBe('duplicate');
    expect(trade(1_000, 100, 1, 'b').outcome).toBe('updated');
    expect(trade(2_000, 101).outcome).toBe('updated');
    expect(trade(2_000, 101).outcome).toBe('updated');
    expect(store.at(0)?.volume).toBe(4);
    expect(processor.counters.duplicates).toBe(1);
    const bar = { time: T0 + MIN, open: 1, high: 2, low: 1, close: 2, volume: 3 };
    processor.process(barEvent(bar, 'X', 'historical', T0 + 10 * MIN, T0 + 2 * MIN));
    expect(processor.process(barEvent(bar, 'X', 'historical', T0 + 10 * MIN, T0 + 2 * MIN)).outcome).toBe('duplicate');
  });

  it('keeps unavailable volume distinct from genuine zero volume', () => {
    const { store, trade, processor } = setup();
    trade(1_000, 100, null);
    expect(store.at(0)?.volume).toBeNull();
    trade(2_000, 101, 0);
    expect(store.at(0)?.volume).toBe(0);
    trade(MIN + 1_000, 102, null);
    expect(store.at(1)?.volume).toBeNull();
    trade(MIN + 2_000, 102, 3);
    expect(store.at(1)?.volume).toBe(3);
    const bar = { time: T0 + 2 * MIN, open: 1, high: 2, low: 1, close: 2, volume: null };
    expect(processor.process(barEvent(bar, 'X', 'historical', T0 + 10 * MIN, T0 + 3 * MIN)).outcome).toBe('created');
    expect(store.at(2)?.volume).toBeNull();
  });

  it('accepts session-anchored US equity hourly bars and treats the overnight break as a closure', () => {
    const { store, processor, quality } = setup({
      interval: intervalById('1h'),
      session: 'us-equity',
      isExpectedGap: (from, to) => isScheduledClosure('us-equity', from, to, 3_600_000),
    });
    const times = [14, 15, 16, 17, 18, 19, 20].map((h) => Date.UTC(2026, 11, 10, h, 30)).concat(Date.UTC(2026, 11, 11, 14, 30));
    const arrival = Date.UTC(2026, 11, 12);
    for (const time of times) processor.process(barEvent({ time, open: 1, high: 2, low: 1, close: 2, volume: 10 }, 'AAPL', 'historical', arrival, time + 3_599_999));
    expect(processor.counters.rejected).toBe(0);
    expect(store.toArray().map((c) => c.time)).toEqual(times);
    expect(quality.some((q) => q.kind === 'closure')).toBe(true);
    expect(quality.some((q) => q.kind === 'gap')).toBe(false);
  });

  it('merges out-of-order trades without moving the close', () => {
    const { store, trade, quality } = setup();
    trade(30_000, 100);
    const r = trade(10_000, 110);
    expect(r.outcome).toBe('out-of-order');
    expect(store.at(0)).toMatchObject({ high: 110, close: 100, volume: 2 });
    expect(quality.some((q) => q.kind === 'out-of-order')).toBe(true);
  });

  it('applies late trades inside the window and rejects those outside', () => {
    const { store, trade } = setup();
    trade(1_000, 100);
    trade(MIN + 1_000, 101);
    trade(2 * MIN + 1_000, 102);
    trade(3 * MIN + 1_000, 103);
    expect(trade(MIN + 30_000, 120).outcome).toBe('late-update');
    expect(store.get(T0 + MIN)).toMatchObject({ high: 120, close: 120 });
    const rejected = trade(5_000, 90);
    expect(rejected.outcome).toBe('rejected');
    expect(store.get(T0)?.low).toBe(100);
  });

  it('never double counts trades already covered by a historical snapshot', () => {
    const { store, processor, trade } = setup();
    const bar = { time: T0, open: 100, high: 104, low: 99, close: 103, volume: 10 };
    processor.process(barEvent(bar, 'X', 'historical', T0 + 30_000, T0 + 30_000));
    expect(trade(20_000, 150).outcome).toBe('superseded');
    expect(trade(40_000, 105, 2).outcome).toBe('updated');
    expect(store.toArray()).toHaveLength(1);
    expect(store.at(0)).toMatchObject({ high: 105, close: 105, volume: 12 });
  });

  it('reconciles a refreshed bar with newer live trades', () => {
    const { store, processor, trade } = setup();
    trade(1_000, 100, 1);
    trade(50_000, 101, 1);
    const refreshed = { time: T0, open: 99.5, high: 100.5, low: 99, close: 100.2, volume: 30 };
    const r = processor.process(barEvent(refreshed, 'X', 'historical', T0 + 40_000, T0 + 40_000), 'reconcile');
    expect(r.outcome).toBe('reconciled');
    expect(store.at(0)).toMatchObject({ open: 99.5, high: 101, low: 99, close: 101, volume: 30 });
  });

  it('flags gaps and distinguishes scheduled closures', () => {
    const a = setup();
    a.trade(1_000, 100);
    a.trade(4 * MIN + 1_000, 100);
    expect(a.quality.find((q) => q.kind === 'gap')?.detail).toContain('3 interval');
    expect(a.store.length).toBe(2);
    const b = setup({ isExpectedGap: () => true });
    b.trade(1_000, 100);
    b.trade(4 * MIN + 1_000, 100);
    expect(b.quality.some((q) => q.kind === 'closure')).toBe(true);
    const c = setup({ fillGaps: true });
    c.trade(1_000, 100);
    c.trade(4 * MIN + 1_000, 100);
    expect(c.store.length).toBe(5);
  });

  it('validates events', () => {
    const { processor, trade } = setup();
    expect(trade(1_000, -1).outcome).toBe('rejected');
    expect(trade(60 * MIN, 100).outcome).toBe('rejected');
    const misaligned = { time: T0 + 5, open: 1, high: 1, low: 1, close: 1, volume: 0 };
    expect(processor.process(barEvent(misaligned, 'X', 'historical', T0, T0)).outcome).toBe('rejected');
    const broken = { time: T0, open: 1, high: 0.5, low: 1, close: 1, volume: 0 };
    expect(processor.process(barEvent(broken, 'X', 'historical', T0, T0)).outcome).toBe('rejected');
  });

  it('is deterministic regardless of arrival order within a candle', () => {
    const events = [
      [1_000, 100],
      [15_000, 103],
      [30_000, 97],
      [45_000, 101],
    ] as const;
    const forward = setup();
    events.forEach(([t, p]) => forward.trade(t, p));
    const shuffled = setup();
    [2, 0, 3, 1].forEach((i) => shuffled.trade(events[i][0], events[i][1]));
    expect(shuffled.store.at(0)).toMatchObject({ high: 103, low: 97, close: 101, volume: 4 });
    expect(shuffled.store.at(0)?.close).toBe(forward.store.at(0)?.close);
  });
});
