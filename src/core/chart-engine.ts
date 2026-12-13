import { createChartState, EMPTY_OVERLAYS, type ChartState } from './chart-state.ts';
import { CoordinateMapper } from './coordinate-mapper.ts';
import { barEvent } from './data-normalizer.ts';
import { EventProcessor, type ProcessorCounters } from './event-processor.ts';
import { formatDateTime, formatPercent, formatPrice, formatVolume } from './format.ts';
import { intervalById } from './intervals.ts';
import type { AxisLabel, CandleGeometry, LineGeometry, OverlayFrame, SceneFrame, StudyGeometry } from './render-frame.ts';
import { SeriesStore } from './series-store.ts';
import { isScheduledClosure } from './sessions.ts';
import { SubscriptionManager } from './subscription-manager.ts';
import { buildTimeTicks } from './time-axis.ts';
import type {
  Candle,
  CandleMeta,
  ChartConfig,
  ChartTheme,
  ChartType,
  DataQualityEvent,
  DataSource,
  Interval,
  LinePoint,
  LineSeries,
  MarketEvent,
  Overlays,
  ProcessingRecord,
  Study,
  SymbolMeta,
  VisibleRange,
} from './types.ts';
import { ViewportController } from './viewport-controller.ts';

export interface EngineHost {
  requestFrame(): void;
  now(): number;
}

export interface CandleInfo {
  readonly index: number;
  readonly candle: Candle;
  readonly previous: Candle | null;
  readonly meta: CandleMeta | undefined;
}

export type DataChangeReason = 'series' | 'history' | 'event' | 'reconcile' | 'interval' | 'replay';

export interface EngineEvents {
  reset: { readonly meta: SymbolMeta | null; readonly interval: Interval };
  crosshair: CandleInfo | null;
  select: CandleInfo | null;
  data: { readonly reason: DataChangeReason; readonly count: number };
  record: ProcessingRecord;
  quality: DataQualityEvent;
  viewport: { readonly from: number; readonly to: number } | null;
  render: { readonly layer: 'scene' | 'overlay'; readonly durationMs: number; readonly candles: number };
  state: { readonly chartType: ChartType; readonly interval: Interval; readonly loading: string | null };
}

export interface EngineStats {
  sceneRenders: number;
  overlayRenders: number;
  lastSceneMs: number;
  lastOverlayMs: number;
  visibleBars: number;
  dataUpdates: number;
  foreignEvents: number;
}

export interface HistoryOptions {
  readonly source?: DataSource;
  readonly asOf?: number;
  readonly reconcile?: boolean;
}

export const DEFAULT_THEME: ChartTheme = {
  background: '#070b14',
  grid: 'rgba(148, 163, 184, 0.07)',
  text: '#c4cdda',
  textMuted: '#6b7a90',
  axisBorder: 'rgba(148, 163, 184, 0.16)',
  up: '#22d3ee',
  down: '#f97362',
  upVolume: 'rgba(34, 211, 238, 0.28)',
  downVolume: 'rgba(249, 115, 98, 0.28)',
  line: '#38bdf8',
  lineFill: 'rgba(56, 189, 248, 0.16)',
  crosshair: 'rgba(196, 205, 218, 0.45)',
  crosshairLabel: '#1e293b',
  crosshairLabelText: '#e2e8f0',
  selection: 'rgba(56, 189, 248, 0.12)',
  accent: '#3b82f6',
  alert: '#f59e0b',
  fontFamily: "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",
};

export const DEFAULT_CONFIG: ChartConfig = {
  chartType: 'candles',
  theme: DEFAULT_THEME,
  priceAxisWidth: 76,
  timeAxisHeight: 28,
  headerHeight: 46,
  volumeRatio: 0.2,
  studyRatio: 0.26,
  initialBarSpacing: 9,
  minBarSpacing: 0.6,
  maxBarSpacing: 64,
  rightOffset: 6,
  maxLateBuckets: 3,
  fillGaps: false,
  showVolume: true,
};

const SOURCE_BADGES: Record<DataSource, { label: string; color: string }> = {
  live: { label: 'LIVE', color: '#22d3ee' },
  historical: { label: 'HISTORICAL', color: '#94a3b8' },
  synthetic: { label: 'SYNTHETIC DATA', color: '#f59e0b' },
  chaos: { label: 'CHAOS SIMULATION', color: '#f97316' },
};

const QUALITY_LOG_SIZE = 500;
const MAX_HELD_EVENTS = 50_000;

function pointLowerBound(points: readonly LinePoint[], time: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sortedLine(line: LineSeries): LineSeries {
  for (let i = 1; i < line.points.length; i++) {
    if (line.points[i].time < line.points[i - 1].time) return { ...line, points: [...line.points].sort((a, b) => a.time - b.time) };
  }
  return line;
}

interface ViewAnchor {
  readonly time: number;
  readonly offset: number;
}

export class ChartEngine {
  readonly store = new SeriesStore();
  readonly processor: EventProcessor;
  readonly viewport: ViewportController;
  readonly state: ChartState;
  readonly stats: EngineStats = {
    sceneRenders: 0,
    overlayRenders: 0,
    lastSceneMs: 0,
    lastOverlayMs: 0,
    visibleBars: 0,
    dataUpdates: 0,
    foreignEvents: 0,
  };
  private readonly config: ChartConfig;
  private readonly mapper: CoordinateMapper;
  private readonly subs = new SubscriptionManager<EngineEvents>();
  private readonly qualityLog: DataQualityEvent[] = [];
  private qualitySeq = 0;
  private host: EngineHost | null;
  private dirtyScene = true;
  private dirtyOverlay = true;
  private hasVolume = false;
  private hoverIndex = -1;
  private badgeOverride: { label: string; color: string } | null = null;
  private lastViewport = '';
  private destroyed = false;
  private holdOn = false;
  private held: ({ readonly events: readonly MarketEvent[] } | { readonly candles: readonly Candle[]; readonly options: HistoryOptions })[] = [];
  private heldEvents = 0;
  private heldDropped = 0;

  constructor(config: Partial<ChartConfig> = {}, host: EngineHost | null = null, interval: Interval = intervalById('1min')) {
    this.config = { ...DEFAULT_CONFIG, ...config, theme: { ...DEFAULT_THEME, ...config.theme } };
    this.host = host;
    this.state = createChartState(this.config.chartType, interval);
    this.viewport = new ViewportController(this.config);
    this.mapper = new CoordinateMapper(this.viewport.time, this.viewport.price, this.store);
    this.processor = new EventProcessor(
      this.store,
      {
        interval,
        maxLateBuckets: this.config.maxLateBuckets,
        fillGaps: this.config.fillGaps,
        isExpectedGap: (from, to) => isScheduledClosure(this.state.meta?.session ?? 'continuous', from, to, this.state.interval.ms),
      },
      () => this.now(),
      {
        record: (r) => this.subs.emit('record', r),
        quality: (q) => this.logQuality(q),
      },
    );
  }

  get theme(): ChartTheme {
    return this.config.theme;
  }

  get counters(): Readonly<ProcessorCounters> {
    return this.processor.counters;
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  attachHost(host: EngineHost | null): void {
    this.host = host;
    if (host) this.invalidate(true);
  }

  on<K extends keyof EngineEvents>(type: K, handler: (payload: EngineEvents[K]) => void): () => void {
    return this.subs.on(type, handler);
  }

  now(): number {
    return this.host?.now() ?? Date.now();
  }

  logQuality(q: Omit<DataQualityEvent, 'id'>): DataQualityEvent {
    const event: DataQualityEvent = { ...q, id: ++this.qualitySeq };
    this.qualityLog.push(event);
    if (this.qualityLog.length > QUALITY_LOG_SIZE) this.qualityLog.splice(0, this.qualityLog.length - QUALITY_LOG_SIZE);
    this.subs.emit('quality', event);
    return event;
  }

  qualityEvents(): readonly DataQualityEvent[] {
    return this.qualityLog.slice();
  }

  setSeries(meta: SymbolMeta, interval: Interval, candles: readonly Candle[] = [], options: HistoryOptions = {}): void {
    this.state.meta = meta;
    this.state.interval = interval;
    this.state.selectedTime = null;
    this.state.replayCursor = null;
    this.clearHold();
    this.state.overlays = EMPTY_OVERLAYS;
    this.hoverIndex = -1;
    this.processor.reset(interval, meta.session ?? 'continuous');
    this.subs.emit('reset', { meta: this.state.meta, interval });
    this.viewport.reset();
    this.qualityLog.length = 0;
    if (candles.length) this.ingestBars(candles, options.source ?? meta.source, options.asOf, false);
    this.afterData('series', true);
    this.emitState();
  }

  loadHistory(candles: readonly Candle[], options: HistoryOptions = {}): ProcessingRecord[] {
    if (!this.state.meta) return [];
    if (this.holdOn) {
      this.hold({ candles: candles.slice(), options }, candles.length);
      return [];
    }
    const reconcile = options.reconcile ?? this.store.length > 0;
    const anchor = this.captureAnchor();
    const records = this.ingestBars(candles, options.source ?? 'historical', options.asOf, reconcile);
    this.afterData(reconcile ? 'reconcile' : 'history', this.viewport.time.isFollowing(), anchor);
    return records;
  }

  private ingestBars(candles: readonly Candle[], source: DataSource, asOf: number | undefined, reconcile: boolean): ProcessingRecord[] {
    const meta = this.state.meta;
    if (!meta || !this.acceptsSource(source)) return [];
    const now = this.now();
    const cap = asOf ?? now;
    const ms = this.state.interval.ms;
    const events = candles.map((c) => barEvent(c, meta.symbol, source, now, Math.min(c.time + ms - 1, cap)));
    return this.processor.processBatch(events, reconcile ? 'reconcile' : 'ingest');
  }

  pushEvent(event: MarketEvent): ProcessingRecord | null {
    const records = this.pushEvents([event]);
    return records[0] ?? null;
  }

  pushEvents(events: readonly MarketEvent[]): ProcessingRecord[] {
    const meta = this.state.meta;
    if (!meta || this.destroyed) return [];
    if (this.holdOn) {
      this.hold({ events: events.slice() }, events.length);
      return [];
    }
    const follow = this.viewport.time.isFollowing();
    const anchor = this.captureAnchor();
    const out: ProcessingRecord[] = [];
    for (const event of events) {
      if (event.symbol !== meta.symbol || !this.acceptsSource(event.source)) {
        this.stats.foreignEvents++;
        continue;
      }
      out.push(this.processor.process(event));
    }
    if (out.length) this.afterData('event', follow, anchor);
    return out;
  }

  setReplayHold(on: boolean): void {
    if (on === this.holdOn || this.destroyed) return;
    this.holdOn = on;
    if (on) {
      this.heldDropped = 0;
      return;
    }
    const queue = this.held;
    this.held = [];
    this.heldEvents = 0;
    for (const item of queue) {
      if ('events' in item) this.pushEvents(item.events);
      else this.loadHistory(item.candles, item.options);
    }
  }

  replayHold(): { readonly active: boolean; readonly held: number; readonly dropped: number } {
    return { active: this.holdOn, held: this.heldEvents, dropped: this.heldDropped };
  }

  private hold(item: (typeof this.held)[number], size: number): void {
    this.held.push(item);
    this.heldEvents += size;
    while (this.heldEvents > MAX_HELD_EVENTS && this.held.length > 1) {
      const dropped = this.held.shift()!;
      const n = 'events' in dropped ? dropped.events.length : dropped.candles.length;
      this.heldEvents -= n;
      this.heldDropped += n;
    }
  }

  private clearHold(): void {
    this.holdOn = false;
    this.held = [];
    this.heldEvents = 0;
    this.heldDropped = 0;
  }

  private acceptsSource(source: DataSource): boolean {
    const synthetic = (s: DataSource | undefined) => s === 'synthetic' || s === 'chaos';
    return !synthetic(source) || synthetic(this.state.meta?.source);
  }

  setTimeframe(interval: Interval): void {
    this.state.interval = interval;
    this.state.selectedTime = null;
    this.state.replayCursor = null;
    this.clearHold();
    this.hoverIndex = -1;
    this.processor.reset(interval);
    this.subs.emit('reset', { meta: this.state.meta, interval });
    this.viewport.reset();
    this.afterData('interval', true);
    this.emitState();
  }

  setChartType(type: ChartType): void {
    if (this.state.chartType === type) return;
    this.state.chartType = type;
    this.emitState();
    this.invalidate(true);
  }

  setLoading(message: string | null): void {
    this.state.loading = message;
    this.emitState();
    this.invalidate(true);
  }

  setEmptyMessage(message: string): void {
    this.state.emptyMessage = message;
    this.invalidate(true);
  }

  setBadge(badge: { label: string; color: string } | null): void {
    this.badgeOverride = badge;
    this.invalidate(true);
  }

  setReplayCursor(time: number | null): void {
    if (this.state.replayCursor === time) return;
    const follow = this.viewport.time.isFollowing();
    this.state.replayCursor = time;
    this.afterData('replay', follow || time === null);
  }

  setOverlays(overlays: Partial<Overlays>): void {
    const lines = overlays.lines ? overlays.lines.map(sortedLine) : this.state.overlays.lines;
    this.state.overlays = { ...this.state.overlays, ...overlays, lines };
    this.invalidate(true);
  }

  setStudy(study: Study | null): void {
    this.state.study = study;
    this.relayout();
    this.invalidate(true);
  }

  setVisibleRange(fromTime: number, toTime: number): void {
    const count = this.displayCount();
    if (count === 0) return;
    const from = Math.min(count - 1, this.store.lowerBound(fromTime));
    const to = Math.max(from, Math.min(count - 1, this.store.lowerBound(toTime + 1) - 1));
    this.viewport.time.fit(from, to);
    this.invalidate(true);
  }

  visibleRange(): VisibleRange | null {
    const r = this.viewport.time.visibleRange();
    if (!r) return null;
    const a = this.store.at(r.from);
    const b = this.store.at(r.to);
    return a && b ? { from: a.time, to: b.time } : null;
  }

  resize(width: number, height: number): void {
    this.viewport.resize(width, height, this.hasVolume, this.state.study !== null);
    this.invalidate(true);
  }

  pointerMove(x: number, y: number): void {
    this.state.crosshair = { x, y };
    const layout = this.viewport.layout;
    const inside = x >= 0 && x <= layout.plotWidth && y >= 0 && y <= layout.timeAxisTop && this.displayCount() > 0;
    const index = inside ? this.mapper.indexAt(x) : -1;
    if (index !== this.hoverIndex) {
      this.hoverIndex = index;
      this.subs.emit('crosshair', index >= 0 ? this.infoAt(index) : null);
    }
    this.invalidate(false);
  }

  pointerLeave(): void {
    this.state.crosshair = null;
    if (this.hoverIndex !== -1) {
      this.hoverIndex = -1;
      this.subs.emit('crosshair', null);
    }
    this.invalidate(false);
  }

  panBy(dx: number): void {
    this.viewport.pan(dx);
    this.invalidate(true);
  }

  zoomAt(x: number, factor: number): void {
    this.viewport.zoom(factor, x);
    this.invalidate(true);
  }

  scalePriceBy(factor: number): void {
    this.viewport.scalePrice(factor);
    this.invalidate(true);
  }

  shiftPriceBy(dy: number): void {
    this.viewport.shiftPrice(dy);
    this.invalidate(true);
  }

  resetView(): void {
    this.viewport.reset();
    this.invalidate(true);
  }

  scrollToRealtime(): void {
    this.viewport.time.scrollToRealtime(this.config.rightOffset);
    this.invalidate(true);
  }

  private captureAnchor(): ViewAnchor | null {
    const time = this.viewport.time;
    const count = this.displayCount();
    if (count === 0 || time.width === 0 || time.isFollowing()) return null;
    const right = time.rightEdgeIndex();
    const index = Math.min(count - 1, Math.max(0, Math.floor(right)));
    const candle = this.store.at(index);
    return candle ? { time: candle.time, offset: right - index } : null;
  }

  private restoreAnchor(anchor: ViewAnchor): void {
    const index = this.store.indexOf(anchor.time);
    if (index >= 0 && index < this.displayCount()) this.viewport.time.anchorRight(index + anchor.offset);
  }

  selectAt(x: number): CandleInfo | null {
    if (this.displayCount() === 0 || x < 0 || x > this.viewport.layout.plotWidth) return null;
    return this.select(this.store.at(this.mapper.indexAt(x))?.time ?? null);
  }

  select(time: number | null): CandleInfo | null {
    const index = time === null ? -1 : this.store.indexOf(time);
    this.state.selectedTime = index >= 0 && index < this.displayCount() ? time : null;
    const info = this.state.selectedTime === null ? null : this.infoAt(index);
    this.subs.emit('select', info);
    this.invalidate(true);
    return info;
  }

  selectRelative(step: number): CandleInfo | null {
    const count = this.displayCount();
    if (count === 0) return null;
    const current = this.state.selectedTime === null ? count - 1 : this.store.indexOf(this.state.selectedTime);
    const index = Math.min(count - 1, Math.max(0, current + step));
    const range = this.viewport.time.visibleRange();
    if (range && (index < range.from + 1 || index > range.to - 1)) {
      this.viewport.time.pan((index < range.from + 1 ? range.from + 1 - index : range.to - 1 - index) * this.viewport.time.barSpacing);
    }
    return this.select(this.store.at(index)?.time ?? null);
  }

  candles(): readonly Candle[] {
    return this.store.slice(0, this.displayCount());
  }

  allCandles(): readonly Candle[] {
    return this.store.toArray();
  }

  candleInfo(time: number): CandleInfo | null {
    const index = this.store.indexOf(time);
    return index < 0 ? null : this.infoAt(index);
  }

  private infoAt(index: number): CandleInfo | null {
    const candle = this.store.at(index);
    if (!candle) return null;
    return {
      index,
      candle,
      previous: this.store.at(index - 1) ?? null,
      meta: this.processor.candleMeta(candle.time),
    };
  }

  displayCount(): number {
    const cursor = this.state.replayCursor;
    return cursor === null ? this.store.length : this.store.lowerBound(cursor + 1);
  }

  private afterData(reason: DataChangeReason, follow: boolean, anchor: ViewAnchor | null = null): void {
    this.stats.dataUpdates++;
    const volume = this.config.showVolume && this.detectVolume();
    if (volume !== this.hasVolume) {
      this.hasVolume = volume;
      this.relayout();
    }
    this.viewport.time.setCount(this.displayCount(), follow);
    if (anchor && !follow) this.restoreAnchor(anchor);
    if (this.state.selectedTime !== null && this.store.indexOf(this.state.selectedTime) >= this.displayCount()) {
      this.state.selectedTime = null;
      this.subs.emit('select', null);
    }
    this.subs.emit('data', { reason, count: this.store.length });
    this.invalidate(true);
  }

  private detectVolume(): boolean {
    const n = this.store.length;
    for (let i = Math.max(0, n - 300); i < n; i++) if ((this.store.at(i)?.volume ?? 0) > 0) return true;
    return false;
  }

  private relayout(): void {
    this.viewport.relayout(this.hasVolume, this.state.study !== null);
  }

  private emitState(): void {
    this.subs.emit('state', { chartType: this.state.chartType, interval: this.state.interval, loading: this.state.loading });
  }

  invalidate(scene: boolean): void {
    if (this.destroyed) return;
    if (scene) this.dirtyScene = true;
    this.dirtyOverlay = true;
    this.host?.requestFrame();
  }

  needsRender(): { scene: boolean; overlay: boolean } {
    return { scene: this.dirtyScene, overlay: this.dirtyOverlay };
  }

  reportRender(layer: 'scene' | 'overlay', durationMs: number): void {
    if (layer === 'scene') {
      this.stats.sceneRenders++;
      this.stats.lastSceneMs = durationMs;
    } else {
      this.stats.overlayRenders++;
      this.stats.lastOverlayMs = durationMs;
    }
    if (this.subs.has('render')) this.subs.emit('render', { layer, durationMs, candles: this.stats.visibleBars });
  }

  private precision(): number {
    return this.state.meta?.precision ?? 2;
  }

  buildScene(): SceneFrame {
    this.dirtyScene = false;
    const layout = this.viewport.layout;
    const theme = this.config.theme;
    const time = this.viewport.time;
    const price = this.viewport.price;
    const count = this.displayCount();
    const range = time.visibleRange();
    const visible = range ? this.store.slice(range.from, range.to + 1) : [];
    const from = range?.from ?? 0;
    const isLine = this.state.chartType === 'line';
    const overlays = this.state.overlays;
    this.stats.visibleBars = visible.length;

    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    let maxVolume = 0;
    for (const c of visible) {
      lo = Math.min(lo, isLine ? c.close : c.low);
      hi = Math.max(hi, isLine ? c.close : c.high);
      maxVolume = Math.max(maxVolume, c.volume ?? 0);
    }
    const compare = overlays.compare;
    const anchorIndex = compare ? this.store.lowerBound(compare.anchorTime) : -1;
    const anchorCandle = anchorIndex >= 0 ? this.store.at(anchorIndex) : undefined;
    const compareScale = compare && anchorCandle && compare.closes[0] ? anchorCandle.close / compare.closes[0] : 0;
    if (compare && compareScale && range) {
      for (let k = Math.max(0, from - anchorIndex); k < compare.closes.length && anchorIndex + k <= range.to; k++) {
        const v = compare.closes[k] * compareScale;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    const linePoints = this.visibleLinePoints(range, count);
    for (const pts of linePoints) {
      for (const p of pts) {
        if (p.index < from || p.index > (range?.to ?? -1)) continue;
        lo = Math.min(lo, p.value);
        hi = Math.max(hi, p.value);
      }
    }
    if (visible.length) price.fit(lo, hi);

    const volumePane = layout.volume;
    const candles: CandleGeometry[] = visible.map((c, i) => ({
      index: from + i,
      time: c.time,
      x: time.indexToX(from + i),
      openY: price.priceToY(c.open),
      highY: price.priceToY(c.high),
      lowY: price.priceToY(c.low),
      closeY: price.priceToY(c.close),
      volumeY: volumePane && maxVolume > 0 && c.volume !== null ? volumePane.top + volumePane.height * (1 - c.volume / maxVolume) : 0,
      hasVolume: c.volume !== null,
      up: c.close >= c.open,
    }));

    const precision = this.precision();
    const priceLabels: AxisLabel[] = visible.length
      ? price.ticks(46).map((p) => ({ pos: price.priceToY(p), label: formatPrice(p, precision), major: false }))
      : [];
    const timeLabels: AxisLabel[] = buildTimeTicks(visible, from, time.barSpacing, this.state.interval.ms).map((t) => ({
      pos: time.indexToX(t.index),
      label: t.label,
      major: t.major,
    }));

    const last = count > 0 ? this.store.at(count - 1) : undefined;
    const lastPrice = last
      ? { y: price.priceToY(last.close), label: formatPrice(last.close, precision), color: last.close >= last.open ? theme.up : theme.down }
      : null;

    const selIndex = this.state.selectedTime === null ? -1 : this.store.indexOf(this.state.selectedTime);
    const selection = selIndex >= 0 && selIndex < count ? { x: time.indexToX(selIndex), width: time.barSpacing } : null;

    const half = time.barSpacing / 2;
    const regions = count
      ? overlays.regions.flatMap((r) => {
          const a = this.store.lowerBound(r.from);
          const b = Math.min(count, this.store.lowerBound(r.to + 1)) - 1;
          if (a > b || a >= count) return [];
          const x1 = time.indexToX(a) - half;
          const x2 = time.indexToX(b) + half;
          if (x2 < 0 || x1 > layout.plotWidth) return [];
          return [{ x1, x2, color: r.color, label: r.label ?? null }];
        })
      : [];

    const markers = overlays.markers.flatMap((m) => {
      const idx = this.store.indexOf(m.time);
      if (idx < 0 || idx >= count || !range || idx < range.from || idx > range.to) return [];
      const c = this.store.at(idx)!;
      return [{
        x: time.indexToX(idx),
        y: m.position === 'above' ? price.priceToY(c.high) - 7 : price.priceToY(c.low) + 7,
        color: m.color,
        position: m.position,
      }];
    });

    let compareLine: SceneFrame['compare'] = null;
    if (compare && compareScale && range) {
      const points: [number, number][] = [];
      const start = Math.max(0, from - anchorIndex - 1);
      for (let k = start; k < compare.closes.length && anchorIndex + k <= range.to + 1; k++) {
        points.push([time.indexToX(anchorIndex + k), price.priceToY(compare.closes[k] * compareScale)]);
      }
      compareLine = { points, color: compare.color, label: compare.label };
    }

    const replayX = this.state.replayCursor !== null && count > 0 ? time.indexToX(count - 1) + half : null;
    const meta = this.state.meta;
    const badge = this.state.replayCursor !== null ? { label: meta && (meta.source === 'synthetic' || meta.source === 'chaos') ? 'SYNTHETIC REPLAY' : 'REPLAY', color: '#c084fc' } : this.badgeOverride ?? (meta ? SOURCE_BADGES[meta.source] : null);

    return {
      width: layout.width,
      height: layout.height,
      plotWidth: layout.plotWidth,
      theme,
      chartType: this.state.chartType,
      main: layout.main,
      volume: maxVolume > 0 ? volumePane : null,
      timeAxisTop: layout.timeAxisTop,
      barSpacing: time.barSpacing,
      bodyWidth: time.barSpacing < 3 ? 1 : Math.max(1, Math.floor(time.barSpacing * 0.68)),
      candles,
      priceLabels,
      timeLabels,
      lastPrice,
      selection,
      regions,
      markers,
      compare: compareLine,
      lines: this.state.overlays.lines.map((line, i): LineGeometry => ({
        points: linePoints[i].map((p) => [time.indexToX(p.index), price.priceToY(p.value)] as [number, number]),
        color: line.color,
        label: line.label,
        width: line.width,
        dash: line.dash,
      })),
      study: this.buildStudy(visible, from),
      replayX,
      title: meta ? `${meta.symbol} · ${this.state.interval.label}` : '',
      badge,
      status: this.state.loading ?? (count === 0 ? this.state.emptyMessage : null),
    };
  }

  private timeToIndex(t: number, count: number): number | null {
    const i = this.store.lowerBound(t);
    if (i < count && this.store.at(i)!.time === t) return i;
    if (i === 0 || i >= count) return null;
    const a = this.store.at(i - 1)!.time;
    const b = this.store.at(i)!.time;
    return i - 1 + (t - a) / (b - a);
  }

  private visibleLinePoints(range: VisibleRange | null, count: number): { index: number; value: number }[][] {
    const lines = this.state.overlays.lines;
    if (!range || count === 0) return lines.map(() => []);
    const fromTime = this.store.at(Math.max(0, range.from - 1))!.time;
    const toTime = this.store.at(Math.min(count - 1, range.to + 1))!.time;
    return lines.map((line) => {
      const out: { index: number; value: number }[] = [];
      for (let k = pointLowerBound(line.points, fromTime); k < line.points.length && line.points[k].time <= toTime; k++) {
        const p = line.points[k];
        if (!Number.isFinite(p.value)) continue;
        const index = this.timeToIndex(p.time, count);
        if (index !== null) out.push({ index, value: p.value });
      }
      return out;
    });
  }

  private lineValueAt(line: LineSeries, time: number): number | null {
    const k = pointLowerBound(line.points, time + 1) - 1;
    return k >= 0 && Number.isFinite(line.points[k].value) ? line.points[k].value : null;
  }

  private buildStudy(visible: readonly Candle[], from: number): StudyGeometry | null {
    const study = this.state.study;
    const pane = this.viewport.layout.study;
    if (!study || !pane) return null;
    const scale = this.viewport.study;
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    let latest: number | null = null;
    for (const c of visible) {
      const v = study.values.get(c.time);
      if (v === undefined) continue;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
      latest = v;
    }
    for (const b of study.bands) {
      lo = Math.min(lo, b.value);
      hi = Math.max(hi, b.value);
    }
    if (Number.isFinite(lo)) scale.fit(Math.max(0, lo), hi);
    const points: [number, number][] = [];
    visible.forEach((c, i) => {
      const v = study.values.get(c.time);
      if (v !== undefined) points.push([this.viewport.time.indexToX(from + i), scale.priceToY(v)]);
    });
    return {
      pane,
      label: study.label,
      color: study.color,
      valueLabel: latest === null ? '' : study.format(latest),
      points,
      bands: study.bands.map((b) => ({ y: scale.priceToY(b.value), label: b.label, color: b.color })),
      ticks: Number.isFinite(lo)
        ? scale.ticks(28).map((v) => ({ pos: scale.priceToY(v), label: study.format(v), major: false }))
        : [],
    };
  }

  buildOverlay(): OverlayFrame {
    this.dirtyOverlay = false;
    const layout = this.viewport.layout;
    const theme = this.config.theme;
    const count = this.displayCount();
    const ch = this.state.crosshair;
    let crosshair: OverlayFrame['crosshair'] = null;
    let legendIndex = count - 1;
    if (ch && count > 0 && ch.x >= 0 && ch.x <= layout.plotWidth && ch.y >= 0 && ch.y <= layout.timeAxisTop) {
      const index = this.mapper.indexAt(ch.x);
      const candle = this.store.at(index);
      if (candle) {
        legendIndex = index;
        const studyPane = layout.study;
        const inStudy = studyPane && this.state.study && ch.y >= studyPane.top;
        const priceLabel = inStudy
          ? this.state.study!.format(this.viewport.study.yToPrice(ch.y))
          : formatPrice(this.mapper.priceAt(ch.y), this.precision());
        crosshair = {
          x: this.mapper.x(index),
          y: ch.y,
          priceLabel,
          timeLabel: formatDateTime(candle.time, this.state.interval.ms),
          timeAxisTop: layout.timeAxisTop,
        };
      }
    }
    const c = legendIndex >= 0 ? this.store.at(legendIndex) : undefined;
    const prev = legendIndex > 0 ? this.store.at(legendIndex - 1) : undefined;
    const precision = this.precision();
    const color = c && c.close >= c.open ? theme.up : theme.down;
    const legend = c
      ? {
          items: [
            { label: 'O', value: formatPrice(c.open, precision), color },
            { label: 'H', value: formatPrice(c.high, precision), color },
            { label: 'L', value: formatPrice(c.low, precision), color },
            { label: 'C', value: formatPrice(c.close, precision), color },
            ...(prev ? [{ label: 'Δ', value: formatPercent(((c.close - prev.close) / prev.close) * 100), color }] : []),
            ...(this.hasVolume ? [{ label: 'V', value: formatVolume(c.volume) }] : []),
            ...this.state.overlays.lines.flatMap((line) => {
              const v = this.lineValueAt(line, c.time);
              return v === null ? [] : [{ label: line.label, value: formatPrice(v, precision), color: line.color }];
            }),
          ],
        }
      : null;
    return { width: layout.width, height: layout.height, plotWidth: layout.plotWidth, theme, crosshair, legend: layout.main.top >= 40 ? legend : null, legendTop: 30 };
  }

  emitViewportIfChanged(): void {
    const r = this.visibleRange();
    const key = r ? `${r.from}:${r.to}` : '';
    if (key === this.lastViewport) return;
    this.lastViewport = key;
    this.subs.emit('viewport', r);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.subs.clear();
    this.store.clear();
    this.host = null;
  }
}
