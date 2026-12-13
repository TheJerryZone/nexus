import { bucketStart, tradeEvent, type Candle, type Interval, type SymbolMeta, type TradeEvent } from '../core/index.ts';

export const SYNTHETIC_META: SymbolMeta = {
  symbol: 'NXS/SIM',
  name: 'NEXUS Synthetic Index',
  kind: 'synthetic',
  currency: 'USD',
  exchange: 'NEXUS LAB',
  precision: 2,
  source: 'synthetic',
};

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rand: () => number): number {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

export interface SyntheticOptions {
  readonly interval: Interval;
  readonly count: number;
  readonly endTime: number;
  readonly startPrice?: number;
  readonly seed?: number;
  readonly baseVolatility?: number;
}

export function generateCandles(options: SyntheticOptions): Candle[] {
  const rand = mulberry32(options.seed ?? 7);
  const ms = options.interval.ms;
  const last = bucketStart(options.endTime, options.interval);
  const base = Math.min(0.03, (options.baseVolatility ?? 0.0016) * Math.sqrt(ms / 60_000));
  let price = options.startPrice ?? 100;
  let regime = 1;
  const out: Candle[] = [];
  for (let i = options.count - 1; i >= 0; i--) {
    if (rand() < 0.012) regime = [0.45, 0.8, 1, 1.6, 2.6][Math.floor(rand() * 5)];
    const vol = base * regime;
    const open = price;
    let high = open;
    let low = open;
    let p = open;
    for (let k = 0; k < 6; k++) {
      p *= Math.exp(gaussian(rand) * vol / Math.sqrt(6));
      high = Math.max(high, p);
      low = Math.min(low, p);
    }
    const close = p;
    price = close;
    const move = Math.abs(close - open) / open;
    out.push({
      time: last - i * ms,
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
      volume: Math.round((400 + rand() * 600) * (1 + move / vol) * regime),
    });
  }
  return out;
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

export class SyntheticTradeStream {
  private timer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private readonly rand: () => number;

  constructor(
    private readonly symbol: string,
    private price: number,
    private readonly emit: (event: TradeEvent) => void,
    seed = 11,
    private readonly volatility = 0.0004,
  ) {
    this.rand = mulberry32(seed);
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(everyMs = 300): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), everyMs);
  }

  tick(now = Date.now()): TradeEvent {
    this.price = round(this.price * Math.exp(gaussian(this.rand) * this.volatility));
    const event = tradeEvent(this.symbol, 'synthetic', now, now, this.price, Math.round(1 + this.rand() * 20), `syn-${++this.seq}`);
    this.emit(event);
    return event;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
