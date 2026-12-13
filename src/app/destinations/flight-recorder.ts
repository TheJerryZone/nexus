import { createChart, type NexusChart } from '../../adapters/canvas/index.ts';
import { DEFAULT_THEME, formatDateTime, formatPrice, formatVolume, type ProcessingOutcome, type ProcessingRecord } from '../../core/index.ts';
import { formatDuration } from '../../intelligence/format.ts';
import { h, setText } from '../dom.ts';
import { candleDiff, chip, definitionList, OUTCOME_COLOR, section } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

const OUTCOMES: ProcessingOutcome[] = ['created', 'updated', 'out-of-order', 'late-update', 'superseded', 'duplicate', 'revised', 'reconciled', 'unchanged', 'rejected'];
const MARKED: ReadonlySet<ProcessingOutcome> = new Set(['revised', 'reconciled', 'late-update', 'out-of-order', 'rejected', 'duplicate']);
const LIST_LIMIT = 250;

export const flightRecorderDestination: WorkspaceDestination = {
  id: 'flight-recorder',
  label: 'Flight Recorder',
  short: 'Recorder',
  icon: 'M4 6h16M4 12h10M4 18h6M18 14l3 3-3 3',
  description: 'Every market event, how it was processed, and how each candle was built.',
  mount(ws) {
    const active = new Set<ProcessingOutcome>(OUTCOMES.filter((o) => o !== 'unchanged'));
    const chips = h('div', { class: 'filter-chips', role: 'group', 'aria-label': 'Filter by outcome' });
    const summary = h('p', { class: 'inspect-note' });
    const list = h('ol', { class: 'record-list', 'aria-label': 'Processing records' });
    const detail = h('div', { class: 'record-detail' }, h('p', { class: 'inspect-note', text: 'Select a record to see the candle before and after it, and the reconstructed chart state at that moment.' }));
    const candleOnly = h('button', { type: 'button', class: 'btn', 'aria-pressed': 'false', text: 'Only the selected candle' });
    ws.slots.panel.append(section('Event log', summary, chips, candleOnly, list), section('Record detail', detail));
    const canvas = h('canvas', { class: 'histogram', role: 'img', 'aria-label': 'Processing activity over time by outcome' });
    const tlLabel = h('div', { class: 'strip-legend mono' });
    ws.slots.timeline.append(h('div', { class: 'strip-wrap' }, tlLabel, canvas));
    ws.slots.timeline.hidden = false;

    let selectedSeq: number | null = null;
    let recon: NexusChart | null = null;
    const dropRecon = () => {
      recon?.destroy();
      recon = null;
    };
    let candleFilter: number | null = null;
    let onlyCandle = false;
    let lastVersion = -1;

    const renderChips = () => {
      const counts = ws.recorder.outcomeCounts();
      chips.replaceChildren(
        ...OUTCOMES.map((o) => {
          const b = h('button', { type: 'button', class: 'chip-btn', 'aria-pressed': String(active.has(o)), 'data-outcome': o, title: `Show ${o} records` }, chip(`${o} ${counts[o]}`, OUTCOME_COLOR[o]));
          return b;
        }),
      );
    };

    const renderList = () => {
      const records = ws.recorder.records({ outcomes: active, candleTime: onlyCandle && candleFilter !== null ? candleFilter : undefined });
      const shown = records.slice(-LIST_LIMIT).reverse();
      setText(summary, `${ws.recorder.size} records captured${ws.recorder.complete ? '' : ` (${ws.recorder.droppedRecords} oldest dropped)`} · showing ${shown.length} of ${records.length} matching`);
      const iv = ws.interval();
      list.replaceChildren(
        ...shown.map((r) => {
          const b = h(
            'button',
            { type: 'button', class: `record ${r.seq === selectedSeq ? 'selected' : ''}`, 'data-seq': r.seq },
            h('span', { class: 'mono rec-seq', text: `#${r.seq}` }),
            chip(r.outcome, OUTCOME_COLOR[r.outcome]),
            h('span', { class: 'rec-src', text: `${r.event.source} ${r.event.kind}` }),
            h('span', { class: 'mono rec-time', text: r.candleTime !== null ? formatDateTime(r.candleTime, iv.ms) : '—' }),
            h('span', { class: 'rec-reason', text: r.reason }),
          );
          return h('li', {}, b);
        }),
      );
      if (!shown.length) list.replaceChildren(h('li', { class: 'empty', text: 'No records match the filters.' }));
    };

    const renderDetail = (r: ProcessingRecord | undefined) => {
      if (!r) return;
      const iv = ws.interval();
      const p = ws.meta().precision;
      const e = r.event;
      const rows: [string, string][] = [
        ['Sequence', `#${r.seq}`],
        ['Outcome', r.outcome],
        ['Source', `${e.source} ${e.kind}`],
        ['Event time', new Date(e.eventTime).toISOString().replace('T', ' ').slice(0, 23)],
        ['Arrived', `${formatDuration(e.arrivalTime - e.eventTime)} after event`],
        ['Processed', new Date(r.processedAt).toLocaleTimeString()],
      ];
      if (e.kind === 'trade') rows.push(['Trade', `${formatPrice(e.price, p)} × ${formatVolume(e.volume)}`]);
      else rows.push(['Bar as of', new Date(e.asOf).toLocaleTimeString()]);
      const rebuilt = ws.recorder.reconstruction(r.seq);
      const state = rebuilt.candles;
      const partialNote = rebuilt.complete
        ? ''
        : h('p', {
            class: 'recon-warning',
            role: 'status',
            text: `Partial reconstruction: the recorder discarded its ${rebuilt.droppedRecords} oldest records${rebuilt.firstRetainedSeq !== null ? ` (everything before #${rebuilt.firstRetainedSeq})` : ''}. Candles built only from discarded records are missing, and the others may lack earlier updates.`,
          });
      const now = ws.chart.getAllCandles();
      const atSeq = r.candleTime !== null ? ws.recorder.candleAt(r.candleTime, r.seq) : null;
      const current = r.candleTime !== null ? (ws.chart.getCandleInfo(r.candleTime)?.candle ?? null) : null;
      const later = r.candleTime !== null ? ws.recorder.forCandle(r.candleTime).filter((x) => x.seq > r.seq && x.before !== x.after).length : 0;
      const autopsy = h('button', { type: 'button', class: 'btn btn-accent', text: 'Open Candle Autopsy' });
      autopsy.addEventListener('click', () => r.candleTime !== null && ws.openAutopsy(r.candleTime));
      const reconHost = h('div', { class: 'recon-chart' });
      dropRecon();
      detail.replaceChildren(
        h('p', { class: 'detail-reason', text: r.reason }),
        definitionList(rows),
        h('h3', { class: 'sub-title', text: 'Candle before → after this event' }),
        candleDiff(r.before, r.after, p),
        h('h3', { class: 'sub-title', text: 'Reconstructed state at this record' }),
        partialNote,
        definitionList([
          ['Completeness', rebuilt.complete ? 'Complete · every record since load is retained' : `Partial · ${rebuilt.droppedRecords} oldest records discarded`],
          ['Candles then', String(state.length)],
          ['Candles now', String(now.length)],
          ['This candle then', atSeq ? `C ${formatPrice(atSeq.close, p)} · H ${formatPrice(atSeq.high, p)} · L ${formatPrice(atSeq.low, p)}` : rebuilt.complete ? 'did not exist' : 'unknown · older records discarded'],
          ['This candle now', current ? `C ${formatPrice(current.close, p)} · H ${formatPrice(current.high, p)} · L ${formatPrice(current.low, p)}` : '—'],
          ['Later changes', `${later} subsequent update${later === 1 ? '' : 's'}`],
          ['Candle', r.candleTime !== null ? formatDateTime(r.candleTime, iv.ms) : '—'],
        ]),
        h('h3', { class: 'sub-title', text: rebuilt.complete ? `Chart as it stood after record #${r.seq}` : `Partial chart after record #${r.seq} · retained records only` }),
        reconHost,
        r.candleTime !== null ? autopsy : '',
      );
      recon = createChart(reconHost, {
        theme: { ...DEFAULT_THEME, fontFamily: "'Inter Variable', system-ui, sans-serif" },
        touchAction: 'pan-y',
        ariaLabel: rebuilt.complete ? `Reconstructed chart after record ${r.seq}` : `Partial reconstructed chart after record ${r.seq}; older records were discarded`,
      });
      recon.setSeries(ws.meta(), iv, state);
      recon.setBadge(rebuilt.complete ? { label: `RECONSTRUCTED #${r.seq}`, color: '#f59e0b' } : { label: `PARTIAL #${r.seq} · INCOMPLETE HISTORY`, color: '#f97362' });
      if (state.length) recon.setVisibleRange(state[Math.max(0, state.length - 80)].time, state[state.length - 1].time);
      if (r.candleTime !== null && state.some((k) => k.time === r.candleTime)) recon.select(r.candleTime);
    };

    const drawHistogram = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(rect.width));
      const hgt = Math.max(1, Math.round(rect.height));
      if (canvas.width !== w * dpr || canvas.height !== hgt * dpr) {
        canvas.width = w * dpr;
        canvas.height = hgt * dpr;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, hgt);
      const buckets = ws.recorder.timeline(Math.max(10, Math.floor(w / 6)));
      const max = Math.max(1, ...buckets.map((b) => b.total));
      const bw = w / Math.max(1, buckets.length);
      buckets.forEach((b, i) => {
        let y = hgt;
        for (const o of OUTCOMES) {
          const n = b.counts[o];
          if (!n || !active.has(o)) continue;
          const bh = Math.max(1, (Math.log1p(n) / Math.log1p(max)) * (hgt - 4) * (n / b.total));
          ctx.fillStyle = OUTCOME_COLOR[o];
          ctx.fillRect(i * bw + 0.5, y - bh, Math.max(1, bw - 1), bh);
          y -= bh;
        }
      });
      const first = ws.recorder.records()[0];
      const last = ws.recorder.records().at(-1);
      setText(tlLabel, first && last ? `Processing activity · ${new Date(first.processedAt).toLocaleTimeString()} → ${new Date(last.processedAt).toLocaleTimeString()} · click to jump` : 'No processing activity yet');
      canvas.dataset.buckets = JSON.stringify(buckets.map((b) => b.time));
    };

    const applyMarkers = () => {
      const marks = new Map<number, string>();
      for (const r of ws.recorder.records({ outcomes: MARKED })) if (r.candleTime !== null) marks.set(r.candleTime, OUTCOME_COLOR[r.outcome]);
      ws.chart.setOverlays({ markers: [...marks].map(([time, color]) => ({ time, color, position: 'above' as const })) });
    };

    const render = (force = false) => {
      if (!force && ws.recorder.revision === lastVersion) return;
      lastVersion = ws.recorder.revision;
      renderChips();
      renderList();
      drawHistogram();
      applyMarkers();
    };

    const select = (seq: number) => {
      selectedSeq = seq;
      const r = ws.recorder.bySeq(seq);
      renderDetail(r);
      for (const el of list.querySelectorAll<HTMLElement>('.record')) el.classList.toggle('selected', Number(el.dataset.seq) === seq);
      if (r?.candleTime !== null && r?.candleTime !== undefined && ws.chart.getCandleInfo(r.candleTime)) {
        candleFilter = r.candleTime;
        ws.chart.select(r.candleTime);
      }
    };

    chips.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-outcome]');
      if (!b) return;
      const o = b.dataset.outcome as ProcessingOutcome;
      if (active.has(o)) active.delete(o);
      else active.add(o);
      render(true);
    });
    list.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-seq]');
      if (b) select(Number(b.dataset.seq));
    });
    candleOnly.addEventListener('click', () => {
      onlyCandle = !onlyCandle;
      candleOnly.setAttribute('aria-pressed', String(onlyCandle));
      render(true);
    });
    canvas.addEventListener('click', (e) => {
      const records = ws.recorder.records({ outcomes: active });
      if (!records.length) return;
      const rect = canvas.getBoundingClientRect();
      const t0 = records[0].processedAt;
      const t1 = records[records.length - 1].processedAt;
      const t = t0 + ((e.clientX - rect.left) / rect.width) * (t1 - t0);
      let best = records[0];
      for (const r of records) if (Math.abs(r.processedAt - t) < Math.abs(best.processedAt - t)) best = r;
      select(best.seq);
      list.querySelector(`[data-seq="${best.seq}"]`)?.scrollIntoView({ block: 'nearest' });
    });
    const ro = new ResizeObserver(() => drawHistogram());
    ro.observe(canvas);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const offs = [
      ws.onChange(() => {
        if (!timer) timer = setTimeout(() => {
          timer = null;
          render();
        }, 300);
      }),
      ws.chart.subscribe('select', (info) => {
        candleFilter = info?.candle.time ?? null;
        if (onlyCandle) render(true);
      }),
      ws.chart.subscribe('reset', () => {
        selectedSeq = null;
        dropRecon();
        detail.replaceChildren(h('p', { class: 'inspect-note', text: 'Select a record to see its effect.' }));
      }),
    ];
    render(true);
    return {
      destroy() {
        for (const off of offs) off();
        if (timer) clearTimeout(timer);
        ro.disconnect();
        dropRecon();
        ws.chart.setOverlays({ markers: [] });
      },
    };
  },
};
