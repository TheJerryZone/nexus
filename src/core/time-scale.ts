import type { VisibleRange } from './types.ts';

export interface TimeScaleOptions {
  readonly minBarSpacing: number;
  readonly maxBarSpacing: number;
}

export class TimeScale {
  private widthPx = 0;
  private bars = 0;

  constructor(
    private readonly options: TimeScaleOptions,
    public barSpacing: number,
    public rightOffset: number,
  ) {}

  get width(): number {
    return this.widthPx;
  }

  get count(): number {
    return this.bars;
  }

  setWidth(width: number): void {
    this.widthPx = Math.max(0, width);
    this.clamp();
  }

  setCount(count: number, follow: boolean): void {
    const delta = count - this.bars;
    this.bars = count;
    if (!follow && delta > 0 && this.rightOffset < -0.5) this.rightOffset -= delta;
    this.clamp();
  }

  isFollowing(): boolean {
    return this.rightOffset >= -0.5;
  }

  indexToX(index: number): number {
    return this.widthPx - (this.bars - 1 - index + this.rightOffset) * this.barSpacing - this.barSpacing / 2;
  }

  xToIndex(x: number): number {
    return this.bars - 1 + this.rightOffset - (this.widthPx - x - this.barSpacing / 2) / this.barSpacing;
  }

  nearestIndex(x: number): number {
    return Math.min(this.bars - 1, Math.max(0, Math.round(this.xToIndex(x))));
  }

  visibleRange(): VisibleRange | null {
    if (this.bars === 0 || this.widthPx === 0) return null;
    const from = Math.max(0, Math.floor(this.xToIndex(0)));
    const to = Math.min(this.bars - 1, Math.ceil(this.xToIndex(this.widthPx)));
    return from > to ? null : { from, to };
  }

  rightEdgeIndex(): number {
    return this.xToIndex(this.widthPx);
  }

  anchorRight(index: number): void {
    this.rightOffset = index - (this.bars - 1) - 0.5;
    this.clamp();
  }

  scrollToRealtime(rightOffset: number): void {
    this.rightOffset = rightOffset;
    this.clamp();
  }

  pan(dx: number): void {
    this.rightOffset -= dx / this.barSpacing;
    this.clamp();
  }

  zoom(factor: number, anchorX: number): void {
    const anchorIndex = this.xToIndex(anchorX);
    this.barSpacing = Math.min(this.options.maxBarSpacing, Math.max(this.options.minBarSpacing, this.barSpacing * factor));
    this.rightOffset = anchorIndex - this.bars + 1 + (this.widthPx - anchorX - this.barSpacing / 2) / this.barSpacing;
    this.clamp();
  }

  fit(from: number, to: number, paddingBars = 2): void {
    if (this.widthPx === 0 || this.bars === 0) return;
    const span = Math.max(1, to - from + 1) + paddingBars;
    this.barSpacing = Math.min(this.options.maxBarSpacing, Math.max(this.options.minBarSpacing, this.widthPx / span));
    this.rightOffset = to - (this.bars - 1) + paddingBars / 2;
    this.clamp();
  }

  reset(barSpacing: number, rightOffset: number): void {
    this.barSpacing = barSpacing;
    this.rightOffset = rightOffset;
    this.clamp();
  }

  private clamp(): void {
    if (this.widthPx === 0) return;
    const minVisible = Math.min(Math.max(this.bars, 1), 3);
    const max = this.widthPx / this.barSpacing - minVisible;
    const min = -Math.max(0, this.bars - minVisible);
    this.rightOffset = Math.min(max, Math.max(min, this.rightOffset));
  }
}
