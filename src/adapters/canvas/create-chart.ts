import {
  ChartEngine,
  type Candle,
  type CandleInfo,
  type ChartConfig,
  type ChartType,
  type DataQualityEvent,
  type EngineEvents,
  type EngineStats,
  type HistoryOptions,
  type Interval,
  type MarketEvent,
  type Overlays,
  type ProcessingRecord,
  type ProcessorCounters,
  type Study,
  type SymbolMeta,
  type ViewportState,
  type VisibleRange,
  intervalById,
} from '../../core/index.ts';
import { CanvasRenderer } from './canvas-renderer.ts';
import { InteractionController, type TouchPolicy } from './interaction-controller.ts';

export interface ChartOptions extends Partial<ChartConfig> {
  readonly interval?: Interval;
  readonly ariaLabel?: string;
  readonly clock?: () => number;
  readonly touchAction?: TouchPolicy;
}

export interface ChartSnapshot {
  readonly chartType: ChartType;
  readonly interval: Interval;
  readonly meta: SymbolMeta | null;
  readonly selectedTime: number | null;
  readonly replayCursor: number | null;
  readonly loading: string | null;
  readonly viewport: ViewportState;
  readonly visibleRange: VisibleRange | null;
  readonly candleCount: number;
}

export interface ResourceReport {
  readonly listeners: number;
  readonly subscriptions: number;
  readonly pendingFrame: boolean;
  readonly observing: boolean;
  readonly attached: boolean;
}

export interface NexusChart {
  setSeries(meta: SymbolMeta, interval: Interval, candles?: readonly Candle[], options?: HistoryOptions): void;
  loadHistory(candles: readonly Candle[], options?: HistoryOptions): ProcessingRecord[];
  pushEvent(event: MarketEvent): ProcessingRecord | null;
  pushEvents(events: readonly MarketEvent[]): ProcessingRecord[];
  setChartType(type: ChartType): void;
  setTimeframe(interval: Interval): void;
  setVisibleRange(fromTime: number, toTime: number): void;
  resize(width?: number, height?: number): void;
  subscribe<K extends keyof EngineEvents>(type: K, handler: (payload: EngineEvents[K]) => void): () => void;
  select(time: number | null): CandleInfo | null;
  selectRelative(step: number): CandleInfo | null;
  setReplayCursor(time: number | null): void;
  setReplayHold(on: boolean): void;
  getReplayHold(): { readonly active: boolean; readonly held: number; readonly dropped: number };
  setOverlays(overlays: Partial<Overlays>): void;
  setStudy(study: Study | null): void;
  setLoading(message: string | null): void;
  setEmptyMessage(message: string): void;
  setBadge(badge: { label: string; color: string } | null): void;
  resetView(): void;
  scrollToRealtime(): void;
  focus(): void;
  getCandles(): readonly Candle[];
  getAllCandles(): readonly Candle[];
  getCandleInfo(time: number): CandleInfo | null;
  getCounters(): Readonly<ProcessorCounters>;
  getStats(): Readonly<EngineStats>;
  getQualityEvents(): readonly DataQualityEvent[];
  logQuality(event: Omit<DataQualityEvent, 'id'>): DataQualityEvent;
  getState(): ChartSnapshot;
  resources(): ResourceReport;
  destroy(): void;
}

export function createChart(container: HTMLElement, options: ChartOptions = {}): NexusChart {
  const win = container.ownerDocument.defaultView;
  if (!win) throw new Error('Container must be attached to a window');
  const root = container.ownerDocument.createElement('div');
  root.className = 'nexus-chart';
  root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;user-select:none;-webkit-user-select:none;';
  root.setAttribute('role', 'application');
  root.setAttribute('aria-label', options.ariaLabel ?? 'Interactive price chart. Arrow keys move between candles, plus and minus zoom.');
  container.appendChild(root);

  let frame = 0;
  let explicitSize: { width: number; height: number } | null = null;
  let destroyed = false;
  const engine = new ChartEngine(options, null, options.interval ?? intervalById('1min'));
  const renderer = new CanvasRenderer(root);
  const interactions = new InteractionController(root, engine, options.touchAction ?? 'none');

  const render = () => {
    frame = 0;
    if (destroyed) return;
    const dirty = engine.needsRender();
    if (dirty.scene) {
      const t0 = win.performance.now();
      renderer.drawScene(engine.buildScene());
      engine.reportRender('scene', win.performance.now() - t0);
    }
    if (dirty.overlay) {
      const t0 = win.performance.now();
      renderer.drawOverlay(engine.buildOverlay());
      engine.reportRender('overlay', win.performance.now() - t0);
    }
    engine.emitViewportIfChanged();
  };

  engine.attachHost({
    requestFrame: () => {
      if (!frame && !destroyed) frame = win.requestAnimationFrame(render);
    },
    now: options.clock ?? (() => Date.now()),
  });

  let dpr = win.devicePixelRatio || 1;
  let appliedSize = '';
  const applySize = () => {
    const width = explicitSize?.width ?? root.clientWidth;
    const height = explicitSize?.height ?? root.clientHeight;
    const key = `${width}x${height}@${dpr}`;
    if (key === appliedSize) return;
    appliedSize = key;
    renderer.resize(width, height, dpr);
    engine.resize(width, height);
    if (frame) win.cancelAnimationFrame(frame);
    render();
  };

  let mediaQuery: MediaQueryList | null = null;
  const onDprChange = () => {
    dpr = win.devicePixelRatio || 1;
    watchDpr();
    applySize();
  };
  const watchDpr = () => {
    mediaQuery?.removeEventListener('change', onDprChange);
    mediaQuery = win.matchMedia ? win.matchMedia(`(resolution: ${dpr}dppx)`) : null;
    mediaQuery?.addEventListener('change', onDprChange);
  };
  watchDpr();

  const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => applySize()) : null;
  observer?.observe(root);
  applySize();

  const guard = <T>(fn: () => T, fallback: T): T => (destroyed ? fallback : fn());

  return {
    setSeries: (meta, interval, candles, opts) => guard(() => engine.setSeries(meta, interval, candles, opts), undefined),
    loadHistory: (candles, opts) => guard(() => engine.loadHistory(candles, opts), []),
    pushEvent: (event) => guard(() => engine.pushEvent(event), null),
    pushEvents: (events) => guard(() => engine.pushEvents(events), []),
    setChartType: (type) => guard(() => engine.setChartType(type), undefined),
    setTimeframe: (interval) => guard(() => engine.setTimeframe(interval), undefined),
    setVisibleRange: (from, to) => guard(() => engine.setVisibleRange(from, to), undefined),
    resize: (width, height) =>
      guard(() => {
        explicitSize = width !== undefined && height !== undefined ? { width, height } : null;
        applySize();
      }, undefined),
    subscribe: (type, handler) => (destroyed ? () => undefined : engine.on(type, handler)),
    select: (time) => guard(() => engine.select(time), null),
    selectRelative: (step) => guard(() => engine.selectRelative(step), null),
    setReplayCursor: (time) => guard(() => engine.setReplayCursor(time), undefined),
    setReplayHold: (on) => guard(() => engine.setReplayHold(on), undefined),
    getReplayHold: () => engine.replayHold(),
    setOverlays: (o) => guard(() => engine.setOverlays(o), undefined),
    setStudy: (s) => guard(() => engine.setStudy(s), undefined),
    setLoading: (m) => guard(() => engine.setLoading(m), undefined),
    setEmptyMessage: (m) => guard(() => engine.setEmptyMessage(m), undefined),
    setBadge: (b) => guard(() => engine.setBadge(b), undefined),
    resetView: () => guard(() => engine.resetView(), undefined),
    scrollToRealtime: () => guard(() => engine.scrollToRealtime(), undefined),
    focus: () => guard(() => root.focus({ preventScroll: true }), undefined),
    getCandles: () => engine.candles(),
    getAllCandles: () => engine.allCandles(),
    getCandleInfo: (time) => engine.candleInfo(time),
    getCounters: () => engine.counters,
    getStats: () => engine.stats,
    getQualityEvents: () => engine.qualityEvents(),
    logQuality: (event) => engine.logQuality(event),
    getState: () => ({
      chartType: engine.state.chartType,
      interval: engine.state.interval,
      meta: engine.state.meta,
      selectedTime: engine.state.selectedTime,
      replayCursor: engine.state.replayCursor,
      loading: engine.state.loading,
      viewport: engine.viewport.state,
      visibleRange: engine.visibleRange(),
      candleCount: engine.store.length,
    }),
    resources: () => ({
      listeners: interactions.listenerCount + (mediaQuery ? 1 : 0),
      subscriptions: engine.subscriptionCount,
      pendingFrame: frame !== 0,
      observing: observer !== null && !destroyed,
      attached: root.isConnected,
    }),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      observer?.disconnect();
      mediaQuery?.removeEventListener('change', onDprChange);
      mediaQuery = null;
      interactions.destroy();
      renderer.destroy();
      engine.destroy();
      root.remove();
    },
  };
}
