import { formatPercent, formatPrice, ordinal } from '../../core/index.ts';
import { h, relativeTime, setText } from '../dom.ts';
import { staggerIn } from '../motion.ts';
import { drawSpark } from '../spark.ts';
import { chip } from '../widgets.ts';
import { PHASE_LABEL, type Workspace } from '../workspace.ts';
import type { ChaosView } from './chaos-view.ts';

const REGIME_COLOR = { expansion: '#f97362', contraction: '#38bdf8', normal: '#94a3b8' } as const;

export function mountOverview(host: HTMLElement, ws: Workspace, getChaos: () => ChaosView | null): { destroy(): void } {
  const summary = h('p', { class: 'ov-summary' });
  const symbol = h('div', { class: 'ov-symbol' });
  const price = h('div', { class: 'ov-price mono' });
  const change = h('div', { class: 'ov-change mono' });
  const pill = h('div', { class: 'status-pill' }, h('span', { class: 'dot' }), h('span', { class: 'label' }));
  const updated = h('div', { class: 'muted' });
  const spark = h('canvas', { class: 'ov-spark', role: 'img', 'aria-label': 'Recent closing prices' });
  const range = h('div', { class: 'ov-range mono' });
  const quality = h('ol', { class: 'quality-list' });

  const card = (id: string, title: string, body: HTMLElement, cta: string) =>
    h('a', { class: 'ov-card', href: `#/${id}`, 'data-card': id }, h('div', { class: 'ov-card-title' }, h('span', { text: title }), h('span', { class: 'ov-arrow', 'aria-hidden': 'true', text: '→' })), body, h('span', { class: 'ov-cta', text: cta }));

  const tm = h('div', { class: 'ov-card-body' });
  const vol = h('div', { class: 'ov-card-body' });
  const fr = h('div', { class: 'ov-card-body' });
  const cl = h('div', { class: 'ov-card-body' });
  const er = h('div', { class: 'ov-card-body' });

  const cards = h(
    'div',
    { class: 'ov-cards' },
    card('time-machine', 'Time Machine', tm, 'Rewind and replay'),
    card('volatility', 'Volatility Memory', vol, 'Read the regime'),
    card('flight-recorder', 'Flight Recorder', fr, 'Inspect every event'),
    card('chaos-lab', 'Chaos Lab', cl, 'Break it on purpose'),
    card('engine-room', 'Engine Room', er, 'Watch the pipeline'),
  );

  const root = h(
    'section',
    { class: 'fullview overview' },
    h('header', { class: 'ov-hero' }, h('h1', { class: 'ov-title', text: 'A chart that can explain itself.' }), summary),
    h(
      'div',
      { class: 'ov-grid' },
      h(
        'a',
        { class: 'ov-market', href: '#/live', 'aria-label': 'Open Live Charts' },
        h('div', { class: 'ov-market-head' }, h('div', {}, symbol, updated), pill),
        h('div', { class: 'ov-quote' }, price, change),
        spark,
        range,
      ),
      h('section', { class: 'ov-quality' }, h('h2', { class: 'inspect-title', text: 'Data integrity' }), quality),
    ),
    cards,
  );
  host.append(root);
  staggerIn(root.querySelectorAll('.ov-market, .ov-quality, .ov-card'));

  const render = () => {
    const meta = ws.meta();
    const iv = ws.interval();
    const q = ws.feed.quote;
    const s = ws.feed.status;
    const candles = ws.chart.getAllCandles();
    const c = ws.chart.getCounters();
    const a = ws.volatility(20);
    const chaos = getChaos();
    setText(symbol, `${meta.symbol} · ${meta.name}`);
    setText(price, q ? formatPrice(q.price, meta.precision) : '—');
    const pct = q?.percentChange ?? null;
    setText(change, pct === null ? '' : formatPercent(pct));
    change.className = `ov-change mono ${pct === null ? '' : pct >= 0 ? 'up' : 'down'}`;
    pill.dataset.phase = s.phase;
    setText(pill.querySelector('.label')!, PHASE_LABEL[s.phase]);
    setText(updated, q ? `${iv.label} candles · updated ${relativeTime(ws.feed.lastLiveAt ?? q.time)}` : s.detail);
    const recent = candles.slice(-160);
    drawSpark(spark, recent.map((k) => k.close - Math.min(...recent.map((x) => x.low))), pct !== null && pct < 0 ? '#f97362' : '#22d3ee');
    if (recent.length) {
      const hi = Math.max(...recent.map((k) => k.high));
      const lo = Math.min(...recent.map((k) => k.low));
      setText(range, `Last ${recent.length} candles · high ${formatPrice(hi, meta.precision)} · low ${formatPrice(lo, meta.precision)}`);
    } else setText(range, '');

    const parts: string[] = [];
    if (q) parts.push(`${meta.symbol} is at ${formatPrice(q.price, meta.precision)}${pct !== null ? `, ${formatPercent(pct)} on the day` : ''}.`);
    else parts.push(`${meta.symbol}: ${s.detail}`);
    if (a.current) parts.push(`Volatility is ${a.current.regime === 'normal' ? 'in its normal band' : a.current.regime === 'expansion' ? 'expanding' : 'contracting'} (${ordinal(a.current.percentile)} percentile).`);
    parts.push(`The engine has processed ${c.received.toLocaleString()} events: ${c.duplicates} duplicates rejected, ${c.late + c.outOfOrder} late or out-of-order merged, ${c.reconciled + c.revisions} corrections applied.`);
    setText(summary, parts.join(' '));

    tm.replaceChildren(h('strong', { class: 'mono', text: candles.length.toLocaleString() }), h('span', { text: ` ${iv.label} candles ready to replay` }));
    vol.replaceChildren(
      a.current ? chip(a.current.regime, REGIME_COLOR[a.current.regime]) : h('span', { text: 'Waiting for data' }),
      a.current ? h('span', { class: 'mono', text: ` σ20 ${a.current.value.toFixed(3)}%` }) : '',
    );
    const counts = ws.recorder.outcomeCounts();
    fr.replaceChildren(h('strong', { class: 'mono', text: ws.recorder.size.toLocaleString() }), h('span', { text: ` records · ${counts.revised + counts.reconciled} revisions · ${counts['late-update'] + counts['out-of-order']} late` }));
    if (chaos) {
      const runs = chaos.lab.history;
      const wrong = chaos.lab.mismatches();
      cl.replaceChildren(h('strong', { class: 'mono', text: String(runs.length) }), h('span', { text: ` scenarios run · ${wrong === 0 ? 'chart matches the test stream' : `${wrong} candles still wrong`}` }));
    } else cl.replaceChildren(h('span', { text: 'Synthetic test stream, starts when opened' }));
    const st = ws.chart.getStats();
    er.replaceChildren(h('strong', { class: 'mono', text: (st.sceneRenders + st.overlayRenders).toLocaleString() }), h('span', { text: ` frames · last scene ${st.lastSceneMs.toFixed(2)} ms` }));

    const events = ws.chart.getQualityEvents().slice(-5).reverse();
    quality.replaceChildren(
      ...(events.length
        ? events.map((e) => h('li', { class: `q-${e.kind}` }, h('span', { class: 'q-kind', text: e.kind }), h('span', { class: 'q-detail', text: e.detail }), h('time', { class: 'q-time mono', text: new Date(e.at).toLocaleTimeString() })))
        : [h('li', { class: 'empty', text: 'No duplicates, gaps, late data or corrections so far.' })]),
    );
  };

  let pending: ReturnType<typeof setTimeout> | null = null;
  const off = ws.onChange(() => {
    if (!pending) pending = setTimeout(() => {
      pending = null;
      render();
    }, 400);
  });
  const timer = setInterval(render, 2000);
  const offStatus = ws.feed.on('status', render);
  render();
  return {
    destroy() {
      off();
      offStatus();
      clearInterval(timer);
      if (pending) clearTimeout(pending);
      root.remove();
    },
  };
}
