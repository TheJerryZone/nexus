import type { ChartType, Interval, Overlays, Study, SymbolMeta } from './types.ts';

export interface ChartState {
  chartType: ChartType;
  meta: SymbolMeta | null;
  interval: Interval;
  selectedTime: number | null;
  crosshair: { x: number; y: number } | null;
  loading: string | null;
  emptyMessage: string;
  replayCursor: number | null;
  overlays: Overlays;
  study: Study | null;
}

export const EMPTY_OVERLAYS: Overlays = { regions: [], markers: [], compare: null, lines: [] };

export function createChartState(chartType: ChartType, interval: Interval): ChartState {
  return {
    chartType,
    meta: null,
    interval,
    selectedTime: null,
    crosshair: null,
    loading: null,
    emptyMessage: 'No data',
    replayCursor: null,
    overlays: EMPTY_OVERLAYS,
    study: null,
  };
}
