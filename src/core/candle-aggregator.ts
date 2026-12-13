import { bucketStart } from './intervals.ts';
import type { Candle, Interval } from './types.ts';

export class CandleAggregator {
  constructor(private interval: Interval) {}

  setInterval(interval: Interval): void {
    this.interval = interval;
  }

  get ms(): number {
    return this.interval.ms;
  }

  bucket(time: number): number {
    return bucketStart(time, this.interval);
  }

  open(time: number, price: number, volume: number): Candle {
    return { time: this.bucket(time), open: price, high: price, low: price, close: price, volume };
  }

  apply(candle: Candle, price: number, volume: number, updateClose: boolean): Candle {
    return {
      time: candle.time,
      open: candle.open,
      high: Math.max(candle.high, price),
      low: Math.min(candle.low, price),
      close: updateClose ? price : candle.close,
      volume: candle.volume + volume,
    };
  }

  merge(snapshot: Candle, live: Candle, keepLiveClose: boolean): Candle {
    return {
      time: snapshot.time,
      open: snapshot.open,
      high: Math.max(snapshot.high, live.high),
      low: Math.min(snapshot.low, live.low),
      close: keepLiveClose ? live.close : snapshot.close,
      volume: Math.max(snapshot.volume, live.volume),
    };
  }

  flat(time: number, price: number): Candle {
    return { time, open: price, high: price, low: price, close: price, volume: 0 };
  }
}
