import { PriceScale } from './price-scale.ts';
import { TimeScale } from './time-scale.ts';
import type { PaneRect } from './render-frame.ts';
import type { ChartConfig, ViewportState } from './types.ts';

export interface Layout {
  readonly width: number;
  readonly height: number;
  readonly plotWidth: number;
  readonly main: PaneRect;
  readonly volume: PaneRect | null;
  readonly study: PaneRect | null;
  readonly timeAxisTop: number;
}

export class ViewportController {
  readonly time: TimeScale;
  readonly price = new PriceScale(0.1, 0.1);
  readonly study = new PriceScale(0.12, 0.12);
  private widthPx = 0;
  private heightPx = 0;
  private current: Layout;

  constructor(private readonly config: ChartConfig) {
    this.time = new TimeScale(
      { minBarSpacing: config.minBarSpacing, maxBarSpacing: config.maxBarSpacing },
      config.initialBarSpacing,
      config.rightOffset,
    );
    this.current = this.compute(false, false);
  }

  get layout(): Layout {
    return this.current;
  }

  get state(): ViewportState {
    return { width: this.widthPx, height: this.heightPx, barSpacing: this.time.barSpacing, rightOffset: this.time.rightOffset };
  }

  resize(width: number, height: number, hasVolume: boolean, hasStudy: boolean): void {
    this.widthPx = Math.max(0, Math.floor(width));
    this.heightPx = Math.max(0, Math.floor(height));
    this.relayout(hasVolume, hasStudy);
  }

  relayout(hasVolume: boolean, hasStudy: boolean): void {
    this.current = this.compute(hasVolume, hasStudy);
    this.time.setWidth(this.current.plotWidth);
    this.price.setArea(this.current.main.top, this.current.main.height);
    if (this.current.study) this.study.setArea(this.current.study.top, this.current.study.height);
  }

  private compute(hasVolume: boolean, hasStudy: boolean): Layout {
    const plotWidth = Math.max(0, this.widthPx - this.config.priceAxisWidth);
    const timeAxisTop = Math.max(0, this.heightPx - this.config.timeAxisHeight);
    const studyHeight = hasStudy ? Math.round(timeAxisTop * this.config.studyRatio) : 0;
    const mainHeight = timeAxisTop - studyHeight;
    const volumeHeight = hasVolume ? Math.round(mainHeight * this.config.volumeRatio) : 0;
    const header = Math.round(Math.min(Math.max(0, this.config.headerHeight), mainHeight * 0.3));
    return {
      width: this.widthPx,
      height: this.heightPx,
      plotWidth,
      main: { top: header, height: mainHeight - header },
      volume: hasVolume ? { top: mainHeight - volumeHeight, height: volumeHeight } : null,
      study: hasStudy ? { top: mainHeight, height: studyHeight } : null,
      timeAxisTop,
    };
  }

  pan(dx: number): void {
    this.time.pan(dx);
  }

  zoom(factor: number, anchorX: number): void {
    this.time.zoom(factor, Math.min(this.current.plotWidth, Math.max(0, anchorX)));
  }

  scalePrice(factor: number): void {
    this.price.scaleBy(factor);
  }

  shiftPrice(dy: number): void {
    this.price.shiftBy(dy);
  }

  reset(): void {
    this.time.reset(this.config.initialBarSpacing, this.config.rightOffset);
    this.price.resetAuto();
  }
}
