import { describe, expect, it } from 'vitest';
import { ChartEngine, DEFAULT_CONFIG, intervalById, tradeEvent, type Candle, type Interval, type ProcessingRecord, type SymbolMeta } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { generateCandles, SYNTHETIC_META } from '../src/data/synthetic.ts';
import { CHAOS_META, ChaosLab, SCENARIOS } from '../src/intelligence/chaos.ts';
import { FlightRecorder, isSyntheticSource, recordStatus } from '../src/intelligence/flight-recorder.ts';

const M = 60_000;
const ONE = intervalById('1min');
const T0 = Date.UTC(2026, 0, 5, 12, 0);
const BTC = findSymbol('BTC/USD')!;

function rig(options: { capacity?: number; fillGaps?: boolean; meta?: SymbolMeta; interval?: Interval; history?: number; snapshots?: boolean; maxSessions?: number } = {}) {
  let now = T0;
  const fillGaps = options.fillGaps ?? false;
  const engine = new ChartEngine({ fillGaps }, { requestFrame: () => undefined, now: () => now });
  const rec = new FlightRecorder(options.capacity ?? 25_000, options.maxSessions ?? 12);
  const snaps = new Map<number, Candle[]>();
  engine.on('reset', ({ meta, interval }) =>
    rec.begin(meta ? { symbol: meta.symbol, interval, session: meta.session ?? 'continuous', synthetic: isSyntheticSource(meta.source), maxLateBuckets: DEFAULT_CONFIG.maxLateBuckets, fillGaps } : null),
  );
  engine.on('record', (r) => {
    rec.record(r);
    if (options.snapshots) snaps.set(r.seq, [...engine.allCandles()]);
  });
  engine.on('quality', (q) => rec.quality(q));
  const meta = options.meta ?? BTC;
  const iv = options.interval ?? ONE;
  const src = isSyntheticSource(meta.source) ? 'synthetic' : 'live';
  engine.setSeries(meta, iv, generateCandles({ interval: iv, count: options.history ?? 20, endTime: T0 - iv.ms }), { asOf: T0 - 1 });
  const trade = (t: number, price: number, opts: { id?: string | null; delay?: number; volume?: number | null } = {}) => {
    now = Math.max(now, t + (opts.delay ?? 50));
    return engine.pushEvent(tradeEvent(meta.symbol, src, t, now, price, opts.volume === undefined ? 1 : opts.volume, opts.id === undefined ? `id-${t}-${price}` : opts.id));
  };
  const reconcile = (bars: Candle[], asOf: number) => {
    now = Math.max(now, asOf + 10);
    return engine.loadHistory(bars, { asOf, reconcile: true });
  };
  return { engine, rec, snaps, trade, reconcile, setNow: (t: number) => (now = t) };
}

function mixedScenario(r: ReturnType<typeof rig>) {
  const { trade, reconcile } = r;
  trade(T0 + 1_000, 100, { id: 'a' });
  trade(T0 + 2_000, 101, { id: 'b' });
  trade(T0 + 2_000, 101, { id: 'b' });
  trade(T0 + 1_500, 99, { id: 'c' });
  trade(T0 + 2_500, 101, { id: 'same-1' });
  trade(T0 + 2_500, 101, { id: 'same-2' });
  trade(T0 + M + 1_000, 102, { id: 'd' });
  trade(T0 + 30_000, 98, { id: 'late', delay: 45_000 });
  trade(T0 + 4 * M + 500, 103, { id: 'e' });
  trade(T0 - 30 * M, 90, { id: 'too-late' });
  trade(T0 + 4 * M + 900, -1, { id: 'bad' });
  trade(T0 + 4 * M + 1_000, 104, { id: null, volume: null });
  reconcile([{ time: T0, open: 100, high: 103, low: 97, close: 101.5, volume: 12 }], T0 + 3_000);
  reconcile([{ time: T0 + 4 * M, open: 103, high: 104, low: 103, close: 104, volume: 2 }], T0 + 4 * M + 2_000);
  trade(T0 + 4 * M + 1_500, 103.5, { id: 'covered' });
}

describe('Flight Recorder forensic reconstruction', () => {
  it('matches the engine state at every processing point through duplicates, reordering, late, rejected, gaps and reconciliation', () => {
    for (const fillGaps of [false, true]) {
      const r = rig({ snapshots: true, fillGaps });
      mixedScenario(r);
      const counts = r.rec.outcomeCounts();
      expect(counts.duplicate).toBe(1);
      expect(counts['out-of-order']).toBeGreaterThan(0);
      expect(counts['late-update']).toBe(1);
      expect(counts.rejected).toBe(2);
      expect(counts.reconciled).toBeGreaterThan(0);
      expect(counts.superseded).toBe(1);
      expect(r.rec.records({ id: 'same' }).length).toBe(2);
      for (const [seq, snap] of r.snaps) expect(r.rec.reconstruct(seq)).toEqual(snap);
      expect(r.rec.reconstruction(Number.POSITIVE_INFINITY).status).toBe('complete');
      const v = r.rec.verifyReplay();
      expect(v.status).toBe('verified');
      expect(v.checked).toBe(r.rec.size);
      expect(v.candles).toEqual(r.engine.allCandles());
      if (fillGaps) {
        const filled = r.rec.records().filter((x) => x.filled?.length);
        expect(filled.length).toBe(1);
        expect(filled[0].filled!.map((c) => c.time)).toEqual([T0 + 2 * M, T0 + 3 * M]);
        expect(r.rec.construction(T0 + 2 * M).gapFills.map((x) => x.seq)).toEqual([filled[0].seq]);
      }
    }
  });

  it('is deterministic across identical runs and detects tampered history', () => {
    const a = rig();
    const b = rig();
    mixedScenario(a);
    mixedScenario(b);
    const strip = (x: ProcessingRecord) => ({ ...x, processedAt: 0 });
    expect(a.rec.records().map(strip)).toEqual(b.rec.records().map(strip));
    expect(a.rec.reconstruct(Infinity)).toEqual(b.rec.reconstruct(Infinity));
    const tampered = new FlightRecorder();
    tampered.begin(a.rec.context);
    for (const r of a.rec.records()) tampered.record(r.outcome === 'late-update' && r.after ? { ...r, after: { ...r.after, low: r.after.low - 1 } } : r);
    const v = tampered.verifyReplay();
    expect(v.status).toBe('mismatch');
    expect(v.firstMismatchSeq).toBe(a.rec.records().find((r) => r.outcome === 'late-update')!.seq);
  });

  it('reconstructs safely at the first retained, latest retained and intermediate boundaries after retention loss', () => {
    const r = rig({ capacity: 300, snapshots: true, history: 50 });
    for (let i = 0; i < 2_000; i++) r.trade(T0 + i * 700, 100 + ((i * 7) % 13), { id: `t${i}` });
    const info = r.rec.session()!;
    expect(info.complete).toBe(false);
    expect(info.processed).toBe(2_050);
    expect(info.retained + info.dropped).toBe(info.processed);
    expect(info.retained).toBeLessThanOrEqual(330);
    const first = info.firstRetained!.seq;
    const last = info.lastRetained!.seq;
    for (const seq of [first - 1, first, Math.floor((first + last) / 2), last]) {
      const rebuilt = r.rec.reconstruction(seq);
      expect(rebuilt.status).toBe('partial');
      expect(rebuilt.complete).toBe(false);
      const truth = new Map(r.snaps.get(Math.max(seq, 1))!.map((c) => [c.time, c]));
      expect(rebuilt.candles.length).toBeGreaterThan(0);
      expect(rebuilt.candles.length).toBeLessThan(truth.size);
      for (const c of rebuilt.candles) expect(c).toEqual(truth.get(c.time));
    }
    expect(r.rec.reconstruction(first - 1).recoveredFromLater).toBeGreaterThan(0);
    const before = r.rec.reconstruction(first - 5);
    expect(before.status).toBe('unavailable');
    expect(before.candles).toEqual([]);
    expect(r.rec.verifyReplay().status).toBe('unavailable');
    const oldest = r.rec.construction(info.firstRetained!.candleTime!);
    expect(oldest.historyIncomplete).toBe(true);
    expect(oldest.explanation.join(' ')).toMatch(/discarded/);
    expect(r.rec.bySeq(first - 1)).toBeUndefined();
    expect(r.rec.records({ id: 't0' })).toEqual([]);
  });

  it('explains how each candle value was produced', () => {
    const r = rig();
    mixedScenario(r);
    const c = r.rec.construction(T0, { precision: 2 });
    expect(c.candle).toEqual(r.engine.candleInfo(T0)!.candle);
    expect(c.end).toBe(T0 + M);
    expect(c.earliestMarketEvent!.event.id).toBe('a');
    expect(c.latestMarketEvent!.event.id).toBe('late');
    expect(c.changes.low.map((x) => x.event.id)).toContain('c');
    expect(c.changes.low.map((x) => x.event.id)).toContain('late');
    expect(c.changes.high.length).toBeGreaterThan(0);
    expect(c.changes.volume.length).toBeGreaterThan(0);
    expect(c.late.map((x) => x.event.id)).toEqual(expect.arrayContaining(['c', 'late']));
    expect(c.duplicates.map((x) => x.event.id)).toEqual(['b']);
    expect(c.reconciliations.length).toBe(1);
    expect(c.origins.find((o) => o.field === 'close')!.record!.event.id).toBe('late');
    expect(c.candle!.close).toBe(98);
    expect(c.origins.find((o) => o.field === 'volume')!.record!.outcome).toBe('reconciled');
    expect(c.historyIncomplete).toBe(false);
    expect(c.explanation.join(' ')).toMatch(/Close 98\.00: last set by #\d+, a live trade at 12:00:30\.000 UTC, the latest accepted trade by market time/);
    const g = r.rec.construction(T0 + 4 * M, { previousTime: T0 + M });
    expect(g.gapBefore).toEqual({ from: T0 + 2 * M, missing: 2, scheduled: false });
    expect(g.superseded.map((x) => x.event.id)).toEqual(['covered']);
    expect(g.rejected).toEqual([]);
    expect(r.rec.records({ id: 'bad' })[0].candleTime).toBeNull();
    const upTo = r.rec.construction(T0, { uptoSeq: r.rec.records({ id: 'a' })[0].seq });
    expect(upTo.candle!.close).toBe(100);
    expect(upTo.records.length).toBe(1);
  });

  it('keeps unavailable volume distinct from zero', () => {
    const r = rig({ history: 0 });
    r.trade(T0 + 1_000, 100, { volume: null });
    r.trade(T0 + 2_000, 101, { volume: null });
    const c = r.rec.construction(T0);
    expect(c.candle!.volume).toBeNull();
    expect(c.volumeAvailable).toBe(false);
    expect(c.explanation.join(' ')).toMatch(/not provided by the data source/);
    r.trade(T0 + M + 1_000, 100, { volume: 0 });
    const z = r.rec.construction(T0 + M);
    expect(z.candle!.volume).toBe(0);
    expect(z.volumeAvailable).toBe(true);
  });

  it('filters retained events by id, type, status, delay, market time, candle and processing time', () => {
    const r = rig();
    mixedScenario(r);
    const all = r.rec.records();
    expect(r.rec.records({ id: 'late' }).map((x) => x.event.id)).toEqual(['late']);
    expect(r.rec.records({ id: 'SAME' }).length).toBe(2);
    expect(r.rec.records({ kinds: new Set(['bar']) }).every((x) => x.event.kind === 'bar')).toBe(true);
    expect(r.rec.records({ statuses: new Set(['rejected']) }).map((x) => x.event.id)).toEqual(['too-late', 'bad']);
    expect(r.rec.records({ statuses: new Set(['duplicate']) }).length).toBe(1);
    expect(r.rec.records({ statuses: new Set(['accepted']) }).every((x) => recordStatus(x.outcome) === 'accepted')).toBe(true);
    expect(r.rec.records({ minDelayMs: 10_000 }).map((x) => x.event.id)).toEqual(['late', 'too-late']);
    expect(r.rec.records({ eventFrom: T0 + 4 * M, eventTo: T0 + 5 * M }).every((x) => x.event.eventTime >= T0 + 4 * M)).toBe(true);
    expect(r.rec.records({ candleFrom: T0, candleTo: T0 }).length).toBe(r.rec.forCandle(T0).length);
    expect(r.rec.records({ candleTime: T0, kinds: new Set(['trade']) }).every((x) => x.candleTime === T0 && x.event.kind === 'trade')).toBe(true);
    const mid = all[Math.floor(all.length / 2)].processedAt;
    expect(r.rec.records({ processedFrom: mid }).every((x) => x.processedAt >= mid)).toBe(true);
    expect(r.rec.records({ id: 'nope' })).toEqual([]);
  });
});

describe('Flight Recorder histories and isolation', () => {
  it('keeps separate bounded histories across repeated symbol and timeframe changes', () => {
    const r = rig({ maxSessions: 5 });
    const ids: number[] = [r.rec.activeSessionId];
    const metas = [BTC, findSymbol('EUR/USD')!, findSymbol('ETH/USD')!];
    for (let i = 0; i < 12; i++) {
      const iv = intervalById(i % 2 ? '5min' : '1min');
      r.engine.setSeries(metas[i % 3], iv, generateCandles({ interval: iv, count: 30, endTime: T0 - iv.ms }), { asOf: T0 - 1 });
      ids.push(r.rec.activeSessionId);
      expect(r.rec.size).toBe(30);
      expect(r.rec.context!.symbol).toBe(metas[i % 3].symbol);
      expect(r.rec.verifyReplay().status).toBe('verified');
    }
    r.engine.setTimeframe(intervalById('15min'));
    expect(r.rec.size).toBe(0);
    const sessions = r.rec.sessions();
    expect(sessions.length).toBeLessThanOrEqual(5);
    expect(new Set(ids).size).toBe(ids.length);
    const earlier = sessions.find((s) => !s.active && s.retained > 0)!;
    expect(r.rec.records({ sessionId: earlier.id }).length).toBe(30);
    expect(r.rec.reconstruction(Infinity, earlier.id).candles.length).toBe(30);
    expect(r.rec.totalRetained).toBe(sessions.reduce((a, s) => a + s.retained, 0));
  });

  it('never mixes synthetic and genuine events', () => {
    const genuine = rig();
    genuine.trade(T0 + 1_000, 100);
    const before = genuine.rec.size;
    genuine.engine.pushEvent(tradeEvent(BTC.symbol, 'synthetic', T0 + 2_000, T0 + 2_100, 1, 1, 'x'));
    genuine.engine.pushEvent(tradeEvent(BTC.symbol, 'chaos', T0 + 2_000, T0 + 2_100, 1, 1, 'y'));
    expect(genuine.rec.size).toBe(before);
    const fake = genuine.rec.records()[0];
    genuine.rec.record({ ...fake, seq: 999_999, event: { ...fake.event, source: 'synthetic' } });
    genuine.rec.record({ ...fake, seq: 999_999, event: { ...fake.event, symbol: 'ETH/USD' } });
    expect(genuine.rec.size).toBe(before);
    expect(genuine.rec.session()!.isolationRejected).toBe(2);
    expect(genuine.rec.records().some((x) => isSyntheticSource(x.event.source))).toBe(false);

    const synth = rig({ meta: SYNTHETIC_META });
    synth.trade(T0 + 1_000, 100);
    synth.rec.record({ ...fake, seq: 999_999 });
    expect(synth.rec.session()!.isolationRejected).toBe(1);
    expect(synth.rec.records().every((x) => isSyntheticSource(x.event.source))).toBe(true);
    expect(synth.rec.session()!.synthetic).toBe(true);
    expect(genuine.rec.session()!.synthetic).toBe(false);
  });

  it('records Chaos Lab scenarios in a separate synthetic recorder that verifies against the engine', () => {
    const box: { lab?: ChaosLab } = {};
    const T = Date.UTC(2026, 0, 5, 12, 0, 30);
    const engine = new ChartEngine({ fillGaps: true }, { requestFrame: () => undefined, now: () => box.lab?.simNow ?? T });
    const rec = new FlightRecorder();
    engine.on('reset', ({ meta, interval }) => rec.begin(meta ? { symbol: meta.symbol, interval, session: meta.session ?? 'continuous', synthetic: true, maxLateBuckets: DEFAULT_CONFIG.maxLateBuckets, fillGaps: true } : null));
    engine.on('record', (r) => rec.record(r));
    const market = rig();
    market.trade(T0 + 1_000, 100);
    const marketBefore = market.rec.records();
    const lab = new ChaosLab(
      { setSeries: engine.setSeries.bind(engine), pushEvents: engine.pushEvents.bind(engine), loadHistory: engine.loadHistory.bind(engine), getAllCandles: () => engine.allCandles(), getCounters: () => engine.counters, logQuality: engine.logQuality.bind(engine) },
      { startTime: T, history: 60, seed: 9 },
    );
    box.lab = lab;
    for (let i = 0; i < 30; i++) lab.tick();
    for (const s of SCENARIOS) {
      const run = lab.run(s.id, { size: 1000 });
      let i = 0;
      while (run.phase === 'running' && i++ < 600) lab.tick();
      if (lab.link === 'disconnected') {
        lab.run('reconnect');
        for (let k = 0; k < 200; k++) lab.tick();
      }
    }
    expect(rec.context!.symbol).toBe(CHAOS_META.symbol);
    expect(rec.records().every((r) => r.event.source === 'synthetic' || r.event.source === 'historical')).toBe(true);
    expect(rec.outcomeCounts().duplicate).toBeGreaterThan(0);
    expect(rec.reconstruct(Infinity)).toEqual(engine.allCandles());
    expect(rec.verifyReplay().status).toBe('verified');
    expect(market.rec.records()).toEqual(marketBefore);
  });
});

describe('Flight Recorder scale', () => {
  it('stays bounded and fast with large histories', () => {
    const r = rig({ history: 5_000 });
    const t0 = performance.now();
    for (let i = 0; i < 60_000; i++) r.trade(T0 + i * 250, 100 + ((i * 13) % 29) / 10, { id: `n${i}`, delay: i % 97 === 0 ? 8_000 : 40 });
    const ingest = performance.now() - t0;
    expect(r.rec.totalRetained).toBeLessThanOrEqual(r.rec.capacity * 1.1);
    const info = r.rec.session()!;
    expect(info.processed).toBe(65_000);
    let t = performance.now();
    const delayed = r.rec.records({ minDelayMs: 5_000 });
    const filterMs = performance.now() - t;
    expect(delayed.length).toBeGreaterThan(100);
    t = performance.now();
    const idHit = r.rec.records({ id: 'n59999' });
    const idMs = performance.now() - t;
    expect(idHit.length).toBe(1);
    t = performance.now();
    const latest = r.rec.reconstruction(info.lastRetained!.seq);
    const reconMs = performance.now() - t;
    const truth = new Map(r.engine.allCandles().map((c) => [c.time, c]));
    for (const c of latest.candles) expect(c).toEqual(truth.get(c.time));
    t = performance.now();
    r.rec.construction(info.lastRetained!.candleTime!);
    const constructionMs = performance.now() - t;
    expect(filterMs).toBeLessThan(100);
    expect(idMs).toBeLessThan(20);
    expect(reconMs).toBeLessThan(100);
    expect(constructionMs).toBeLessThan(50);
    expect(ingest).toBeLessThan(8_000);

    const full = rig({ history: 2_000 });
    for (let i = 0; i < 20_000; i++) full.trade(T0 + i * 500, 100 + (i % 31) / 10, { id: `f${i}` });
    t = performance.now();
    const v = full.rec.verifyReplay();
    const verifyMs = performance.now() - t;
    expect(v.status).toBe('verified');
    expect(v.checked).toBe(22_000);
    expect(verifyMs).toBeLessThan(2_000);
    expect(full.rec.reconstruct(Infinity)).toEqual(full.engine.allCandles());
  });
});
