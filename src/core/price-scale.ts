import type { PriceRange } from './types.ts';

export function niceStep(range: number, maxTicks: number): number {
  if (!(range > 0) || maxTicks < 1) return 1;
  const raw = range / maxTicks;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return nice * magnitude;
}

export class PriceScale {
  private topPx = 0;
  private heightPx = 0;
  private lo = 0;
  private hi = 1;
  private manualFactor = 1;
  private manualCenter: number | null = null;

  constructor(
    private readonly marginTop = 0.08,
    private readonly marginBottom = 0.08,
  ) {}

  get top(): number {
    return this.topPx;
  }

  get height(): number {
    return this.heightPx;
  }

  get range(): PriceRange {
    return { min: this.lo, max: this.hi };
  }

  get isAuto(): boolean {
    return this.manualCenter === null;
  }

  setArea(top: number, height: number): void {
    this.topPx = top;
    this.heightPx = Math.max(0, height);
  }

  fit(min: number, max: number): void {
    if (!Number.isFinite(min) || !Number.isFinite(max)) return;
    let lo = min;
    let hi = max;
    if (hi - lo < Math.abs(hi) * 1e-9 || hi === lo) {
      const pad = Math.abs(hi) * 0.01 || 1;
      lo -= pad;
      hi += pad;
    }
    const span = hi - lo;
    lo -= span * this.marginBottom;
    hi += span * this.marginTop;
    if (this.manualCenter !== null) {
      const half = ((hi - lo) / 2) * this.manualFactor;
      lo = this.manualCenter - half;
      hi = this.manualCenter + half;
    }
    this.lo = lo;
    this.hi = hi;
  }

  scaleBy(factor: number): void {
    if (this.manualCenter === null) this.manualCenter = (this.lo + this.hi) / 2;
    this.manualFactor = Math.min(20, Math.max(0.05, this.manualFactor * factor));
  }

  shiftBy(dy: number): void {
    if (this.heightPx === 0) return;
    if (this.manualCenter === null) this.manualCenter = (this.lo + this.hi) / 2;
    this.manualCenter += (dy / this.heightPx) * (this.hi - this.lo);
  }

  resetAuto(): void {
    this.manualCenter = null;
    this.manualFactor = 1;
  }

  priceToY(price: number): number {
    if (!(this.hi > this.lo)) return this.topPx + this.heightPx / 2;
    return this.topPx + (1 - (price - this.lo) / (this.hi - this.lo)) * this.heightPx;
  }

  yToPrice(y: number): number {
    if (this.heightPx <= 0) return (this.lo + this.hi) / 2;
    return this.lo + (1 - (y - this.topPx) / this.heightPx) * (this.hi - this.lo);
  }

  ticks(minSpacingPx: number): number[] {
    if (this.heightPx <= 0) return [];
    const step = niceStep(this.hi - this.lo, Math.max(1, Math.floor(this.heightPx / minSpacingPx)));
    const out: number[] = [];
    for (let v = Math.ceil(this.lo / step) * step; v <= this.hi; v += step) out.push(Number(v.toPrecision(12)));
    return out;
  }
}
