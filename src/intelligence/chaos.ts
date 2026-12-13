import {
  intervalById,
  SubscriptionManager,
  tradeEvent,
  type Candle,
  type DataQualityEvent,
  type Interval,
  type ProcessingRecord,
  type ProcessorCounters,
  type SymbolMeta,
  type TradeEvent,
} from '../core/index.ts';
import { gaussian, generateCandles, mulberry32 } from '../data/synthetic.ts';

export type ChaosScenario = 'duplicate' | 'out-of-order' | 'delayed' | 'missing-interval' | 'disconnect' | 'reconnect' | 'burst' | 'overlap';
export type LinkState = 'connected' | 'disconnected' | 'recovering';
export type DeliveryTag = 'live' | 'duplicate' | 'reordered' | 'delayed' | 'burst' | 'overlap';

export interface ScenarioInfo {
  readonly id: ChaosScenario;
  readonly label: string;
  readonly description: string;
  readonly expect: string;
}

export const SCENARIOS: readonly ScenarioInfo[] = [
  { id: 'duplicate', label: 'Duplicate events', description: 'Re-sends the last 6 delivered trades twice each, with identical IDs.', expect: '12 duplicates rejected; no candle changes.' },
  { id: 'out-of-order', label: 'Out-of-order', description: 'Holds the next 8 seconds of trades, then delivers them shuffled.', expect: 'Earlier trades update high, low and volume without moving the close backwards.' },
  { id: 'delayed', label: 'Delayed events', description: 'Delays the next 20 seconds of trades by 45 seconds, so they arrive after their candle has closed.', expect: 'Late updates are merged into closed candles inside the late-arrival window.' },
  { id: 'missing-interval', label: 'Missing interval', description: 'Silently drops two full intervals of trades, then requests the missing bars from history.', expect: 'The gap is detected and filled flat, then repaired from history.' },
  { id: 'disconnect', label: 'Disconnect', description: 'Cuts the link. Trades keep happening but nothing arrives until you reconnect.', expect: 'Status changes to disconnected and a disconnect is recorded.' },
  { id: 'reconnect', label: 'Reconnect', description: 'Restores the link and backfills every interval missed while offline.', expect: 'Missed candles are rebuilt from history and the chart matches the source again.' },
  { id: 'burst', label: 'Rapid burst', description: 'Fires 2,000 trades within one second of stream time.', expect: 'All trades are processed in one batch with a measured processing time.' },
  { id: 'overlap', label: 'History/live overlap', description: 'Loads history over the last 6 candles, then replays live trades that the history already covers.', expect: 'History becomes authoritative; the overlapping live trades are marked superseded.' },
];

export const CHAOS_META: SymbolMeta = {
  symbol: 'CHAOS/SIM',
  name: 'Chaos Lab controlled test stream',
  exchange: 'NEXUS LAB',
  currency: 'USD',
  kind: 'crypto',
  precision: 2,
  source: 'synthetic',
  session: 'continuous',
};

export interface ChaosTarget {
  setSeries(meta: SymbolMeta, interval: Interval, candles: readonly Candle[], options?: { asOf?: number }): unknown;
  pushEvents(events: readonly TradeEvent[]): readonly ProcessingRecord[];
  loadHistory(candles: readonly Candle[], options: { asOf?: number; reconcile?: boolean; source?: 'synthetic' }): readonly ProcessingRecord[];
  getAllCandles(): readonly Candle[];
  getCounters(): Readonly<ProcessorCounters>;
  logQuality(event: Omit<DataQualityEvent, 'id'>): DataQualityEvent;
}

export interface DeliveredEvent {
  readonly event: TradeEvent;
  readonly tag: DeliveryTag;
  readonly record: ProcessingRecord;
}

export interface Snapshot {
  readonly at: number;
  readonly counters: ProcessorCounters;
  readonly mismatches: number;
  readonly candles: ReadonlyMap<number, Candle>;
}

export interface CandleChange {
  readonly time: number;
  readonly before: Candle | null;
  readonly after: Candle | null;
}

export interface ScenarioRun {
  readonly id: number;
  readonly scenario: ChaosScenario;
  readonly label: string;
  readonly startedAt: number;
  phase: 'running' | 'settled' | 'failed';
  settledAt: number | null;
  readonly before: Snapshot;
  after: Snapshot | null;
  changes: CandleChange[];
  readonly notes: string[];
  error: string | null;
}

export interface ChaosStats {
  generated: number;
  delivered: number;
  lost: number;
  injectedDuplicates: number;
  reordered: number;
  delayed: number;
  burst: number;
  backfilledBars: number;
  disconnects: number;
  reconnects: number;
  lastBurstMs: number | null;
}

export interface ChaosEvents {
  delivered: readonly DeliveredEvent[];
  run: ScenarioRun;
  link: LinkState;
  tick: number;
}

export interface ChaosOptions {
  readonly interval?: Interval;
  readonly tickMs?: number;
  readonly simStepMs?: number;
  readonly seed?: number;
  readonly startTime?: number;
  readonly history?: number;
  readonly now?: () => number;
}

interface Pending {
  readonly event: TradeEvent;
  readonly deliverAt: number;
  readonly tag: DeliveryTag;
  readonly order: number;
}

export class ChaosLab {
  readonly interval: Interval;
  readonly stats: ChaosStats = { generated: 0, delivered: 0, lost: 0, injectedDuplicates: 0, reordered: 0, delayed: 0, burst: 0, backfilledBars: 0, disconnects: 0, reconnects: 0, lastBurstMs: null };
  private readonly target: ChaosTarget;
  private readonly subs = new SubscriptionManager<ChaosEvents>();
  private readonly rand: () => number;
  private readonly tickMs: number;
  private readonly simStepMs: number;
  private readonly perfNow: () => number;
  private readonly truth = new Map<number, Candle>();
  private readonly truthLast = new Map<number, number>();
  private outbox: Pending[] = [];
  private recent: TradeEvent[] = [];
  private runs: ScenarioRun[] = [];
  private active = new Map<ScenarioRun, () => boolean>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private price: number;
  private seq = 0;
  private order = 0;
  private runId = 0;
  private holdUntil = 0;
  private holdBatch: TradeEvent[] = [];
  private delayUntil = 0;
  private dropFrom = 0;
  private dropUntil = 0;
  private repairAt: number | null = null;
  private offlineSince: number | null = null;
  private linkState: LinkState = 'connected';
  simNow: number;

  constructor(target: ChaosTarget, options: ChaosOptions = {}) {
    this.target = target;
    this.interval = options.interval ?? intervalById('1min');
    this.tickMs = options.tickMs ?? 100;
    this.simStepMs = options.simStepMs ?? 2000;
    this.rand = mulberry32(options.seed ?? 42);
    this.perfNow = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const start = options.startTime ?? Date.now();
    this.simNow = Math.floor(start / this.interval.ms) * this.interval.ms + 1;
    const seedBars = generateCandles({ interval: this.interval, count: options.history ?? 90, endTime: this.simNow - this.interval.ms, seed: options.seed ?? 42, startPrice: 1000 });
    for (const c of seedBars) this.truth.set(c.time, c);
    this.price = seedBars.at(-1)?.close ?? 1000;
    target.setSeries(CHAOS_META, this.interval, seedBars, { asOf: this.simNow - 1 });
  }

  get link(): LinkState {
    return this.linkState;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  get queued(): number {
    return this.outbox.length + this.holdBatch.length;
  }

  get history(): readonly ScenarioRun[] {
    return this.runs;
  }

  on<K extends keyof ChaosEvents>(type: K, handler: (payload: ChaosEvents[K]) => void): () => void {
    return this.subs.on(type, handler);
  }

  truthCandle(time: number): Candle | undefined {
    return this.truth.get(time);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  mismatches(): number {
    const current = Math.floor(this.simNow / this.interval.ms) * this.interval.ms;
    let n = 0;
    const engine = new Map(this.target.getAllCandles().map((c) => [c.time, c]));
    for (const [time, t] of this.truth) {
      if (time >= current) continue;
      const c = engine.get(time);
      if (!c || !same(c, t)) n++;
    }
    return n;
  }

  available(scenario: ChaosScenario): string | null {
    if (scenario === 'reconnect') return this.linkState === 'disconnected' ? null : 'The link is already connected.';
    if (this.linkState !== 'connected') return 'Reconnect first.';
    if (scenario === 'out-of-order' && this.holdUntil > this.simNow) return 'Already reordering.';
    if (scenario === 'delayed' && this.delayUntil > this.simNow) return 'Already delaying.';
    if (scenario === 'missing-interval' && (this.dropUntil > this.simNow || this.repairAt !== null)) return 'A gap is already being simulated.';
    return null;
  }

  run(scenario: ChaosScenario): ScenarioRun {
    const info = SCENARIOS.find((s) => s.id === scenario)!;
    const run: ScenarioRun = {
      id: ++this.runId,
      scenario,
      label: info.label,
      startedAt: this.simNow,
      phase: 'running',
      settledAt: null,
      before: this.snapshot(),
      after: null,
      changes: [],
      notes: [],
      error: null,
    };
    this.runs.push(run);
    if (this.runs.length > 40) this.runs.shift();
    const blocked = this.available(scenario);
    if (blocked) {
      run.phase = 'failed';
      run.error = blocked;
      this.subs.emit('run', run);
      return run;
    }
    const step = this.simStepMs;
    switch (scenario) {
      case 'duplicate': {
        const last = this.recent.slice(-6);
        for (let k = 0; k < 2; k++) for (const e of last) this.enqueue(e, this.simNow, 'duplicate');
        this.stats.injectedDuplicates += last.length * 2;
        run.notes.push(`Re-sent ${last.length} trades twice with their original IDs.`);
        this.active.set(run, () => this.outbox.some((p) => p.tag === 'duplicate'));
        break;
      }
      case 'out-of-order':
        this.holdUntil = this.simNow + 4 * step;
        run.notes.push('Holding 8 seconds of trades, then releasing them shuffled.');
        this.active.set(run, () => this.holdUntil > this.simNow || this.holdBatch.length > 0 || this.outbox.some((p) => p.tag === 'reordered'));
        break;
      case 'delayed':
        this.delayUntil = this.simNow + 10 * step;
        run.notes.push('Trades for the next 20 seconds arrive 45 seconds late.');
        this.active.set(run, () => this.delayUntil > this.simNow || this.outbox.some((p) => p.tag === 'delayed'));
        break;
      case 'missing-interval': {
        const next = Math.floor(this.simNow / this.interval.ms) * this.interval.ms + this.interval.ms;
        this.dropFrom = next;
        this.dropUntil = next + 2 * this.interval.ms;
        this.repairAt = this.dropUntil + this.interval.ms / 2;
        run.notes.push('Dropping every trade for the next two full intervals.');
        this.active.set(run, () => this.repairAt !== null);
        break;
      }
      case 'disconnect':
        this.linkState = 'disconnected';
        this.offlineSince = this.simNow;
        this.stats.disconnects++;
        this.target.logQuality({ kind: 'disconnect', symbol: CHAOS_META.symbol, candleTime: null, at: this.simNow, detail: 'Chaos Lab cut the test stream link' });
        run.notes.push('Link cut. Trades keep happening at the source but are lost in transit.');
        this.subs.emit('link', this.linkState);
        this.active.set(run, () => this.linkState !== 'connected');
        break;
      case 'reconnect':
        this.reconnect(run);
        break;
      case 'burst': {
        const base = this.simNow;
        const events: TradeEvent[] = [];
        for (let k = 0; k < 2000; k++) events.push(this.generate(base + Math.floor((k / 2000) * 999), 0.00004));
        this.simNow = base + 1000;
        const t0 = this.perfNow();
        const delivered = this.deliver(events.map((e) => ({ event: e, deliverAt: base, tag: 'burst' as const, order: this.order++ })));
        this.stats.lastBurstMs = this.perfNow() - t0;
        this.stats.burst += events.length;
        run.notes.push(`Processed ${delivered} trades in ${this.stats.lastBurstMs.toFixed(1)} ms (${Math.round(delivered / Math.max(0.001, this.stats.lastBurstMs / 1000)).toLocaleString()} events/s).`);
        this.active.set(run, () => false);
        break;
      }
      case 'overlap': {
        const current = Math.floor(this.simNow / this.interval.ms) * this.interval.ms;
        const bars = [...this.truth.values()].filter((c) => c.time >= current - 5 * this.interval.ms && c.time <= current).sort((a, b) => a.time - b.time);
        const replay = this.recent.slice(-20);
        this.target.loadHistory(bars, { asOf: this.simNow, reconcile: true, source: 'synthetic' });
        this.stats.backfilledBars += bars.length;
        for (const e of replay) this.enqueue(tradeEvent(e.symbol, e.source, e.eventTime, this.simNow, e.price, e.volume, `${e.id}-mirror`), this.simNow, 'overlap');
        run.notes.push(`Loaded ${bars.length} historical candles as of now, then replayed ${replay.length} live trades they already include.`);
        this.active.set(run, () => this.outbox.some((p) => p.tag === 'overlap'));
        break;
      }
    }
    this.subs.emit('run', run);
    this.settle();
    return run;
  }

  tick(): void {
    const from = this.simNow;
    this.simNow += this.simStepMs;
    const n = 1 + Math.floor(this.rand() * 3);
    for (let k = 0; k < n; k++) {
      const e = this.generate(from + Math.floor(((k + 1) / (n + 1)) * this.simStepMs));
      if (e.eventTime >= this.dropFrom && e.eventTime < this.dropUntil) {
        this.stats.lost++;
        continue;
      }
      if (this.holdUntil > e.eventTime) {
        this.holdBatch.push(e);
        continue;
      }
      if (this.delayUntil > e.eventTime) {
        this.enqueue(e, e.eventTime + 45_000, 'delayed');
        this.stats.delayed++;
        continue;
      }
      this.enqueue(e, e.eventTime, 'live');
    }
    if (this.holdBatch.length && this.holdUntil <= this.simNow) {
      const batch = this.holdBatch;
      this.holdBatch = [];
      for (let i = batch.length - 1; i > 0; i--) {
        const j = Math.floor(this.rand() * (i + 1));
        [batch[i], batch[j]] = [batch[j], batch[i]];
      }
      for (const e of batch) this.enqueue(e, this.simNow, 'reordered');
      this.stats.reordered += batch.length;
    }
    if (this.repairAt !== null && this.simNow >= this.repairAt) {
      const bars = [...this.truth.values()].filter((c) => c.time >= this.dropFrom - this.interval.ms && c.time < this.dropUntil).sort((a, b) => a.time - b.time);
      this.target.loadHistory(bars, { asOf: this.dropUntil - 1, reconcile: true, source: 'synthetic' });
      this.stats.backfilledBars += bars.length;
      this.target.logQuality({ kind: 'reconciliation', symbol: CHAOS_META.symbol, candleTime: this.dropFrom, at: this.simNow, detail: `Repaired ${bars.length} candles around the missing interval from history` });
      this.repairAt = null;
    }
    this.flush();
    this.settle();
    this.subs.emit('tick', this.simNow);
  }

  destroy(): void {
    this.stop();
    this.subs.clear();
    this.outbox = [];
    this.active.clear();
  }

  private reconnect(run: ScenarioRun): void {
    this.linkState = 'recovering';
    this.subs.emit('link', this.linkState);
    const since = this.offlineSince ?? this.simNow;
    const downMs = this.simNow - since;
    const firstMissing = Math.floor(since / this.interval.ms) * this.interval.ms;
    const bars = [...this.truth.values()].filter((c) => c.time >= firstMissing && c.time <= this.simNow).sort((a, b) => a.time - b.time);
    this.target.logQuality({ kind: 'reconnect', symbol: CHAOS_META.symbol, candleTime: null, at: this.simNow, detail: `Test stream restored after ${Math.round(downMs / 1000)}s of stream time; backfilling ${bars.length} candles` });
    this.target.loadHistory(bars, { asOf: this.simNow, reconcile: true, source: 'synthetic' });
    this.stats.backfilledBars += bars.length;
    this.stats.reconnects++;
    this.offlineSince = null;
    this.linkState = 'connected';
    run.notes.push(`Backfilled ${bars.length} candles covering ${Math.round(downMs / 1000)}s offline.`);
    this.subs.emit('link', this.linkState);
    this.active.set(run, () => false);
  }

  private generate(eventTime: number, volatility = 0.0009): TradeEvent {
    this.price = Math.round(this.price * Math.exp(gaussian(this.rand) * volatility) * 100) / 100;
    const volume = Math.round(1 + this.rand() * 9);
    const e = tradeEvent(CHAOS_META.symbol, 'synthetic', eventTime, eventTime, this.price, volume, `chaos-${++this.seq}`);
    this.stats.generated++;
    const bucket = Math.floor(eventTime / this.interval.ms) * this.interval.ms;
    const prev = this.truth.get(bucket);
    const last = this.truthLast.get(bucket) ?? Number.NEGATIVE_INFINITY;
    const latest = eventTime >= last;
    this.truth.set(
      bucket,
      prev
        ? { time: bucket, open: prev.open, high: Math.max(prev.high, e.price), low: Math.min(prev.low, e.price), close: latest ? e.price : prev.close, volume: (prev.volume ?? 0) + volume }
        : { time: bucket, open: e.price, high: e.price, low: e.price, close: e.price, volume },
    );
    if (latest) this.truthLast.set(bucket, eventTime);
    return e;
  }

  private enqueue(event: TradeEvent, deliverAt: number, tag: DeliveryTag): void {
    this.outbox.push({ event, deliverAt, tag, order: this.order++ });
  }

  private flush(): void {
    const due = this.outbox.filter((p) => p.deliverAt <= this.simNow);
    if (!due.length) return;
    this.outbox = this.outbox.filter((p) => p.deliverAt > this.simNow);
    due.sort((a, b) => a.deliverAt - b.deliverAt || a.order - b.order);
    this.deliver(due);
  }

  private deliver(items: readonly Pending[]): number {
    if (this.linkState !== 'connected') {
      this.stats.lost += items.length;
      return 0;
    }
    const events = items.map((p) => (p.event.arrivalTime === this.simNow ? p.event : tradeEvent(p.event.symbol, p.event.source, p.event.eventTime, this.simNow, p.event.price, p.event.volume, p.event.id)));
    const records = this.target.pushEvents(events);
    this.stats.delivered += events.length;
    events.forEach((e, i) => {
      if (items[i].tag !== 'duplicate' && items[i].tag !== 'overlap') this.recent.push(e);
    });
    if (this.recent.length > 200) this.recent.splice(0, this.recent.length - 200);
    this.subs.emit(
      'delivered',
      records.map((record, i) => ({ event: events[i], tag: items[i].tag, record })),
    );
    return events.length;
  }

  private snapshot(): Snapshot {
    return {
      at: this.simNow,
      counters: { ...this.target.getCounters() },
      mismatches: this.mismatches(),
      candles: new Map(this.target.getAllCandles().map((c) => [c.time, c])),
    };
  }

  private settle(): void {
    for (const [run, pending] of [...this.active]) {
      if (pending()) continue;
      this.active.delete(run);
      run.after = this.snapshot();
      run.phase = 'settled';
      run.settledAt = this.simNow;
      const changes: CandleChange[] = [];
      for (const [time, after] of run.after.candles) {
        const before = run.before.candles.get(time) ?? null;
        if (before !== after) changes.push({ time, before, after });
      }
      run.changes = changes.sort((a, b) => a.time - b.time);
      this.subs.emit('run', run);
    }
  }
}

function same(a: Candle, b: Candle): boolean {
  const eps = 1e-6;
  return Math.abs(a.high - b.high) < eps && Math.abs(a.low - b.low) < eps && Math.abs(a.close - b.close) < eps && (a.volume === null || b.volume === null ? a.volume === b.volume : Math.abs(a.volume - b.volume) < eps);
}
