import { describe, expect, it } from 'vitest';
import { ChartEngine, intervalById, tradeEvent } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');
const END = Date.UTC(2026, 0, 5, 12);

function engineWith(count: number) {
  let frames = 0;
  const engine = new ChartEngine({}, { requestFrame: () => frames++, now: () => END + 30_000 }, interval);
  engine.resize(1000, 600);
  const candles = generateCandles({ interval, count, endTime: END });
  engine.setSeries(SYNTHETIC_META, interval, candles);
  return { engine, candles, frames: () => frames };
}

describe('ChartEngine (headless)', () => {
  it('builds a render model of only the visible candles', () => {
    const { engine } = engineWith(100_000);
    const scene = engine.buildScene();
    expect(engine.store.length).toBe(100_000);
    expect(scene.candles.length).toBeGreaterThan(50);
    expect(scene.candles.length).toBeLessThan(200);
    expect(scene.candles.at(-1)?.index).toBe(99_999);
    expect(scene.priceLabels.length).toBeGreaterThan(2);
    expect(scene.timeLabels.length).toBeGreaterThan(2);
    expect(scene.badge?.label).toBe('SYNTHETIC DATA');
  });

  it('requests frames when invalidated and separates overlay-only updates', () => {
    const { engine, frames } = engineWith(500);
    engine.buildScene();
    engine.buildOverlay();
    const before = frames();
    engine.pointerMove(400, 200);
    expect(frames()).toBe(before + 1);
    expect(engine.needsRender()).toEqual({ scene: false, overlay: true });
    expect(engine.buildOverlay().crosshair).not.toBeNull();
  });

  it('streams live trades into the current candle and appends new ones', () => {
    const { engine, candles } = engineWith(500);
    const last = candles.at(-1)!;
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', last.time + 59_000, END + 59_000, last.close + 5, 1));
    expect(engine.store.length).toBe(500);
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', last.time + 61_000, END + 61_000, last.close + 6, 1));
    expect(engine.store.length).toBe(501);
    expect(engine.buildScene().candles.at(-1)?.index).toBe(500);
  });

  it('ignores events for a different symbol', () => {
    const { engine } = engineWith(10);
    expect(engine.pushEvent(tradeEvent('OTHER', 'live', END, END, 1, 1))).toBeNull();
    expect(engine.stats.foreignEvents).toBe(1);
  });

  it('hides future candles during replay without losing live updates', () => {
    const { engine, candles } = engineWith(300);
    engine.setReplayCursor(candles[149].time);
    expect(engine.displayCount()).toBe(150);
    expect(engine.buildScene().candles.at(-1)?.index).toBe(149);
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 61_000, END + 61_000, 100, 1));
    expect(engine.store.length).toBe(301);
    engine.setReplayCursor(null);
    expect(engine.displayCount()).toBe(301);
  });

  it('navigates and selects candles', () => {
    const { engine, candles } = engineWith(300);
    const seen: (number | null)[] = [];
    engine.on('select', (info) => seen.push(info?.index ?? null));
    engine.select(candles[10].time);
    engine.selectRelative(-1);
    engine.selectRelative(-50);
    expect(seen).toEqual([10, 9, 0]);
    engine.setVisibleRange(candles[100].time, candles[200].time);
    expect(engine.visibleRange()?.from).toBeLessThanOrEqual(candles[100].time);
  });

  it('switches timeframes and chart types', () => {
    const { engine } = engineWith(300);
    engine.setTimeframe(intervalById('5min'));
    expect(engine.store.length).toBe(0);
    expect(engine.state.interval.id).toBe('5min');
    engine.setChartType('line');
    expect(engine.buildScene().chartType).toBe('line');
  });

  it('releases subscriptions on destroy', () => {
    const { engine } = engineWith(10);
    engine.on('data', () => undefined);
    engine.on('record', () => undefined);
    expect(engine.subscriptionCount).toBe(2);
    engine.destroy();
    expect(engine.subscriptionCount).toBe(0);
    expect(engine.store.length).toBe(0);
  });
});
