import { afterEach, describe, expect, it, vi } from 'vitest';
import { intervalById, type Candle } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { generateCandles } from '../src/data/synthetic.ts';
import { volatilityDestination } from '../src/app/destinations/volatility.ts';
import { takeHandoff } from '../src/app/handoff.ts';
import { VolatilityAlerts, VolatilityMemory } from '../src/intelligence/vol-memory.ts';
import type { Workspace } from '../src/app/workspace.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 0);

function fakeWorkspace() {
  let meta = findSymbol('BTC/USD')!;
  let interval = intervalById('1min');
  let candles: Candle[] = generateCandles({ interval, count: 600, endTime: T0, seed: 3, startPrice: 90_000 });
  const listeners = new Set<() => void>();
  const selectSubs = new Set<(info: unknown) => void>();
  const memory = new VolatilityMemory();
  const alerts = new VolatilityAlerts();
  const chart = {
    getAllCandles: () => candles,
    setStudy: vi.fn(),
    setOverlays: vi.fn(),
    setVisibleRange: vi.fn(),
    select: vi.fn(),
    subscribe: vi.fn((_type: string, handler: (info: unknown) => void) => {
      selectSubs.add(handler);
      return () => selectSubs.delete(handler);
    }),
  };
  let key = '';
  const ws = {
    root: document.createElement('div'),
    chart,
    slots: { panel: document.createElement('div'), timeline: document.createElement('div') },
    meta: () => meta,
    interval: () => interval,
    memory,
    alerts,
    asOf: () => null,
    setAsOf: () => undefined,
    setQuoteHidden: () => undefined,
    syncMemory: () => {
      const k = `${meta.symbol}|${interval.id}`;
      if (k !== key) {
        key = k;
        memory.configure({ intervalMs: interval.ms, session: meta.session ?? 'continuous' });
        memory.clear();
        alerts.reset();
      }
      memory.update(candles, T0 + 365 * 86_400_000);
      return alerts.evaluate(memory);
    },
    onChange: (handler: () => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  document.body.append(ws.slots.panel, ws.slots.timeline);
  return {
    ws: ws as unknown as Workspace,
    chart,
    listeners,
    selectSubs,
    memory,
    emit: () => [...listeners].forEach((l) => l()),
    switchTo: (symbol: string, id: string, next: Candle[]) => {
      meta = findSymbol(symbol)!;
      interval = intervalById(id);
      candles = next;
    },
    push: (c: Candle) => {
      candles = [...candles, c];
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('Volatility Memory view', () => {
  it('renders the regime, synchronises a selected regime with the chart and opens the Flight Recorder', () => {
    const f = fakeWorkspace();
    const mounted = volatilityDestination.mount(f.ws);
    const panel = f.ws.slots.panel;
    expect(panel.querySelector('.vol-big')!.textContent).toMatch(/%$/);
    expect(panel.querySelector('.vol-regime')!.textContent).toMatch(/volatility/);
    expect([...panel.querySelectorAll('[role=tab]')].map((b) => b.textContent)).toEqual(['Regime', 'Matches', 'Outcomes', 'Markets', 'Alerts']);
    const segs = f.ws.slots.timeline.querySelectorAll<HTMLButtonElement>('.vm-seg');
    expect(segs.length).toBe(f.memory.regimes().length);
    expect(segs.length).toBeGreaterThan(2);
    const study = f.chart.setStudy.mock.calls.at(-1)![0];
    expect(study.bands.map((b: { label: string }) => b.label)).toEqual(['extreme', 'high', 'low']);
    segs[1].click();
    const r = f.memory.regimes()[1];
    expect(f.chart.select).toHaveBeenLastCalledWith(r.to);
    expect(f.chart.setVisibleRange).toHaveBeenCalled();
    expect(panel.textContent).toContain('Selected regime');
    expect(panel.textContent).toContain('Maximum volatility');
    expect(f.ws.slots.timeline.querySelector('.vm-seg[aria-selected=true]')!.getAttribute('data-id')).toBe(r.id);
    const regions = f.chart.setOverlays.mock.calls.at(-1)![0].regions;
    expect(regions.some((x: { from: number; to: number }) => x.from === r.from && x.to === r.to)).toBe(true);
    [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Investigate this regime in Flight Recorder')!.click();
    expect(takeHandoff('flight-recorder')).toMatchObject({ stream: 'market', from: r.from, to: r.to + 60_000 - 1 });
    [...f.selectSubs][0]({ candle: { time: f.memory.regimes()[2].from } });
    expect(f.ws.slots.timeline.querySelector('.vm-seg[aria-selected=true]')!.getAttribute('data-id')).toBe(f.memory.regimes()[2].id);
    mounted.destroy();
  });

  it('shows matches with score breakdowns and outcomes with sample-size wording', () => {
    const f = fakeWorkspace();
    const mounted = volatilityDestination.mount(f.ws);
    const panel = f.ws.slots.panel;
    const tab = (name: string) => [...panel.querySelectorAll<HTMLButtonElement>('[role=tab]')].find((b) => b.textContent!.startsWith(name))!.click();
    tab('Matches');
    const slider = panel.querySelector<HTMLInputElement>('.vm-slider input')!;
    slider.value = '40';
    slider.dispatchEvent(new Event('change'));
    const items = panel.querySelectorAll<HTMLButtonElement>('.vm-body .item');
    expect(items.length).toBeGreaterThan(0);
    items[0].click();
    expect(panel.textContent).toContain('How the score is built');
    expect(panel.textContent).toContain('What followed (not used in the score)');
    expect(panel.textContent).toContain('Volume is included');
    tab('Outcomes');
    expect(panel.textContent).toContain('What followed similar conditions');
    expect(panel.textContent).toMatch(/too few|nothing certain|no historical matches|None of the/i);
    expect(panel.textContent).toContain('not predictions or recommendations');
    tab('Alerts');
    expect(panel.querySelectorAll('.vm-toggle input').length).toBe(5);
    mounted.destroy();
  });

  it('follows live candles and a market switch, then cleans up every subscription', () => {
    vi.useFakeTimers();
    const f = fakeWorkspace();
    const mounted = volatilityDestination.mount(f.ws);
    expect(f.listeners.size).toBe(1);
    expect(f.selectSubs.size).toBe(1);
    const before = f.ws.slots.panel.querySelector('.vm-now-note')!.textContent;
    const lastTime = f.ws.chart.getAllCandles().at(-1)!.time;
    const lastClose = f.ws.chart.getAllCandles().at(-1)!.close;
    for (let k = 1; k <= 30; k++) f.push({ time: lastTime + k * 60_000, open: lastClose, high: lastClose * 1.03, low: lastClose * 0.97, close: lastClose * (k % 2 ? 1.025 : 0.975), volume: null });
    vi.advanceTimersByTime(500);
    f.emit();
    vi.advanceTimersByTime(500);
    expect(f.ws.slots.panel.querySelector('.vm-now-note')!.textContent).not.toBe(before);
    expect(f.memory.size).toBe(630);
    expect(f.ws.alerts.alerts.length).toBeGreaterThan(0);
    expect(f.ws.slots.panel.querySelector('[data-tab=alerts]')!.textContent).toMatch(/Alerts \(\d+\)/);
    f.switchTo('AAPL', '1day', generateCandles({ interval: intervalById('1day'), count: 30, endTime: T0, seed: 4 }));
    vi.advanceTimersByTime(500);
    f.emit();
    vi.advanceTimersByTime(500);
    expect(f.memory.size).toBe(30);
    expect(f.memory.config.session).toBe('us-equity');
    expect(f.ws.alerts.alerts.length).toBe(0);
    expect(f.ws.slots.panel.querySelector('.vol-regime')!.textContent).toBe('insufficient history');
    expect(f.ws.slots.timeline.querySelectorAll('.vm-seg').length).toBe(0);
    f.emit();
    mounted.destroy();
    expect(f.listeners.size).toBe(0);
    expect(f.selectSubs.size).toBe(0);
    expect(f.chart.setStudy).toHaveBeenLastCalledWith(null);
    expect(f.chart.setOverlays).toHaveBeenLastCalledWith({ regions: [] });
    const calls = f.chart.setStudy.mock.calls.length;
    vi.advanceTimersByTime(2000);
    expect(f.chart.setStudy.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });
});
