import { describe, expect, it } from 'vitest';
import { alignCandles, bucketStart, intervalById, isScheduledClosure, niceStep, normalizeBars, parseTimestamp, PriceScale, SeriesStore, TimeScale } from '../src/core/index.ts';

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
    expect(bars.map((b) => b.volume)).toEqual([null, 7]);
    expect(normalizeBars([{ time: '2026-01-05 10:00:00', open: '2', high: '3', low: '1', close: '2.5', volume: '0' }])[0].volume).toBe(0);
  });

  it('anchors US equity intraday buckets to the 09:30 New York open across daylight saving', () => {
    const h1 = intervalById('1h');
    const h4 = intervalById('4h');
    const winter = ['2026-12-10 14:30:00', '2026-12-10 15:30:00', '2026-12-10 20:30:00'].map(parseTimestamp);
    const summer = ['2026-07-07 13:30:00', '2026-07-07 19:30:00'].map(parseTimestamp);
    for (const t of [...winter, ...summer]) expect(bucketStart(t, h1, 'us-equity')).toBe(t);
    for (const t of ['2026-12-10 14:30:00', '2026-12-10 18:30:00', '2026-07-06 13:30:00', '2026-07-06 17:30:00'].map(parseTimestamp)) expect(bucketStart(t, h4, 'us-equity')).toBe(t);
    expect(bucketStart(Date.UTC(2026, 11, 10, 15, 10), h1, 'us-equity')).toBe(Date.UTC(2026, 11, 10, 14, 30));
    expect(bucketStart(Date.UTC(2026, 11, 10, 20, 59), h4, 'us-equity')).toBe(Date.UTC(2026, 11, 10, 18, 30));
    expect(bucketStart(Date.UTC(2026, 6, 7, 13, 45), h4, 'us-equity')).toBe(Date.UTC(2026, 6, 7, 13, 30));
    expect(bucketStart(Date.UTC(2026, 11, 10, 15, 10), h1)).toBe(Date.UTC(2026, 11, 10, 15));
    expect(bucketStart(Date.UTC(2026, 11, 10, 15, 10), intervalById('30min'), 'us-equity')).toBe(Date.UTC(2026, 11, 10, 15));
    expect(bucketStart(Date.UTC(2026, 11, 10, 15, 10), intervalById('1day'), 'us-equity')).toBe(Date.UTC(2026, 11, 10));
    expect(alignCandles(winter.map((time) => ({ time, open: 1, high: 2, low: 1, close: 2, volume: 5 })), h1, 'us-equity').map((b) => b.time)).toEqual(winter);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 11, 10, 21, 30), Date.UTC(2026, 11, 11, 14, 30), h1.ms)).toBe(true);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 6, 7, 20, 30), Date.UTC(2026, 6, 8, 13, 30), h1.ms)).toBe(true);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 11, 10, 15, 30), Date.UTC(2026, 11, 10, 17, 30), h1.ms)).toBe(false);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 9, 30, 21, 30), Date.UTC(2026, 10, 2, 14, 30), h4.ms)).toBe(true);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 2, 6, 22, 30), Date.UTC(2026, 2, 9, 13, 30), h4.ms)).toBe(true);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 2, 6, 22, 30), Date.UTC(2026, 2, 9, 17, 30), h4.ms)).toBe(false);
    expect(isScheduledClosure('us-equity', Date.UTC(2026, 11, 12), Date.UTC(2026, 11, 14), intervalById('1day').ms)).toBe(true);
  });

  it('aligns buckets including weeks to Monday', () => {
    const wed = Date.UTC(2026, 0, 7, 15, 30);
    expect(new Date(bucketStart(wed, intervalById('1week'))).getUTCDay()).toBe(1);
    expect(bucketStart(wed, intervalById('4h'))).toBe(Date.UTC(2026, 0, 7, 12));
  });
});
