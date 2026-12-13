import type { Candle, EngineStats, ProcessorCounters, VisibleRange } from '../core/index.ts';

export type StageState = 'ok' | 'warn' | 'bad' | 'idle';

export interface PipelineInput {
  readonly counters: Readonly<ProcessorCounters>;
  readonly stats: Readonly<EngineStats>;
  readonly candles: readonly Candle[];
  readonly visibleRange: VisibleRange | null;
  readonly barSpacing: number;
  readonly qualityEvents: number;
  readonly precision: number;
}

export interface PipelineStage {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly total: number;
  readonly state: StageState;
  readonly metrics: readonly { readonly label: string; readonly value: string | number }[];
}

export function visiblePriceRange(candles: readonly Candle[], range: VisibleRange | null): { min: number; max: number } | null {
  if (!range || !candles.length) return null;
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].time < range.from) lo = mid + 1;
    else hi = mid;
  }
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = lo; i < candles.length && candles[i].time <= range.to; i++) {
    if (candles[i].low < min) min = candles[i].low;
    if (candles[i].high > max) max = candles[i].high;
  }
  return Number.isFinite(min) ? { min, max } : null;
}

export function pipelineStages(input: PipelineInput): PipelineStage[] {
  const c = input.counters;
  const s = input.stats;
  const passed = c.received - c.rejected;
  const range = visiblePriceRange(input.candles, input.visibleRange);
  const fmt = (v: number) => v.toFixed(input.precision);
  return [
    {
      id: 'validation',
      name: 'Validation',
      role: 'Checks symbol, source, timestamps and values; refuses invalid or too-late events',
      total: c.received,
      state: c.rejected ? 'warn' : c.received ? 'ok' : 'idle',
      metrics: [
        { label: 'Received', value: c.received },
        { label: 'Passed', value: passed },
        { label: 'Rejected', value: c.rejected },
      ],
    },
    {
      id: 'dedup',
      name: 'Deduplication',
      role: 'Drops events whose ID was already processed',
      total: c.duplicates,
      state: c.received ? 'ok' : 'idle',
      metrics: [
        { label: 'Checked', value: passed },
        { label: 'Duplicates', value: c.duplicates },
        { label: 'Unique', value: passed - c.duplicates },
      ],
    },
    {
      id: 'ordering',
      name: 'Ordering',
      role: 'Places late and out-of-order trades without moving a close backwards',
      total: c.outOfOrder + c.late + c.superseded,
      state: c.received ? 'ok' : 'idle',
      metrics: [
        { label: 'Out of order', value: c.outOfOrder },
        { label: 'Late merged', value: c.late },
        { label: 'Superseded', value: c.superseded },
      ],
    },
    {
      id: 'aggregation',
      name: 'Aggregation',
      role: 'Builds candles from trades and reconciles them with history',
      total: c.created + c.updated,
      state: c.received ? 'ok' : 'idle',
      metrics: [
        { label: 'Created', value: c.created },
        { label: 'Updated', value: c.updated },
        { label: 'Revisions', value: c.revisions },
        { label: 'Reconciled', value: c.reconciled },
        { label: 'Gaps', value: c.gaps },
      ],
    },
    {
      id: 'store',
      name: 'Candle store',
      role: 'Holds the ordered candle series and data-quality log',
      total: input.candles.length,
      state: input.candles.length ? 'ok' : 'idle',
      metrics: [
        { label: 'Candles', value: input.candles.length },
        { label: 'Quality events', value: input.qualityEvents },
      ],
    },
    {
      id: 'scale',
      name: 'Scale calculation',
      role: 'Maps the visible time and price range to pixels',
      total: s.sceneRenders,
      state: range ? 'ok' : 'idle',
      metrics: [
        { label: 'Visible bars', value: s.visibleBars },
        { label: 'Bar spacing', value: `${input.barSpacing.toFixed(1)} px` },
        { label: 'Visible low', value: range ? fmt(range.min) : '—' },
        { label: 'Visible high', value: range ? fmt(range.max) : '—' },
      ],
    },
    {
      id: 'rendering',
      name: 'Rendering',
      role: 'Canvas 2D; scene and crosshair layers redraw separately',
      total: s.sceneRenders + s.overlayRenders,
      state: s.sceneRenders ? 'ok' : 'idle',
      metrics: [
        { label: 'Scene frames', value: s.sceneRenders },
        { label: 'Overlay frames', value: s.overlayRenders },
        { label: 'Last scene', value: `${s.lastSceneMs.toFixed(2)} ms` },
        { label: 'Last overlay', value: `${s.lastOverlayMs.toFixed(2)} ms` },
      ],
    },
  ];
}
