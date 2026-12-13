import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartEngine, intervalById, tradeEvent, type Candle } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';
import { datasetFingerprint, freezeDataset, ReplayController, type ReplayState } from '../src/intelligence/replay.ts';
import { BookmarkStore, comparePeriods, inspectDataset, investigateCandle, periodStats, previousNotable, regimeTransitions, replayStats } from '../src/intelligence/time-machine.ts';
import { VolatilityMemory } from '../src/intelligence/vol-memory.ts';

const M = 60_000;
const ONE = intervalById('1min');
const T0 = Date.UTC(2026, 0, 5, 12, 0);

function series(count = 300, seed = 5): Candle[] {
  return generateCandles({ interval: ONE, count, endTime: T0, seed });
}

function engineWith(candles: Candle[]) {
  const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 + 30_000 }, ONE);
  engine.resize(900, 500);
  engine.setSeries(SYNTHETIC_META, ONE, candles);
  const target = {
    setReplayCursor: (t: number | null) => engine.setReplayCursor(t),
    getAllCandles: () => engine.allCandles(),
    setReplayHold: (on: boolean) => engine.setReplayHold(on),
  };
  return { engine, target, replay: new ReplayController(target) };
}

function memoryTarget(candles: readonly Candle[]) {
  const cursors: (number | null)[] = [];
  const holds: boolean[] = [];
  let source = candles;
  return {
    cursors,
    holds,
    set: (next: readonly Candle[]) => (source = next),
    target: { setReplayCursor: (t: number | null) => cursors.push(t), getAllCandles: () => source, setReplayHold: (on: boolean) => holds.push(on) },
  };
}

afterEach(() => vi.useRealTimers());

describe('Time Machine replay engine', () => {
  it('advances through candles in their original order and timestamps at every speed', () => {
    vi.useFakeTimers();
    const candles = series(400);
    for (const speed of [1, 7, 30, 45, 60]) {
      const m = memoryTarget(candles);
      const replay = new ReplayController(m.target);
      replay.start(10);
      replay.setSpeed(speed);
      replay.play();
      vi.advanceTimersByTime(3000);
      replay.pause();
      const seen = m.cursors.filter((t): t is number => t !== null);
      for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
      for (const t of seen) expect(candles.some((c) => c.time === t)).toBe(true);
      expect(replay.state.index).toBe(10 + speed * 3);
      replay.destroy();
    }
  });

  it('clamps speed to 1–60 candles per second', () => {
    const replay = new ReplayController(memoryTarget(series(50)).target);
    replay.setSpeed(500);
    expect(replay.state.speed).toBe(60);
    replay.setSpeed(0);
    expect(replay.state.speed).toBe(1);
    replay.setSpeed(Number.NaN);
    expect(replay.state.speed).toBe(1);
  });

  it('produces an identical cursor sequence when the same dataset is replayed twice', () => {
    vi.useFakeTimers();
    const run = () => {
      const m = memoryTarget(series(300));
      const replay = new ReplayController(m.target);
      const states: ReplayState[] = [];
      replay.on((s) => states.push(s));
      replay.start(40);
      replay.setSpeed(25);
      replay.play();
      vi.advanceTimersByTime(2000);
      replay.pause();
      replay.step(-7);
      replay.seekTime(T0 - 100 * M + 20_000);
      replay.play();
      vi.advanceTimersByTime(1000);
      replay.stop();
      const id = replay.state.datasetId;
      replay.destroy();
      return { cursors: m.cursors, trace: states.map((s) => `${s.index}|${s.cursor}|${s.status}`), id };
    };
    const a = run();
    const b = run();
    expect(a.cursors.length).toBeGreaterThan(60);
    expect(b.cursors).toEqual(a.cursors);
    expect(b.trace).toEqual(a.trace);
    expect(b.id).toBe(a.id);
  });

  it('steps forward and backward, pauses, resumes and stops at the replay start', () => {
    vi.useFakeTimers();
    const candles = series(200);
    const replay = new ReplayController(memoryTarget(candles).target);
    replay.start(100);
    expect(replay.state.status).toBe('paused');
    expect(replay.state.startTime).toBe(candles[100].time);
    replay.step(1);
    replay.step(1);
    replay.step(-1);
    expect(replay.state.cursor).toBe(candles[101].time);
    replay.setSpeed(10);
    replay.play();
    vi.advanceTimersByTime(1000);
    replay.pause();
    const paused = replay.state.index;
    expect(paused).toBe(111);
    vi.advanceTimersByTime(5000);
    expect(replay.state.index).toBe(paused);
    replay.play();
    vi.advanceTimersByTime(500);
    expect(replay.state.index).toBe(paused + 5);
    expect(replay.state.progress).toBeCloseTo((paused + 5 - 100) / 99, 6);
    replay.stop();
    expect(replay.state.playing).toBe(false);
    expect(replay.state.index).toBe(100);
    replay.step(-500);
    expect(replay.state.index).toBe(0);
    replay.step(5000);
    expect(replay.state.index).toBe(199);
    expect(replay.state.status).toBe('ended');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('seeks to a time without inventing candles and plays a bounded range', () => {
    vi.useFakeTimers();
    const candles = series(200).filter((_, i) => i < 80 || i > 90);
    const replay = new ReplayController(memoryTarget(candles).target);
    replay.seekTime(candles[79].time + 5 * M);
    expect(replay.state.cursor).toBe(candles[79].time);
    replay.seekTime(candles[0].time - 99 * M);
    expect(replay.state.index).toBe(0);
    replay.setRange(20, 30);
    expect(replay.state.startIndex).toBe(20);
    expect(replay.state.endIndex).toBe(30);
    replay.setSpeed(60);
    replay.play();
    vi.advanceTimersByTime(4000);
    expect(replay.state.index).toBe(30);
    expect(replay.state.status).toBe('ended');
    expect(replay.state.progress).toBe(1);
    replay.play();
    expect(replay.state.index).toBe(20);
    replay.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suspends while the tab is hidden and resumes only if it was playing', () => {
    vi.useFakeTimers();
    const replay = new ReplayController(memoryTarget(series(200)).target);
    replay.start(10);
    replay.resume();
    expect(replay.state.playing).toBe(false);
    replay.play();
    replay.suspend();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(replay.state.index).toBe(10);
    replay.resume();
    expect(replay.state.playing).toBe(true);
    replay.pause();
    replay.suspend();
    replay.resume();
    expect(replay.state.playing).toBe(false);
  });

  it('freezes the dataset: later changes to the source never reach the replay', () => {
    const candles = series(120);
    const m = memoryTarget(candles);
    const replay = new ReplayController(m.target);
    replay.start(60);
    const id = replay.state.datasetId;
    const mutated = candles.map((c) => ({ ...c, close: c.close * 2 }));
    mutated.push({ time: T0 + M, open: 1, high: 2, low: 1, close: 2, volume: 1 });
    m.set(mutated);
    replay.step(10);
    expect(replay.state.total).toBe(120);
    expect(replay.candles()[70].close).toBe(candles[70].close);
    expect(replay.state.datasetId).toBe(id);
    expect(Object.isFrozen(replay.candles())).toBe(true);
    expect(m.holds).toEqual([true]);
    replay.exit();
    expect(m.holds).toEqual([true, false]);
    expect(replay.state.total).toBe(121);
    expect(replay.state.datasetId).toBeNull();
  });

  it('removes duplicate candles and restores order when freezing', () => {
    const candles = series(50);
    const messy = [...candles.slice(0, 20), candles[30], ...candles.slice(20, 30), { ...candles[25], close: candles[25].close + 1 }, ...candles.slice(31)];
    const frozen = freezeDataset(messy);
    expect(frozen.candles.length).toBe(50);
    expect(frozen.duplicatesRemoved).toBe(1);
    expect(frozen.reordered).toBeGreaterThan(0);
    for (let i = 1; i < frozen.candles.length; i++) expect(frozen.candles[i].time).toBeGreaterThan(frozen.candles[i - 1].time);
    expect(frozen.candles[25].close).toBe(candles[25].close + 1);
    const clean = freezeDataset(candles);
    expect(clean.duplicatesRemoved + clean.reordered).toBe(0);
    expect(clean.id).toBe(datasetFingerprint(candles));
    expect(freezeDataset(candles.map((c, i) => (i === 7 ? { ...c, high: c.high + 0.01 } : c))).id).not.toBe(clean.id);
  });

  it('never activates on an empty dataset', () => {
    const m = memoryTarget([]);
    const replay = new ReplayController(m.target);
    replay.play();
    replay.step(1);
    replay.seekTime(T0);
    expect(replay.state.active).toBe(false);
    expect(m.holds).toEqual([]);
  });
});

describe('Time Machine live isolation', () => {
  it('holds live trades and history refreshes during replay and applies them on return to live', () => {
    const candles = series(200);
    const { engine, replay } = engineWith(candles);
    const records: unknown[] = [];
    engine.on('record', (r) => records.push(r));
    replay.start(100);
    const before = engine.allCandles().map((c) => ({ ...c }));
    const live = tradeEvent(SYNTHETIC_META.symbol, 'synthetic', T0 + 61_000, T0 + 61_000, 123, 2);
    expect(engine.pushEvent(live)).toBeNull();
    expect(engine.loadHistory([{ ...candles[150], close: candles[150].close + 5, high: candles[150].high + 9 }], { reconcile: true })).toEqual([]);
    expect(engine.allCandles()).toEqual(before);
    expect(records.length).toBe(0);
    expect(engine.replayHold()).toEqual({ active: true, held: 2, dropped: 0 });
    replay.step(20);
    expect(engine.displayCount()).toBe(121);
    replay.exit();
    expect(engine.replayHold().active).toBe(false);
    expect(engine.replayHold().held).toBe(0);
    expect(engine.store.length).toBe(201);
    expect(engine.allCandles()[150].close).toBe(candles[150].close + 5);
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(engine.displayCount()).toBe(201);
  });

  it('bounds the held queue and reports what was discarded', () => {
    const { engine, replay } = engineWith(series(50));
    replay.start(10);
    for (let i = 0; i < 60_000; i++) engine.pushEvents([tradeEvent(SYNTHETIC_META.symbol, 'synthetic', T0 + 61_000 + i, T0 + 61_000 + i, 100, 1)]);
    const hold = engine.replayHold();
    expect(hold.held).toBeLessThanOrEqual(50_000);
    expect(hold.held + hold.dropped).toBe(60_000);
    replay.exit();
    expect(engine.replayHold()).toEqual({ active: false, held: 0, dropped: 10_000 });
  });

  it('drops the hold and the replay when the symbol or timeframe changes', () => {
    const { engine, replay } = engineWith(series(100));
    engine.on('reset', () => replay.exit());
    replay.start(50);
    engine.pushEvent(tradeEvent(SYNTHETIC_META.symbol, 'synthetic', T0 + 61_000, T0 + 61_000, 100, 1));
    engine.setSeries({ ...SYNTHETIC_META, symbol: 'OTHER/SIM' }, intervalById('5min'), []);
    expect(engine.replayHold()).toEqual({ active: false, held: 0, dropped: 0 });
    expect(replay.state.active).toBe(false);
    expect(engine.state.replayCursor).toBeNull();
    expect(engine.store.length).toBe(0);
    replay.start(10);
    expect(replay.state.active).toBe(false);
  });

  it('labels a synthetic replay and never lets synthetic events into a market replay', () => {
    const { engine, replay } = engineWith(series(100));
    replay.start(50);
    expect(engine.buildScene().badge?.label).toBe('SYNTHETIC REPLAY');
    replay.exit();
    const market = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 }, ONE);
    market.resize(900, 500);
    const meta = findSymbol('BTC/USD')!;
    market.setSeries(meta, ONE, series(100), { source: 'historical' });
    const r = new ReplayController({ setReplayCursor: (t) => market.setReplayCursor(t), getAllCandles: () => market.allCandles(), setReplayHold: (on) => market.setReplayHold(on) });
    r.start(50);
    expect(market.buildScene().badge?.label).toBe('REPLAY');
    market.pushEvent(tradeEvent(meta.symbol, 'chaos', T0 + 61_000, T0 + 61_000, 1, 1));
    r.exit();
    expect(market.store.length).toBe(100);
  });
});

describe('Time Machine analytics', () => {
  const flat = (n: number, price = 100): Candle[] => Array.from({ length: n }, (_, i) => ({ time: T0 + i * M, open: price, high: price + 1, low: price - 1, close: price, volume: 10 }));

  it('measures replay statistics from the start candle to the cursor only', () => {
    const candles = flat(40);
    candles[12] = { ...candles[12], high: 110, close: 104 };
    candles[15] = { ...candles[15], low: 90, close: 98 };
    candles[30] = { ...candles[30], high: 500, low: 1, close: 300 };
    const s = replayStats(candles, 10, 20, M)!;
    expect(s.elapsed).toBe(10);
    expect(s.durationMs).toBe(10 * M);
    expect(s.startPrice).toBe(100);
    expect(s.high).toBe(110);
    expect(s.highTime).toBe(candles[12].time);
    expect(s.low).toBe(90);
    expect(s.mfePct).toBeCloseTo(10, 9);
    expect(s.maePct).toBeCloseTo(-10, 9);
    expect(s.changePct).toBeCloseTo(0, 9);
    const mutated = candles.map((c, i) => (i > 20 ? { ...c, high: 9999, low: 0.01, close: 5000 } : c));
    expect(replayStats(mutated, 10, 20, M)).toEqual(s);
    expect(replayStats(candles, 10, 12, M)!.high).toBe(110);
    expect(replayStats(candles, 10, 11, M)!.high).toBe(101);
    expect(replayStats(candles, 20, 10, M)).toBeNull();
    expect(replayStats([], 0, 0)).toBeNull();
  });

  it('computes period statistics and normalizes different price levels', () => {
    const up = (base: number): Candle[] => Array.from({ length: 11 }, (_, i) => ({ time: T0 + i * M, open: base * (1 + i * 0.01), high: base * (1 + (i + 1) * 0.01), low: base * (1 + i * 0.01), close: base * (1 + (i + 1) * 0.01), volume: 5 }));
    const a = periodStats(up(100), 0, 10, M)!;
    const b = periodStats(up(40_000), 0, 10, M)!;
    expect(a.returnPct).toBeCloseTo(11, 6);
    expect(a.candles).toBe(11);
    expect(a.trend).toBe('up');
    expect(a.efficiency).toBeCloseTo(1, 9);
    expect(a.upCandles).toBe(11);
    expect(a.volume).toBe(55);
    expect(a.maxDrawdownPct).toBe(0);
    expect(a.maxRunupPct).toBeCloseTo(11, 6);
    expect(a.normalized.length).toBe(11);
    for (let i = 0; i < 11; i++) expect(b.normalized[i]).toBeCloseTo(a.normalized[i], 9);
    expect(b.volatilityPct).toBeCloseTo(a.volatilityPct!, 9);
    const cmp = comparePeriods([a, b]);
    expect(cmp.differences[0].returnDiff).toBeCloseTo(0, 9);
    expect(cmp.differences[0].volatilityRatio).toBeCloseTo(1, 9);
    expect(cmp.differences[0].sameTrend).toBe(true);
    expect(cmp.volumeComparable).toBe(true);
    expect(periodStats(up(100), 4, 4)).toBeNull();
  });

  it('compares periods with different behaviour, lengths and missing volume', () => {
    const calm = flat(30);
    const wild: Candle[] = Array.from({ length: 20 }, (_, i) => {
      const o = 100 * (i % 2 ? 1.02 : 1);
      const c = 100 * (i % 2 ? 1 : 1.02);
      return { time: T0 + i * M, open: o, high: Math.max(o, c) + 1, low: Math.min(o, c) - 1, close: c, volume: null };
    });
    const a = periodStats(calm, 0, 29, M)!;
    const b = periodStats(wild, 0, 19, M)!;
    expect(a.trend).toBe('sideways');
    expect(b.volume).toBeNull();
    expect(b.volatilityPct!).toBeGreaterThan(1);
    expect(b.maxDrawdownPct).toBeLessThan(-1.9);
    const cmp = comparePeriods([a, b]);
    expect(cmp.volumeComparable).toBe(false);
    expect(cmp.differences[0].volumeRatio).toBeNull();
    expect(cmp.differences[0].rangeRatio!).toBeGreaterThan(1);
    expect(cmp.differences[0].durationRatio).toBeCloseTo(20 / 30, 9);
    expect(cmp.notes.join(' ')).toMatch(/different lengths/);
    expect(cmp.notes.join(' ')).toMatch(/Volume is left out/);
    expect(comparePeriods([]).differences).toEqual([]);
  });

  it('reports missing intervals, scheduled closures and volume availability', () => {
    const candles = flat(60).filter((_, i) => i < 20 || i > 24);
    const r = inspectDataset(candles, M);
    expect(r.complete).toBe(false);
    expect(r.missing).toBe(5);
    expect(r.gaps).toEqual([{ afterIndex: 19, from: T0 + 20 * M, to: T0 + 25 * M, missing: 5 }]);
    expect(r.volume).toBe('all');
    expect(inspectDataset(candles, M, 'continuous', 10).complete).toBe(true);
    const friday = Date.UTC(2026, 0, 9, 20, 59);
    const monday = Date.UTC(2026, 0, 12, 14, 30);
    const stock: Candle[] = [friday - M, friday, monday, monday + M].map((time) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: null }));
    const s = inspectDataset(stock, M, 'us-equity');
    expect(s.complete).toBe(true);
    expect(s.closures).toBe(1);
    expect(s.volume).toBe('none');
    expect(inspectDataset(stock, M, 'continuous').missing).toBeGreaterThan(1000);
    expect(replayStats(candles, 10, 40, M)!.gaps).toBe(1);
    expect(periodStats(candles, 10, 40, M)!.gaps).toBe(1);
    const inv = investigateCandle(candles, 20, M)!;
    expect(inv.join).toBe('gap');
    expect(inv.missingBefore).toBe(5);
    expect(inv.notable.join(' ')).toMatch(/5 intervals are missing/);
  });

  it('investigates a candle using only the candles before it', () => {
    const candles = series(200, 9);
    candles[120] = { ...candles[120], high: candles[120].high * 1.05, low: candles[120].low * 0.95 };
    const inv = investigateCandle(candles, 120, M)!;
    expect(inv.rangeRatio!).toBeGreaterThan(2);
    expect(inv.notable[0]).toMatch(/times the average/);
    const mutated = candles.map((c, i) => (i > 120 ? { ...c, open: 1, high: 9999, low: 0.5, close: 7, volume: 1e9 } : c));
    expect(investigateCandle(mutated, 120, M)).toEqual(inv);
    expect(investigateCandle(candles.slice(0, 121), 120, M)).toEqual(inv);
    expect(previousNotable(candles, 121)).toBe(120);
    expect(previousNotable(mutated.slice(0, 121), 121)).toBe(120);
    expect(previousNotable(candles, 120)).toBeLessThan(120);
    const early = investigateCandle(candles, 5, M)!;
    expect(early.rangeRatio).toBeNull();
    expect(early.return20Pct).toBeNull();
    expect(early.lookback).toBe(5);
    expect(investigateCandle(candles, 999, M)).toBeNull();
    const noVolume = investigateCandle(candles.map((c) => ({ ...c, volume: null })), 120, M)!;
    expect(noVolume.volumeRatio).toBeNull();
  });

  it('gives the same volatility state at the cursor whatever comes afterwards', () => {
    const candles = generateCandles({ interval: ONE, count: 700, endTime: T0, seed: 21 });
    const at = 520;
    const truncated = new VolatilityMemory({ intervalMs: M });
    truncated.update(candles.slice(0, at + 1));
    const altered = new VolatilityMemory({ intervalMs: M });
    altered.update([...candles.slice(0, at + 1), ...candles.slice(at + 1).map((c) => ({ ...c, high: c.high * 3, low: c.low / 3, close: c.close * 2 }))]);
    const a = truncated.current()!;
    const b = altered.stateAt(at)!;
    expect(a.level).toBe(b.level);
    expect(a.percentile).toBe(b.percentile);
    expect(a.value).toBe(b.value);
    const similar = truncated.findSimilar({ limit: 5 });
    for (const m of similar.matches) {
      expect(m.time).toBeLessThanOrEqual(candles[at].time);
      for (const o of m.outcomes) if (o) expect(truncated.indexOf(m.time) + o.horizon).toBeLessThanOrEqual(at);
    }
    const regimes = truncated.regimes();
    expect(regimes.every((r) => r.to <= candles[at].time)).toBe(true);
    expect(regimeTransitions(regimes, candles[0].time, candles[at].time)).toBe(Math.max(0, regimes.filter((r) => r.from > candles[0].time).length));
    expect(regimeTransitions(regimes, candles[0].time, candles[at].time, candles[0].time)).toBe(0);
    const stepped = new VolatilityMemory({ intervalMs: M });
    for (const end of [at + 40, at + 41, at - 3, at]) stepped.update(candles.slice(0, end + 1));
    expect(stepped.current()).toEqual(a);
  });
});

describe('Time Machine bookmarks', () => {
  const memoryStorage = () => {
    const map = new Map<string, string>();
    return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };

  it('saves, labels, renames, removes and reloads bookmarks', () => {
    const storage = memoryStorage();
    const store = new BookmarkStore(storage);
    let changes = 0;
    store.on(() => changes++);
    const a = store.add({ kind: 'candle', label: '  Breakout   candle ', symbol: 'BTC/USD', interval: '1min', time: T0 }, 1000)!;
    const b = store.add({ kind: 'range', label: '', symbol: 'AAPL', interval: '1h', time: T0, to: T0 + 3_600_000 }, 2000)!;
    const c = store.add({ kind: 'start', label: 'Open', symbol: 'BTC/USD', interval: '1min', time: T0 + M, to: T0 + 5 * M }, 3000)!;
    expect(a.label).toBe('Breakout candle');
    expect(b.label).toBe('Untitled');
    expect(c.to).toBeNull();
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(store.add({ kind: 'range', label: 'bad', symbol: 'X', interval: '1min', time: T0, to: T0 })).toBeNull();
    expect(store.add({ kind: 'candle', label: 'bad', symbol: 'X', interval: '1min', time: Number.NaN })).toBeNull();
    expect(store.rename(a.id, 'Renamed')).toBe(true);
    expect(store.rename(a.id, '   ')).toBe(false);
    expect(store.rename('missing', 'x')).toBe(false);
    expect(changes).toBe(4);
    const reloaded = new BookmarkStore(storage);
    expect(reloaded.list().map((x) => x.label)).toEqual(['Open', 'Untitled', 'Renamed']);
    expect(reloaded.list('BTC/USD', '1min').length).toBe(2);
    expect(reloaded.get(b.id)).toEqual(b);
    expect(reloaded.remove(b.id)).toBe(true);
    expect(reloaded.remove(b.id)).toBe(false);
    expect(new BookmarkStore(storage).list().length).toBe(2);
    expect(reloaded.add({ kind: 'candle', label: 'after reload', symbol: 'BTC/USD', interval: '1min', time: T0 }, 3000)!.id).not.toBe(c.id);
  });

  it('survives corrupt, hostile or unavailable storage', () => {
    const storage = memoryStorage();
    storage.map.set('nexus.time-machine.bookmarks.v1', '{not json');
    expect(new BookmarkStore(storage).list()).toEqual([]);
    storage.map.set('nexus.time-machine.bookmarks.v1', JSON.stringify([{ id: 'x', kind: 'candle' }, null, 7, { id: 'ok', kind: 'candle', label: 'L', symbol: 'S', interval: '1min', time: 5, to: null, createdAt: 1 }, { id: 'ok', kind: 'candle', label: 'dup', symbol: 'S', interval: '1min', time: 5, to: null, createdAt: 1 }]));
    expect(new BookmarkStore(storage).list().map((b) => b.label)).toEqual(['L']);
    const none = new BookmarkStore(null);
    expect(none.persistent).toBe(false);
    expect(none.add({ kind: 'candle', label: 'memory only', symbol: 'S', interval: '1min', time: 1 })).not.toBeNull();
    expect(none.list().length).toBe(1);
    const failing = new BookmarkStore({ getItem: () => null, setItem: () => { throw new Error('quota'); } });
    expect(failing.persistent).toBe(true);
    expect(failing.add({ kind: 'candle', label: 'x', symbol: 'S', interval: '1min', time: 1 })).not.toBeNull();
    expect(failing.persistent).toBe(false);
    const throwing = new BookmarkStore({ getItem: () => { throw new Error('denied'); }, setItem: () => undefined });
    expect(throwing.list()).toEqual([]);
  });

  it('caps the number of stored bookmarks', () => {
    const store = new BookmarkStore(memoryStorage());
    for (let i = 0; i < 230; i++) store.add({ kind: 'candle', label: `b${i}`, symbol: 'S', interval: '1min', time: i + 1 }, i);
    expect(store.list().length).toBe(200);
    expect(store.list()[0].label).toBe('b229');
  });
});
