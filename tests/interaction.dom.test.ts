import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChart } from '../src/adapters/canvas/index.ts';
import { intervalById } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');

function setup(dpr = 1) {
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : k === 'createLinearGradient' ? () => ({ addColorStop: () => undefined }) : () => undefined), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const chart = createChart(container);
  chart.resize(800, 400);
  chart.setSeries(SYNTHETIC_META, interval, generateCandles({ interval, count: 2000, endTime: Date.now() }));
  const target = [...container.querySelectorAll<HTMLElement>('*')].find((el) => el.style.touchAction === 'none')!;
  return { chart, container, target };
}

function pointer(target: HTMLElement, type: string, id: number, x: number, y = 200) {
  target.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, button: 0 }));
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('canvas adapter input and sizing', () => {
  it('scales the backing store by device pixel ratio on resize', () => {
    const { chart, container } = setup(2);
    const canvases = [...container.querySelectorAll('canvas')];
    expect(canvases.length).toBeGreaterThan(0);
    for (const c of canvases) {
      expect(c.width).toBe(1600);
      expect(c.height).toBe(800);
    }
    chart.resize(375, 300);
    for (const c of canvases) expect(c.width).toBe(750);
    chart.destroy();
  });

  it('pans with a one-finger drag and zooms with a two-finger pinch', () => {
    const { chart, target } = setup();
    const range = () => chart.getState().visibleRange!;
    const span = () => range().to - range().from;
    const lastTime = () => range().to;
    const startLast = lastTime();
    pointer(target, 'pointerdown', 1, 300);
    for (let x = 300; x <= 600; x += 30) pointer(target, 'pointermove', 1, x);
    pointer(target, 'pointerup', 1, 600);
    expect(lastTime()).toBeLessThan(startLast);

    const before = span();
    pointer(target, 'pointerdown', 1, 350);
    pointer(target, 'pointerdown', 2, 450);
    for (let d = 0; d <= 150; d += 15) {
      pointer(target, 'pointermove', 1, 350 - d);
      pointer(target, 'pointermove', 2, 450 + d);
    }
    pointer(target, 'pointerup', 1, 200);
    pointer(target, 'pointerup', 2, 600);
    expect(span()).toBeLessThan(before);
    chart.destroy();
  });

  it('supports keyboard navigation and selection', () => {
    const { chart, target } = setup();
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    const info = chart.selectRelative(-1);
    expect(info).not.toBeNull();
    chart.destroy();
  });
});
