import { SubscriptionManager, type Candle } from '../core/index.ts';

export interface ReplayTarget {
  setReplayCursor(time: number | null): void;
  getAllCandles(): readonly Candle[];
  setReplayHold?(on: boolean): void;
}

export type ReplayStatus = 'live' | 'playing' | 'paused' | 'ended';

export interface ReplayState {
  readonly active: boolean;
  readonly playing: boolean;
  readonly cursor: number | null;
  readonly index: number;
  readonly total: number;
  readonly speed: number;
  readonly status: ReplayStatus;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startTime: number | null;
  readonly endTime: number | null;
  readonly firstTime: number | null;
  readonly lastTime: number | null;
  readonly progress: number;
  readonly datasetId: string | null;
  readonly duplicatesRemoved: number;
  readonly reordered: number;
}

export interface FrozenDataset {
  readonly candles: readonly Candle[];
  readonly id: string;
  readonly duplicatesRemoved: number;
  readonly reordered: number;
}

export const REPLAY_SPEEDS = [1, 2, 5, 10, 25, 60] as const;
export const MIN_REPLAY_SPEED = 1;
export const MAX_REPLAY_SPEED = 60;
const MAX_TICKS_PER_SECOND = 30;

export function datasetFingerprint(candles: readonly Candle[]): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  const mix = (v: number) => {
    const x = Number.isFinite(v) ? v : -1;
    const lo = x | 0;
    const hi = Math.floor(x / 4294967296) | 0;
    const frac = Math.round((x - Math.floor(x)) * 1e8) | 0;
    a = Math.imul(a ^ lo, 0x01000193);
    a = Math.imul(a ^ hi, 0x01000193);
    a = Math.imul(a ^ frac, 0x01000193);
    b = Math.imul(b ^ (lo + frac), 0x85ebca6b) ^ (b >>> 13);
  };
  for (const c of candles) {
    mix(c.time);
    mix(c.open);
    mix(c.high);
    mix(c.low);
    mix(c.close);
    mix(c.volume === null ? -2 : c.volume);
  }
  return `${candles.length.toString(36)}-${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}

export function freezeDataset(source: readonly Candle[]): FrozenDataset {
  let ordered = true;
  for (let i = 1; i < source.length; i++) {
    if (source[i].time <= source[i - 1].time) {
      ordered = false;
      break;
    }
  }
  let reordered = 0;
  let duplicatesRemoved = 0;
  let candles: Candle[];
  if (ordered) candles = source.map((c) => ({ ...c }));
  else {
    for (let i = 1; i < source.length; i++) if (source[i].time < source[i - 1].time) reordered++;
    const indexed = source.map((c, i) => ({ c, i }));
    indexed.sort((x, y) => x.c.time - y.c.time || x.i - y.i);
    candles = [];
    for (const { c } of indexed) {
      if (candles.length && candles[candles.length - 1].time === c.time) {
        candles[candles.length - 1] = { ...c };
        duplicatesRemoved++;
      } else candles.push({ ...c });
    }
  }
  for (const c of candles) Object.freeze(c);
  Object.freeze(candles);
  return { candles, id: datasetFingerprint(candles), duplicatesRemoved, reordered };
}

export class ReplayController {
  private readonly target: ReplayTarget;
  private readonly subs = new SubscriptionManager<{ change: ReplayState }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private index = -1;
  private speed = 5;
  private active = false;
  private carry = 0;
  private frozen: FrozenDataset | null = null;
  private startIndex = 0;
  private endIndex = -1;
  private suspended = false;
  private destroyed = false;

  constructor(target: ReplayTarget) {
    this.target = target;
  }

  get state(): ReplayState {
    const candles = this.candles();
    const last = candles.length - 1;
    const end = this.active ? this.end() : last;
    const span = end - this.startIndex;
    const playing = this.timer !== null;
    return {
      active: this.active,
      playing,
      cursor: this.active ? (candles[this.index]?.time ?? null) : null,
      index: this.index,
      total: candles.length,
      speed: this.speed,
      status: !this.active ? 'live' : playing ? 'playing' : this.index >= end ? 'ended' : 'paused',
      startIndex: this.active ? this.startIndex : 0,
      endIndex: end,
      startTime: this.active ? (candles[this.startIndex]?.time ?? null) : null,
      endTime: candles[end]?.time ?? null,
      firstTime: candles[0]?.time ?? null,
      lastTime: candles[last]?.time ?? null,
      progress: !this.active ? 1 : span <= 0 ? 1 : Math.max(0, Math.min(1, (this.index - this.startIndex) / span)),
      datasetId: this.frozen?.id ?? null,
      duplicatesRemoved: this.frozen?.duplicatesRemoved ?? 0,
      reordered: this.frozen?.reordered ?? 0,
    };
  }

  get dataset(): FrozenDataset | null {
    return this.frozen;
  }

  candles(): readonly Candle[] {
    return this.frozen ? this.frozen.candles : this.target.getAllCandles();
  }

  on(handler: (s: ReplayState) => void): () => void {
    return this.subs.on('change', handler);
  }

  start(fromIndex?: number): void {
    if (this.destroyed || !this.activate()) return;
    const total = this.candles().length;
    this.startIndex = this.clamp(fromIndex ?? Math.max(0, Math.floor(total * 0.6)));
    this.endIndex = -1;
    this.seekIndex(this.startIndex);
  }

  setRange(startIndex: number, endIndex: number): void {
    if (this.destroyed || !this.activate()) return;
    const a = this.clamp(Math.min(startIndex, endIndex));
    const b = this.clamp(Math.max(startIndex, endIndex));
    this.pause();
    this.startIndex = a;
    this.endIndex = b;
    this.seekIndex(a);
  }

  setStart(index: number = this.index): void {
    if (!this.active) return;
    this.startIndex = this.clamp(index);
    if (this.endIndex >= 0 && this.endIndex < this.startIndex) this.endIndex = -1;
    this.emit();
  }

  seekIndex(index: number): void {
    if (this.destroyed) return;
    if (!this.active) {
      if (!this.activate()) return;
      this.startIndex = this.clamp(index);
      this.endIndex = -1;
    }
    const candles = this.candles();
    this.index = this.clamp(index);
    this.target.setReplayCursor(candles[this.index].time);
    this.emit();
  }

  indexAt(time: number): number {
    const candles = this.candles();
    let lo = 0;
    let hi = candles.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (candles[mid].time <= time) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  seekTime(time: number): void {
    if (!this.candles().length && !this.target.getAllCandles().length) return;
    if (!this.active && !this.activate()) return;
    this.seekIndex(this.indexAt(time));
  }

  step(n: number): void {
    if (!this.active) this.start();
    if (!this.active) return;
    this.seekIndex(this.index + n);
  }

  play(): void {
    if (this.destroyed) return;
    if (!this.active) this.start();
    if (!this.active || this.timer) return;
    this.suspended = false;
    if (this.index >= this.end()) this.seekIndex(this.endIndex >= 0 ? this.startIndex : 0);
    this.carry = 0;
    const tickMs = 1000 / Math.min(this.speed, MAX_TICKS_PER_SECOND);
    this.timer = setInterval(() => this.tick(), tickMs);
    this.emit();
  }

  pause(): void {
    this.suspended = false;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.emit();
  }

  stop(): void {
    if (!this.active) return;
    this.pause();
    this.seekIndex(this.startIndex);
  }

  toggle(): void {
    if (this.timer) this.pause();
    else this.play();
  }

  suspend(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.suspended = true;
    this.emit();
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    if (this.active) this.play();
  }

  setSpeed(speed: number): void {
    const next = Math.max(MIN_REPLAY_SPEED, Math.min(MAX_REPLAY_SPEED, Math.round(Number.isFinite(speed) ? speed : this.speed)));
    this.speed = next;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.play();
    } else this.emit();
  }

  exit(): void {
    this.pause();
    const was = this.active || this.frozen !== null;
    this.active = false;
    this.index = -1;
    this.startIndex = 0;
    this.endIndex = -1;
    this.frozen = null;
    this.target.setReplayCursor(null);
    if (was) this.target.setReplayHold?.(false);
    this.emit();
  }

  refresh(): void {
    if (!this.active) return;
    const total = this.candles().length;
    if (this.index >= total) this.seekIndex(total - 1);
    else this.emit();
  }

  destroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.suspended = false;
    this.destroyed = true;
    this.subs.clear();
  }

  private activate(): boolean {
    if (this.active) return true;
    const source = this.target.getAllCandles();
    if (!source.length) return false;
    this.target.setReplayHold?.(true);
    this.frozen = freezeDataset(source);
    this.active = true;
    return true;
  }

  private end(): number {
    const last = this.candles().length - 1;
    return this.endIndex >= 0 ? Math.min(this.endIndex, last) : last;
  }

  private clamp(index: number): number {
    return Math.max(0, Math.min(this.candles().length - 1, Math.round(index)));
  }

  private tick(): void {
    const end = this.end();
    this.carry += this.speed / Math.min(this.speed, MAX_TICKS_PER_SECOND);
    const advance = Math.floor(this.carry);
    this.carry -= advance;
    if (!advance) return;
    if (this.index + advance >= end) {
      this.seekIndex(end);
      this.pause();
      return;
    }
    this.seekIndex(this.index + advance);
  }

  private emit(): void {
    this.subs.emit('change', this.state);
  }
}
