import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import './demo.css';
import { createChart } from './adapters/canvas/index.ts';
import { DEFAULT_THEME, formatDateTime, formatPrice, INTERVALS, intervalById, type CandleInfo } from './core/index.ts';
import { generateCandles, SYNTHETIC_META, SyntheticTradeStream } from './data/synthetic.ts';

const container = document.getElementById('chart')!;
const readout = document.getElementById('readout')!;
const chart = createChart(container, { theme: { ...DEFAULT_THEME, fontFamily: "'IBM Plex Sans', system-ui, sans-serif" } });
let interval = intervalById('1min');
let stream: SyntheticTradeStream | null = null;

function load(count = 1500): void {
  stream?.stop();
  const candles = generateCandles({ interval, count, endTime: Date.now(), startPrice: 1000, seed: 42 });
  chart.setSeries(SYNTHETIC_META, interval, candles);
  stream = new SyntheticTradeStream(SYNTHETIC_META.symbol, candles[candles.length - 1].close, (e) => chart.pushEvent(e));
  if (document.getElementById('live')!.getAttribute('aria-pressed') === 'true') stream.start(250);
}

function describe(info: CandleInfo | null, verb: string): void {
  if (!info) return;
  const c = info.candle;
  readout.textContent = `${verb} ${formatDateTime(c.time, interval.ms)} · O ${formatPrice(c.open, 2)} H ${formatPrice(c.high, 2)} L ${formatPrice(c.low, 2)} C ${formatPrice(c.close, 2)} · ${info.meta?.events ?? 0} source events`;
}

chart.subscribe('crosshair', (info) => describe(info, 'Hover'));
chart.subscribe('select', (info) => describe(info, 'Selected'));

const intervalGroup = document.querySelector<HTMLElement>('[data-group="interval"]')!;
for (const i of INTERVALS) {
  const b = document.createElement('button');
  b.textContent = i.label;
  b.dataset.interval = i.id;
  b.setAttribute('aria-pressed', String(i.id === interval.id));
  intervalGroup.appendChild(b);
}

document.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('button');
  if (!target) return;
  if (target.dataset.type) {
    chart.setChartType(target.dataset.type as 'candles' | 'line');
    target.parentElement!.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === target)));
  } else if (target.dataset.interval) {
    interval = intervalById(target.dataset.interval);
    intervalGroup.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === target)));
    load();
  } else if (target.id === 'live') {
    const on = target.getAttribute('aria-pressed') !== 'true';
    target.setAttribute('aria-pressed', String(on));
    target.textContent = on ? 'Streaming' : 'Paused';
    if (on) stream?.start(250);
    else stream?.stop();
  } else if (target.id === 'stress') {
    const t0 = performance.now();
    load(100_000);
    readout.textContent = `Loaded 100,000 synthetic bars in ${Math.round(performance.now() - t0)} ms`;
  }
});

load();
