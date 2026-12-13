import { describe, expect, it, vi } from 'vitest';
import { ChartEngine, tradeEvent } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { ChaosLab, SCENARIOS, defaultConfig, normalizeConfig, type ChaosScenario, type ScenarioRun } from '../src/intelligence/chaos.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 0, 30);

function setup(seed = 5) {
  const box: { lab?: ChaosLab } = {};
  const engine = new ChartEngine({ fillGaps: true }, { requestFrame: () => undefined, now: () => box.lab?.simNow ?? T0 });
  const target = {
    setSeries: engine.setSeries.bind(engine),
    pushEvents: engine.pushEvents.bind(engine),
    loadHistory: engine.loadHistory.bind(engine),
    getAllCandles: () => engine.allCandles(),
    getCounters: () => engine.counters,
    logQuality: engine.logQuality.bind(engine),
  };
  const lab = new ChaosLab(target, { startTime: T0, history: 60, seed });
  box.lab = lab;
  const ticks = (n: number) => {
    for (let i = 0; i < n; i++) lab.tick();
  };
  const settle = (run: ScenarioRun, max = 800) => {
    let i = 0;
    while ((run.phase === 'running' || run.recovery === 'pending') && i++ < max) lab.tick();
    return run;
  };
  const runToSettle = (s: ChaosScenario, config?: Record<string, number>) => settle(lab.run(s, config));
  return { engine, lab, ticks, settle, runToSettle };
}

const fingerprint = (run: ScenarioRun) => {
  const { processingMs, throughput, ...m } = run.metrics!;
  return { m, changes: run.changes.map((c) => [c.time, c.after?.close, c.after?.volume]), recovery: run.recovery, recoveryMs: run.recoveryMs, outcomes: run.outcomes };
};

describe('Chaos Lab experiments', () => {
  it('declares eight single and five combined scenarios with bounded parameters', () => {
    expect(SCENARIOS.filter((s) => s.group === 'single').map((s) => s.id)).toEqual(['duplicate', 'out-of-order', 'delayed', 'missing-interval', 'disconnect', 'reconnect', 'burst', 'overlap']);
    expect(SCENARIOS.filter((s) => s.group === 'combined').map((s) => s.id)).toEqual(['delayed-reconnect', 'duplicate-storm', 'historical-conflict', 'recovery-stress', 'high-load']);
    expect(defaultConfig('burst')).toEqual({ size: 2000, windowMs: 1000 });
    expect(normalizeConfig('burst', { size: 999_999, windowMs: -5 })).toEqual({ size: 50_000, windowMs: 100 });
    expect(normalizeConfig('duplicate', { count: 3.4 })).toEqual({ count: 3, repeats: 2 });
    expect(SCENARIOS.find((s) => s.id === 'delayed')!.expectation({ windowSec: 20, delaySec: 240 })).toMatch(/rejected/);
  });

  it('applies configured duplicate counts and measures them from engine counters', () => {
    const { lab, ticks, runToSettle } = setup();
    ticks(20);
    const run = runToSettle('duplicate', { count: 5, repeats: 3 });
    expect(run.metrics!.duplicates).toBe(15);
    expect(run.metrics!.received).toBeGreaterThanOrEqual(15);
    expect(run.outcomes.duplicate).toBe(15);
    expect(run.metrics!.candlesDiffering).toBe(0);
    expect(run.recovery).toBe('recovered');
    expect(lab.entriesFor(run.id).filter((e) => e.outcome === 'duplicate')).toHaveLength(15);
  });

  it('honours configured delay, burst size and overlap windows', () => {
    const { lab, ticks, runToSettle } = setup();
    ticks(20);
    const d = runToSettle('delayed', { windowSec: 10, delaySec: 30 });
    expect(d.metrics!.late + d.metrics!.outOfOrder).toBeGreaterThan(0);
    expect(d.recovery).toBe('recovered');
    expect(lab.entriesFor(d.id).some((e) => e.kind === 'delayed' && e.delayMs! >= 30_000)).toBe(true);
    const b = runToSettle('burst', { size: 5000, windowMs: 2000 });
    expect(b.metrics!.received).toBe(5000);
    expect(b.metrics!.throughput).toBeGreaterThan(0);
    expect(b.metrics!.maxBacklog).toBeGreaterThanOrEqual(5000);
    const o = runToSettle('overlap', { candles: 4, replay: 7 });
    expect(o.metrics!.superseded).toBe(7);
    expect(o.metrics!.backfilledBars).toBe(4);
  });

  it('rejects trades delayed beyond the late window and reports the candles as unrecovered', () => {
    const { ticks, runToSettle } = setup();
    ticks(20);
    const run = runToSettle('delayed', { windowSec: 20, delaySec: 240 });
    expect(run.metrics!.rejected).toBeGreaterThan(0);
    expect(run.metrics!.candlesDiffering).toBeGreaterThan(0);
    expect(run.recovery).toBe('unrecovered');
    expect(run.compare.some((c) => c.fields.length > 0 && !c.open)).toBe(true);
  });

  it('runs every combined scenario through the engine and recovers to the source', () => {
    for (const id of ['delayed-reconnect', 'duplicate-storm', 'historical-conflict', 'recovery-stress', 'high-load'] as const) {
      const { lab, ticks, runToSettle } = setup();
      ticks(30);
      const run = runToSettle(id, id === 'high-load' ? { size: 30_000 } : undefined);
      expect(run.phase, id).toBe('settled');
      expect(run.recovery, id).toBe('recovered');
      expect(run.metrics!.errors, id).toBe(0);
      expect(lab.mismatches(), id).toBe(0);
      expect(run.recoveryMs, id).toBeGreaterThanOrEqual(0);
    }
  });

  it('measures each combined failure with the engine', () => {
    const a = setup();
    a.ticks(30);
    const dr = a.runToSettle('delayed-reconnect', { delaySec: 45, offlineSec: 60 });
    expect(dr.metrics!.lost).toBeGreaterThan(0);
    expect(dr.recovery).toBe('recovered');
    expect(dr.metrics!.backfilledBars).toBeGreaterThan(0);
    expect(a.lab.entriesFor(dr.id).filter((e) => e.kind === 'link')).toHaveLength(2);
    const ds = a.runToSettle('duplicate-storm', { size: 4000, dupPercent: 25 });
    expect(ds.metrics!.duplicates).toBe(ds.outcomes.duplicate);
    expect(ds.metrics!.duplicates).toBeGreaterThan(800);
    expect(ds.metrics!.received).toBe(4000 + ds.metrics!.duplicates);
    const hc = a.runToSettle('historical-conflict', { candles: 5, conflictBps: 100 });
    expect(hc.metrics!.corrections).toBeGreaterThan(0);
    expect(hc.changes.length).toBeGreaterThanOrEqual(4);
    const closed = hc.compare.filter((c) => !c.open);
    expect(closed.every((c) => c.fields.length === 0)).toBe(true);
    const rs = a.runToSettle('recovery-stress', { oooPercent: 100, intervals: 2, offlineSec: 30 });
    expect(rs.metrics!.gaps).toBeGreaterThan(0);
    expect(rs.metrics!.outOfOrder + rs.metrics!.late).toBeGreaterThan(0);
    expect(rs.actions.some((x) => x.text.startsWith('Backfilled'))).toBe(true);
  });

  it('blocks conflicting experiments while one is running', () => {
    const { lab, ticks } = setup();
    ticks(10);
    const run = lab.run('out-of-order');
    expect(run.phase).toBe('running');
    const blocked = lab.run('delayed-reconnect');
    expect(blocked.phase).toBe('failed');
    expect(blocked.error).toMatch(/still running/);
    expect(lab.available('burst')).toMatch(/still running/);
  });

  it('only admits a manual reconnect for a plain disconnect, never inside a combined run', () => {
    const { lab, ticks } = setup();
    ticks(10);
    const combo = lab.run('delayed-reconnect');
    for (let i = 0; i < 400 && lab.link !== 'disconnected'; i++) ticks(1);
    expect(lab.link).toBe('disconnected');
    expect(combo.phase).toBe('running');
    expect(lab.available('reconnect')).toMatch(/still running/);
    expect(lab.run('reconnect').phase).toBe('failed');
    lab.stopRun();
    ticks(5);
    const plain = lab.run('disconnect');
    for (let i = 0; i < 50 && lab.link !== 'disconnected'; i++) ticks(1);
    expect(lab.link).toBe('disconnected');
    expect(plain.phase).toBe('running');
    expect(lab.available('reconnect')).toBeNull();
  });

  it('stops a running experiment and recovers immediately', () => {
    const { lab, ticks, settle } = setup();
    ticks(20);
    const run = lab.run('recovery-stress', { offlineSec: 120 });
    ticks(4);
    expect(lab.stopRun()).toBe(run);
    expect(run.stopped).toBe(true);
    settle(run);
    expect(run.phase).toBe('settled');
    expect(lab.link).toBe('connected');
    expect(run.recovery).toBe('recovered');
    expect(lab.stopRun()).toBeNull();
  });

  it('pauses and resumes the stream timer without losing state', () => {
    vi.useFakeTimers();
    try {
      const { lab } = setup();
      lab.start();
      vi.advanceTimersByTime(1000);
      const t = lab.simNow;
      lab.pause();
      expect(lab.running).toBe(false);
      vi.advanceTimersByTime(5000);
      expect(lab.simNow).toBe(t);
      lab.resume();
      vi.advanceTimersByTime(500);
      expect(lab.simNow).toBeGreaterThan(t);
      lab.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets the experiment without touching other engines', () => {
    const { engine, lab, ticks, runToSettle } = setup();
    const live = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 });
    live.setSeries(findSymbol('BTC/USD')!, lab.interval, [], {});
    live.pushEvents([tradeEvent('BTC/USD', 'live', T0, T0, 95_000, 1, 'L1')]);
    const liveBefore = live.allCandles();
    ticks(30);
    runToSettle('burst');
    lab.setRate(4);
    const exp = lab.experiment;
    lab.reset(77);
    expect(lab.experiment).toBe(exp + 1);
    expect(lab.seed).toBe(77);
    expect(lab.ticks).toBe(0);
    expect(lab.rate).toBe(1);
    expect(lab.stats.generated).toBe(0);
    expect(lab.entries).toHaveLength(0);
    expect(engine.counters.duplicates).toBe(0);
    expect(engine.counters.received).toBe(60);
    expect(engine.allCandles()).toHaveLength(60);
    expect(lab.mismatches()).toBe(0);
    expect(lab.history.length).toBeGreaterThan(0);
    expect(live.allCandles()).toEqual(liveBefore);
  });

  it('replays an experiment deterministically from its seed and script', () => {
    const { lab, ticks, runToSettle, settle } = setup(11);
    ticks(25);
    lab.setRate(3);
    runToSettle('duplicate');
    ticks(5);
    const original = runToSettle('recovery-stress', { oooPercent: 70, intervals: 1, offlineSec: 25 });
    const candles = lab.history.length;
    const a = settle(lab.replay(original.id)!);
    const b = settle(lab.replay(original.id)!);
    expect(fingerprint(a)).toEqual(fingerprint(original));
    expect(fingerprint(b)).toEqual(fingerprint(original));
    expect(a.tick).toBe(original.tick);
    expect(a.auxiliary).toBe(false);
    expect(lab.history.filter((r) => r.auxiliary).length).toBeGreaterThan(0);
    expect(lab.history.length).toBeGreaterThan(candles);
  });

  it('compares expected and actual candles for every affected candle', () => {
    const { lab, ticks, runToSettle } = setup();
    ticks(20);
    const run = runToSettle('missing-interval', { intervals: 3 });
    expect(run.compare.length).toBeGreaterThan(0);
    for (const c of run.compare) {
      expect(c.expected).toEqual(lab.truthCandle(c.time) ?? null);
      if (!c.open) expect(c.fields).toEqual([]);
    }
    const cmp = lab.compareCandle(run.compare[0].time);
    expect(cmp.actual?.time).toBe(run.compare[0].time);
  });

  it('keeps metrics consistent with engine counters across runs', () => {
    const { engine, lab, ticks, runToSettle } = setup();
    ticks(20);
    const before = { ...engine.counters };
    const r1 = runToSettle('duplicate');
    const r2 = runToSettle('burst', { size: 3000 });
    expect(r1.metrics!.duplicates + r2.metrics!.duplicates).toBeLessThanOrEqual(engine.counters.duplicates - before.duplicates);
    expect(r2.metrics!.received).toBe(r2.after!.counters.received - r2.before.counters.received);
    expect(lab.stats.processingMs).toBeGreaterThan(0);
    expect(lab.stats.errors).toBe(0);
  });

  it('counts engine exceptions as processing errors', () => {
    const { lab, ticks } = setup();
    const target = (lab as unknown as { target: { pushEvents: () => never } }).target;
    const original = target.pushEvents;
    ticks(5);
    target.pushEvents = () => {
      throw new Error('boom');
    };
    const run = lab.run('burst', { size: 100 });
    target.pushEvents = original;
    expect(run.metrics!.errors).toBe(1);
    expect(lab.entries.some((e) => e.kind === 'error')).toBe(true);
  });

  it('stays bounded after many repeated experiments', () => {
    const { lab, ticks, runToSettle } = setup();
    ticks(10);
    for (let i = 0; i < 70; i++) {
      runToSettle(i % 2 ? 'duplicate' : 'burst', { size: 3000, count: 10 });
      ticks(2);
    }
    expect(lab.history.length).toBeLessThanOrEqual(60);
    expect(lab.entries.length).toBeLessThanOrEqual(4500);
    expect(lab.queued).toBe(0);
    lab.reset();
    expect(lab.entries.length).toBe(0);
    lab.destroy();
    expect(lab.entries.length).toBe(0);
  });
});
