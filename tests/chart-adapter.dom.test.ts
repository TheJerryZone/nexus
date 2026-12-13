import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChart, type NexusChart } from '../src/adapters/canvas/index.ts';
import { intervalById, tradeEvent } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');
const END = Date.UTC(2026, 0, 5, 12);

function stub(dpr = 1) {
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : k === 'createLinearGradient' ? () => ({ addColorStop: () => undefined }) : () => undefined), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never);
  let next = 1;
  const frames = new Set<number>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
    frames.add(next);
    return next++;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => void frames.delete(id));
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
  return frames;
}

function mount(options: Parameters<typeof createChart>[1] = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const chart = createChart(container, { clock: () => END + 30_000, ...options });
  chart.resize(800, 400);
  chart.setSeries(SYNTHETIC_META, interval, generateCandles({ interval, count: 3000, endTime: END }));
  const root = container.firstElementChild as HTMLElement;
  return { chart, container, root };
}

function key(target: HTMLElement, k: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e.defaultPrevented;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('canvas adapter enhancements', () => {
  it('leaves browser zoom and other modified shortcuts to the browser', () => {
    stub();
    const { chart, root } = mount();
    const spacing = () => chart.getState().viewport.barSpacing;
    const before = spacing();
    for (const k of ['+', '=', '-', '0', 'Home', 'ArrowLeft']) {
      expect(key(root, k, { ctrlKey: true })).toBe(false);
      expect(key(root, k, { metaKey: true })).toBe(false);
    }
    expect(spacing()).toBe(before);
    expect(chart.getState().selectedTime).toBeNull();
    expect(key(root, '+')).toBe(true);
    expect(spacing()).toBeGreaterThan(before);
    expect(key(root, 'ArrowUp')).toBe(false);
    expect(key(root, 'Tab')).toBe(false);
    chart.destroy();
  });

  it('pages through history and returns to realtime with End', () => {
    stub();
    const { chart, root } = mount();
    const latest = chart.getState().visibleRange!.to;
    expect(key(root, 'PageUp')).toBe(true);
    expect(chart.getState().visibleRange!.to).toBeLessThan(latest);
    const spacing = chart.getState().viewport.barSpacing;
    expect(key(root, 'End')).toBe(true);
    expect(chart.getState().visibleRange!.to).toBe(latest);
    expect(chart.getState().viewport.barSpacing).toBe(spacing);
    chart.destroy();
  });

  it('can let vertical page scrolling pass through embedded charts', () => {
    stub();
    const { chart, root, container } = mount({ touchAction: 'pan-y' });
    expect(root.style.touchAction).toBe('pan-y');
    for (const c of container.querySelectorAll('canvas')) expect(c.style.touchAction).toBe('');
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 300, clientY: 200, bubbles: true }));
    root.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, pointerType: 'touch', bubbles: true }));
    const before = chart.getState().visibleRange;
    root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 500, clientY: 200, bubbles: true }));
    expect(chart.getState().visibleRange).toEqual(before);
    chart.destroy();
    const { root: defaultRoot } = mount();
    expect(defaultRoot.style.touchAction).toBe('none');
  });

  it('redraws synchronously on a real resize and skips no-op resizes', () => {
    stub(2);
    const { chart, container } = mount();
    const renders = () => chart.getStats().sceneRenders;
    const canvas = container.querySelector('canvas')!;
    const a = renders();
    chart.resize(640, 360);
    expect(renders()).toBe(a + 1);
    expect(canvas.width).toBe(1280);
    expect(chart.resources().pendingFrame).toBe(false);
    chart.resize(640, 360);
    chart.resize(640, 360);
    expect(renders()).toBe(a + 1);
    chart.destroy();
  });

  it('runs several independent instances at high DPI and tears each down safely', () => {
    const frames = stub(3);
    const charts: { chart: NexusChart; container: HTMLElement }[] = [];
    const sizes = [[800, 400], [390, 240], [1200, 600], [320, 180]];
    for (const [w, h] of sizes) {
      const m = mount();
      m.chart.resize(w, h);
      charts.push(m);
    }
    charts.forEach(({ container }, i) => {
      for (const c of container.querySelectorAll('canvas')) {
        expect(c.width).toBe(sizes[i][0] * 3);
        expect(c.height).toBe(sizes[i][1] * 3);
      }
    });
    const before = charts.map(({ chart }) => chart.getState().candleCount);
    charts[1].chart.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 60_000, END + 60_500, 100, 1));
    charts[2].chart.select(charts[2].chart.getCandles()[100].time);
    expect(charts.map(({ chart }) => chart.getState().candleCount)).toEqual([before[0], before[1] + 1, before[2], before[3]]);
    expect(charts.map(({ chart }) => chart.getState().selectedTime !== null)).toEqual([false, false, true, false]);

    const canvases = charts.map(({ container }) => [...container.querySelectorAll('canvas')]);
    for (const i of [2, 0]) {
      charts[i].chart.destroy();
      charts[i].chart.destroy();
      expect(charts[i].container.children.length).toBe(0);
      for (const c of canvases[i]) expect([c.width, c.height]).toEqual([0, 0]);
    }
    charts[3].chart.resetView();
    expect(charts[3].chart.getState().visibleRange).not.toBeNull();
    expect(charts[1].chart.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END + 61_000, END + 61_500, 101, 1))).not.toBeNull();
    for (const i of [3, 1]) charts[i].chart.destroy();
    for (const { chart } of charts) {
      expect(chart.resources()).toMatchObject({ listeners: 0, subscriptions: 0, pendingFrame: false, observing: false, attached: false });
      expect(chart.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', END, END, 1, 1))).toBeNull();
      expect(() => {
        chart.resize(100, 100);
        chart.focus();
        chart.scrollToRealtime();
        chart.setOverlays({ lines: [] });
      }).not.toThrow();
    }
    expect(frames.size).toBe(0);
  });
});
