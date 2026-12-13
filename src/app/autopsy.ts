import { formatDateTime, formatPercent, formatPrice, formatVolume, ordinal } from '../core/index.ts';
import { buildAutopsy } from '../intelligence/autopsy.ts';
import { formatDuration } from '../intelligence/format.ts';
import { h } from './dom.ts';
import { investigate } from './handoff.ts';
import { candleDiff, chip, definitionList, OUTCOME_COLOR } from './widgets.ts';
import type { Workspace } from './workspace.ts';

const VERDICT_COLOR = { clean: '#1a2fd6', corrected: '#7d5600', disputed: '#e0401c' } as const;

export interface AutopsyDrawer {
  open(time: number): void;
  close(): void;
  destroy(): void;
}

export function createAutopsyDrawer(ws: Workspace, host: HTMLElement): AutopsyDrawer {
  const body = h('div', { class: 'drawer-body' });
  const title = h('h2', { class: 'drawer-title', id: 'autopsy-title', text: 'Candle Autopsy' });
  const closeBtn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Close autopsy', text: '✕' });
  const forensicBtn = h('button', { type: 'button', class: 'btn', text: 'Forensics', title: 'Investigate every retained event for this candle in the Flight Recorder' });
  const drawer = h('div', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'autopsy-title', hidden: true }, h('header', { class: 'drawer-head' }, title, h('div', { class: 'drawer-actions' }, forensicBtn, closeBtn)), body);
  const scrim = h('div', { class: 'scrim', hidden: true });
  host.append(scrim, drawer);
  let current: number | null = null;
  let returnFocus: HTMLElement | null = null;

  const render = () => {
    if (current === null) return;
    const info = ws.chart.getCandleInfo(current);
    if (!info) {
      body.replaceChildren(h('p', { class: 'inspect-note', text: 'This candle is no longer loaded.' }));
      return;
    }
    const iv = ws.interval();
    const p = ws.meta().precision;
    const records = ws.recorder.forCandle(current);
    const a = buildAutopsy(info.candle, info.previous, iv, info.meta, records, ws.recorder.qualityFor(current), ws.memory.stateAt(ws.memory.indexOf(current)), Date.now());
    const c = a.candle;
    const anatomy = h('div', { class: 'anatomy', 'aria-label': `Upper wick ${a.upperWickPct.toFixed(0)}%, body ${a.bodyPct.toFixed(0)}%, lower wick ${a.lowerWickPct.toFixed(0)}%` });
    for (const [part, pct] of [['wick', a.upperWickPct], [`body ${a.direction}`, a.bodyPct], ['wick', a.lowerWickPct]] as const) {
      const seg = h('span', { class: `anat ${part}` });
      seg.style.flexGrow = String(Math.max(pct, 0.5));
      anatomy.append(seg);
    }
    const timeline = h(
      'ol',
      { class: 'record-list compact' },
      ...records.slice(-60).map((r) =>
        h(
          'li',
          { class: 'record' },
          h('span', { class: 'mono rec-seq', text: `#${r.seq}` }),
          chip(r.outcome, OUTCOME_COLOR[r.outcome]),
          h('span', { class: 'rec-src', text: r.event.kind === 'trade' ? `${r.event.source} trade ${formatPrice(r.event.price, p)}` : `${r.event.source} bar` }),
          h('span', { class: 'rec-reason', text: r.reason }),
        ),
      ),
    );
    body.replaceChildren(
      h('div', { class: 'autopsy-head' }, h('div', { class: 'mono autopsy-time', text: `${formatDateTime(a.start, iv.ms)} → ${formatDateTime(a.end, iv.ms)}` }), chip(a.status, a.status === 'forming' ? '#1a2fd6' : '#6b6654'), chip(a.verdict, VERDICT_COLOR[a.verdict])),
      h('div', { class: 'explain' }, ...a.narrative.map((t) => h('p', { text: t }))),
      h('h3', { class: 'sub-title', text: 'OHLCV' }),
      definitionList([
        ['Open', formatPrice(c.open, p)],
        ['High', formatPrice(c.high, p)],
        ['Low', formatPrice(c.low, p)],
        ['Close', formatPrice(c.close, p)],
        ['Volume', c.volume === null ? 'Not provided' : formatVolume(c.volume)],
        ['Change', a.changePct === null ? '—' : formatPercent(a.changePct)],
        ['Range', `${a.rangePct.toFixed(3)}%`],
        ['Interval', `${iv.label} · ${a.status}`],
      ]),
      h('h3', { class: 'sub-title', text: 'Anatomy' }),
      anatomy,
      h('div', { class: 'anatomy-legend mono' }, h('span', { text: `upper ${a.upperWickPct.toFixed(0)}%` }), h('span', { text: `body ${a.bodyPct.toFixed(0)}%` }), h('span', { text: `lower ${a.lowerWickPct.toFixed(0)}%` })),
      h('h3', { class: 'sub-title', text: 'Construction' }),
      h('div', { class: 'filter-chips' }, ...Object.entries(a.outcomes).map(([o, n]) => chip(`${o} ${n}`, OUTCOME_COLOR[o as keyof typeof OUTCOME_COLOR]))),
      definitionList([
        ['Events recorded', String(records.length)],
        ['Late / out of order', String(a.lateUpdates.length)],
        ['Revisions', String(a.revisions.length)],
        ['Slowest arrival', a.maxDelayMs === null ? '—' : formatDuration(a.maxDelayMs)],
        ['First processed', a.firstEventAt ? new Date(a.firstEventAt).toLocaleTimeString() : '—'],
        ['Last processed', a.lastEventAt ? new Date(a.lastEventAt).toLocaleTimeString() : '—'],
      ]),
      ...a.revisions.slice(-3).flatMap((r) => [h('h3', { class: 'sub-title', text: `Revision #${r.seq} · ${r.outcome}` }), candleDiff(r.before, r.after, p)]),
      h('h3', { class: 'sub-title', text: 'Data quality' }),
      a.quality.length
        ? h('ol', { class: 'quality-list' }, ...a.quality.map((q) => h('li', { class: `q-${q.kind}` }, h('span', { class: 'q-kind', text: q.kind }), h('span', { class: 'q-detail', text: q.detail }))))
        : h('p', { class: 'inspect-note', text: 'No quality issues recorded for this candle.' }),
      h('h3', { class: 'sub-title', text: 'Volatility context' }),
      a.volatility
        ? definitionList([
            ['Reading at candle', `${a.volatility.value.toFixed(3)}%`],
            ['Percentile', `${ordinal(a.volatility.percentile)} of earlier candles`],
            ['Regime', `${a.volatility.level}, ${a.volatility.direction}`],
          ])
        : h('p', { class: 'inspect-note', text: 'Not enough prior candles to measure volatility.' }),
      h('h3', { class: 'sub-title', text: `Event timeline (${Math.min(records.length, 60)} most recent)` }),
      records.length ? timeline : h('p', { class: 'inspect-note', text: 'No events recorded.' }),
    );
  };

  const onKey = (e: KeyboardEvent) => {
    if (drawer.hidden) return;
    if (e.key === 'Escape') close();
    if (e.key !== 'Tab') return;
    const items = [...drawer.querySelectorAll<HTMLElement>('button:not([disabled])')];
    const edge = e.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement === edge || !drawer.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? items[items.length - 1] : items[0]).focus();
    }
  };
  const close = () => {
    drawer.hidden = true;
    scrim.hidden = true;
    current = null;
    returnFocus?.focus();
  };
  closeBtn.addEventListener('click', close);
  forensicBtn.addEventListener('click', () => {
    const t = current;
    if (t === null) return;
    returnFocus = null;
    close();
    investigate({ stream: 'market', symbol: ws.meta().symbol, interval: ws.interval().id, candleTime: t });
  });
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = ws.onChange(() => {
    if (current === null || timer) return;
    timer = setTimeout(() => {
      timer = null;
      render();
    }, 500);
  });

  return {
    open(time) {
      returnFocus = document.activeElement as HTMLElement | null;
      current = time;
      render();
      drawer.hidden = false;
      scrim.hidden = false;
      closeBtn.focus();
    },
    close,
    destroy() {
      off();
      if (timer) clearTimeout(timer);
      document.removeEventListener('keydown', onKey);
      drawer.remove();
      scrim.remove();
    },
  };
}
