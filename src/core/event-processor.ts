import { CandleAggregator } from './candle-aggregator.ts';
import { isValidCandle } from './data-normalizer.ts';
import type { SeriesStore } from './series-store.ts';
import type {
  BarEvent,
  Candle,
  CandleMeta,
  DataQualityEvent,
  Interval,
  MarketEvent,
  MarketSession,
  ProcessingOutcome,
  ProcessingRecord,
  QualityKind,
  TradeEvent,
} from './types.ts';

export interface ProcessorOptions {
  readonly interval: Interval;
  readonly session?: MarketSession;
  readonly maxLateBuckets: number;
  readonly fillGaps: boolean;
  readonly maxFutureSkewMs?: number;
  readonly dedupeCapacity?: number;
  readonly isExpectedGap?: (fromTime: number, toTime: number) => boolean;
}

export interface ProcessorCounters {
  received: number;
  accepted: number;
  duplicates: number;
  outOfOrder: number;
  late: number;
  superseded: number;
  rejected: number;
  revisions: number;
  reconciled: number;
  created: number;
  updated: number;
  gaps: number;
}

export type ProcessingMode = 'ingest' | 'reconcile';

export interface ProcessorListeners {
  readonly record?: (record: ProcessingRecord) => void;
  readonly quality?: (event: Omit<DataQualityEvent, 'id'>) => void;
}

interface MutableMeta {
  snapshotAsOf: number;
  lastTradeTime: number;
  lastTradeId: string;
  firstTradeTime: number;
  firstTradeId: string;
  events: number;
  revisions: number;
  lateEvents: number;
  outOfOrderEvents: number;
}

export function emptyCounters(): ProcessorCounters {
  return {
    received: 0,
    accepted: 0,
    duplicates: 0,
    outOfOrder: 0,
    late: 0,
    superseded: 0,
    rejected: 0,
    revisions: 0,
    reconciled: 0,
    created: 0,
    updated: 0,
    gaps: 0,
  };
}

function sameCandle(a: Candle, b: Candle): boolean {
  return (
    a.time === b.time &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume
  );
}

export class EventProcessor {
  private seq = 0;
  private mode: ProcessingMode = 'ingest';
  private pendingFill: Candle[] | null = null;
  private latestBucket = Number.NEGATIVE_INFINITY;
  private readonly seen = new Set<string>();
  private readonly seenRing: (string | undefined)[] = [];
  private seenPos = 0;
  private readonly meta = new Map<number, MutableMeta>();
  private readonly aggregator: CandleAggregator;
  private options: ProcessorOptions;
  readonly counters: ProcessorCounters = emptyCounters();

  constructor(
    private readonly store: SeriesStore,
    options: ProcessorOptions,
    private readonly clock: () => number,
    private readonly listeners: ProcessorListeners = {},
  ) {
    this.options = options;
    this.aggregator = new CandleAggregator(options.interval, options.session);
  }

  get interval(): Interval {
    return this.options.interval;
  }

  reset(interval: Interval = this.options.interval, session: MarketSession = this.options.session ?? 'continuous'): void {
    this.options = { ...this.options, interval, session };
    this.aggregator.setInterval(interval, session);
    this.seq = 0;
    this.latestBucket = Number.NEGATIVE_INFINITY;
    this.seen.clear();
    this.seenRing.length = 0;
    this.seenPos = 0;
    this.meta.clear();
    this.store.clear();
    Object.assign(this.counters, emptyCounters());
  }

  candleMeta(time: number): CandleMeta | undefined {
    const m = this.meta.get(time);
    return m ? { ...m } : undefined;
  }

  processBatch(events: readonly MarketEvent[], mode: ProcessingMode = 'ingest'): ProcessingRecord[] {
    return events.map((e) => this.process(e, mode));
  }

  process(event: MarketEvent, mode: ProcessingMode = 'ingest'): ProcessingRecord {
    this.counters.received++;
    this.mode = mode;
    this.pendingFill = null;
    const invalid = this.validate(event);
    if (invalid) return this.reject(event, null, invalid);
    if (mode === 'ingest') {
      const key = this.dedupeKey(event);
      if (key !== null && this.seen.has(key)) {
        this.counters.duplicates++;
        const candleTime = event.kind === 'bar' ? event.candle.time : this.aggregator.bucket(event.eventTime);
        this.quality('duplicate', event.symbol, candleTime, `Duplicate ${event.kind} event ${event.id ?? key} ignored`);
        const current = this.store.get(candleTime) ?? null;
        return this.emit(event, 'duplicate', candleTime, current, current, 'Identical event already processed');
      }
      if (key !== null) this.remember(key);
    }
    return event.kind === 'trade' ? this.processTrade(event) : this.processBar(event, mode);
  }

  private validate(event: MarketEvent): string | null {
    const skew = this.options.maxFutureSkewMs ?? 5 * 60_000;
    if (!Number.isFinite(event.eventTime) || !Number.isFinite(event.arrivalTime)) return 'Invalid timestamp';
    if (event.eventTime > event.arrivalTime + skew) return 'Event timestamp is in the future relative to arrival';
    if (event.kind === 'trade') {
      if (!Number.isFinite(event.price) || event.price <= 0) return 'Invalid price';
      if (event.volume !== null && (!Number.isFinite(event.volume) || event.volume < 0)) return 'Invalid volume';
      return null;
    }
    if (!isValidCandle(event.candle)) return 'Inconsistent OHLC values';
    if (this.aggregator.bucket(event.candle.time) !== event.candle.time) return 'Bar is not aligned to the active interval';
    return null;
  }

  private dedupeKey(event: MarketEvent): string | null {
    if (event.id) return `${event.source}:${event.kind}:${event.id}`;
    if (event.kind === 'trade') return null;
    const c = event.candle;
    return `b|${event.source}|${c.time}|${c.open}|${c.high}|${c.low}|${c.close}|${c.volume}|${event.asOf}`;
  }

  private remember(key: string): void {
    const capacity = this.options.dedupeCapacity ?? 50_000;
    const evicted = this.seenRing[this.seenPos];
    if (evicted !== undefined) this.seen.delete(evicted);
    this.seenRing[this.seenPos] = key;
    this.seenPos = (this.seenPos + 1) % capacity;
    this.seen.add(key);
  }

  private metaFor(time: number): MutableMeta {
    let m = this.meta.get(time);
    if (!m) {
      m = {
        snapshotAsOf: Number.NEGATIVE_INFINITY,
        lastTradeTime: Number.NEGATIVE_INFINITY,
        lastTradeId: '',
        firstTradeTime: Number.POSITIVE_INFINITY,
        firstTradeId: '',
        events: 0,
        revisions: 0,
        lateEvents: 0,
        outOfOrderEvents: 0,
      };
      this.meta.set(time, m);
    }
    return m;
  }

  private advanceTo(bucket: number, symbol: string): void {
    if (Number.isFinite(this.latestBucket) && bucket > this.latestBucket + this.aggregator.ms) {
      const from = this.latestBucket + this.aggregator.ms;
      const missing = Math.round((bucket - from) / this.aggregator.ms);
      const expected = this.options.isExpectedGap?.(from, bucket) ?? false;
      if (expected) {
        this.quality('closure', symbol, from, `${missing} interval(s) skipped during a scheduled market closure`);
      } else {
        this.counters.gaps++;
        this.quality('gap', symbol, from, `${missing} interval(s) with no data before ${new Date(bucket).toISOString()}`);
        if (this.options.fillGaps) {
          const prev = this.store.get(this.latestBucket);
          if (prev) {
            const fills: Candle[] = [];
            for (let t = from; t < bucket; t += this.aggregator.ms) {
              const flat = this.aggregator.flat(t, prev.close);
              this.store.upsert(flat);
              fills.push(flat);
            }
            if (fills.length) this.pendingFill = fills;
          }
        }
      }
    }
    if (bucket > this.latestBucket) this.latestBucket = bucket;
  }

  private isLatest(event: TradeEvent, m: MutableMeta): boolean {
    return event.eventTime > m.lastTradeTime || (event.eventTime === m.lastTradeTime && (event.id ?? '') >= m.lastTradeId);
  }

  private markLatest(event: TradeEvent, m: MutableMeta): void {
    m.lastTradeTime = event.eventTime;
    m.lastTradeId = event.id ?? '';
  }

  private withOpen(next: Candle, event: TradeEvent, m: MutableMeta): Candle {
    const id = event.id ?? '';
    if (!(event.eventTime < m.firstTradeTime || (event.eventTime === m.firstTradeTime && id < m.firstTradeId))) return next;
    m.firstTradeTime = event.eventTime;
    m.firstTradeId = id;
    return Number.isFinite(m.snapshotAsOf) || next.open === event.price ? next : { ...next, open: event.price };
  }

  private processTrade(event: TradeEvent): ProcessingRecord {
    const bucket = this.aggregator.bucket(event.eventTime);
    const existing = this.store.get(bucket) ?? null;
    const m = this.metaFor(bucket);
    if (existing && event.eventTime <= m.snapshotAsOf) {
      this.counters.superseded++;
      this.quality('superseded', event.symbol, bucket, 'Trade already reflected in the authoritative historical bar');
      return this.emit(event, 'superseded', bucket, existing, existing, 'Covered by historical snapshot');
    }
    if (bucket < this.latestBucket) {
      const lateness = Math.round((this.latestBucket - bucket) / this.aggregator.ms);
      if (lateness > this.options.maxLateBuckets) {
        return this.reject(event, bucket, `Arrived ${lateness} intervals late, outside the ${this.options.maxLateBuckets}-interval window`);
      }
      const updateClose = this.isLatest(event, m);
      const next = this.withOpen(
        existing
          ? this.aggregator.apply(existing, event.price, event.volume, updateClose)
          : this.aggregator.open(event.eventTime, event.price, event.volume),
        event,
        m,
      );
      this.store.upsert(next);
      m.events++;
      m.lateEvents++;
      if (updateClose) this.markLatest(event, m);
      this.counters.accepted++;
      this.counters.late++;
      this.counters.updated++;
      this.quality('late', event.symbol, bucket, `Late trade applied ${lateness} interval(s) behind the live candle`);
      return this.emit(event, 'late-update', bucket, existing, next, `Applied to a closed candle ${lateness} interval(s) back`);
    }
    if (!existing || bucket > this.latestBucket) {
      this.advanceTo(bucket, event.symbol);
      const next = this.withOpen(
        existing
          ? this.aggregator.apply(existing, event.price, event.volume, true)
          : this.aggregator.open(event.eventTime, event.price, event.volume),
        event,
        m,
      );
      this.store.upsert(next);
      m.events++;
      this.markLatest(event, m);
      this.counters.accepted++;
      this.counters.created++;
      return this.emit(event, 'created', bucket, existing, next, 'Opened a new candle');
    }
    const updateClose = this.isLatest(event, m);
    const next = this.withOpen(this.aggregator.apply(existing, event.price, event.volume, updateClose), event, m);
    this.store.upsert(next);
    m.events++;
    this.counters.accepted++;
    this.counters.updated++;
    if (updateClose) {
      this.markLatest(event, m);
      return this.emit(event, 'updated', bucket, existing, next, 'Updated the live candle');
    }
    m.outOfOrderEvents++;
    this.counters.outOfOrder++;
    this.quality('out-of-order', event.symbol, bucket, 'Older trade merged into high/low/volume without moving the close');
    return this.emit(event, 'out-of-order', bucket, existing, next, 'Older than the latest trade; close preserved');
  }

  private processBar(event: BarEvent, mode: ProcessingMode): ProcessingRecord {
    const bucket = event.candle.time;
    const existing = this.store.get(bucket) ?? null;
    const m = this.metaFor(bucket);
    m.events++;
    if (!existing) {
      this.advanceTo(bucket, event.symbol);
      this.store.upsert(event.candle);
      m.snapshotAsOf = Math.max(m.snapshotAsOf, event.asOf);
      this.counters.accepted++;
      this.counters.created++;
      return this.emit(event, 'created', bucket, null, this.store.get(bucket) ?? null, 'Inserted bar');
    }
    if (sameCandle(existing, event.candle)) {
      m.snapshotAsOf = Math.max(m.snapshotAsOf, event.asOf);
      this.counters.accepted++;
      return this.emit(event, 'unchanged', bucket, existing, existing, 'Bar matches current state');
    }
    const liveAfterSnapshot = m.lastTradeTime > event.asOf;
    const next = liveAfterSnapshot ? this.aggregator.merge(event.candle, existing, true) : event.candle;
    m.snapshotAsOf = Math.max(m.snapshotAsOf, event.asOf);
    if (sameCandle(existing, next)) {
      this.counters.accepted++;
      return this.emit(event, 'unchanged', bucket, existing, existing, 'Merged bar matches current state');
    }
    this.store.upsert(next);
    m.revisions++;
    this.counters.accepted++;
    this.counters.revisions++;
    const reason = liveAfterSnapshot
      ? 'Snapshot merged with newer live trades'
      : 'Replaced by authoritative bar';
    if (mode === 'reconcile') {
      this.counters.reconciled++;
      this.quality('reconciliation', event.symbol, bucket, `Reconciled with ${event.source} data: ${reason.toLowerCase()}`);
      return this.emit(event, 'reconciled', bucket, existing, next, reason);
    }
    this.quality('revision', event.symbol, bucket, `Candle revised: ${reason.toLowerCase()}`);
    return this.emit(event, 'revised', bucket, existing, next, reason);
  }

  private reject(event: MarketEvent, candleTime: number | null, reason: string): ProcessingRecord {
    this.counters.rejected++;
    this.quality('rejected', event.symbol, candleTime, reason);
    const current = candleTime === null ? null : (this.store.get(candleTime) ?? null);
    return this.emit(event, 'rejected', candleTime, current, current, reason);
  }

  private quality(kind: QualityKind, symbol: string, candleTime: number | null, detail: string): void {
    this.listeners.quality?.({ kind, symbol, candleTime, at: this.clock(), detail });
  }

  private emit(
    event: MarketEvent,
    outcome: ProcessingOutcome,
    candleTime: number | null,
    before: Candle | null,
    after: Candle | null,
    reason: string,
  ): ProcessingRecord {
    const record: ProcessingRecord = {
      seq: ++this.seq,
      event,
      outcome,
      candleTime,
      before,
      after,
      reason,
      processedAt: this.clock(),
      mode: this.mode,
      ...(this.pendingFill ? { filled: this.pendingFill } : {}),
    };
    this.pendingFill = null;
    this.listeners.record?.(record);
    return record;
  }
}
