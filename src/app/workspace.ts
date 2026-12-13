import { createChart, type NexusChart } from '../adapters/canvas/index.ts';
import {
  DEFAULT_CONFIG,
  DEFAULT_THEME,
  formatDateTime,
  formatPercent,
  formatPrice,
  INTERVALS,
  intervalById,
  type ChartType,
  type Interval,
  type SymbolMeta,
} from '../core/index.ts';
import { CATALOG, DEFAULT_SYMBOL, findSymbol } from '../data/catalog.ts';
import { LiveStream } from '../data/live-stream.ts';
import { httpMarketApi } from '../data/market-api.ts';
import { MarketFeed, type FeedQuote, type FeedStatus } from '../data/market-feed.ts';
import { FlightRecorder, isSyntheticSource } from '../intelligence/flight-recorder.ts';
import { VolatilityAlerts, VolatilityMemory, type MemoryConfig, type VolAlert } from '../intelligence/vol-memory.ts';
import { h, relativeTime, setText } from './dom.ts';
import { Preferences } from './preferences.ts';

const KIND_LABEL: Record<string, string> = { crypto: 'Crypto', forex: 'Forex', commodity: 'Commodities', stock: 'Stocks', etf: 'ETFs', index: 'Indices' };

export const PHASE_LABEL: Record<FeedStatus['phase'], string> = {
  idle: 'Idle',
  loading: 'Loading',
  connecting: 'Connecting',
  live: 'Live',
  polling: 'Delayed',
  reconnecting: 'Reconnecting',
  'rate-limited': 'Rate limited',
  unconfigured: 'Not configured',
  error: 'Error',
};

export interface WorkspaceSlots {
  readonly panel: HTMLElement;
  readonly timeline: HTMLElement;
}

export interface Workspace {
  readonly root: HTMLElement;
  readonly chart: NexusChart;
  readonly feed: MarketFeed;
  readonly live: LiveStream;
  readonly recorder: FlightRecorder;
  readonly slots: WorkspaceSlots;
  meta(): SymbolMeta;
  interval(): Interval;
  dataVersion(): number;
  readonly memory: VolatilityMemory;
  readonly alerts: VolatilityAlerts;
  syncMemory(): VolAlert[];
  open(symbol: string, intervalId: string): boolean;
  asOf(): number | null;
  setAsOf(time: number | null): void;
  setQuoteHidden(on: boolean): void;
  onChange(handler: () => void): () => void;
  setExplainHandler(handler: () => void): void;
  setAutopsyHandler(handler: (time: number) => void): void;
  openAutopsy(time: number): void;
  destroy(): void;
}

export function createWorkspace(preferences: Preferences = new Preferences()): Workspace {
  const symbolSelect = h('select', { class: 'symbol-select', 'aria-label': 'Market symbol' });
  const groups = new Map<string, HTMLOptGroupElement>();
  for (const s of CATALOG) {
    let g = groups.get(s.kind);
    if (!g) {
      g = h('optgroup', { label: KIND_LABEL[s.kind] ?? s.kind });
      groups.set(s.kind, g);
      symbolSelect.append(g);
    }
    g.append(h('option', { value: s.symbol, text: `${s.symbol} · ${s.name}` }));
  }
  const intervalSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Timeframe' });
  for (const i of INTERVALS) intervalSeg.append(h('button', { type: 'button', role: 'radio', 'data-interval': i.id, 'aria-checked': 'false', text: i.label, title: `${i.label} candles` }));
  const typeSeg = h(
    'div',
    { class: 'seg', role: 'radiogroup', 'aria-label': 'Chart type' },
    h('button', { type: 'button', role: 'radio', 'data-type': 'candles', 'aria-checked': 'true', text: 'Candles', title: 'Candlestick chart' }),
    h('button', { type: 'button', role: 'radio', 'data-type': 'line', 'aria-checked': 'false', text: 'Line', title: 'Line chart of closes' }),
  );
  const explainBtn = h('button', { type: 'button', class: 'tool-btn explain-btn', title: 'Explain the move on screen: price, volatility, data integrity and precedent', text: 'Explain this view' });
  const resetBtn = h('button', { type: 'button', class: 'tool-btn', title: 'Reset zoom and follow the latest candle', text: 'Reset view' });

  const name = h('div', { class: 'ticker-name' });
  const price = h('div', { class: 'ticker-price mono' });
  const change = h('div', { class: 'ticker-change mono' });
  const updated = h('div', { class: 'ticker-updated' });
  const pill = h('div', { class: 'status-pill', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'dot' }), h('span', { class: 'label' }));
  const statusDetail = h('div', { class: 'status-detail' });
  const liveBtn = h('button', { type: 'button', class: 'btn btn-live', text: 'Return to live', hidden: true });
  const chartHost = h('div', { class: 'chart-host' });
  const panel = h('div', { class: 'inspector-body', id: 'inspector-body' });
  const inspectorToggle = h('button', { type: 'button', class: 'inspector-toggle', 'aria-expanded': 'false', 'aria-controls': 'inspector-body' }, h('span', { class: 'grip', 'aria-hidden': 'true' }), h('span', { class: 'inspector-toggle-label', text: 'Show details' }));
  const inspector = h('aside', { class: 'inspector', 'aria-label': 'Inspection panel', 'data-expanded': 'false' }, inspectorToggle, panel);
  const timeline = h('div', { class: 'timeline' });
  const footer = h('div', { class: 'live-footer mono' });

  const root = h(
    'section',
    { class: 'workspace' },
    h(
      'header',
      { class: 'ticker' },
      h('div', { class: 'ticker-id' }, symbolSelect, name),
      h('div', { class: 'ticker-quote' }, price, change),
      h('div', { class: 'ticker-meta' }, pill, statusDetail, updated, liveBtn),
    ),
    h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Chart controls' }, intervalSeg, typeSeg, resetBtn, explainBtn),
    h('div', { class: 'ws-body' }, h('div', { class: 'ws-main' }, chartHost, timeline), inspector),
    footer,
  );

  const chart = createChart(chartHost, { theme: { ...DEFAULT_THEME, fontFamily: "'IBM Plex Sans', system-ui, sans-serif" } });
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const live = new LiveStream({ url: `${proto}//${location.host}/ws` });
  const feed = new MarketFeed(chart, { api: httpMarketApi(), live });
  const recorder = new FlightRecorder();

  const saved = preferences.value;
  let meta: SymbolMeta = findSymbol(saved.symbol ?? DEFAULT_SYMBOL)!;
  let interval: Interval = intervalById(saved.interval ?? '1min');
  let historical: number | null = null;
  let quoteHidden = false;
  let lastPrice: number | null = null;
  let version = 0;
  let notifyFrame = 0;
  let autopsyHandler: ((time: number) => void) | null = null;
  let explainHandler: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const memory = new VolatilityMemory((saved.volatility ?? {}) as Partial<MemoryConfig>);
  const alerts = new VolatilityAlerts();
  let memoryKey = '';
  let memoryVersion = -1;
  let memoryAt = 0;
  const syncMemory = (): VolAlert[] => {
    const key = `${meta.symbol}|${interval.id}`;
    if (key !== memoryKey) {
      memoryKey = key;
      memory.configure({ intervalMs: interval.ms, session: meta.session ?? 'continuous' });
      memory.clear();
      alerts.reset();
    }
    memoryVersion = version;
    memoryAt = Date.now();
    const { intervalMs: _ms, session: _session, ...settings } = memory.config;
    preferences.update({ volatility: settings });
    const candles = chart.getAllCandles();
    if (historical === null) {
      memory.update(candles, memoryAt);
      return alerts.evaluate(memory);
    }
    const cutoff = historical;
    let end = candles.length;
    while (end > 0 && candles[end - 1].time > cutoff) end--;
    memory.update(end === candles.length ? candles : candles.slice(0, end));
    return [];
  };
  listeners.add(() => {
    if (version !== memoryVersion && Date.now() - memoryAt >= 500) syncMemory();
  });

  const notify = () => {
    version++;
    if (notifyFrame) return;
    notifyFrame = requestAnimationFrame(() => {
      notifyFrame = 0;
      for (const l of [...listeners]) l();
    });
  };

  const renderQuote = (q: FeedQuote | null) => {
    if (quoteHidden || historical !== null) {
      setText(price, '');
      setText(change, '');
      return;
    }
    if (!q) {
      setText(price, '—');
      setText(change, '');
      change.className = 'ticker-change mono';
      return;
    }
    setText(price, formatPrice(q.price, meta.precision));
    if (lastPrice !== null && q.price !== lastPrice) {
      price.classList.remove('tick-up', 'tick-down');
      void price.offsetWidth;
      price.classList.add(q.price > lastPrice ? 'tick-up' : 'tick-down');
    }
    lastPrice = q.price;
    const pct = q.percentChange;
    setText(change, pct === null ? (q.source === 'history' ? 'last close' : '') : `${q.change !== null && q.change >= 0 ? '+' : ''}${formatPrice(q.change ?? 0, meta.precision)} (${formatPercent(pct)})`);
    change.className = `ticker-change mono ${pct === null ? '' : pct >= 0 ? 'up' : 'down'}`;
  };

  const renderStatus = () => {
    const s = feed.status;
    const cursor = chart.getState().replayCursor;
    const detail = cursor === null ? s.detail : `Showing history up to ${formatDateTime(cursor, interval.ms)}. Later candles and events are hidden.`;
    pill.dataset.phase = cursor === null ? s.phase : 'replay';
    setText(pill.querySelector('.label')!, cursor === null ? PHASE_LABEL[s.phase] : 'Replay');
    pill.title = detail;
    setText(statusDetail, detail);
    root.classList.toggle('historical', historical !== null);
    liveBtn.hidden = historical === null;
    const q = feed.quote;
    setText(updated, cursor !== null ? '' : q ? `Last price ${new Date(q.time).toLocaleTimeString()} · ${relativeTime(feed.lastLiveAt ?? q.time)}` : '');
    const c = chart.getCounters();
    setText(footer, cursor !== null ? `${meta.symbol} · ${interval.label} · history up to ${formatDateTime(cursor, interval.ms)}` : `${meta.symbol} · ${interval.label} · ${chart.getAllCandles().length} candles · ${c.received} events · ${c.duplicates} duplicates · ${c.late} late · ${c.reconciled} reconciled · history ${relativeTime(s.lastHistoryAt)}`);
  };

  const syncControls = () => {
    symbolSelect.value = meta.symbol;
    setText(name, `${meta.name} · ${meta.exchange}`);
    for (const b of intervalSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(b.dataset.interval === interval.id));
  };

  const load = () => {
    lastPrice = null;
    preferences.update({ symbol: meta.symbol, interval: interval.id });
    syncControls();
    renderQuote(null);
    feed.load(meta, interval);
  };

  const offs = [
    feed.on('status', renderStatus),
    feed.on('quote', (q) => {
      renderQuote(q);
      renderStatus();
    }),
    chart.subscribe('reset', ({ meta: m, interval: iv }) => {
      historical = null;
      recorder.begin(
        m
          ? { symbol: m.symbol, interval: iv, session: m.session ?? 'continuous', synthetic: isSyntheticSource(m.source), maxLateBuckets: DEFAULT_CONFIG.maxLateBuckets, fillGaps: DEFAULT_CONFIG.fillGaps }
          : null,
      );
      notify();
    }),
    chart.subscribe('record', (r) => recorder.record(r)),
    chart.subscribe('quality', (q) => {
      recorder.quality(q);
      notify();
    }),
    chart.subscribe('data', (d) => {
      if (d.reason === 'replay') renderStatus();
      notify();
    }),
  ];

  symbolSelect.addEventListener('change', () => {
    const next = findSymbol(symbolSelect.value);
    if (next) {
      meta = next;
      load();
    }
  });
  const setAsOf = (time: number | null) => {
    if (time === historical) return;
    historical = time;
    chart.setReplayCursor(time);
    if (time === null) chart.resetView();
    memoryKey = '';
    syncMemory();
    renderQuote(feed.quote);
    renderStatus();
    notify();
  };
  liveBtn.addEventListener('click', () => setAsOf(null));
  intervalSeg.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-interval]');
    if (!b || b.dataset.interval === interval.id) return;
    interval = intervalById(b.dataset.interval!);
    load();
  });
  typeSeg.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-type]');
    if (!b) return;
    chart.setChartType(b.dataset.type as ChartType);
    preferences.update({ chartType: b.dataset.type as ChartType });
    for (const x of typeSeg.querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
  });
  resetBtn.addEventListener('click', () => chart.resetView());
  explainBtn.addEventListener('click', () => explainHandler?.());
  const setExpanded = (open: boolean) => {
    inspector.dataset.expanded = String(open);
    inspectorToggle.setAttribute('aria-expanded', String(open));
    setText(inspectorToggle.querySelector('.inspector-toggle-label')!, open ? 'Hide details' : 'Show details');
  };
  let dragStart: number | null = null;
  inspectorToggle.addEventListener('click', () => setExpanded(inspector.dataset.expanded !== 'true'));
  inspectorToggle.addEventListener('pointerdown', (e) => {
    dragStart = e.clientY;
    suppressClick = false;
    inspectorToggle.setPointerCapture?.(e.pointerId);
  });
  inspectorToggle.addEventListener('pointerup', (e) => {
    if (dragStart === null) return;
    const dy = e.clientY - dragStart;
    dragStart = null;
    if (Math.abs(dy) > 30) {
      e.preventDefault();
      setExpanded(dy < 0);
      suppressClick = true;
    }
  });
  let suppressClick = false;
  inspectorToggle.addEventListener('click', (e) => {
    if (suppressClick) {
      suppressClick = false;
      e.stopImmediatePropagation();
    }
  }, true);

  if (saved.chartType === 'line') {
    chart.setChartType('line');
    for (const x of typeSeg.querySelectorAll('button')) x.setAttribute('aria-checked', String(x.dataset.type === 'line'));
  }
  const ticker = setInterval(renderStatus, 1000);
  load();

  return {
    root,
    chart,
    feed,
    live,
    recorder,
    slots: { panel, timeline },
    meta: () => meta,
    interval: () => interval,
    dataVersion: () => version,
    memory,
    alerts,
    syncMemory,
    open(symbol, intervalId) {
      const next = findSymbol(symbol);
      const iv = INTERVALS.find((i) => i.id === intervalId);
      if (!next || !iv) return false;
      if (next.symbol === meta.symbol && iv.id === interval.id) return true;
      meta = next;
      interval = iv;
      load();
      return true;
    },
    asOf: () => historical,
    setAsOf,
    setQuoteHidden(on) {
      if (on === quoteHidden) return;
      quoteHidden = on;
      root.classList.toggle('replay-blind', on);
      renderQuote(feed.quote);
    },
    onChange(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    setExplainHandler(handler) {
      explainHandler = handler;
    },
    setAutopsyHandler(handler) {
      autopsyHandler = handler;
    },
    openAutopsy(time) {
      if (historical !== null && time > historical) return;
      autopsyHandler?.(time);
    },
    destroy() {
      clearInterval(ticker);
      cancelAnimationFrame(notifyFrame);
      for (const off of offs) off();
      listeners.clear();
      feed.destroy();
      live.destroy();
      chart.destroy();
      root.remove();
    },
  };
}
