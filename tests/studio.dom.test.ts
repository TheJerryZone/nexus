import { beforeEach, describe, expect, it } from 'vitest';
import { handoff, onHandoff, takeHandoff } from '../src/app/handoff.ts';
import { Preferences, PREFERENCES_KEY } from '../src/app/preferences.ts';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

describe('Studio hand-off between pillars', () => {
  beforeEach(() => {
    for (const t of ['flight-recorder', 'volatility', 'time-machine'] as const) takeHandoff(t);
    location.hash = '';
  });

  it('routes to the target, notifies it and delivers the context once', () => {
    let notified = 0;
    const off = onHandoff('volatility', () => notified++);
    handoff('volatility', { stream: 'market', symbol: 'BTC/USD', interval: '1min', candleTime: 5 });
    expect(location.hash).toBe('#/volatility');
    expect(notified).toBe(1);
    expect(takeHandoff('flight-recorder')).toBeNull();
    expect(takeHandoff('volatility', { symbol: 'BTC/USD', interval: '1min' })).toMatchObject({ candleTime: 5 });
    expect(takeHandoff('volatility')).toBeNull();
    off();
  });

  it('drops market context that no longer matches the workspace symbol or timeframe', () => {
    handoff('flight-recorder', { stream: 'market', symbol: 'BTC/USD', interval: '1min', candleTime: 5 });
    expect(takeHandoff('flight-recorder', { symbol: 'AAPL', interval: '1min' })).toBeNull();
    expect(takeHandoff('flight-recorder')).toBeNull();
    handoff('flight-recorder', { stream: 'market', symbol: 'BTC/USD', interval: '1min', from: 1, to: 2 });
    expect(takeHandoff('flight-recorder', { symbol: 'BTC/USD', interval: '5min' })).toBeNull();
  });

  it('keeps synthetic context regardless of the market workspace', () => {
    handoff('flight-recorder', { stream: 'synthetic', candleTime: 9 });
    expect(takeHandoff('flight-recorder', { symbol: 'AAPL', interval: '1h' })).toEqual({ stream: 'synthetic', candleTime: 9 });
  });
});

describe('Studio preferences', () => {
  it('persists valid settings and restores them', () => {
    const store = memoryStore();
    const prefs = new Preferences(store);
    prefs.update({ symbol: 'AAPL', interval: '1h', chartType: 'line', volatility: { window: 50, measure: 'atr' } });
    expect(new Preferences(store).value).toEqual({ symbol: 'AAPL', interval: '1h', chartType: 'line', volatility: { window: 50, measure: 'atr' } });
  });

  it('discards unknown symbols, timeframes and corrupt storage', () => {
    const stored = JSON.stringify({ symbol: 'NOPE', interval: '7min', chartType: 'pie', volatility: { window: 'x', nested: {} } });
    expect(new Preferences(memoryStore({ [PREFERENCES_KEY]: stored })).value).toEqual({ symbol: undefined, interval: undefined, chartType: undefined, volatility: { window: 'x' } });
    expect(new Preferences(memoryStore({ [PREFERENCES_KEY]: '{broken' })).value).toEqual({});
    expect(new Preferences(null).value).toEqual({});
  });

  it('survives storage that refuses writes', () => {
    const prefs = new Preferences({ getItem: () => null, setItem: () => { throw new Error('quota'); } });
    prefs.update({ symbol: 'AAPL' });
    expect(prefs.value.symbol).toBe('AAPL');
  });
});
