import {
  DEFAULT_CONFIG,
  intervalById,
  SubscriptionManager,
  tradeEvent,
  type Candle,
  type DataQualityEvent,
  type Interval,
  type ProcessingOutcome,
  type ProcessingRecord,
  type ProcessorCounters,
  type SymbolMeta,
  type TradeEvent,
} from '../core/index.ts';
import { gaussian, generateCandles, mulberry32 } from '../data/synthetic.ts';

export type SingleScenario = 'duplicate' | 'out-of-order' | 'delayed' | 'missing-interval' | 'disconnect' | 'reconnect' | 'burst' | 'overlap';
export type CombinedScenario = 'delayed-reconnect' | 'duplicate-storm' | 'historical-conflict' | 'recovery-stress' | 'high-load';
export type ChaosScenario = SingleScenario | CombinedScenario;
export type LinkState = 'connected' | 'disconnected' | 'recovering';
export type DeliveryTag = 'live' | 'duplicate' | 'reordered' | 'delayed' | 'burst' | 'overlap';
export type ScenarioConfig = Readonly<Record<string, number>>;

export interface ScenarioParam {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly default: number;
  readonly hint: string;
}

export interface ScenarioInfo {
  readonly id: ChaosScenario;
  readonly label: string;
  readonly group: 'single' | 'combined';
  readonly params: readonly ScenarioParam[];
  readonly description: string;
  readonly expect: string;
  describe(config: ScenarioConfig): string;
  expectation(config: ScenarioConfig, intervalMs?: number): string;
}

const p = (key: string, label: string, unit: string, min: number, max: number, step: number, def: number, hint: string): ScenarioParam => ({ key, label, unit, min, max, step, default: def, hint });
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const lateWindowSec = (intervalMs: number) => (intervalMs * DEFAULT_CONFIG.maxLateBuckets) / 1000;

function scenario(
  id: ChaosScenario,
  label: string,
  group: 'single' | 'combined',
  params: readonly ScenarioParam[],
  describe: (c: ScenarioConfig) => string,
  expectation: (c: ScenarioConfig, intervalMs: number) => string,
): ScenarioInfo {
  const defaults = Object.fromEntries(params.map((x) => [x.key, x.default]));
  return {
    id,
    label,
    group,
    params,
    describe,
    expectation: (c, intervalMs = 60_000) => expectation(c, intervalMs),
    description: describe(defaults),
    expect: expectation(defaults, 60_000),
  };
}

export const SCENARIOS: readonly ScenarioInfo[] = [
  scenario(
    'duplicate',
    'Duplicate events',
    'single',
    [p('count', 'Trades re-sent', 'trades', 1, 50, 1, 6, 'How many of the most recently delivered trades are re-sent'), p('repeats', 'Copies of each', '×', 1, 10, 1, 2, 'How many times each trade is re-sent with its original ID')],
    (c) => `Re-sends the last ${c.count} delivered trades ${times(c.repeats)} each, with identical IDs.`,
    (c) => `${c.count * c.repeats} duplicates rejected; no candle changes.`,
  ),
  scenario(
    'out-of-order',
    'Out-of-order',
    'single',
    [p('holdSec', 'Hold window', 's', 2, 60, 1, 8, 'Stream seconds of trades held back before release'), p('percent', 'Shuffled', '%', 10, 100, 10, 100, 'Share of held trades whose positions are shuffled on release')],
    (c) => `Holds the next ${c.holdSec} seconds of trades, then delivers them with ${c.percent}% of them shuffled.`,
    () => 'Earlier trades update high, low and volume without moving the close backwards.',
  ),
  scenario(
    'delayed',
    'Delayed events',
    'single',
    [p('windowSec', 'Affected window', 's', 2, 120, 2, 20, 'Stream seconds of trades that are delayed'), p('delaySec', 'Delay', 's', 5, 240, 5, 45, 'How late each affected trade arrives')],
    (c) => `Delays the next ${c.windowSec} seconds of trades by ${c.delaySec} seconds, so they arrive after their candle has closed.`,
    (c, iv) => (c.delaySec + c.windowSec <= lateWindowSec(iv) ? 'Late updates are merged into closed candles inside the late-arrival window.' : `Trades older than the ${lateWindowSec(iv)}s late-arrival window are rejected, so the affected candles stay wrong until history repairs them.`),
  ),
  scenario(
    'missing-interval',
    'Missing interval',
    'single',
    [p('intervals', 'Intervals dropped', 'intervals', 1, 10, 1, 2, 'Full candle intervals whose trades are silently dropped')],
    (c) => `Silently drops ${c.intervals === 1 ? 'one full interval' : `${c.intervals} full intervals`} of trades, then requests the missing bars from history.`,
    () => 'The gap is detected and filled flat, then repaired from history.',
  ),
  scenario(
    'disconnect',
    'Disconnect',
    'single',
    [p('autoSec', 'Auto-reconnect after', 's', 0, 600, 10, 0, '0 keeps the link down until you run Reconnect')],
    (c) => (c.autoSec > 0 ? `Cuts the link for ${c.autoSec} seconds of stream time, then reconnects automatically.` : 'Cuts the link. Trades keep happening but nothing arrives until you reconnect.'),
    (c) => (c.autoSec > 0 ? 'A disconnect and a reconnect are recorded, and missed candles are rebuilt from history.' : 'Status changes to disconnected and a disconnect is recorded.'),
  ),
  scenario(
    'reconnect',
    'Reconnect',
    'single',
    [],
    () => 'Restores the link and backfills every interval missed while offline.',
    () => 'Missed candles are rebuilt from history and the chart matches the source again.',
  ),
  scenario(
    'burst',
    'Rapid burst',
    'single',
    [p('size', 'Burst size', 'trades', 100, 50_000, 100, 2000, 'Trades delivered in one batch'), p('windowMs', 'Spread over', 'ms', 100, 10_000, 100, 1000, 'Stream time the burst trades are spread across')],
    (c) => `Fires ${c.size.toLocaleString('en-US')} trades within ${c.windowMs >= 1000 ? `${c.windowMs / 1000} second${c.windowMs === 1000 ? '' : 's'}` : `${c.windowMs} ms`} of stream time.`,
    () => 'All trades are processed in one batch with a measured processing time.',
  ),
  scenario(
    'overlap',
    'History/live overlap',
    'single',
    [p('candles', 'History candles', 'candles', 2, 30, 1, 6, 'Most recent candles reloaded from history'), p('replay', 'Live trades replayed', 'trades', 1, 100, 1, 20, 'Recent live trades re-delivered after the history load')],
    (c) => `Loads history over the last ${c.candles} candles, then replays ${c.replay} live trades that the history already covers.`,
    () => 'History becomes authoritative; the overlapping live trades are marked superseded.',
  ),
  scenario(
    'delayed-reconnect',
    'Delayed reconnection',
    'combined',
    [p('delaySec', 'Delay', 's', 5, 120, 5, 45, 'How late trades in the 20-second window arrive'), p('offlineSec', 'Offline for', 's', 5, 300, 5, 30, 'Stream seconds the link stays down')],
    (c) => `Delays 20 seconds of trades by ${c.delaySec}s, cuts the link 10 seconds later for ${c.offlineSec}s, then reconnects and backfills.`,
    () => 'Trades lost in flight are recovered by the backfill; late arrivals after it are superseded or merged.',
  ),
  scenario(
    'duplicate-storm',
    'Duplicate storm',
    'combined',
    [p('size', 'Burst size', 'trades', 500, 50_000, 500, 5000, 'Original trades in the burst'), p('dupPercent', 'Duplicated', '%', 1, 100, 1, 20, 'Share of burst trades re-sent later in the same batch')],
    (c) => `Fires ${c.size.toLocaleString('en-US')} trades in one second with ${c.dupPercent}% of them re-sent at random later positions in the same batch.`,
    () => 'Every injected copy is rejected as a duplicate; candles equal the source.',
  ),
  scenario(
    'historical-conflict',
    'Historical conflict',
    'combined',
    [p('candles', 'History candles', 'candles', 2, 30, 1, 6, 'Most recent candles reloaded from history'), p('conflictBps', 'Conflict', 'bps', 1, 500, 1, 25, 'How far the history close differs from what live trades built')],
    (c) => `Reloads the last ${c.candles} candles from a history source whose closed-candle values differ by ${c.conflictBps} bps from the live build, then replays 20 covered live trades.`,
    () => 'History is authoritative: closed candles take the history values and covered live trades are superseded.',
  ),
  scenario(
    'recovery-stress',
    'Recovery stress',
    'combined',
    [p('oooPercent', 'Shuffled', '%', 10, 100, 10, 50, 'Share of 8 seconds of held trades that are shuffled'), p('intervals', 'Intervals dropped', 'intervals', 1, 5, 1, 1, 'Full intervals dropped after the reordering'), p('offlineSec', 'Offline for', 's', 5, 300, 5, 20, 'Stream seconds the link stays down after the gap repair')],
    (c) => `Reorders 8 seconds of trades (${c.oooPercent}% shuffled), drops ${c.intervals} interval${c.intervals === 1 ? '' : 's'}, then disconnects for ${c.offlineSec}s and reconnects.`,
    () => 'Each failure is absorbed in turn; after the reconnect backfill the chart matches the source again.',
  ),
  scenario(
    'high-load',
    'High-load recovery',
    'combined',
    [p('size', 'Burst size', 'trades', 1000, 100_000, 1000, 20_000, 'Trades delivered in one batch')],
    (c) => `Fires ${c.size.toLocaleString('en-US')} trades in one second, measures processing time and backlog, then checks the candles against the source.`,
    () => 'The whole batch is processed in one pass and the candles match the source immediately after.',
  ),
];

export function scenarioInfo(id: ChaosScenario): ScenarioInfo {
  return SCENARIOS.find((s) => s.id === id)!;
}

export function defaultConfig(id: ChaosScenario): ScenarioConfig {
  return Object.fromEntries(scenarioInfo(id).params.map((x) => [x.key, x.default]));
}

export function normalizeConfig(id: ChaosScenario, config: Partial<Record<string, number>> = {}): ScenarioConfig {
  const out: Record<string, number> = {};
  for (const x of scenarioInfo(id).params) {
    const v = Number(config[x.key]);
    out[x.key] = Number.isFinite(v) ? Math.min(x.max, Math.max(x.min, Math.round(v / x.step) * x.step)) : x.default;
  }
  return out;
}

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

export interface CandleComparison {
  readonly time: number;
  readonly expected: Candle | null;
  readonly actual: Candle | null;
  readonly open: boolean;
  readonly fields: readonly ('open' | 'high' | 'low' | 'close' | 'volume' | 'missing')[];
}

export interface RunMetrics {
  generated: number;
  received: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  late: number;
  outOfOrder: number;
  superseded: number;
  gaps: number;
  corrections: number;
  candlesAffected: number;
  candlesDiffering: number;
  lost: number;
  backfilledBars: number;
  processingMs: number;
  throughput: number | null;
  maxBacklog: number;
  errors: number;
  recoveryMs: number | null;
}

export type MetricKey = keyof RunMetrics;

export const METRIC_DEFS: readonly { readonly key: MetricKey; readonly label: string; readonly definition: string }[] = [
  { key: 'generated', label: 'Events generated', definition: 'Synthetic trades created by the test source during the run, including ones later lost in transit.' },
  { key: 'received', label: 'Events received', definition: 'Events that reached the engine (trades plus history bars), counted by the engine itself.' },
  { key: 'accepted', label: 'Events accepted', definition: 'Received events that changed or confirmed a candle.' },
  { key: 'rejected', label: 'Events rejected', definition: 'Events refused as invalid or older than the late-arrival window.' },
  { key: 'duplicates', label: 'Duplicates detected', definition: 'Events refused because an event with the same ID was already processed.' },
  { key: 'late', label: 'Late events', definition: 'Trades merged into an already-closed candle inside the late-arrival window.' },
  { key: 'outOfOrder', label: 'Out-of-order events', definition: 'Trades older than the newest trade already applied to the same live candle.' },
  { key: 'superseded', label: 'Superseded events', definition: 'Live trades ignored because history already covers their candle.' },
  { key: 'gaps', label: 'Missing intervals', definition: 'Intervals the engine found with no data between consecutive candles.' },
  { key: 'corrections', label: 'Corrections applied', definition: 'Candle revisions plus history reconciliations made by the engine.' },
  { key: 'candlesAffected', label: 'Candles affected', definition: 'Candles whose stored values differ between the start and the end of the run.' },
  { key: 'candlesDiffering', label: 'Candles differing', definition: 'Closed candles that do not equal the source ground truth when the run settles.' },
  { key: 'lost', label: 'Lost in transit', definition: 'Generated or injected events dropped by the simulated network before reaching the engine.' },
  { key: 'backfilledBars', label: 'Backfilled bars', definition: 'Candles reloaded from synthetic history to repair gaps, reconnects or overlaps.' },
  { key: 'processingMs', label: 'Processing time', definition: 'Wall-clock milliseconds spent inside the engine handling this run’s deliveries and history loads.' },
  { key: 'throughput', label: 'Throughput', definition: 'Events received divided by processing time, in events per second.' },
  { key: 'maxBacklog', label: 'Maximum backlog', definition: 'Most events waiting in the simulated network (queued, held or delayed) at any point in the run.' },
  { key: 'errors', label: 'Processing errors', definition: 'Exceptions thrown by the engine while handling this run’s events.' },
  { key: 'recoveryMs', label: 'Recovery duration', definition: 'Stream time from the run’s start until every closed candle equals the source again; empty if it never did.' },
];

export type RecoveryState = 'pending' | 'recovered' | 'unrecovered' | 'failed';

export interface ScenarioRun {
  readonly id: number;
  readonly scenario: ChaosScenario;
  readonly label: string;
  readonly config: ScenarioConfig;
  readonly seed: number;
  readonly experiment: number;
  readonly tick: number;
  readonly auxiliary: boolean;
  readonly startedAt: number;
  phase: 'running' | 'settled' | 'failed';
  settledAt: number | null;
  readonly before: Snapshot;
  after: Snapshot | null;
  changes: CandleChange[];
  readonly notes: string[];
  readonly actions: { readonly at: number; readonly text: string }[];
  error: string | null;
  stopped: boolean;
  outcomes: Partial<Record<ProcessingOutcome, number>>;
  maxBacklog: number;
  metrics: RunMetrics | null;
  compare: CandleComparison[];
  recovery: RecoveryState;
  recoveryMs: number | null;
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
  errors: number;
  processingMs: number;
}

export type EntryKind = 'normal' | 'injected' | 'delayed' | 'link' | 'reconcile' | 'revision' | 'rejected' | 'recovered' | 'error';

export interface ChaosEntry {
  readonly id: number;
  readonly at: number;
  readonly kind: EntryKind;
  readonly label: string;
  readonly runId: number | null;
  readonly seq?: number;
  readonly eventId?: string | null;
  readonly eventTime?: number;
  readonly candleTime?: number | null;
  readonly tag?: DeliveryTag;
  readonly outcome?: ProcessingOutcome;
  readonly delayMs?: number;
  readonly price?: number;
}

export interface ChaosEvents {
  delivered: readonly DeliveredEvent[];
  run: ScenarioRun;
  link: LinkState;
  tick: number;
  reset: number;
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

type ScriptItem = { readonly tick: number; readonly kind: 'run'; readonly scenario: ChaosScenario; readonly config: ScenarioConfig } | { readonly tick: number; readonly kind: 'rate'; readonly rate: number } | { readonly tick: number; readonly kind: 'stop' };

interface Step {
  readonly at: number;
  readonly run: ScenarioRun;
  readonly reconnect: boolean;
  readonly fn: () => void;
}

interface RunStart {
  readonly stats: ChaosStats;
  readonly prelude: readonly ScriptItem[];
}

const EMPTY_STATS = (): ChaosStats => ({ generated: 0, delivered: 0, lost: 0, injectedDuplicates: 0, reordered: 0, delayed: 0, burst: 0, backfilledBars: 0, disconnects: 0, reconnects: 0, lastBurstMs: null, errors: 0, processingMs: 0 });
const MAX_ENTRIES = 4000;
const LOG_BATCH_LIMIT = 400;

export class ChaosLab {
  readonly interval: Interval;
  readonly stats: ChaosStats = EMPTY_STATS();
  private readonly target: ChaosTarget;
  private readonly subs = new SubscriptionManager<ChaosEvents>();
  private readonly tickMs: number;
  private readonly simStepMs: number;
  private readonly perfNow: () => number;
  private readonly startTime: number;
  private readonly historyBars: number;
  private readonly truth = new Map<number, Candle>();
  private readonly truthLast = new Map<number, number>();
  private readonly starts = new WeakMap<ScenarioRun, RunStart>();
  private rand: () => number;
  private seedValue: number;
  private experimentId = 1;
  private tickCount = 0;
  private script: ScriptItem[] = [];
  private replaying = false;
  private outbox: Pending[] = [];
  private recent: TradeEvent[] = [];
  private runs: ScenarioRun[] = [];
  private active = new Map<ScenarioRun, () => boolean>();
  private recovering = new Set<ScenarioRun>();
  private steps: Step[] = [];
  private log: ChaosEntry[] = [];
  private entrySeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private price = 1000;
  private rateValue = 1;
  private seq = 0;
  private order = 0;
  private runId = 0;
  private holdUntil = 0;
  private holdPercent = 100;
  private holdBatch: TradeEvent[] = [];
  private delayUntil = 0;
  private delayMs = 45_000;
  private dropFrom = 0;
  private dropUntil = 0;
  private repairAt: number | null = null;
  private offlineSince: number | null = null;
  private lostFrom: number | null = null;
  private linkState: LinkState = 'connected';
  simNow = 0;

  constructor(target: ChaosTarget, options: ChaosOptions = {}) {
    this.target = target;
    this.interval = options.interval ?? intervalById('1min');
    this.tickMs = options.tickMs ?? 100;
    this.simStepMs = options.simStepMs ?? 2000;
    this.seedValue = options.seed ?? 42;
    this.rand = mulberry32(this.seedValue);
    this.perfNow = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.startTime = options.startTime ?? Date.now();
    this.historyBars = options.history ?? 90;
    this.init();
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

  get seed(): number {
    return this.seedValue;
  }

  get experiment(): number {
    return this.experimentId;
  }

  get ticks(): number {
    return this.tickCount;
  }

  get rate(): number {
    return this.rateValue;
  }

  get speed(): number {
    return this.simStepMs / this.tickMs;
  }

  get entries(): readonly ChaosEntry[] {
    return this.log;
  }

  get activeRun(): ScenarioRun | null {
    let last: ScenarioRun | null = null;
    for (const r of this.active.keys()) if (!last || r.id > last.id) last = r;
    return last;
  }

  on<K extends keyof ChaosEvents>(type: K, handler: (payload: ChaosEvents[K]) => void): () => void {
    return this.subs.on(type, handler);
  }

  truthCandle(time: number): Candle | undefined {
    return this.truth.get(time);
  }

  currentBucket(): number {
    return Math.floor(this.simNow / this.interval.ms) * this.interval.ms;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  pause(): void {
    this.stop();
  }

  resume(): void {
    this.start();
  }

  setRate(rate: number): void {
    const r = Math.min(10, Math.max(1, Math.round(rate)));
    if (r === this.rateValue) return;
    this.rateValue = r;
    this.script.push({ tick: this.tickCount, kind: 'rate', rate: r });
  }

  mismatches(): number {
    return this.mismatchedTimes().length;
  }

  mismatchedTimes(): number[] {
    const current = this.currentBucket();
    const out: number[] = [];
    const engine = new Map(this.target.getAllCandles().map((c) => [c.time, c]));
    for (const [time, t] of this.truth) {
      if (time >= current) continue;
      const c = engine.get(time);
      if (!c || !same(c, t)) out.push(time);
    }
    return out.sort((a, b) => a - b);
  }

  compareCandle(time: number): CandleComparison {
    const expected = this.truth.get(time) ?? null;
    const actual = this.target.getAllCandles().find((c) => c.time === time) ?? null;
    return { time, expected, actual, open: time >= this.currentBucket(), fields: diffFields(expected, actual) };
  }

  entriesFor(runId: number): ChaosEntry[] {
    return this.log.filter((e) => e.runId === runId);
  }

  available(scenario: ChaosScenario): string | null {
    if (scenario === 'reconnect') {
      if (this.linkState !== 'disconnected') return 'The link is already connected.';
      for (const r of this.active.keys()) if (r.phase === 'running' && r.scenario !== 'disconnect') return `#${r.id} ${r.label} is still running. Stop it or wait for it to settle.`;
      return null;
    }
    if (this.linkState !== 'connected') return 'Reconnect first.';
    for (const r of this.active.keys()) if (r.phase === 'running') return `#${r.id} ${r.label} is still running. Stop it or wait for it to settle.`;
    if (scenario === 'out-of-order' && this.holdUntil > this.simNow) return 'Already reordering.';
    if (scenario === 'delayed' && this.delayUntil > this.simNow) return 'Already delaying.';
    if (scenario === 'missing-interval' && (this.dropUntil > this.simNow || this.repairAt !== null)) return 'A gap is already being simulated.';
    return null;
  }

  run(scenario: ChaosScenario, config?: Partial<Record<string, number>>): ScenarioRun {
    const info = scenarioInfo(scenario);
    const cfg = normalizeConfig(scenario, config);
    const run: ScenarioRun = {
      id: ++this.runId,
      scenario,
      label: info.label,
      config: cfg,
      seed: this.seedValue,
      experiment: this.experimentId,
      tick: this.tickCount,
      auxiliary: this.replaying,
      startedAt: this.simNow,
      phase: 'running',
      settledAt: null,
      before: this.snapshot(),
      after: null,
      changes: [],
      notes: [],
      actions: [],
      error: null,
      stopped: false,
      outcomes: {},
      maxBacklog: this.queued,
      metrics: null,
      compare: [],
      recovery: 'pending',
      recoveryMs: null,
    };
    this.starts.set(run, { stats: { ...this.stats }, prelude: [...this.script] });
    this.runs.push(run);
    if (this.runs.length > 60) this.runs.shift();
    const blocked = this.available(scenario);
    if (blocked) {
      run.phase = 'failed';
      run.error = blocked;
      run.recovery = 'failed';
      this.subs.emit('run', run);
      return run;
    }
    this.script.push({ tick: this.tickCount, kind: 'run', scenario, config: cfg });
    this.active.set(run, () => false);
    this.entry({ kind: 'injected', label: `Run #${run.id} ${info.label}: ${info.describe(cfg)}`, runId: run.id });
    const step = this.simStepMs;
    switch (scenario) {
      case 'duplicate':
        this.injectDuplicates(run, cfg.count, cfg.repeats);
        this.active.set(run, () => this.outbox.some((x) => x.tag === 'duplicate'));
        break;
      case 'out-of-order':
        this.startHold(run, cfg.holdSec * 1000, cfg.percent);
        this.active.set(run, () => this.holdUntil > this.simNow || this.holdBatch.length > 0 || this.outbox.some((x) => x.tag === 'reordered'));
        break;
      case 'delayed':
        this.startDelay(run, cfg.windowSec * 1000, cfg.delaySec * 1000);
        this.active.set(run, () => this.delayUntil > this.simNow || this.outbox.some((x) => x.tag === 'delayed'));
        break;
      case 'missing-interval':
        this.startDrop(run, cfg.intervals);
        this.active.set(run, () => this.repairAt !== null);
        break;
      case 'disconnect':
        this.disconnect(run);
        if (cfg.autoSec > 0) this.schedule(run, this.simNow + cfg.autoSec * 1000, true, () => this.reconnect(run));
        this.active.set(run, () => this.linkState !== 'connected' || this.hasSteps(run));
        break;
      case 'reconnect':
        this.reconnect(run);
        break;
      case 'burst':
        this.fireBurst(run, cfg.size, cfg.windowMs, 0);
        break;
      case 'overlap':
        this.overlapHistory(run, cfg.candles, cfg.replay, 0);
        this.active.set(run, () => this.outbox.some((x) => x.tag === 'overlap'));
        break;
      case 'delayed-reconnect': {
        this.startDelay(run, 20_000, cfg.delaySec * 1000);
        const cut = this.simNow + 5 * step;
        this.schedule(run, cut, false, () => this.disconnect(run));
        this.schedule(run, cut + cfg.offlineSec * 1000, true, () => this.reconnect(run));
        this.active.set(run, () => this.hasSteps(run) || this.delayUntil > this.simNow || this.outbox.some((x) => x.tag === 'delayed') || this.linkState !== 'connected');
        break;
      }
      case 'duplicate-storm':
        this.fireBurst(run, cfg.size, 1000, cfg.dupPercent);
        break;
      case 'historical-conflict':
        this.overlapHistory(run, cfg.candles, 20, cfg.conflictBps);
        this.active.set(run, () => this.outbox.some((x) => x.tag === 'overlap'));
        break;
      case 'recovery-stress': {
        this.startHold(run, 8000, cfg.oooPercent);
        this.startDrop(run, cfg.intervals);
        const cut = (this.repairAt ?? this.simNow) + 2 * step;
        this.schedule(run, cut, false, () => this.disconnect(run));
        this.schedule(run, cut + cfg.offlineSec * 1000, true, () => this.reconnect(run));
        this.active.set(run, () => this.hasSteps(run) || this.holdUntil > this.simNow || this.holdBatch.length > 0 || this.outbox.some((x) => x.tag === 'reordered') || this.repairAt !== null || this.linkState !== 'connected');
        break;
      }
      case 'high-load':
        this.fireBurst(run, cfg.size, 1000, 0);
        break;
    }
    run.maxBacklog = Math.max(run.maxBacklog, this.queued);
    this.subs.emit('run', run);
    this.settle();
    return run;
  }

  stopRun(): ScenarioRun | null {
    const run = this.activeRun;
    if (!run || run.phase !== 'running') return null;
    this.script.push({ tick: this.tickCount, kind: 'stop' });
    this.abort(run);
    return run;
  }

  reset(seed: number = this.seedValue): void {
    this.seedValue = seed >>> 0 || 1;
    this.rand = mulberry32(this.seedValue);
    this.experimentId++;
    for (const r of this.active.keys()) {
      r.phase = 'failed';
      r.error = 'Experiment was reset before this run settled.';
      r.recovery = 'failed';
    }
    for (const r of this.recovering) r.recovery = 'unrecovered';
    this.init();
    this.subs.emit('reset', this.experimentId);
  }

  replay(runId: number): ScenarioRun | null {
    const original = this.runs.find((r) => r.id === runId);
    const start = original && this.starts.get(original);
    if (!original || !start || original.error) return null;
    const wasRunning = this.running;
    this.stop();
    this.reset(original.seed);
    this.replaying = true;
    try {
      let i = 0;
      for (;;) {
        while (i < start.prelude.length && start.prelude[i].tick === this.tickCount) this.apply(start.prelude[i++]);
        if (this.tickCount >= original.tick) break;
        this.tick();
      }
    } finally {
      this.replaying = false;
    }
    const run = this.run(original.scenario, original.config);
    if (wasRunning) this.start();
    return run;
  }

  tick(): void {
    const from = this.simNow;
    this.simNow += this.simStepMs;
    this.tickCount++;
    const n = (1 + Math.floor(this.rand() * 3)) * this.rateValue;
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
        this.enqueue(e, e.eventTime + this.delayMs, 'delayed');
        this.stats.delayed++;
        continue;
      }
      this.enqueue(e, e.eventTime, 'live');
    }
    this.runSteps();
    if (this.holdBatch.length && this.holdUntil <= this.simNow) this.releaseHold(true);
    if (this.repairAt !== null && this.simNow >= this.repairAt) this.repair();
    for (const r of this.active.keys()) r.maxBacklog = Math.max(r.maxBacklog, this.queued);
    this.flush();
    this.settle();
    this.checkRecovery();
    this.subs.emit('tick', this.simNow);
  }

  destroy(): void {
    this.stop();
    this.subs.clear();
    this.outbox = [];
    this.active.clear();
    this.recovering.clear();
    this.steps = [];
    this.log = [];
  }

  private init(): void {
    this.truth.clear();
    this.truthLast.clear();
    this.outbox = [];
    this.recent = [];
    this.active.clear();
    this.recovering.clear();
    this.steps = [];
    this.log = [];
    this.script = [];
    this.tickCount = 0;
    this.rateValue = 1;
    this.seq = 0;
    this.order = 0;
    this.holdUntil = 0;
    this.holdPercent = 100;
    this.holdBatch = [];
    this.delayUntil = 0;
    this.delayMs = 45_000;
    this.dropFrom = 0;
    this.dropUntil = 0;
    this.repairAt = null;
    this.offlineSince = null;
    this.lostFrom = null;
    this.linkState = 'connected';
    Object.assign(this.stats, EMPTY_STATS());
    this.simNow = Math.floor(this.startTime / this.interval.ms) * this.interval.ms + 1;
    const seedBars = generateCandles({ interval: this.interval, count: this.historyBars, endTime: this.simNow - this.interval.ms, seed: this.seedValue, startPrice: 1000 });
    for (const c of seedBars) this.truth.set(c.time, c);
    this.price = seedBars.at(-1)?.close ?? 1000;
    this.target.setSeries(CHAOS_META, this.interval, seedBars, { asOf: this.simNow - 1 });
  }

  private apply(item: ScriptItem): void {
    if (item.kind === 'run') this.run(item.scenario, item.config);
    else if (item.kind === 'rate') this.setRate(item.rate);
    else this.stopRun();
  }

  private schedule(run: ScenarioRun, at: number, reconnect: boolean, fn: () => void): void {
    this.steps.push({ at, run, reconnect, fn });
    this.steps.sort((a, b) => a.at - b.at);
  }

  private hasSteps(run: ScenarioRun): boolean {
    return this.steps.some((s) => s.run === run);
  }

  private runSteps(): void {
    while (this.steps.length && this.steps[0].at <= this.simNow) this.steps.shift()!.fn();
  }

  private action(run: ScenarioRun, text: string): void {
    run.actions.push({ at: this.simNow, text });
  }

  private injectDuplicates(run: ScenarioRun, count: number, repeats: number): void {
    const last = this.recent.slice(-count);
    for (let k = 0; k < repeats; k++) for (const e of last) this.enqueue(e, this.simNow, 'duplicate');
    this.stats.injectedDuplicates += last.length * repeats;
    run.notes.push(`Re-sent ${last.length} trades ${times(repeats)} with their original IDs.`);
  }

  private startHold(run: ScenarioRun, ms: number, percent: number): void {
    this.holdUntil = this.simNow + ms;
    this.holdPercent = percent;
    run.notes.push(`Holding ${ms / 1000} seconds of trades, then releasing them with ${percent}% shuffled.`);
  }

  private releaseHold(shuffle: boolean): void {
    const batch = this.holdBatch;
    this.holdBatch = [];
    if (shuffle) {
      const picked = batch.map((_, i) => i).filter(() => this.rand() * 100 < this.holdPercent);
      const values = picked.map((i) => batch[i]);
      for (let i = values.length - 1; i > 0; i--) {
        const j = Math.floor(this.rand() * (i + 1));
        [values[i], values[j]] = [values[j], values[i]];
      }
      picked.forEach((idx, k) => (batch[idx] = values[k]));
    }
    for (const e of batch) this.enqueue(e, this.simNow, 'reordered');
    this.stats.reordered += batch.length;
  }

  private startDelay(run: ScenarioRun, windowMs: number, delayMs: number): void {
    this.delayUntil = this.simNow + windowMs;
    this.delayMs = delayMs;
    run.notes.push(`Trades for the next ${windowMs / 1000} seconds arrive ${delayMs / 1000} seconds late.`);
  }

  private startDrop(run: ScenarioRun, intervals: number): void {
    const next = this.currentBucket() + this.interval.ms;
    this.dropFrom = next;
    this.dropUntil = next + intervals * this.interval.ms;
    this.repairAt = this.dropUntil + this.interval.ms / 2;
    run.notes.push(`Dropping every trade for the next ${intervals === 1 ? 'full interval' : `${intervals} full intervals`}.`);
  }

  private repair(): void {
    const bars = [...this.truth.values()].filter((c) => c.time >= this.dropFrom - this.interval.ms && c.time < this.dropUntil).sort((a, b) => a.time - b.time);
    this.loadBars(bars, this.dropUntil - 1, `Repaired ${bars.length} candles around the missing interval from history`);
    this.target.logQuality({ kind: 'reconciliation', symbol: CHAOS_META.symbol, candleTime: this.dropFrom, at: this.simNow, detail: `Repaired ${bars.length} candles around the missing interval from history` });
    this.repairAt = null;
  }

  private disconnect(run: ScenarioRun): void {
    this.linkState = 'disconnected';
    this.offlineSince = this.simNow;
    this.lostFrom = null;
    this.stats.disconnects++;
    this.target.logQuality({ kind: 'disconnect', symbol: CHAOS_META.symbol, candleTime: null, at: this.simNow, detail: 'Chaos Lab cut the test stream link' });
    run.notes.push('Link cut. Trades keep happening at the source but are lost in transit.');
    this.action(run, 'Link cut');
    this.entry({ kind: 'link', label: 'Link disconnected', runId: run.id });
    this.subs.emit('link', this.linkState);
  }

  private reconnect(run: ScenarioRun): void {
    this.linkState = 'recovering';
    this.subs.emit('link', this.linkState);
    const since = Math.min(this.offlineSince ?? this.simNow, this.lostFrom ?? Number.POSITIVE_INFINITY);
    const downMs = this.simNow - (this.offlineSince ?? this.simNow);
    const firstMissing = Math.floor(since / this.interval.ms) * this.interval.ms;
    const bars = [...this.truth.values()].filter((c) => c.time >= firstMissing && c.time <= this.simNow).sort((a, b) => a.time - b.time);
    this.target.logQuality({ kind: 'reconnect', symbol: CHAOS_META.symbol, candleTime: null, at: this.simNow, detail: `Test stream restored after ${Math.round(downMs / 1000)}s of stream time; backfilling ${bars.length} candles` });
    this.entry({ kind: 'link', label: `Link restored after ${Math.round(downMs / 1000)}s offline`, runId: run.id });
    this.loadBars(bars, this.simNow, `Backfilled ${bars.length} candles after reconnecting`);
    this.stats.reconnects++;
    this.offlineSince = null;
    this.lostFrom = null;
    this.linkState = 'connected';
    run.notes.push(`Backfilled ${bars.length} candles covering ${Math.round(downMs / 1000)}s offline.`);
    this.subs.emit('link', this.linkState);
  }

  private fireBurst(run: ScenarioRun, size: number, windowMs: number, dupPercent: number): void {
    const base = this.simNow;
    const originals: TradeEvent[] = [];
    for (let k = 0; k < size; k++) originals.push(this.generate(base + Math.floor((k / size) * (windowMs - 1)), 0.00004));
    const keyed: { key: number; item: Pending }[] = originals.map((e, k) => ({ key: k, item: { event: e, deliverAt: base, tag: 'burst', order: this.order++ } }));
    let dups = 0;
    if (dupPercent > 0)
      originals.forEach((e, k) => {
        if (this.rand() * 100 >= dupPercent) return;
        dups++;
        keyed.push({ key: k + 0.5 + this.rand() * (size - k), item: { event: e, deliverAt: base, tag: 'duplicate', order: this.order++ } });
      });
    keyed.sort((a, b) => a.key - b.key);
    this.simNow = base + windowMs;
    this.stats.injectedDuplicates += dups;
    run.maxBacklog = Math.max(run.maxBacklog, keyed.length);
    const t0 = this.perfNow();
    const delivered = this.deliver(keyed.map((k) => k.item));
    this.stats.lastBurstMs = this.perfNow() - t0;
    this.stats.burst += size;
    run.notes.push(`Processed ${delivered} trades in ${this.stats.lastBurstMs.toFixed(1)} ms (${Math.round(delivered / Math.max(0.001, this.stats.lastBurstMs / 1000)).toLocaleString('en-US')} events/s).`);
    if (dups) run.notes.push(`Injected ${dups} duplicate copies at random later positions in the batch.`);
  }

  private overlapHistory(run: ScenarioRun, candles: number, replayCount: number, conflictBps: number): void {
    const current = this.currentBucket();
    const bars = [...this.truth.values()].filter((c) => c.time >= current - (candles - 1) * this.interval.ms && c.time <= current).sort((a, b) => a.time - b.time);
    const loaded = conflictBps
      ? bars.map((c) => {
          if (c.time >= current) return c;
          const close = Math.round(c.close * (1 + conflictBps / 10_000) * 100) / 100;
          const bar = { ...c, close, high: Math.max(c.high, close) };
          this.truth.set(c.time, bar);
          return bar;
        })
      : bars;
    const replay = this.recent.slice(-replayCount);
    this.loadBars(loaded, this.simNow, conflictBps ? `Loaded ${loaded.length} conflicting history candles (closed closes +${conflictBps} bps)` : `Loaded ${loaded.length} history candles over live data`);
    for (const e of replay) this.enqueue(tradeEvent(e.symbol, e.source, e.eventTime, this.simNow, e.price, e.volume, `${e.id}-mirror`), this.simNow, 'overlap');
    run.notes.push(`Loaded ${bars.length} historical candles as of now, then replayed ${replay.length} live trades they already include.`);
    if (conflictBps) run.notes.push(`History closes for ${loaded.filter((c) => c.time < current).length} closed candles differ from the live build by +${conflictBps} bps; history is treated as authoritative.`);
  }

  private abort(run: ScenarioRun): void {
    run.stopped = true;
    run.notes.push('Stopped by user; remaining faults were cancelled and recovery started.');
    this.action(run, 'Stopped by user');
    const reconnectPending = this.steps.some((s) => s.run === run && s.reconnect);
    this.steps = this.steps.filter((s) => s.run !== run);
    if (this.holdUntil > this.simNow || this.holdBatch.length) {
      this.holdUntil = 0;
      if (this.holdBatch.length) this.releaseHold(false);
    }
    if (this.delayUntil > this.simNow || this.outbox.some((x) => x.tag === 'delayed')) {
      this.delayUntil = 0;
      this.outbox = this.outbox.map((x) => (x.tag === 'delayed' ? { ...x, deliverAt: this.simNow } : x));
    }
    if (this.dropFrom > this.simNow) {
      this.dropFrom = 0;
      this.dropUntil = 0;
      this.repairAt = null;
    } else if (this.dropUntil > this.simNow || this.repairAt !== null) {
      this.dropUntil = Math.min(this.dropUntil, this.currentBucket() + this.interval.ms);
      this.repairAt = this.simNow;
      this.repair();
    }
    if (this.linkState === 'disconnected' && (reconnectPending || run.scenario === 'disconnect')) this.reconnect(run);
    this.flush();
    this.settle();
    this.subs.emit('run', run);
  }

  private loadBars(bars: readonly Candle[], asOf: number, text: string): void {
    const t0 = this.perfNow();
    let records: readonly ProcessingRecord[] = [];
    try {
      records = this.target.loadHistory(bars, { asOf, reconcile: true, source: 'synthetic' });
    } catch (err) {
      this.fail(err);
    }
    this.stats.processingMs += this.perfNow() - t0;
    this.stats.backfilledBars += bars.length;
    const runId = this.activeRun?.id ?? null;
    for (const r of this.active.keys()) this.action(r, text);
    this.tally(records);
    this.entry({ kind: 'reconcile', label: text, runId, candleTime: bars[0]?.time ?? null });
    let revisions = 0;
    for (const r of records) {
      if (!r.before || !r.after || same(r.before, r.after) || revisions >= 50) continue;
      revisions++;
      this.entry({ kind: 'revision', label: `Candle revised by history (${r.outcome})`, runId, seq: r.seq, candleTime: r.candleTime, outcome: r.outcome, eventTime: r.event.eventTime });
    }
  }

  private fail(err: unknown): void {
    this.stats.errors++;
    this.entry({ kind: 'error', label: `Engine error: ${err instanceof Error ? err.message : String(err)}`, runId: this.activeRun?.id ?? null });
  }

  private tally(records: readonly ProcessingRecord[]): void {
    if (!this.active.size || !records.length) return;
    const counts: Partial<Record<ProcessingOutcome, number>> = {};
    for (const r of records) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
    for (const run of this.active.keys()) for (const [k, v] of Object.entries(counts) as [ProcessingOutcome, number][]) run.outcomes[k] = (run.outcomes[k] ?? 0) + v;
  }

  private entry(e: Omit<ChaosEntry, 'id' | 'at'> & { at?: number }): void {
    this.log.push({ ...e, id: ++this.entrySeq, at: e.at ?? this.simNow });
    if (this.log.length > MAX_ENTRIES + 500) this.log.splice(0, this.log.length - MAX_ENTRIES);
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
    const due = this.outbox.filter((x) => x.deliverAt <= this.simNow);
    if (!due.length) return;
    this.outbox = this.outbox.filter((x) => x.deliverAt > this.simNow);
    due.sort((a, b) => a.deliverAt - b.deliverAt || a.order - b.order);
    this.deliver(due);
  }

  private deliver(items: readonly Pending[]): number {
    if (this.linkState !== 'connected') {
      this.stats.lost += items.length;
      for (const x of items) this.lostFrom = Math.min(this.lostFrom ?? Number.POSITIVE_INFINITY, x.event.eventTime);
      return 0;
    }
    const events = items.map((x) => (x.event.arrivalTime === this.simNow ? x.event : tradeEvent(x.event.symbol, x.event.source, x.event.eventTime, this.simNow, x.event.price, x.event.volume, x.event.id)));
    const t0 = this.perfNow();
    let records: readonly ProcessingRecord[];
    try {
      records = this.target.pushEvents(events);
    } catch (err) {
      this.stats.processingMs += this.perfNow() - t0;
      this.fail(err);
      return 0;
    }
    this.stats.processingMs += this.perfNow() - t0;
    this.stats.delivered += events.length;
    events.forEach((e, i) => {
      if (items[i].tag !== 'duplicate' && items[i].tag !== 'overlap') this.recent.push(e);
    });
    if (this.recent.length > 200) this.recent.splice(0, this.recent.length - 200);
    this.tally(records);
    this.logDelivered(items, events, records);
    this.subs.emit(
      'delivered',
      records.map((record, i) => ({ event: events[i], tag: items[i].tag, record })),
    );
    return events.length;
  }

  private logDelivered(items: readonly Pending[], events: readonly TradeEvent[], records: readonly ProcessingRecord[]): void {
    const runId = this.activeRun?.id ?? null;
    const big = records.length > LOG_BATCH_LIMIT;
    if (big) {
      const counts = new Map<ProcessingOutcome, number>();
      for (const r of records) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
      this.entry({ kind: 'injected', label: `Batch of ${records.length.toLocaleString('en-US')} events: ${[...counts].map(([k, v]) => `${v.toLocaleString('en-US')} ${k}`).join(', ')}`, runId });
    }
    let extra = 0;
    records.forEach((r, i) => {
      const tag = items[i].tag;
      const kind: EntryKind = r.outcome === 'rejected' ? 'rejected' : r.outcome === 'revised' ? 'revision' : tag === 'delayed' ? 'delayed' : tag === 'live' ? 'normal' : 'injected';
      if (big && (r.outcome === 'created' || r.outcome === 'updated' || r.outcome === 'unchanged' || extra++ >= 100)) return;
      const e = events[i];
      this.entry({ kind, label: `${tag} trade · ${r.outcome}`, runId, seq: r.seq, eventId: e.id, eventTime: e.eventTime, candleTime: r.candleTime, tag, outcome: r.outcome, delayMs: e.arrivalTime - e.eventTime, price: e.price });
    });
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
      const wrong = this.mismatchedTimes();
      const times = [...new Set([...run.changes.map((c) => c.time), ...wrong])].sort((a, b) => a - b).slice(-40);
      run.compare = times.map((t) => this.compareCandle(t));
      run.metrics = this.measure(run, wrong.length);
      this.action(run, wrong.length ? `Settled with ${wrong.length} closed candle${wrong.length === 1 ? '' : 's'} differing from the source` : 'Settled; every closed candle matches the source');
      if (!wrong.length) this.recovered(run);
      else this.recovering.add(run);
      this.subs.emit('run', run);
    }
  }

  private measure(run: ScenarioRun, differing: number): RunMetrics {
    const start = this.starts.get(run)!.stats;
    const a = run.before.counters;
    const b = run.after!.counters;
    const processingMs = this.stats.processingMs - start.processingMs;
    const received = b.received - a.received;
    return {
      generated: this.stats.generated - start.generated,
      received,
      accepted: b.accepted - a.accepted,
      rejected: b.rejected - a.rejected,
      duplicates: b.duplicates - a.duplicates,
      late: b.late - a.late,
      outOfOrder: b.outOfOrder - a.outOfOrder,
      superseded: b.superseded - a.superseded,
      gaps: b.gaps - a.gaps,
      corrections: b.revisions - a.revisions + (b.reconciled - a.reconciled),
      candlesAffected: run.changes.length,
      candlesDiffering: differing,
      lost: this.stats.lost - start.lost,
      backfilledBars: this.stats.backfilledBars - start.backfilledBars,
      processingMs,
      throughput: processingMs > 0 && received > 0 ? received / (processingMs / 1000) : null,
      maxBacklog: run.maxBacklog,
      errors: this.stats.errors - start.errors,
      recoveryMs: null,
    };
  }

  private recovered(run: ScenarioRun): void {
    run.recovery = 'recovered';
    run.recoveryMs = this.simNow - run.startedAt;
    if (run.metrics) run.metrics.recoveryMs = run.recoveryMs;
    this.recovering.delete(run);
    this.entry({ kind: 'recovered', label: `Run #${run.id} recovered: every closed candle matches the source`, runId: run.id });
  }

  private checkRecovery(): void {
    if (!this.recovering.size) return;
    const wrong = this.mismatches();
    for (const run of [...this.recovering]) {
      if (wrong === 0) {
        this.recovered(run);
        this.subs.emit('run', run);
      } else if (this.simNow - (run.settledAt ?? run.startedAt) > 10 * this.interval.ms) {
        run.recovery = 'unrecovered';
        this.recovering.delete(run);
        this.action(run, `Not recovered within 10 intervals; ${wrong} closed candle${wrong === 1 ? '' : 's'} still differ`);
        this.subs.emit('run', run);
      }
    }
  }
}

function same(a: Candle, b: Candle): boolean {
  const eps = 1e-6;
  return Math.abs(a.high - b.high) < eps && Math.abs(a.low - b.low) < eps && Math.abs(a.close - b.close) < eps && (a.volume === null || b.volume === null ? a.volume === b.volume : Math.abs(a.volume - b.volume) < eps);
}

function diffFields(expected: Candle | null, actual: Candle | null): CandleComparison['fields'] {
  if (!expected || !actual) return expected || actual ? ['missing'] : [];
  const eps = 1e-6;
  const out: ('open' | 'high' | 'low' | 'close' | 'volume')[] = [];
  for (const f of ['open', 'high', 'low', 'close'] as const) if (Math.abs(expected[f] - actual[f]) >= eps) out.push(f);
  if (expected.volume === null || actual.volume === null ? expected.volume !== actual.volume : Math.abs(expected.volume - actual.volume) >= eps) out.push('volume');
  return out;
}
