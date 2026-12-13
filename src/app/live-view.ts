import { createChart, type NexusChart } from '../adapters/canvas/index.ts';
import {
  DEFAULT_THEME,
  formatDateTime,
  formatPercent,
  formatPrice,
  formatVolume,
  INTERVALS,
  intervalById,
  type CandleInfo,
  type ChartType,
  type DataQualityEvent,
  type Interval,
  type SymbolMeta,
} from '../core/index.ts';
import { CATALOG, DEFAULT_SYMBOL, findSymbol } from '../data/catalog.ts';
import { LiveStream } from '../data/live-stream.ts';
import { httpMarketApi } from '../data/market-api.ts';
import { MarketFeed, type FeedQuote, type FeedStatus } from '../data/market-feed.ts';
import { h, relativeTime, setText } from './dom.ts';

const KIND_LABEL: Record<string, string> = { crypto: 'Crypto', forex: 'Forex', commodity: 'Commodities', stock: 'Stocks', etf: 'ETFs', index: 'Indices' };

const PHASE_LABEL: Record<FeedStatus['phase'], string> = {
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

export interface LiveView {
  readonly root: HTMLElement;
  readonly chart: NexusChart;
  readonly feed: MarketFeed;
  destroy(): void;
}

export function createLiveView(): LiveView {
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
  for (const i of INTERVALS) intervalSeg.append(h('button', { type: 'button', role: 'radio', 'data-interval': i.id, 'aria-checked': 'false', text: i.label }));
  const typeSeg = h(
    'div',
    { class: 'seg', role: 'radiogroup', 'aria-label': 'Chart type' },
    h('button', { type: 'button', role: 'radio', 'data-type': 'candles', 'aria-checked': 'true', text: 'Candles' }),
    h('button', { type: 'button', role: 'radio', 'data-type': 'line', 'aria-checked': 'false', text: 'Line' }),
  );

  const name = h('div', { class: 'ticker-name' });
  const price = h('div', { class: 'ticker-price mono', 'aria-live': 'off' });
  const change = h('div', { class: 'ticker-change mono' });
  const updated = h('div', { class: 'ticker-updated' });
  const pill = h('div', { class: 'status-pill', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'dot' }), h('span', { class: 'label' }));
  const statusDetail = h('div', { class: 'status-detail' });

  const chartHost = h('div', { class: 'chart-host' });
  const inspectTitle = h('div', { class: 'inspect-title', text: 'Candle inspection' });
  const inspectGrid = h('dl', { class: 'inspect-grid mono' });
  const inspectNote = h('p', { class: 'inspect-note', text: 'Hover, tap or use the arrow keys to inspect a candle.' });
  const qualityList = h('ol', { class: 'quality-list', 'aria-label': 'Data quality events' });
  const footer = h('div', { class: 'live-footer mono' });

  const root = h(
    'section',
    { class: 'view live-view', 'aria-label': 'Live charts' },
    h(
      'header',
      { class: 'ticker' },
      h('div', { class: 'ticker-id' }, symbolSelect, name),
      h('div', { class: 'ticker-quote' }, price, change),
      h('div', { class: 'ticker-meta' }, pill, statusDetail, updated),
    ),
    h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Chart controls' }, intervalSeg, typeSeg),
    h(
      'div',
      { class: 'live-body' },
      chartHost,
      h(
        'aside',
        { class: 'inspector', 'aria-label': 'Inspection panel' },
        h('section', { class: 'panel' }, inspectTitle, inspectGrid, inspectNote),
        h('section', { class: 'panel' }, h('div', { class: 'inspect-title', text: 'Data quality' }), qualityList),
      ),
    ),
    footer,
  );

  const chart = createChart(chartHost, { theme: { ...DEFAULT_THEME, fontFamily: "'Inter Variable', system-ui, sans-serif" } });
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const live = new LiveStream({ url: `${proto}//${location.host}/ws` });
  const feed = new MarketFeed(chart, { api: httpMarketApi(), live });

  let meta: SymbolMeta = findSymbol(DEFAULT_SYMBOL)!;
  let interval: Interval = intervalById('1min');
  let selected: CandleInfo | null = null;
  let lastPrice: number | null = null;

  const renderCandle = (info: CandleInfo | null, mode: 'hover' | 'selected' | 'latest') => {
    if (!info) {
      inspectGrid.replaceChildren();
      inspectNote.hidden = false;
      setText(inspectTitle, 'Candle inspection');
      return;
    }
    const c = info.candle;
    const p = meta.precision;
    const delta = info.previous ? ((c.close - info.previous.close) / info.previous.close) * 100 : null;
    const rows: [string, string][] = [
      ['Time', formatDateTime(c.time, interval.ms)],
      ['Open', formatPrice(c.open, p)],
      ['High', formatPrice(c.high, p)],
      ['Low', formatPrice(c.low, p)],
      ['Close', formatPrice(c.close, p)],
      ['Change', delta === null ? '—' : formatPercent(delta)],
      ['Range', formatPrice(c.high - c.low, p)],
      ['Volume', c.volume ? formatVolume(c.volume) : '—'],
      ['Events', String(info.meta?.events ?? 0)],
      ['Revisions', String(info.meta?.revisions ?? 0)],
      ['Late', String(info.meta?.lateEvents ?? 0)],
    ];
    inspectGrid.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
    inspectNote.hidden = true;
    setText(inspectTitle, mode === 'selected' ? 'Selected candle' : mode === 'hover' ? 'Hovered candle' : 'Latest candle');
  };

  const renderQuality = () => {
    const events = chart.getQualityEvents().slice(-25).reverse();
    if (!events.length) {
      qualityList.replaceChildren(h('li', { class: 'empty', text: 'No data quality events yet.' }));
      return;
    }
    qualityList.replaceChildren(
      ...events.map((q: DataQualityEvent) =>
        h('li', { class: `q-${q.kind}` }, h('span', { class: 'q-kind', text: q.kind }), h('span', { class: 'q-detail', text: q.detail }), h('time', { class: 'q-time mono', text: new Date(q.at).toLocaleTimeString() })),
      ),
    );
  };

  const renderQuote = (q: FeedQuote | null) => {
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
    pill.dataset.phase = s.phase;
    setText(pill.querySelector('.label')!, PHASE_LABEL[s.phase]);
    pill.title = s.detail;
    setText(statusDetail, s.detail);
    const q = feed.quote;
    setText(updated, q ? `Last price ${new Date(q.time).toLocaleTimeString()} · ${relativeTime(s.lastEventAt ?? q.time)}` : '');
    const c = chart.getCounters();
    setText(footer, `${meta.symbol} · ${interval.label} · ${chart.getAllCandles().length} candles · ${c.received} events · ${c.duplicates} duplicates · ${c.late} late · ${c.reconciled} reconciled · history ${relativeTime(s.lastHistoryAt)}`);
  };

  const syncControls = () => {
    symbolSelect.value = meta.symbol;
    setText(name, `${meta.name} · ${meta.exchange}`);
    for (const b of intervalSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(b.dataset.interval === interval.id));
  };

  const load = () => {
    selected = null;
    lastPrice = null;
    syncControls();
    renderCandle(null, 'latest');
    renderQuote(null);
    feed.load(meta, interval);
  };

  const offs = [
    feed.on('status', renderStatus),
    feed.on('quote', (q) => {
      renderQuote(q);
      renderStatus();
    }),
    feed.on('history', () => {
      renderQuality();
      renderStatus();
    }),
    chart.subscribe('crosshair', (info) => renderCandle(info ?? selected, info ? 'hover' : 'selected')),
    chart.subscribe('select', (info) => {
      selected = info;
      renderCandle(info, 'selected');
    }),
    chart.subscribe('quality', renderQuality),
  ];

  symbolSelect.addEventListener('change', () => {
    const next = findSymbol(symbolSelect.value);
    if (next) {
      meta = next;
      load();
    }
  });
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
    for (const x of typeSeg.querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
  });

  const ticker = setInterval(renderStatus, 1000);
  load();
  renderQuality();

  return {
    root,
    chart,
    feed,
    destroy() {
      clearInterval(ticker);
      for (const off of offs) off();
      feed.destroy();
      live.destroy();
      chart.destroy();
      root.remove();
    },
  };
}
