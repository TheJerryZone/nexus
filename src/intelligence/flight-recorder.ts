import type { Candle, DataQualityEvent, ProcessingOutcome, ProcessingRecord } from '../core/index.ts';

export interface TimelineBucket {
  readonly time: number;
  readonly total: number;
  readonly counts: Partial<Record<ProcessingOutcome, number>>;
}

export interface RecorderFilter {
  readonly outcomes?: ReadonlySet<ProcessingOutcome>;
  readonly candleTime?: number;
  readonly source?: string;
}

export interface Reconstruction {
  readonly seq: number;
  readonly candles: Candle[];
  readonly complete: boolean;
  readonly droppedRecords: number;
  readonly firstRetainedSeq: number | null;
}

export class FlightRecorder {
  private readonly capacity: number;
  private log: ProcessingRecord[] = [];
  private qualityLog: DataQualityEvent[] = [];
  private byCandle = new Map<number, ProcessingRecord[]>();
  private dropped = 0;
  private version = 0;

  constructor(capacity = 25_000) {
    this.capacity = capacity;
  }

  get size(): number {
    return this.log.length;
  }

  get droppedRecords(): number {
    return this.dropped;
  }

  get revision(): number {
    return this.version;
  }

  get complete(): boolean {
    return this.dropped === 0;
  }

  reset(): void {
    this.log = [];
    this.qualityLog = [];
    this.byCandle = new Map();
    this.dropped = 0;
    this.version++;
  }

  record(r: ProcessingRecord): void {
    this.log.push(r);
    if (r.candleTime !== null) {
      let list = this.byCandle.get(r.candleTime);
      if (!list) this.byCandle.set(r.candleTime, (list = []));
      list.push(r);
    }
    if (this.log.length > this.capacity * 1.1) {
      const cut = this.log.length - this.capacity;
      const removed = this.log.splice(0, cut);
      this.dropped += cut;
      for (const r0 of removed) {
        if (r0.candleTime === null) continue;
        const list = this.byCandle.get(r0.candleTime);
        if (!list) continue;
        const i = list.indexOf(r0);
        if (i >= 0) list.splice(i, 1);
        if (!list.length) this.byCandle.delete(r0.candleTime);
      }
    }
    this.version++;
  }

  quality(q: DataQualityEvent): void {
    this.qualityLog.push(q);
    if (this.qualityLog.length > 2000) this.qualityLog.splice(0, this.qualityLog.length - 2000);
    this.version++;
  }

  records(filter: RecorderFilter = {}): ProcessingRecord[] {
    const base = filter.candleTime !== undefined ? (this.byCandle.get(filter.candleTime) ?? []) : this.log;
    return base.filter((r) => (!filter.outcomes || filter.outcomes.has(r.outcome)) && (!filter.source || r.event.source === filter.source));
  }

  forCandle(time: number): readonly ProcessingRecord[] {
    return this.byCandle.get(time) ?? [];
  }

  qualityFor(time: number): DataQualityEvent[] {
    return this.qualityLog.filter((q) => q.candleTime === time);
  }

  qualityEvents(): readonly DataQualityEvent[] {
    return this.qualityLog;
  }

  bySeq(seq: number): ProcessingRecord | undefined {
    let lo = 0;
    let hi = this.log.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const s = this.log[mid].seq;
      if (s === seq) return this.log[mid];
      if (s < seq) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  outcomeCounts(): Record<ProcessingOutcome, number> {
    const counts = { created: 0, updated: 0, 'out-of-order': 0, 'late-update': 0, superseded: 0, duplicate: 0, revised: 0, reconciled: 0, unchanged: 0, rejected: 0 } as Record<ProcessingOutcome, number>;
    for (const r of this.log) counts[r.outcome]++;
    return counts;
  }

  timeline(buckets: number): TimelineBucket[] {
    if (!this.log.length || buckets <= 0) return [];
    const t0 = this.log[0].processedAt;
    const t1 = this.log[this.log.length - 1].processedAt;
    const span = Math.max(1, t1 - t0);
    const out = Array.from({ length: buckets }, (_, i) => ({ time: t0 + (span * i) / buckets, total: 0, counts: {} as Partial<Record<ProcessingOutcome, number>> }));
    for (const r of this.log) {
      const b = out[Math.min(buckets - 1, Math.floor(((r.processedAt - t0) / span) * buckets))];
      b.total++;
      b.counts[r.outcome] = (b.counts[r.outcome] ?? 0) + 1;
    }
    return out;
  }

  candleAt(time: number, seq: number): Candle | null {
    const list = this.byCandle.get(time);
    if (!list) return null;
    let state: Candle | null = null;
    let seen = false;
    for (const r of list) {
      if (r.seq > seq) {
        if (!seen) return r.before;
        break;
      }
      seen = true;
      state = r.after;
    }
    return state;
  }

  reconstruction(seq: number): Reconstruction {
    return {
      seq,
      candles: this.reconstruct(seq),
      complete: this.dropped === 0,
      droppedRecords: this.dropped,
      firstRetainedSeq: this.log[0]?.seq ?? null,
    };
  }

  reconstruct(seq: number): Candle[] {
    const state = new Map<number, Candle>();
    for (const r of this.log) {
      if (r.seq > seq) break;
      if (r.candleTime !== null && r.after) state.set(r.candleTime, r.after);
    }
    return [...state.values()].sort((a, b) => a.time - b.time);
  }
}
