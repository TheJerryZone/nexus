import { describe, expect, it } from 'vitest';
import { ChartEngine, PriceScale, intervalById, tradeEvent, type LineSeries } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');
const END = Date.UTC(2026, 0, 5, 12);

function engineWith(count: number, width = 1000) {
  const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => END + 30_000 }, interval);
  engine.resize(width, 600);
  const candles = generateCandles({ interval, count, endTime: END });
  engine.setSeries(SYNTHETIC_META, interval, candles);
  return { engine, candles };
}

describe('viewport preservation', () => {
  it('keeps the inspected range fixed when older history is prepended while panned', () => {
    const all = generateCandles({ interval, count: 2500, endTime: END });
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => END + 30_000 }, interval);
    engine.resize(1000, 600);
    engine.setSeries(SYNTHETIC_META, interval, all.slice(500));
    engine.panBy(4000);
    const before = engine.visibleRange();
    engine.loadHistory(all.slice(0, 500));
    expect(engine.store.length).toBe(2500);
    expect(engine.visibleRange()).toEqual(before);
  });

  it('keeps the inspected range fixed when live candles append while panned', () => {
    const { engine } = engineWith(2000);
    engine.panBy(3000);
    const before = engine.visibleRange();
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 60_000, END + 60_100, 100, 1));
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 120_000, END + 120_100, 100, 1));
    expect(engine.store.length).toBe(2002);
    expect(engine.visibleRange()).toEqual(before);
  });

  it('keeps following the latest candle when not panned', () => {
    const { engine } = engineWith(500);
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 60_000, END + 60_100, 100, 1));
    expect(engine.visibleRange()?.to).toBe(END + 60_000);
  });

  it('preserves the right-edge candle across resizes', () => {
    const { engine } = engineWith(3000);
    engine.panBy(2500);
    const right = engine.visibleRange()!.to;
    for (const w of [700, 1400, 390, 1000]) {
      engine.resize(w, 500);
      expect(engine.visibleRange()!.to).toBe(right);
    }
  });

  it('scrolls back to realtime without changing zoom', () => {
    const { engine } = engineWith(3000);
    engine.zoomAt(500, 2);
    const spacing = engine.viewport.time.barSpacing;
    engine.panBy(5000);
    engine.scrollToRealtime();
    expect(engine.viewport.time.barSpacing).toBe(spacing);
    expect(engine.viewport.time.isFollowing()).toBe(true);
    expect(engine.visibleRange()?.to).toBe(END);
  });
});

describe('multiple line series overlays', () => {
  function sma(candles: readonly { time: number; close: number }[], n: number, id: string, color: string): LineSeries {
    const points = [];
    let sum = 0;
    for (let i = 0; i < candles.length; i++) {
      sum += candles[i].close;
      if (i >= n) sum -= candles[i - n].close;
      if (i >= n - 1) points.push({ time: candles[i].time, value: sum / n });
    }
    return { id, label: `SMA${n}`, color, points };
  }

  it('renders only visible points for each line and fits them into the price scale', () => {
    const { engine, candles } = engineWith(100_000);
    const fast = sma(candles, 20, 'fast', '#f59e0b');
    const slow = { ...sma(candles, 50, 'slow', '#a78bfa'), dash: [4, 3], width: 2 };
    engine.setOverlays({ lines: [fast, slow] });
    const scene = engine.buildScene();
    expect(scene.lines).toHaveLength(2);
    for (const line of scene.lines) {
      expect(line.points.length).toBeGreaterThanOrEqual(scene.candles.length);
      expect(line.points.length).toBeLessThanOrEqual(scene.candles.length + 2);
    }
    expect(scene.lines[1].dash).toEqual([4, 3]);
    expect(scene.lines[1].width).toBe(2);
    const xs = scene.candles.map((c) => c.x);
    expect(scene.lines[0].points.at(-1)![0]).toBeCloseTo(xs.at(-1)!, 6);
    for (const [, y] of scene.lines[0].points.slice(1, -1)) {
      expect(y).toBeGreaterThanOrEqual(scene.main.top);
      expect(y).toBeLessThanOrEqual(scene.main.top + scene.main.height);
    }
  });

  it('sorts unordered points, interpolates between candles and reports crosshair values', () => {
    const { engine, candles } = engineWith(300);
    const last = candles.at(-1)!;
    const prev = candles.at(-2)!;
    engine.setOverlays({
      lines: [{ id: 'x', label: 'MID', color: '#fff', points: [{ time: last.time, value: last.close }, { time: prev.time + 30_000, value: prev.close }, { time: prev.time - 60_000, value: prev.close }] }],
    });
    const scene = engine.buildScene();
    const pts = scene.lines[0].points;
    expect(pts).toHaveLength(3);
    expect(pts[0][0]).toBeLessThan(pts[1][0]);
    const xPrev = scene.candles.at(-2)!.x;
    const xLast = scene.candles.at(-1)!.x;
    expect(pts[1][0]).toBeCloseTo((xPrev + xLast) / 2, 6);
    const legend = engine.buildOverlay().legend!;
    expect(legend.items.find((i) => i.label === 'MID')).toBeTruthy();
  });

  it('hides line points beyond the replay cursor and clears with the series', () => {
    const { engine, candles } = engineWith(400);
    engine.setOverlays({ lines: [{ id: 'c', label: 'C', color: '#fff', points: candles.map((c) => ({ time: c.time, value: c.close })) }] });
    engine.setReplayCursor(candles[200].time);
    const scene = engine.buildScene();
    expect(Math.max(...scene.lines[0].points.map((p) => p[0]))).toBeLessThanOrEqual(scene.candles.at(-1)!.x + 1e-6);
    engine.setSeries(SYNTHETIC_META, interval, candles);
    expect(engine.buildScene().lines).toHaveLength(0);
  });
});

describe('scale numeric guards', () => {
  it('never produces NaN coordinates for degenerate panes or flat ranges', () => {
    const scale = new PriceScale();
    scale.setArea(0, 0);
    expect(Number.isFinite(scale.yToPrice(10))).toBe(true);
    scale.setArea(0, 200);
    scale.fit(5, 5);
    expect(Number.isFinite(scale.priceToY(5))).toBe(true);
    const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => END }, interval);
    engine.resize(0, 0);
    engine.setSeries(SYNTHETIC_META, interval, generateCandles({ interval, count: 50, endTime: END }));
    const scene = engine.buildScene();
    expect(scene.candles).toHaveLength(0);
    engine.pointerMove(10, 10);
    expect(engine.buildOverlay().crosshair).toBeNull();
  });

  it('keeps sub-cent and large prices distinct through the coordinate round trip', () => {
    for (const [lo, hi] of [[0.000012, 0.000019], [62_000.12, 62_000.98], [1.08412, 1.08431]]) {
      const scale = new PriceScale();
      scale.setArea(0, 500);
      scale.fit(lo, hi);
      const mid = (lo + hi) / 2;
      expect(scale.yToPrice(scale.priceToY(mid))).toBeCloseTo(mid, 10);
      expect(scale.priceToY(lo)).toBeGreaterThan(scale.priceToY(hi));
    }
  });
});
