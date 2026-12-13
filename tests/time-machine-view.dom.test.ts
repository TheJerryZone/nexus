import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { intervalById, type Candle } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { generateCandles } from '../src/data/synthetic.ts';
import { setTimeMachineStorage, timeMachineDestination } from '../src/app/destinations/time-machine.ts';
import { takeHandoff } from '../src/app/handoff.ts';
import { VolatilityMemory } from '../src/intelligence/vol-memory.ts';
import type { Workspace } from '../src/app/workspace.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 0);
const M = 60_000;

function memoryStorage() {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
}

function fakeWorkspace(count = 600) {
  let meta = findSymbol('BTC/USD')!;
  let interval = intervalById('1min');
  let candles: Candle[] = generateCandles({ interval, count, endTime: T0, seed: 3, startPrice: 90_000 });
  const listeners = new Set<() => void>();
  const subs = new Map<string, Set<(payload: unknown) => void>>();
  let cursor: number | null = null;
  let hold = false;
  const chart = {
    getAllCandles: () => candles,
    setReplayCursor: vi.fn((t: number | null) => (cursor = t)),
    setReplayHold: vi.fn((on: boolean) => (hold = on)),
    getReplayHold: () => ({ active: hold, held: hold ? 3 : 0, dropped: 0 }),
    setOverlays: vi.fn(),
    setVisibleRange: vi.fn(),
    select: vi.fn(),
    resetView: vi.fn(),
    subscribe: vi.fn((type: string, handler: (payload: unknown) => void) => {
      if (!subs.has(type)) subs.set(type, new Set());
      subs.get(type)!.add(handler);
      return () => subs.get(type)!.delete(handler);
    }),
  };
  const records = [
    { seq: 1, outcome: 'created', reason: 'first trade', before: null, after: null },
    { seq: 2, outcome: 'revised', reason: 'history refresh changed the close', before: candles[300] ?? null, after: candles[300] ? { ...candles[300], close: candles[300].close + 1 } : null },
  ];
  const recorder = { complete: true, forCandle: vi.fn((time: number) => (time === candles[300]?.time ? records : [])) };
  const opened: [string, string][] = [];
  const emit = (type: string, payload: unknown) => [...(subs.get(type) ?? [])].forEach((f) => f(payload));
  const ws = {
    root: document.createElement('div'),
    chart,
    recorder,
    feed: { status: { phase: 'live' } },
    memory: new VolatilityMemory(),
    slots: { panel: document.createElement('div'), timeline: document.createElement('div') },
    meta: () => meta,
    interval: () => interval,
    dataVersion: () => 1,
    asOf: () => null,
    setAsOf: () => undefined,
    setQuoteHidden: (on: boolean) => void ws.root.classList.toggle('replay-blind', on),
    open: (symbol: string, id: string) => {
      if (!findSymbol(symbol)) return false;
      opened.push([symbol, id]);
      return true;
    },
    onChange: (handler: () => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  document.body.append(ws.root, ws.slots.panel, ws.slots.timeline);
  return {
    ws: ws as unknown as Workspace,
    chart,
    recorder,
    opened,
    listeners,
    subs,
    candles: () => candles,
    cursor: () => cursor,
    held: () => hold,
    change: () => [...listeners].forEach((l) => l()),
    select: (time: number | null) => emit('select', time === null ? null : { candle: candles.find((c) => c.time === time) }),
    switchTo: (symbol: string, id: string, next: Candle[]) => {
      meta = findSymbol(symbol)!;
      interval = intervalById(id);
      candles = next;
      emit('reset', { meta, interval });
    },
    push: (c: Candle) => (candles = [...candles, c]),
  };
}

const q = <T extends Element>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
const tab = (f: ReturnType<typeof fakeWorkspace>, id: string) => q<HTMLButtonElement>(f.ws.slots.panel, `button[data-tab="${id}"]`).click();
const scrubTo = (f: ReturnType<typeof fakeWorkspace>, index: number) => {
  const scrub = q<HTMLInputElement>(f.ws.slots.timeline, 'input.scrubber');
  scrub.value = String(index);
  scrub.dispatchEvent(new Event('input'));
};

let storage = memoryStorage();
beforeEach(() => {
  storage = memoryStorage();
  setTimeMachineStorage(storage);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  takeHandoff('flight-recorder');
});

describe('Time Machine view', () => {
  it('shows LIVE, then REPLAY with a frozen dataset, and returns to live', () => {
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    const status = q<HTMLElement>(f.ws.slots.timeline, '.tm-status');
    expect(status.textContent).toBe('LIVE');
    expect(button(f.ws.slots.timeline, 'Return to live').disabled).toBe(true);
    scrubTo(f, 400);
    expect(status.textContent).toBe('REPLAY · PAUSED');
    expect(f.cursor()).toBe(f.candles()[400].time);
    expect(f.held()).toBe(true);
    expect(f.ws.root.classList.contains('replaying')).toBe(true);
    expect(f.ws.root.classList.contains('replay-blind')).toBe(true);
    expect(f.ws.slots.panel.textContent).toContain('Frozen history');
    expect(f.ws.slots.panel.textContent).toContain('Live updates waiting');
    f.push({ time: T0 + M, open: 1, high: 2, low: 1, close: 2, volume: 1 });
    f.change();
    button(f.ws.slots.timeline, '+1').click();
    expect(f.ws.slots.panel.textContent).toContain('402 / 600');
    button(f.ws.slots.timeline, 'Return to live').click();
    expect(status.textContent).toBe('LIVE');
    expect(f.cursor()).toBeNull();
    expect(f.held()).toBe(false);
    expect(f.chart.resetView).toHaveBeenCalled();
    expect(f.ws.slots.panel.textContent).toContain('601 / 601');
    view.destroy();
  });

  it('plays, pauses, stops and changes speed through the control bar', () => {
    vi.useFakeTimers();
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    const bar = f.ws.slots.timeline;
    scrubTo(f, 100);
    q<HTMLButtonElement>(bar, 'button[data-speed="10"]').click();
    q<HTMLButtonElement>(bar, 'button[aria-label="Play replay"]').click();
    vi.advanceTimersByTime(2000);
    expect(q(bar, '.tm-status').textContent).toBe('REPLAY · 10×');
    q<HTMLButtonElement>(bar, 'button[aria-label="Pause replay"]').click();
    expect(f.cursor()).toBe(f.candles()[120].time);
    const speed = q<HTMLInputElement>(bar, 'input.tm-speed');
    speed.value = '999';
    speed.dispatchEvent(new Event('change'));
    expect(speed.value).toBe('60');
    expect(q(bar, 'button[data-speed="60"]').getAttribute('aria-checked')).toBe('true');
    q<HTMLButtonElement>(bar, 'button[aria-label="Stop and return to the replay start"]').click();
    expect(f.cursor()).toBe(f.candles()[100].time);
    expect(q(bar, '[role="progressbar"]').getAttribute('aria-valuenow')).toBe('0');
    view.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('jumps to a date and explains times outside the loaded history', () => {
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    const bar = f.ws.slots.timeline;
    const input = q<HTMLInputElement>(bar, 'input.tm-date');
    const local = (t: number) => {
      const d = new Date(t);
      const p = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    input.value = local(f.candles()[250].time);
    button(bar, 'Go').click();
    expect(f.cursor()).toBe(f.candles()[250].time);
    input.value = local(f.candles()[0].time - 86_400_000);
    button(bar, 'Go').click();
    expect(q(bar, '.tm-bar-note').textContent).toMatch(/outside the loaded history/);
    expect(f.cursor()).toBe(f.candles()[250].time);
    view.destroy();
  });

  it('never renders prices from candles after the replay position unless revealed', () => {
    const f = fakeWorkspace();
    const candles = f.candles();
    const marker = 123_456.78;
    for (let i = 401; i < candles.length; i++) candles[i] = { ...candles[i], open: marker, high: marker, low: marker, close: marker };
    const view = timeMachineDestination.mount(f.ws);
    scrubTo(f, 400);
    const leak = () => document.body.textContent!.includes('123,456.78');
    for (const id of ['replay', 'inspect', 'compare', 'saved']) {
      tab(f, id);
      expect(leak()).toBe(false);
    }
    tab(f, 'compare');
    button(f.ws.slots.panel, 'Add period ending here').click();
    button(f.ws.slots.panel, 'Compare with the most similar past window').click();
    expect(leak()).toBe(false);
    const overlay = f.chart.setOverlays.mock.calls.map((c) => c[0]).filter((o) => o.compare).at(-1);
    expect(overlay.compare.closes.every((v: number) => v !== marker)).toBe(true);
    f.select(candles[450].time);
    tab(f, 'inspect');
    expect(leak()).toBe(false);
    expect(f.ws.slots.panel.textContent).toContain('Candle at the replay position');
    tab(f, 'replay');
    expect(f.ws.slots.panel.textContent).toContain('hidden from the chart');
    button(f.ws.slots.panel, 'Reveal what happened afterwards').click();
    expect(leak()).toBe(true);
    button(f.ws.slots.timeline, '+1').click();
    expect(f.cursor()).toBe(candles[401].time);
    view.destroy();
  });

  it('inspects the cursor or a selected earlier candle with volatility and recorded events', () => {
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    scrubTo(f, 500);
    tab(f, 'inspect');
    const panel = f.ws.slots.panel;
    expect(panel.textContent).toContain('Candle at the replay position');
    expect(panel.textContent).toContain('Volatility at this point');
    expect(panel.textContent).toMatch(/(low|normal|high|extreme) volatility/);
    expect(panel.textContent).toContain('No retained events for this candle.');
    expect(button(panel, 'Investigate events at cursor').disabled).toBe(true);
    f.select(f.candles()[300].time);
    expect(panel.textContent).toContain('Selected candle');
    expect(panel.textContent).toContain('200 candles before the replay position.');
    expect(panel.textContent).toContain('history refresh changed the close');
    button(panel, 'Investigate events at cursor').click();
    expect(takeHandoff('flight-recorder')).toMatchObject({ stream: 'market', candleTime: f.candles()[300].time });
    const regime = panel.querySelector<HTMLButtonElement>('button.tm-regime');
    expect(regime).not.toBeNull();
    const from = Number(regime!.dataset.from);
    expect(from).toBeLessThanOrEqual(f.candles()[300].time);
    regime!.click();
    expect(f.cursor()).toBeLessThanOrEqual(from);
    expect(f.cursor()).toBeGreaterThan(from - M);
    (f.recorder as { complete: boolean }).complete = false;
    scrubTo(f, 300);
    expect(panel.textContent).toContain('event history is incomplete');
    view.destroy();
  });

  it('compares periods and excludes ones the replay has not reached', () => {
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    const panel = f.ws.slots.panel;
    scrubTo(f, 200);
    tab(f, 'compare');
    button(panel, 'Add period ending here').click();
    scrubTo(f, 400);
    button(panel, 'Mark range start').click();
    scrubTo(f, 460);
    button(panel, 'Mark range end').click();
    button(panel, 'Add marked range').click();
    expect(panel.querySelectorAll('.tm-periods li').length).toBe(2);
    expect(panel.querySelectorAll('svg.tm-chart polyline').length).toBe(2);
    expect(panel.querySelectorAll('.tm-table thead th').length).toBe(3);
    expect(panel.textContent).toContain('B against A');
    expect(panel.textContent).toContain('do not mean the same thing will follow');
    const regions = f.chart.setOverlays.mock.calls.map((c) => c[0]).filter((o) => o.regions).at(-1).regions;
    expect(regions.map((r: { label: string }) => r.label)).toEqual(['A', 'B', 'RANGE']);
    scrubTo(f, 300);
    expect(panel.textContent).toContain('not reached in this replay yet');
    expect(panel.querySelectorAll('svg.tm-chart polyline').length).toBe(1);
    const after = f.chart.setOverlays.mock.calls.map((c) => c[0]).filter((o) => o.regions).at(-1).regions;
    expect(after.map((r: { label: string }) => r.label)).toEqual(['A']);
    q<HTMLButtonElement>(panel, 'button[aria-label="Remove period A"]').click();
    expect(panel.querySelectorAll('.tm-periods li').length).toBe(1);
    view.destroy();
  });

  it('saves bookmarks, persists them across mounts and reopens each kind', () => {
    const f = fakeWorkspace();
    let view = timeMachineDestination.mount(f.ws);
    let panel = f.ws.slots.panel;
    scrubTo(f, 220);
    tab(f, 'saved');
    q<HTMLInputElement>(panel, 'input.tm-label').value = 'Spike';
    button(panel, 'Save candle').click();
    button(panel, 'Save replay start').click();
    tab(f, 'compare');
    button(panel, 'Mark range start').click();
    scrubTo(f, 260);
    button(panel, 'Mark range end').click();
    tab(f, 'saved');
    q<HTMLInputElement>(panel, 'input.tm-label').value = 'Rally';
    button(panel, 'Save marked range').click();
    expect(panel.querySelectorAll('.tm-saved li').length).toBe(3);
    expect(JSON.parse(storage.map.get('nexus.time-machine.bookmarks.v1')!).length).toBe(3);
    view.destroy();
    f.ws.slots.panel.replaceChildren();
    f.ws.slots.timeline.replaceChildren();

    setTimeMachineStorage(storage);
    view = timeMachineDestination.mount(f.ws);
    panel = f.ws.slots.panel;
    tab(f, 'saved');
    const items = [...panel.querySelectorAll<HTMLLIElement>('.tm-saved li')];
    expect(items.map((li) => li.querySelector('strong')!.textContent)).toEqual(['Rally', expect.stringMatching(/^Replay from/), 'Spike']);
    expect(f.cursor()).toBeNull();
    button(items[2], 'Open').click();
    expect(f.cursor()).toBe(f.candles()[220].time);
    expect(f.chart.select).toHaveBeenCalledWith(f.candles()[220].time);
    button([...panel.querySelectorAll<HTMLLIElement>('.tm-saved li')][0], 'Open').click();
    expect(f.cursor()).toBe(f.candles()[220].time);
    expect(f.chart.setVisibleRange).toHaveBeenCalled();
    button(f.ws.slots.timeline, '+10').click();
    q<HTMLButtonElement>(f.ws.slots.timeline, 'button[aria-label="Stop and return to the replay start"]').click();
    expect(f.cursor()).toBe(f.candles()[220].time);
    button([...panel.querySelectorAll<HTMLLIElement>('.tm-saved li')][0], 'Compare').click();
    expect(panel.querySelectorAll('.tm-periods li').length).toBe(1);
    tab(f, 'saved');
    q<HTMLInputElement>(panel, 'input.tm-label').value = 'Renamed spike';
    button([...panel.querySelectorAll<HTMLLIElement>('.tm-saved li')][2], 'Rename').click();
    expect(panel.textContent).toContain('Renamed spike');
    button([...panel.querySelectorAll<HTMLLIElement>('.tm-saved li')][1], 'Delete').click();
    expect(panel.querySelectorAll('.tm-saved li').length).toBe(2);
    view.destroy();
  });

  it('opens a bookmark from another market by switching to it, and refuses one outside the loaded history', () => {
    const f = fakeWorkspace();
    const eth = generateCandles({ interval: intervalById('5min'), count: 300, endTime: T0, seed: 8, startPrice: 3000 });
    storage.map.set(
      'nexus.time-machine.bookmarks.v1',
      JSON.stringify([
        { id: 'a', kind: 'candle', label: 'ETH turn', symbol: 'ETH/USD', interval: '5min', time: eth[100].time, to: null, createdAt: 1 },
        { id: 'b', kind: 'candle', label: 'Too old', symbol: 'BTC/USD', interval: '1min', time: f.candles()[0].time - 86_400_000, to: null, createdAt: 2 },
      ]),
    );
    setTimeMachineStorage(storage);
    const view = timeMachineDestination.mount(f.ws);
    const panel = f.ws.slots.panel;
    tab(f, 'saved');
    button(q(panel, 'li[data-id="b"]'), 'Open').click();
    expect(q(f.ws.slots.timeline, '.tm-bar-note').textContent).toMatch(/outside the loaded history/);
    expect(f.cursor()).toBeNull();
    button(q(panel, 'li[data-id="a"]'), 'Open').click();
    expect(f.opened).toEqual([['ETH/USD', '5min']]);
    f.switchTo('ETH/USD', '5min', eth);
    f.change();
    expect(f.cursor()).toBe(eth[100].time);
    expect(q(f.ws.slots.timeline, '.tm-bar-note').textContent).toContain('Opened “ETH turn”.');
    view.destroy();
  });

  it('resets replay state when the symbol or timeframe changes', () => {
    const f = fakeWorkspace();
    const view = timeMachineDestination.mount(f.ws);
    const panel = f.ws.slots.panel;
    scrubTo(f, 300);
    tab(f, 'compare');
    button(panel, 'Add period ending here').click();
    expect(panel.querySelectorAll('.tm-periods li').length).toBe(1);
    f.switchTo('ETH/USD', '5min', generateCandles({ interval: intervalById('5min'), count: 200, endTime: T0, seed: 8, startPrice: 3000 }));
    f.change();
    expect(q(f.ws.slots.timeline, '.tm-status').textContent).toBe('LIVE');
    expect(f.cursor()).toBeNull();
    expect(f.held()).toBe(false);
    expect(panel.querySelectorAll('.tm-periods li').length).toBe(0);
    expect(q<HTMLInputElement>(f.ws.slots.timeline, 'input.scrubber').max).toBe('199');
    view.destroy();
  });

  it('reports unavailable history and disables the controls', () => {
    const f = fakeWorkspace(0);
    const view = timeMachineDestination.mount(f.ws);
    const bar = f.ws.slots.timeline;
    expect(q(bar, '.tm-status').textContent).toBe('UNAVAILABLE');
    expect(q(bar, '.tm-status-text').textContent).toMatch(/nothing to replay/);
    expect(q<HTMLButtonElement>(bar, 'button[aria-label="Play replay"]').disabled).toBe(true);
    expect(q<HTMLInputElement>(bar, 'input.scrubber').disabled).toBe(true);
    view.destroy();
  });

  it('pauses while the tab is hidden and cleans up every listener, timer and overlay', () => {
    vi.useFakeTimers();
    const f = fakeWorkspace();
    const addDoc = vi.spyOn(document, 'addEventListener');
    const removeDoc = vi.spyOn(document, 'removeEventListener');
    for (let round = 0; round < 5; round++) {
      const view = timeMachineDestination.mount(f.ws);
      scrubTo(f, 100);
      q<HTMLButtonElement>(f.ws.slots.timeline, 'button[aria-label="Play replay"]').click();
      vi.advanceTimersByTime(1000);
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      const at = f.cursor();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(5000);
      expect(f.cursor()).toBe(at);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(1000);
      expect(f.cursor()).toBeGreaterThan(at!);
      hidden.mockRestore();
      view.destroy();
      view.destroy();
      expect(vi.getTimerCount()).toBe(0);
      expect(f.cursor()).toBeNull();
      expect(f.held()).toBe(false);
      expect(f.listeners.size).toBe(0);
      expect([...f.subs.values()].every((s) => s.size === 0)).toBe(true);
      expect(f.ws.root.classList.contains('replaying')).toBe(false);
      expect(f.ws.root.classList.contains('replay-blind')).toBe(false);
      expect(f.chart.setOverlays).toHaveBeenLastCalledWith({ compare: null, regions: [] });
      f.ws.slots.panel.replaceChildren();
      f.ws.slots.timeline.replaceChildren();
    }
    expect(removeDoc.mock.calls.length).toBe(addDoc.mock.calls.length);
    const before = f.cursor();
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    expect(f.cursor()).toBe(before);
  });
});
