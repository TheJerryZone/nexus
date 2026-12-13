import type { PriceScale } from './price-scale.ts';
import type { SeriesStore } from './series-store.ts';
import type { TimeScale } from './time-scale.ts';

export class CoordinateMapper {
  constructor(
    private readonly time: TimeScale,
    private readonly price: PriceScale,
    private readonly store: SeriesStore,
  ) {}

  x(index: number): number {
    return this.time.indexToX(index);
  }

  y(price: number): number {
    return this.price.priceToY(price);
  }

  priceAt(y: number): number {
    return this.price.yToPrice(y);
  }

  indexAt(x: number): number {
    return this.time.nearestIndex(x);
  }

  indexOfTime(time: number): number {
    const i = this.store.lowerBound(time);
    if (i >= this.time.count) return this.time.count - 1;
    return i;
  }

  timeAt(x: number): number | null {
    if (this.time.count === 0) return null;
    return this.store.at(this.indexAt(x))?.time ?? null;
  }
}
