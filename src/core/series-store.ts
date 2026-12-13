import type { Candle } from './types.ts';

export interface UpsertResult {
  readonly index: number;
  readonly previous: Candle | null;
}

export class SeriesStore {
  private readonly items: Candle[] = [];

  get length(): number {
    return this.items.length;
  }

  at(index: number): Candle | undefined {
    return this.items[index];
  }

  first(): Candle | undefined {
    return this.items[0];
  }

  last(): Candle | undefined {
    return this.items[this.items.length - 1];
  }

  lowerBound(time: number): number {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.items[mid].time < time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  indexOf(time: number): number {
    const i = this.lowerBound(time);
    return i < this.items.length && this.items[i].time === time ? i : -1;
  }

  get(time: number): Candle | undefined {
    const i = this.indexOf(time);
    return i === -1 ? undefined : this.items[i];
  }

  upsert(candle: Candle): UpsertResult {
    const frozen = Object.freeze({ ...candle });
    const i = this.lowerBound(candle.time);
    if (i < this.items.length && this.items[i].time === candle.time) {
      const previous = this.items[i];
      this.items[i] = frozen;
      return { index: i, previous };
    }
    this.items.splice(i, 0, frozen);
    return { index: i, previous: null };
  }

  replaceAll(candles: readonly Candle[]): void {
    const byTime = new Map<number, Candle>();
    for (const c of candles) byTime.set(c.time, Object.freeze({ ...c }));
    this.items.length = 0;
    this.items.push(...[...byTime.values()].sort((a, b) => a.time - b.time));
  }

  clear(): void {
    this.items.length = 0;
  }

  slice(from: number, to: number): readonly Candle[] {
    return this.items.slice(Math.max(0, from), Math.max(0, to));
  }

  toArray(): readonly Candle[] {
    return this.items.slice();
  }
}
