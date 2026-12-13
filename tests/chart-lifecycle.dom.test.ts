import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChart } from '../src/adapters/canvas/index.ts';
import { intervalById } from '../src/core/index.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';

const interval = intervalById('1min');

function stubCanvas() {
  const ctx = new Proxy(
    {},
    {
      get: (_t, key) =>
        key === 'measureText'
          ? () => ({ width: 10 })
          : key === 'createLinearGradient'
            ? () => ({ addColorStop: () => undefined })
            : () => undefined,
      set: () => true,
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never);
}

function listenerOwner(target: object): EventTarget {
  let proto = Object.getPrototypeOf(target);
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'addEventListener')) proto = Object.getPrototypeOf(proto);
  return proto;
}

function trackListeners() {
  let active = 0;
  const owners = new Set([listenerOwner(document.createElement('div')), listenerOwner(window.matchMedia('(min-width: 1px)'))]);
  for (const owner of owners) {
    const add = owner.addEventListener;
    const remove = owner.removeEventListener;
    vi.spyOn(owner, 'addEventListener').mockImplementation(function (this: EventTarget, ...args: Parameters<EventTarget['addEventListener']>) {
      active++;
      return add.apply(this, args);
    });
    vi.spyOn(owner, 'removeEventListener').mockImplementation(function (this: EventTarget, ...args: Parameters<EventTarget['removeEventListener']>) {
      active--;
      return remove.apply(this, args);
    });
  }
  return () => active;
}

afterEach(() => vi.restoreAllMocks());

describe('createChart lifecycle', () => {
  it('cleans up listeners, observers, frames and subscriptions on destroy', () => {
    stubCanvas();
    const observers: { disconnected: boolean }[] = [];
    window.ResizeObserver = class {
      state = { disconnected: false };
      constructor() {
        observers.push(this.state);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        this.state.disconnected = true;
      }
    } as never;
    const raf = new Set<number>();
    let next = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
      raf.add(next);
      return next++;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => void raf.delete(id));
    const active = trackListeners();
    const container = document.createElement('div');
    document.body.appendChild(container);

    for (let round = 0; round < 25; round++) {
      const before = active();
      const chart = createChart(container);
      chart.setSeries(SYNTHETIC_META, interval, generateCandles({ interval, count: 500, endTime: Date.now() }));
      chart.subscribe('data', () => undefined);
      chart.subscribe('select', () => undefined);
      expect(chart.resources().subscriptions).toBe(2);
      expect(chart.resources().pendingFrame).toBe(true);
      expect(active()).toBeGreaterThan(before);
      chart.destroy();
      expect(active()).toBe(before);
      expect(chart.resources()).toMatchObject({ subscriptions: 0, pendingFrame: false, observing: false, attached: false });
      chart.pushEvents([]);
      chart.destroy();
    }
    expect(observers.every((o) => o.disconnected)).toBe(true);
    expect(raf.size).toBe(0);
    expect(container.children.length).toBe(0);
  });
});
