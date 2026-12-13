import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartEngine } from '../src/core/index.ts';
import { ChaosLab, type ChaosScenario } from '../src/intelligence/chaos.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 0, 30);

function setup() {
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
  const lab = new ChaosLab(target, { startTime: T0, history: 60, seed: 5 });
  box.lab = lab;
  const ticks = (n: number) => {
    for (let i = 0; i < n; i++) lab.tick();
  };
  const runToSettle = (s: ChaosScenario, max = 400) => {
    const run = lab.run(s);
    let i = 0;
    while (run.phase === 'running' && i++ < max) lab.tick();
    return run;
  };
  return { engine, lab, ticks, runToSettle };
}

afterEach(() => vi.useRealTimers());

describe('Chaos Lab', () => {
  it('streams a labelled synthetic test feed that matches its ground truth', () => {
    const { engine, lab, ticks } = setup();
    expect(engine.state.meta?.source).toBe('synthetic');
    expect(engine.state.meta?.symbol).toBe('CHAOS/SIM');
    ticks(120);
    expect(lab.stats.generated).toBeGreaterThan(120);
    expect(lab.stats.delivered).toBe(lab.stats.generated);
    expect(lab.mismatches()).toBe(0);
  });

  it('rejects injected duplicates without changing candles', () => {
    const { engine, lab, ticks, runToSettle } = setup();
    ticks(10);
    const run = runToSettle('duplicate');
    expect(run.phase).toBe('settled');
    expect(run.after!.counters.duplicates - run.before.counters.duplicates).toBe(12);
    expect(lab.mismatches()).toBe(0);
    expect(engine.counters.duplicates).toBe(12);
  });

  it('absorbs out-of-order and delayed delivery', () => {
    const { lab, ticks, runToSettle } = setup();
    ticks(20);
    const ooo = runToSettle('out-of-order');
    expect(ooo.after!.counters.outOfOrder + ooo.after!.counters.late - ooo.before.counters.outOfOrder - ooo.before.counters.late).toBeGreaterThan(0);
    const delayed = runToSettle('delayed');
    expect(delayed.after!.counters.late).toBeGreaterThan(delayed.before.counters.late);
    ticks(40);
    expect(lab.mismatches()).toBe(0);
  });

  it('detects and repairs a missing interval', () => {
    const { engine, lab, ticks, runToSettle } = setup();
    ticks(5);
    const run = runToSettle('missing-interval');
    expect(run.phase).toBe('settled');
    expect(lab.stats.lost).toBeGreaterThan(0);
    expect(engine.counters.gaps).toBeGreaterThan(0);
    expect(run.after!.counters.reconciled + run.after!.counters.revisions).toBeGreaterThan(run.before.counters.reconciled + run.before.counters.revisions);
    ticks(30);
    expect(lab.mismatches()).toBe(0);
  });

  it('loses data while disconnected and recovers it on reconnect', () => {
    const { engine, lab, ticks } = setup();
    ticks(5);
    expect(lab.run('reconnect').error).toMatch(/already connected/);
    const disc = lab.run('disconnect');
    expect(lab.link).toBe('disconnected');
    expect(lab.run('burst').error).toMatch(/Reconnect first/);
    ticks(80);
    expect(lab.stats.lost).toBeGreaterThan(0);
    expect(lab.mismatches()).toBeGreaterThan(0);
    const rec = lab.run('reconnect');
    expect(rec.phase).toBe('settled');
    expect(disc.phase).toBe('settled');
    expect(lab.link).toBe('connected');
    ticks(2);
    expect(lab.mismatches()).toBe(0);
    expect(engine.qualityEvents().map((q) => q.kind)).toEqual(expect.arrayContaining(['disconnect', 'reconnect']));
  });

  it('processes a rapid burst and history/live overlap', () => {
    const { engine, lab, ticks, runToSettle } = setup();
    ticks(10);
    const before = engine.counters.received;
    const burst = runToSettle('burst');
    expect(engine.counters.received - before).toBe(2000);
    expect(burst.after!.counters.outOfOrder).toBe(burst.before.counters.outOfOrder);
    expect(burst.after!.counters.accepted - burst.before.counters.accepted).toBe(2000);
    expect(lab.stats.lastBurstMs).not.toBeNull();
    expect(burst.notes[0]).toMatch(/Processed 2000 trades/);
    ticks(30);
    const overlap = runToSettle('overlap');
    expect(overlap.after!.counters.superseded - overlap.before.counters.superseded).toBe(20);
    expect(overlap.after!.counters.received - overlap.before.counters.received).toBeGreaterThanOrEqual(26);
    expect(overlap.notes[0]).toMatch(/Loaded 6 historical candles/);
    ticks(30);
    expect(lab.mismatches()).toBe(0);
  });

  it('runs on a timer and cleans up', () => {
    vi.useFakeTimers();
    const { lab } = setup();
    const seen: number[] = [];
    lab.on('tick', (n) => seen.push(n));
    lab.start();
    vi.advanceTimersByTime(1000);
    expect(seen.length).toBe(10);
    lab.destroy();
    vi.advanceTimersByTime(1000);
    expect(seen.length).toBe(10);
    expect(lab.running).toBe(false);
  });
});
