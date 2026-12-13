import { EventProcessor, formatPrice, isScheduledClosure, SeriesStore } from '../core/index.ts';
import type { Candle, DataQualityEvent, Interval, MarketSession, ProcessingOutcome, ProcessingRecord } from '../core/index.ts';

export type RecordCategory = 'accepted' | 'correction' | 'late' | 'ignored' | 'rejected';
export type RecordStatus = 'accepted' | 'rejected' | 'duplicate' | 'superseded';
export type CandleField = 'open' | 'high' | 'low' | 'close' | 'volume';

export const OUTCOMES: readonly ProcessingOutcome[] = ['created', 'updated', 'out-of-order', 'late-update', 'superseded', 'duplicate', 'revised', 'reconciled', 'unchanged', 'rejected'];

export const OUTCOME_CATEGORY: Readonly<Record<ProcessingOutcome, RecordCategory>> = {
  created: 'accepted',
  updated: 'accepted',
  unchanged: 'accepted',
  'out-of-order': 'late',
  'late-update': 'late',
  revised: 'correction',
  reconciled: 'correction',
  superseded: 'ignored',
  duplicate: 'ignored',
  rejected: 'rejected',
};

export function recordStatus(outcome: ProcessingOutcome): RecordStatus {
  if (outcome === 'rejected' || outcome === 'duplicate' || outcome === 'superseded') return outcome;
  return 'accepted';
}

export function arrivalDelay(r: ProcessingRecord): number | null {
  return r.event.kind === 'trade' ? r.event.arrivalTime - r.event.eventTime : null;
}

export function isSyntheticSource(source: string): boolean {
  return source === 'synthetic' || source === 'chaos';
}

export interface RecorderContext {
  readonly symbol: string;
  readonly interval: Interval;
  readonly session: MarketSession;
  readonly synthetic: boolean;
  readonly maxLateBuckets: number;
  readonly fillGaps: boolean;
}

export interface TimelineBucket {
  readonly time: number;
  readonly total: number;
  readonly counts: Partial<Record<ProcessingOutcome, number>>;
}

export interface RecorderFilter {
  readonly sessionId?: number;
  readonly outcomes?: ReadonlySet<ProcessingOutcome>;
  readonly candleTime?: number;
  readonly source?: string;
  readonly kinds?: ReadonlySet<'trade' | 'bar'>;
  readonly statuses?: ReadonlySet<RecordStatus>;
  readonly id?: string;
  readonly minDelayMs?: number;
  readonly eventFrom?: number;
  readonly eventTo?: number;
  readonly candleFrom?: number;
  readonly candleTo?: number;
  readonly processedFrom?: number;
  readonly processedTo?: number;
}

export type ReconstructionStatus = 'complete' | 'partial' | 'unavailable' | 'empty';

export interface Reconstruction {
  readonly seq: number;
  readonly sessionId: number;
  readonly candles: Candle[];
  readonly complete: boolean;
  readonly status: ReconstructionStatus;
  readonly droppedRecords: number;
  readonly firstRetainedSeq: number | null;
  readonly lastRetainedSeq: number | null;
  readonly recoveredFromLater: number;
}

export interface SessionInfo {
  readonly id: number;
  readonly context: RecorderContext | null;
  readonly synthetic: boolean;
  readonly active: boolean;
  readonly processed: number;
  readonly retained: number;
  readonly dropped: number;
  readonly sequenceGaps: number;
  readonly isolationRejected: number;
  readonly qualityDropped: number;
  readonly complete: boolean;
  readonly firstRetained: ProcessingRecord | null;
  readonly lastRetained: ProcessingRecord | null;
}

export interface FieldOrigin {
  readonly field: CandleField;
  readonly value: number | null;
  readonly record: ProcessingRecord | null;
  readonly beforeRetention: boolean;
}

export interface CandleConstruction {
  readonly time: number;
  readonly end: number | null;
  readonly candle: Candle | null;
  readonly volumeAvailable: boolean;
  readonly records: readonly ProcessingRecord[];
  readonly contributing: readonly ProcessingRecord[];
  readonly firstContributor: ProcessingRecord | null;
  readonly lastContributor: ProcessingRecord | null;
  readonly earliestMarketEvent: ProcessingRecord | null;
  readonly latestMarketEvent: ProcessingRecord | null;
  readonly changes: Readonly<Record<CandleField, readonly ProcessingRecord[]>>;
  readonly late: readonly ProcessingRecord[];
  readonly corrections: readonly ProcessingRecord[];
  readonly reconciliations: readonly ProcessingRecord[];
  readonly duplicates: readonly ProcessingRecord[];
  readonly rejected: readonly ProcessingRecord[];
  readonly superseded: readonly ProcessingRecord[];
  readonly gapFills: readonly ProcessingRecord[];
  readonly quality: readonly DataQualityEvent[];
  readonly gapBefore: { readonly from: number; readonly missing: number; readonly scheduled: boolean } | null;
  readonly origins: readonly FieldOrigin[];
  readonly historyIncomplete: boolean;
  readonly explanation: readonly string[];
}

export interface ReplayVerification {
  readonly status: 'verified' | 'mismatch' | 'unavailable';
  readonly checked: number;
  readonly mismatches: number;
  readonly firstMismatchSeq: number | null;
  readonly reason: string;
  readonly candles: Candle[];
}

const FIELDS: readonly CandleField[] = ['open', 'high', 'low', 'close', 'volume'];

class Session {
  readonly log: ProcessingRecord[] = [];
  readonly byCandle = new Map<number, ProcessingRecord[]>();
  readonly byId = new Map<string, ProcessingRecord[]>();
  readonly quality: DataQualityEvent[] = [];
  processed = 0;
  dropped = 0;
  sequenceGaps = 0;
  isolationRejected = 0;
  qualityDropped = 0;
  lastSeq = 0;

  constructor(
    readonly id: number,
    readonly context: RecorderContext | null,
  ) {}

  get complete(): boolean {
    return this.dropped === 0 && this.sequenceGaps === 0;
  }
}

function candleKeys(r: ProcessingRecord): number[] {
  const keys: number[] = [];
  if (r.candleTime !== null) keys.push(r.candleTime);
  if (r.filled) for (const c of r.filled) if (c.time !== r.candleTime) keys.push(c.time);
  return keys;
}

export function stateAfter(r: ProcessingRecord, time: number): Candle | null {
  if (r.candleTime === time) return r.after;
  return r.filled?.find((c) => c.time === time) ?? null;
}

export function stateBefore(r: ProcessingRecord, time: number): Candle | null {
  return r.candleTime === time ? r.before : null;
}

function sameCandle(a: Candle | null | undefined, b: Candle | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.time === b.time && a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;
}

function lastAtOrBefore(list: readonly ProcessingRecord[], seq: number): number {
  let lo = 0;
  let hi = list.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].seq <= seq) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

function removeFront(list: ProcessingRecord[], r: ProcessingRecord): void {
  if (list[0] === r) list.shift();
  else {
    const i = list.indexOf(r);
    if (i >= 0) list.splice(i, 1);
  }
}

function describe(r: ProcessingRecord): string {
  const e = r.event;
  if (e.kind === 'trade') return `${e.source} trade at ${new Date(e.eventTime).toISOString().slice(11, 23)} UTC`;
  return `${e.source} bar`;
}

export class FlightRecorder {
  private readonly sessionList: Session[] = [];
  private activeSession: Session;
  private nextId = 1;
  private retainedTotal = 0;
  private processedTotal = 0;
  private version = 0;

  constructor(
    readonly capacity = 25_000,
    readonly maxSessions = 12,
    readonly qualityCapacity = 2_000,
  ) {
    this.activeSession = this.open(null);
  }

  get size(): number {
    return this.activeSession.log.length;
  }

  get droppedRecords(): number {
    return this.activeSession.dropped;
  }

  get revision(): number {
    return this.version;
  }

  get complete(): boolean {
    return this.activeSession.complete;
  }

  get activeSessionId(): number {
    return this.activeSession.id;
  }

  get context(): RecorderContext | null {
    return this.activeSession.context;
  }

  get totalRetained(): number {
    return this.retainedTotal;
  }

  get totalProcessed(): number {
    return this.processedTotal;
  }

  begin(context: RecorderContext | null): number {
    const active = this.activeSession;
    if (!active.processed && !active.quality.length && !active.isolationRejected) {
      const i = this.sessionList.indexOf(active);
      if (i >= 0) this.sessionList.splice(i, 1);
    }
    this.activeSession = this.open(context);
    this.version++;
    return this.activeSession.id;
  }

  reset(): void {
    this.begin(this.activeSession.context);
  }

  sessions(): SessionInfo[] {
    return this.sessionList.map((s) => this.info(s));
  }

  session(id: number = this.activeSession.id): SessionInfo | null {
    const s = this.find(id);
    return s ? this.info(s) : null;
  }

  record(r: ProcessingRecord): void {
    let s = this.activeSession;
    const ctx = s.context;
    if (ctx && (isSyntheticSource(r.event.source) !== ctx.synthetic || r.event.symbol !== ctx.symbol)) {
      s.isolationRejected++;
      this.version++;
      return;
    }
    if (s.lastSeq > 0 && r.seq <= s.lastSeq) {
      this.activeSession = this.open(ctx);
      s = this.activeSession;
    }
    if (r.seq !== s.lastSeq + 1) s.sequenceGaps++;
    s.lastSeq = r.seq;
    s.processed++;
    this.processedTotal++;
    s.log.push(r);
    this.retainedTotal++;
    for (const t of candleKeys(r)) {
      let list = s.byCandle.get(t);
      if (!list) {
        list = [];
        s.byCandle.set(t, list);
      }
      list.push(r);
    }
    if (r.event.id) {
      let list = s.byId.get(r.event.id);
      if (!list) {
        list = [];
        s.byId.set(r.event.id, list);
      }
      list.push(r);
    }
    this.version++;
    if (this.retainedTotal > this.capacity * 1.1) this.evict(this.retainedTotal - this.capacity);
  }

  quality(q: DataQualityEvent): void {
    const s = this.activeSession;
    s.quality.push(q);
    if (s.quality.length > this.qualityCapacity) {
      s.quality.shift();
      s.qualityDropped++;
    }
    this.version++;
  }

  records(filter: RecorderFilter = {}): ProcessingRecord[] {
    const s = this.find(filter.sessionId ?? this.activeSession.id);
    if (!s) return [];
    const idQuery = filter.id?.trim() ?? '';
    let base: readonly ProcessingRecord[] = s.log;
    let exactId = false;
    if (filter.candleTime !== undefined) base = s.byCandle.get(filter.candleTime) ?? [];
    else if (idQuery && s.byId.has(idQuery)) {
      base = s.byId.get(idQuery)!;
      exactId = true;
    }
    const needle = idQuery.toLowerCase();
    const out: ProcessingRecord[] = [];
    for (const r of base) {
      const e = r.event;
      if (filter.outcomes && !filter.outcomes.has(r.outcome)) continue;
      if (filter.source && e.source !== filter.source) continue;
      if (filter.kinds && !filter.kinds.has(e.kind)) continue;
      if (filter.statuses && !filter.statuses.has(recordStatus(r.outcome))) continue;
      if (idQuery && !exactId && !(e.id && e.id.toLowerCase().includes(needle))) continue;
      if (idQuery && exactId && e.id !== idQuery) continue;
      if (filter.minDelayMs !== undefined) {
        const d = arrivalDelay(r);
        if (d === null || d < filter.minDelayMs) continue;
      }
      if (filter.eventFrom !== undefined && e.eventTime < filter.eventFrom) continue;
      if (filter.eventTo !== undefined && e.eventTime > filter.eventTo) continue;
      if (filter.candleFrom !== undefined && (r.candleTime === null || r.candleTime < filter.candleFrom)) continue;
      if (filter.candleTo !== undefined && (r.candleTime === null || r.candleTime > filter.candleTo)) continue;
      if (filter.processedFrom !== undefined && r.processedAt < filter.processedFrom) continue;
      if (filter.processedTo !== undefined && r.processedAt > filter.processedTo) continue;
      out.push(r);
    }
    return out;
  }

  forCandle(time: number, sessionId?: number): ProcessingRecord[] {
    const s = this.find(sessionId ?? this.activeSession.id);
    return s ? [...(s.byCandle.get(time) ?? [])] : [];
  }

  qualityFor(time: number, sessionId?: number): DataQualityEvent[] {
    return this.qualityEvents(sessionId).filter((q) => q.candleTime === time);
  }

  qualityEvents(sessionId?: number): DataQualityEvent[] {
    const s = this.find(sessionId ?? this.activeSession.id);
    return s ? [...s.quality] : [];
  }

  bySeq(seq: number, sessionId?: number): ProcessingRecord | undefined {
    const s = this.find(sessionId ?? this.activeSession.id);
    if (!s) return undefined;
    const i = lastAtOrBefore(s.log, seq);
    return i >= 0 && s.log[i].seq === seq ? s.log[i] : undefined;
  }

  outcomeCounts(sessionId?: number): Record<ProcessingOutcome, number> {
    const counts = { created: 0, updated: 0, 'out-of-order': 0, 'late-update': 0, superseded: 0, duplicate: 0, revised: 0, reconciled: 0, unchanged: 0, rejected: 0 } as Record<ProcessingOutcome, number>;
    const s = this.find(sessionId ?? this.activeSession.id);
    if (s) for (const r of s.log) counts[r.outcome]++;
    return counts;
  }

  timeline(buckets: number, sessionId?: number): TimelineBucket[] {
    const s = this.find(sessionId ?? this.activeSession.id);
    if (!s || !s.log.length || buckets <= 0) return [];
    const log = s.log;
    const t0 = log[0].processedAt;
    const t1 = log[log.length - 1].processedAt;
    const span = Math.max(1, t1 - t0);
    const out = Array.from({ length: buckets }, (_, i) => ({ time: t0 + (span * i) / buckets, total: 0, counts: {} as Partial<Record<ProcessingOutcome, number>> }));
    for (const r of log) {
      const b = out[Math.min(buckets - 1, Math.max(0, Math.floor(((r.processedAt - t0) / span) * buckets)))];
      b.total++;
      b.counts[r.outcome] = (b.counts[r.outcome] ?? 0) + 1;
    }
    return out;
  }

  candleAt(time: number, seq: number, sessionId?: number): Candle | null {
    const s = this.find(sessionId ?? this.activeSession.id);
    const list = s?.byCandle.get(time);
    if (!list || !list.length) return null;
    const i = lastAtOrBefore(list, seq);
    return i >= 0 ? stateAfter(list[i], time) : stateBefore(list[0], time);
  }

  reconstruction(seq: number, sessionId?: number): Reconstruction {
    const s = this.find(sessionId ?? this.activeSession.id) ?? this.activeSession;
    const first = s.log[0]?.seq ?? null;
    const last = s.log[s.log.length - 1]?.seq ?? null;
    const base = { seq, sessionId: s.id, complete: s.complete, droppedRecords: s.dropped, firstRetainedSeq: first, lastRetainedSeq: last };
    if (first === null) return { ...base, candles: [], status: 'empty', recoveredFromLater: 0 };
    if (!s.complete && seq < first - 1) return { ...base, candles: [], status: 'unavailable', recoveredFromLater: 0 };
    const candles: Candle[] = [];
    let recovered = 0;
    for (const [t, list] of s.byCandle) {
      if (!list.length) continue;
      const i = lastAtOrBefore(list, seq);
      let c: Candle | null;
      if (i >= 0) c = stateAfter(list[i], t);
      else {
        c = stateBefore(list[0], t);
        if (c) recovered++;
      }
      if (c) candles.push(c);
    }
    candles.sort((a, b) => a.time - b.time);
    return { ...base, candles, status: s.complete ? 'complete' : 'partial', recoveredFromLater: recovered };
  }

  reconstruct(seq: number, sessionId?: number): Candle[] {
    return this.reconstruction(seq, sessionId).candles;
  }

  construction(time: number, options: { sessionId?: number; uptoSeq?: number; precision?: number; intervalMs?: number; previousTime?: number } = {}): CandleConstruction {
    const s = this.find(options.sessionId ?? this.activeSession.id) ?? this.activeSession;
    const upto = options.uptoSeq ?? Number.POSITIVE_INFINITY;
    const all = s.byCandle.get(time) ?? [];
    const records = all.filter((r) => r.seq <= upto);
    const precision = options.precision ?? 2;
    const ms = options.intervalMs ?? s.context?.interval.ms ?? null;
    const candle = all.length ? (records.length ? stateAfter(records[records.length - 1], time) : stateBefore(all[0], time)) : null;
    const changes: Record<CandleField, ProcessingRecord[]> = { open: [], high: [], low: [], close: [], volume: [] };
    const contributing: ProcessingRecord[] = [];
    let earliest: ProcessingRecord | null = null;
    let latest: ProcessingRecord | null = null;
    for (const r of records) {
      const b = stateBefore(r, time);
      const a = stateAfter(r, time);
      let changed = false;
      if (a) {
        for (const f of FIELDS) {
          if (!b || b[f] !== a[f]) {
            changes[f].push(r);
            changed = true;
          }
        }
      }
      if (changed) contributing.push(r);
      const st = recordStatus(r.outcome);
      if (st === 'accepted' && r.event.kind === 'trade' && r.candleTime === time) {
        if (!earliest || r.event.eventTime < earliest.event.eventTime) earliest = r;
        if (!latest || r.event.eventTime >= latest.event.eventTime) latest = r;
      }
    }
    const by = (pred: (r: ProcessingRecord) => boolean) => records.filter(pred);
    const late = by((r) => OUTCOME_CATEGORY[r.outcome] === 'late' && r.candleTime === time);
    const corrections = by((r) => r.outcome === 'revised' && r.candleTime === time);
    const reconciliations = by((r) => r.outcome === 'reconciled' && r.candleTime === time);
    const duplicates = by((r) => r.outcome === 'duplicate' && r.candleTime === time);
    const rejected = by((r) => r.outcome === 'rejected' && r.candleTime === time);
    const superseded = by((r) => r.outcome === 'superseded' && r.candleTime === time);
    const gapFills = by((r) => r.candleTime !== time && !!r.filled?.some((c) => c.time === time));
    const fillAt = gapFills[0]?.processedAt;
    const quality = s.quality.filter((q) => q.candleTime === time || (fillAt !== undefined && q.kind === 'gap' && q.candleTime !== null && q.candleTime <= time && q.at === fillAt));
    let gapBefore: CandleConstruction['gapBefore'] = null;
    if (ms !== null && options.previousTime !== undefined && time - options.previousTime > ms) {
      const from = options.previousTime + ms;
      gapBefore = { from, missing: Math.round((time - from) / ms), scheduled: s.context ? isScheduledClosure(s.context.session, from, time, ms) : false };
    }
    const historyIncomplete = !s.complete && (!all.length || stateBefore(all[0], time) !== null);
    const origins: FieldOrigin[] = FIELDS.map((f) => {
      const list = changes[f];
      const rec = list.length ? list[list.length - 1] : null;
      return { field: f, value: candle ? candle[f] : null, record: rec, beforeRetention: !!candle && !rec && historyIncomplete };
    });
    const explanation: string[] = [];
    const fmt = (f: CandleField, v: number | null) => (v === null ? 'not provided' : f === 'volume' ? String(v) : formatPrice(v, precision));
    if (!candle) {
      explanation.push(historyIncomplete ? 'No retained record shows this candle at the selected point; its history was discarded by the finite retention window.' : 'This candle did not exist at the selected processing point.');
    } else {
      if (gapFills.length) explanation.push(`Created as a flat placeholder at the previous close by record #${gapFills[0].seq} because the interval had no data.`);
      for (const o of origins) {
        const label = o.field[0].toUpperCase() + o.field.slice(1);
        if (o.field === 'volume' && o.value === null) {
          explanation.push('Volume is not provided by the data source for this candle; it is shown as unavailable, not as zero.');
          continue;
        }
        if (o.record) {
          const why =
            o.field === 'open' && o.record === earliest && o.record.event.kind === 'trade'
              ? ', the earliest accepted trade by market time'
              : o.field === 'close' && o.record === latest && o.record.event.kind === 'trade'
                ? ', the latest accepted trade by market time'
                : o.record.event.kind === 'bar'
                  ? ` (${o.record.outcome})`
                  : '';
          const count = changes[o.field].length;
          explanation.push(`${label} ${fmt(o.field, o.value)}: last set by #${o.record.seq}, a ${describe(o.record)}${why}${count > 1 ? `; changed by ${count} events in total` : ''}.`);
        } else if (o.beforeRetention) {
          explanation.push(`${label} ${fmt(o.field, o.value)} was already set before the earliest retained record; the event that set it has been discarded.`);
        }
      }
      if (late.length) explanation.push(`${late.length} late or out-of-order event${late.length === 1 ? ' was' : 's were'} merged; the close only moves for the latest trade by market time.`);
      if (corrections.length) explanation.push(`Revised ${corrections.length} time${corrections.length === 1 ? '' : 's'} by an authoritative bar.`);
      if (reconciliations.length) explanation.push(`Reconciled ${reconciliations.length} time${reconciliations.length === 1 ? '' : 's'} with historical data.`);
      const ignored = duplicates.length + rejected.length + superseded.length;
      if (ignored) explanation.push(`${duplicates.length} duplicate, ${superseded.length} superseded and ${rejected.length} rejected event${ignored === 1 ? '' : 's'} did not change the candle.`);
      if (gapBefore) explanation.push(`${gapBefore.missing} interval${gapBefore.missing === 1 ? '' : 's'} before this candle had no data${gapBefore.scheduled ? ' because the market was closed on schedule' : ' and were flagged as a gap'}.`);
      if (historyIncomplete) explanation.push('Earlier events for this candle were discarded by the finite retention window, so this breakdown is partial.');
    }
    return {
      time,
      end: ms === null ? null : time + ms,
      candle,
      volumeAvailable: candle !== null && candle.volume !== null,
      records,
      contributing,
      firstContributor: contributing[0] ?? null,
      lastContributor: contributing[contributing.length - 1] ?? null,
      earliestMarketEvent: earliest,
      latestMarketEvent: latest,
      changes,
      late,
      corrections,
      reconciliations,
      duplicates,
      rejected,
      superseded,
      gapFills,
      quality,
      gapBefore,
      origins,
      historyIncomplete,
      explanation,
    };
  }

  verifyReplay(sessionId?: number, uptoSeq = Number.POSITIVE_INFINITY): ReplayVerification {
    const s = this.find(sessionId ?? this.activeSession.id);
    const none = (reason: string): ReplayVerification => ({ status: 'unavailable', checked: 0, mismatches: 0, firstMismatchSeq: null, reason, candles: [] });
    if (!s || !s.log.length) return none('No retained records to replay.');
    if (!s.context) return none('The recorder has no engine configuration for this history.');
    if (!s.complete) return none(s.dropped ? `${s.dropped} older records were discarded, so the engine cannot be re-run from the start.` : 'The recorded sequence has gaps, so the engine cannot be re-run deterministically.');
    if (s.log.some((r) => r.mode === undefined)) return none('Some records do not include their processing mode.');
    const ctx = s.context;
    const store = new SeriesStore();
    let clock = 0;
    const processor = new EventProcessor(
      store,
      { interval: ctx.interval, session: ctx.session, maxLateBuckets: ctx.maxLateBuckets, fillGaps: ctx.fillGaps, isExpectedGap: (from, to) => isScheduledClosure(ctx.session, from, to, ctx.interval.ms) },
      () => clock,
    );
    let checked = 0;
    let mismatches = 0;
    let firstMismatch: number | null = null;
    for (const r of s.log) {
      if (r.seq > uptoSeq) break;
      clock = r.processedAt;
      const got = processor.process(r.event, r.mode);
      checked++;
      const fillsMatch = (got.filled?.length ?? 0) === (r.filled?.length ?? 0) && (got.filled ?? []).every((c, i) => sameCandle(c, r.filled![i]));
      if (got.seq !== r.seq || got.outcome !== r.outcome || got.candleTime !== r.candleTime || !sameCandle(got.before, r.before) || !sameCandle(got.after, r.after) || !fillsMatch) {
        mismatches++;
        firstMismatch ??= r.seq;
      }
    }
    return {
      status: mismatches ? 'mismatch' : 'verified',
      checked,
      mismatches,
      firstMismatchSeq: firstMismatch,
      reason: mismatches ? `${mismatches} of ${checked} records produced a different result when re-run.` : `Re-running ${checked} recorded events through a fresh engine reproduced every outcome and candle state.`,
      candles: [...store.toArray()],
    };
  }

  private info(s: Session): SessionInfo {
    return {
      id: s.id,
      context: s.context,
      synthetic: s.context?.synthetic ?? (s.log[0] ? isSyntheticSource(s.log[0].event.source) : false),
      active: s === this.activeSession,
      processed: s.processed,
      retained: s.log.length,
      dropped: s.dropped,
      sequenceGaps: s.sequenceGaps,
      isolationRejected: s.isolationRejected,
      qualityDropped: s.qualityDropped,
      complete: s.complete,
      firstRetained: s.log[0] ?? null,
      lastRetained: s.log[s.log.length - 1] ?? null,
    };
  }

  private find(id: number): Session | undefined {
    if (id === this.activeSession.id) return this.activeSession;
    return this.sessionList.find((s) => s.id === id);
  }

  private open(context: RecorderContext | null): Session {
    const s = new Session(this.nextId++, context);
    this.sessionList.push(s);
    while (this.sessionList.length > this.maxSessions) {
      const i = this.sessionList.findIndex((x) => x !== s && x !== this.activeSession);
      if (i < 0) break;
      const [gone] = this.sessionList.splice(i, 1);
      this.retainedTotal -= gone.log.length;
    }
    return s;
  }

  private evict(count: number): void {
    let left = count;
    for (const s of this.sessionList) {
      if (left <= 0) break;
      if (!s.log.length) continue;
      const cut = Math.min(left, s.log.length);
      const removed = s.log.splice(0, cut);
      s.dropped += cut;
      this.retainedTotal -= cut;
      left -= cut;
      for (const r of removed) {
        for (const t of candleKeys(r)) {
          const list = s.byCandle.get(t);
          if (!list) continue;
          removeFront(list, r);
          if (!list.length) s.byCandle.delete(t);
        }
        if (r.event.id) {
          const list = s.byId.get(r.event.id);
          if (list) {
            removeFront(list, r);
            if (!list.length) s.byId.delete(r.event.id);
          }
        }
      }
    }
  }
}
