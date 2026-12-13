import { bucketStart, sumVolume } from './intervals.ts';
import type { Candle, Interval, MarketSession } from './types.ts';

export class CandleAggregator {
  constructor(
    private interval: Interval,
    private session: MarketSession = 'continuous',
  ) {}

  setInterval(interval: Interval, session: MarketSession = this.session): void {
    this.interval = interval;
    this.session = session;
  }

  get ms(): number {
    return this.interval.ms;
  }

  bucket(time: number): number {
    return bucketStart(time, this.interval, this.session);
  }

  open(time: number, price: number, volume: number | null): Candle {
    return { time: this.bucket(time), open: price, high: price, low: price, close: price, volume };
  }

  apply(candle: Candle, price: number, volume: number | null, updateClose: boolean): Candle {
    return {
      time: candle.time,
      open: candle.open,
      high: Math.max(candle.high, price),
      low: Math.min(candle.low, price),
      close: updateClose ? price : candle.close,
      volume: sumVolume(candle.volume, volume),
    };
  }

  merge(snapshot: Candle, live: Candle, keepLiveClose: boolean): Candle {
    return {
      time: snapshot.time,
      open: snapshot.open,
      high: Math.max(snapshot.high, live.high),
      low: Math.min(snapshot.low, live.low),
      close: keepLiveClose ? live.close : snapshot.close,
      volume: snapshot.volume === null || live.volume === null ? (snapshot.volume ?? live.volume) : Math.max(snapshot.volume, live.volume),
    };
  }

  flat(time: number, price: number): Candle {
    return { time, open: price, high: price, low: price, close: price, volume: null };
  }
}
