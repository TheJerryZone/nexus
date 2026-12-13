import { SubscriptionManager, type Candle } from '../core/index.ts';

export interface ReplayTarget {
  setReplayCursor(time: number | null): void;
  getAllCandles(): readonly Candle[];
}

export interface ReplayState {
  readonly active: boolean;
  readonly playing: boolean;
  readonly cursor: number | null;
  readonly index: number;
  readonly total: number;
  readonly speed: number;
}

export const REPLAY_SPEEDS = [1, 2, 5, 10, 25, 60] as const;

export class ReplayController {
  private readonly target: ReplayTarget;
  private readonly subs = new SubscriptionManager<{ change: ReplayState }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private index = -1;
  private speed = 5;
  private active = false;
  private carry = 0;

  constructor(target: ReplayTarget) {
    this.target = target;
  }

  get state(): ReplayState {
    const candles = this.target.getAllCandles();
    return {
      active: this.active,
      playing: this.timer !== null,
      cursor: this.active ? (candles[this.index]?.time ?? null) : null,
      index: this.index,
      total: candles.length,
      speed: this.speed,
    };
  }

  on(handler: (s: ReplayState) => void): () => void {
    return this.subs.on('change', handler);
  }

  start(fromIndex?: number): void {
    const total = this.target.getAllCandles().length;
    if (!total) return;
    this.active = true;
    this.seekIndex(fromIndex ?? Math.max(0, Math.floor(total * 0.6)));
  }

  seekIndex(index: number): void {
    const candles = this.target.getAllCandles();
    if (!candles.length) return;
    if (!this.active) this.active = true;
    this.index = Math.max(0, Math.min(candles.length - 1, Math.round(index)));
    this.target.setReplayCursor(candles[this.index].time);
    this.emit();
  }

  seekTime(time: number): void {
    const candles = this.target.getAllCandles();
    let lo = 0;
    let hi = candles.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (candles[mid].time <= time) lo = mid;
      else hi = mid - 1;
    }
    this.seekIndex(lo);
  }

  step(n: number): void {
    if (!this.active) this.start();
    this.seekIndex(this.index + n);
  }

  play(): void {
    if (!this.active) this.start();
    if (this.timer) return;
    if (this.index >= this.target.getAllCandles().length - 1) this.seekIndex(0);
    this.carry = 0;
    const tickMs = 1000 / Math.min(this.speed, 30);
    this.timer = setInterval(() => this.tick(), tickMs);
    this.emit();
  }

  pause(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.emit();
  }

  toggle(): void {
    if (this.timer) this.pause();
    else this.play();
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    if (this.timer) {
      this.pause();
      this.play();
    } else this.emit();
  }

  exit(): void {
    this.pause();
    this.active = false;
    this.index = -1;
    this.target.setReplayCursor(null);
    this.emit();
  }

  refresh(): void {
    if (!this.active) return;
    const total = this.target.getAllCandles().length;
    if (this.index >= total) this.seekIndex(total - 1);
    else this.emit();
  }

  destroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.subs.clear();
  }

  private tick(): void {
    const total = this.target.getAllCandles().length;
    this.carry += this.speed / Math.min(this.speed, 30);
    const advance = Math.floor(this.carry);
    this.carry -= advance;
    if (!advance) return;
    if (this.index + advance >= total - 1) {
      this.seekIndex(total - 1);
      this.pause();
      return;
    }
    this.seekIndex(this.index + advance);
  }

  private emit(): void {
    this.subs.emit('change', this.state);
  }
}
