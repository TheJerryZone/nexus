import type { ChartTheme, ChartType } from './types.ts';

export interface PaneRect {
  readonly top: number;
  readonly height: number;
}

export interface CandleGeometry {
  readonly index: number;
  readonly time: number;
  readonly x: number;
  readonly openY: number;
  readonly highY: number;
  readonly lowY: number;
  readonly closeY: number;
  readonly volumeY: number;
  readonly hasVolume: boolean;
  readonly up: boolean;
}

export interface AxisLabel {
  readonly pos: number;
  readonly label: string;
  readonly major: boolean;
}

export interface PriceTag {
  readonly y: number;
  readonly label: string;
  readonly color: string;
}

export interface RegionGeometry {
  readonly x1: number;
  readonly x2: number;
  readonly color: string;
  readonly label: string | null;
}

export interface MarkerGeometry {
  readonly x: number;
  readonly y: number;
  readonly color: string;
  readonly position: 'above' | 'below';
}

export interface LineGeometry {
  readonly points: readonly (readonly [number, number])[];
  readonly color: string;
  readonly label: string;
  readonly width?: number;
  readonly dash?: readonly number[];
}

export interface StudyGeometry {
  readonly pane: PaneRect;
  readonly label: string;
  readonly valueLabel: string;
  readonly color: string;
  readonly points: readonly (readonly [number, number])[];
  readonly bands: readonly { readonly y: number; readonly label: string; readonly color: string }[];
  readonly ticks: readonly AxisLabel[];
}

export interface SceneFrame {
  readonly width: number;
  readonly height: number;
  readonly plotWidth: number;
  readonly theme: ChartTheme;
  readonly chartType: ChartType;
  readonly main: PaneRect;
  readonly volume: PaneRect | null;
  readonly timeAxisTop: number;
  readonly barSpacing: number;
  readonly bodyWidth: number;
  readonly candles: readonly CandleGeometry[];
  readonly priceLabels: readonly AxisLabel[];
  readonly timeLabels: readonly AxisLabel[];
  readonly lastPrice: PriceTag | null;
  readonly selection: { readonly x: number; readonly width: number } | null;
  readonly regions: readonly RegionGeometry[];
  readonly markers: readonly MarkerGeometry[];
  readonly compare: LineGeometry | null;
  readonly lines: readonly LineGeometry[];
  readonly study: StudyGeometry | null;
  readonly replayX: number | null;
  readonly title: string;
  readonly badge: { readonly label: string; readonly color: string } | null;
  readonly status: string | null;
}

export interface LegendFrame {
  readonly items: readonly { readonly label: string; readonly value: string; readonly color?: string }[];
}

export interface OverlayFrame {
  readonly width: number;
  readonly height: number;
  readonly plotWidth: number;
  readonly theme: ChartTheme;
  readonly crosshair: {
    readonly x: number;
    readonly y: number;
    readonly priceLabel: string | null;
    readonly timeLabel: string;
    readonly timeAxisTop: number;
  } | null;
  readonly legend: LegendFrame | null;
  readonly legendTop: number;
}
