import { describe, expect, it } from 'vitest';
import { bucketStart, intervalById, niceStep, normalizeBars, parseTimestamp, PriceScale, SeriesStore, TimeScale } from '../src/core/index.ts';

describe('TimeScale', () => {
  const make = () => {
    const s = new TimeScale({ minBarSpacing: 1, maxBarSpacing: 50 }, 10, 0);
    s.setWidth(500);
    s.setCount(1000, true);
    return s;
  };

  it('maps indices and coordinates symmetrically', () => {
    const s = make();
    for (const i of [999, 990, 975.5]) expect(s.xToIndex(s.indexToX(i))).toBeCloseTo(i, 9);
    expect(s.indexToX(999)).toBe(495);
    expect(s.visibleRange()).toEqual({ from: 949, to: 999 });
  });

  it('keeps the anchor fixed while zooming', () => {
    const s = make();
    const before = s.xToIndex(250);
    s.zoom(1.7, 250);
    expect(s.xToIndex(250)).toBeCloseTo(before, 9);
    expect(s.barSpacing).toBeCloseTo(17);
  });

  it('follows new bars only when the latest bar is in view', () => {
    const s = make();
    s.setCount(1001, true);
    expect(s.visibleRange()?.to).toBe(1000);
    s.pan(200);
    const range = s.visibleRange();
    s.setCount(1002, s.isFollowing());
    expect(s.visibleRange()).toEqual(range);
  });

  it('clamps panning so data never leaves the viewport entirely', () => {
    const s = make();
    s.pan(1e9);
    expect(s.visibleRange()?.from).toBe(0);
    s.pan(-1e9);
    expect(s.visibleRange()?.to).toBe(999);
  });
});

describe('PriceScale', () => {
  it('produces nice ticks and invertible mapping', () => {
    expect(niceStep(97, 5)).toBe(20);
    const p = new PriceScale(0, 0);
    p.setArea(0, 400);
    p.fit(100, 200);
    expect(p.priceToY(200)).toBe(0);
    expect(p.priceToY(100)).toBe(400);
    expect(p.yToPrice(p.priceToY(137.25))).toBeCloseTo(137.25);
    expect(p.ticks(50)).toEqual([100, 120, 140, 160, 180, 200]);
  });

  it('supports manual scaling and returns to auto', () => {
    const p = new PriceScale(0, 0);
    p.setArea(0, 100);
    p.fit(0, 10);
    p.scaleBy(2);
    p.fit(0, 10);
    expect(p.range).toEqual({ min: -5, max: 15 });
    p.resetAuto();
    p.fit(0, 10);
    expect(p.range).toEqual({ min: 0, max: 10 });
  });
});

describe('data structures', () => {
  it('keeps the store sorted and unique', () => {
    const s = new SeriesStore();
    for (const t of [5, 1, 3, 3, 9]) s.upsert({ time: t, open: t, high: t, low: t, close: t, volume: 0 });
    expect(s.toArray().map((c) => c.time)).toEqual([1, 3, 5, 9]);
    expect(s.lowerBound(4)).toBe(2);
    expect(s.indexOf(4)).toBe(-1);
    expect(Object.isFrozen(s.at(0))).toBe(true);
  });

  it('normalizes provider timestamps to UTC milliseconds', () => {
    expect(parseTimestamp('2026-01-05 10:00:00')).toBe(Date.UTC(2026, 0, 5, 10));
    expect(parseTimestamp('2026-01-05')).toBe(Date.UTC(2026, 0, 5));
    expect(parseTimestamp(1767607200)).toBe(1767607200000);
    const bars = normalizeBars([
      { time: '2026-01-05 10:01:00', open: '2', high: '3', low: '1', close: '2.5', volume: '7' },
      { time: '2026-01-05 10:00:00', open: '2', high: '3', low: '1', close: '2.5' },
      { time: '2026-01-05 10:02:00', open: 'x', high: '3', low: '1', close: '2.5' },
    ]);
    expect(bars.map((b) => b.volume)).toEqual([0, 7]);
  });

  it('aligns buckets including weeks to Monday', () => {
    const wed = Date.UTC(2026, 0, 7, 15, 30);
    expect(new Date(bucketStart(wed, intervalById('1week'))).getUTCDay()).toBe(1);
    expect(bucketStart(wed, intervalById('4h'))).toBe(Date.UTC(2026, 0, 7, 12));
  });
});
