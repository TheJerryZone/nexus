import { createChart, type NexusChart } from '../../adapters/canvas/index.ts';
import { findSymbol } from '../../data/catalog.ts';
import { DEFAULT_THEME, formatDateTime, formatPrice, formatVolume, type Candle, type Interval, type ProcessingOutcome, type ProcessingRecord, type SymbolMeta } from '../../core/index.ts';
import { arrivalDelay, OUTCOME_CATEGORY, OUTCOMES, recordStatus, type CandleConstruction, type FlightRecorder, type RecordCategory, type RecorderFilter, type RecordStatus, type SessionInfo } from '../../intelligence/flight-recorder.ts';
import { formatDuration } from '../../intelligence/format.ts';
import { h, setText } from '../dom.ts';
import { handoff, onHandoff, syntheticForensics, takeHandoff, type ForensicStream, type HandoffRequest } from '../handoff.ts';
import { chip, definitionList, OUTCOME_COLOR, section } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

const MARKED: ReadonlySet<ProcessingOutcome> = new Set(['revised', 'reconciled', 'late-update', 'out-of-order', 'rejected', 'duplicate']);
const LIST_LIMIT = 250;
const LANES: readonly { readonly id: RecordCategory; readonly label: string }[] = [
  { id: 'accepted', label: 'Accepted' },
  { id: 'late', label: 'Late' },
  { id: 'correction', label: 'Corrected' },
  { id: 'ignored', label: 'Ignored' },
  { id: 'rejected', label: 'Rejected' },
];
const CATEGORY_LABEL: Record<RecordCategory, string> = { accepted: 'accepted', late: 'late or out of order', correction: 'correction', ignored: 'ignored', rejected: 'rejected' };
const STATUS_COLOR: Record<RecordStatus, string> = { accepted: '#1a2fd6', rejected: '#e0401c', duplicate: '#6b6654', superseded: '#b44a92' };
const SYNTH_COLOR = '#a0237a';

type RangeMode = 'all' | 'candle' | 'visible' | 'last-5m' | 'last-1h' | 'custom';

interface Source {
  readonly stream: ForensicStream;
  readonly recorder: FlightRecorder;
  readonly chart: NexusChart;
  meta(): SymbolMeta;
  interval(): Interval;
}

function iso(t: number): string {
  return `${new Date(t).toISOString().replace('T', ' ').slice(0, 23)} UTC`;
}

function select<T extends string>(label: string, options: readonly (readonly [T, string])[], value: T): HTMLSelectElement {
  const el = h('select', { class: 'fr-select', 'aria-label': label });
  for (const [v, t] of options) el.append(h('option', { value: v, text: t }));
  el.value = value;
  return el;
}

function diffTable(before: Candle | null, after: Candle | null, precision: number): HTMLTableElement {
  const fields = ['open', 'high', 'low', 'close', 'volume'] as const;
  const fmt = (c: Candle | null, f: (typeof fields)[number]) => (c ? (f === 'volume' ? (c.volume === null ? 'n/a' : formatVolume(c.volume)) : formatPrice(c[f], precision)) : '—');
  const delta = (f: (typeof fields)[number]) => {
    const a = before?.[f] ?? null;
    const b = after?.[f] ?? null;
    if (a === b) return '';
    if (a === null || b === null) return before && after ? 'availability' : after ? 'new' : 'removed';
    const d = b - a;
    return `${d > 0 ? '+' : ''}${f === 'volume' ? formatVolume(d) : formatPrice(d, precision)}`;
  };
  return h(
    'table',
    { class: 'diff mono' },
    h('thead', {}, h('tr', {}, h('th', { text: '' }), h('th', { text: 'Before' }), h('th', { text: 'After' }), h('th', { text: 'Δ' }))),
    h(
      'tbody',
      {},
      ...fields.map((f) => {
        const d = delta(f);
        return h('tr', { class: d ? 'changed' : '' }, h('th', { text: f[0].toUpperCase() + f.slice(1) }), h('td', { text: fmt(before, f) }), h('td', { text: fmt(after, f) }), h('td', { class: 'delta', text: d }));
      }),
    ),
  );
}

export const flightRecorderDestination: WorkspaceDestination = {
  id: 'flight-recorder',
  label: 'Flight Recorder',
  short: 'Recorder',
  icon: 'M4 6h16M4 12h10M4 18h6M18 14l3 3-3 3',
  description: 'Every market event, how it was processed, and how each candle was built.',
  mount(ws) {
    const market: Source = { stream: 'market', recorder: ws.recorder, chart: ws.chart, meta: () => ws.meta(), interval: () => ws.interval() };
    let stream: ForensicStream = 'market';
    let sessionId: number | null = null;
    const active = new Set<ProcessingOutcome>(OUTCOMES.filter((o) => o !== 'unchanged'));
    let kind: 'all' | 'trade' | 'bar' = 'all';
    let status: 'all' | RecordStatus = 'all';
    let minDelay = 0;
    let range: RangeMode = 'all';
    let idQuery = '';
    let candleFilter: number | null = null;
    let customFrom: number | null = null;
    let customTo: number | null = null;
    let viewSeq: number | null = null;
    let viewSession: number | null = null;
    let lastVersion = -1;
    let matching: ProcessingRecord[] = [];

    const source = (): Source | null => {
      if (stream === 'market') return market;
      const s = syntheticForensics();
      return s ? { stream: 'synthetic', recorder: s.recorder, chart: s.chart, meta: s.meta, interval: s.interval } : null;
    };
    const sid = (src: Source) => sessionId ?? src.recorder.activeSessionId;
    const asOfLimit = (src: Source): number | null => {
      const at = src.stream === 'market' ? ws.asOf() : null;
      return at === null ? null : at + ws.interval().ms - 1;
    };
    const seen = (src: Source, r: ProcessingRecord | null | undefined): ProcessingRecord | null => {
      const limit = asOfLimit(src);
      return r && (limit === null || r.event.eventTime <= limit) ? r : null;
    };
    const recordAt = (src: Source, seq: number, session: number | undefined = sid(src)) => seen(src, src.recorder.bySeq(seq, session));
    const candleRecords = (src: Source, time: number, session?: number) => src.recorder.forCandle(time, session).filter((r) => seen(src, r));
    const rebuild = (src: Source, seq: number, session: number | undefined = sid(src)) => {
      const rebuilt = src.recorder.reconstruction(seq, session);
      const at = src.stream === 'market' ? ws.asOf() : null;
      return at === null ? rebuilt : { ...rebuilt, candles: rebuilt.candles.filter((c) => c.time <= at) };
    };

    let clipped: { key: string; info: SessionInfo } | null = null;
    const info = (src: Source): SessionInfo | null => {
      const inf = src.recorder.session(sid(src));
      const limit = asOfLimit(src);
      if (!inf || limit === null) return inf;
      const key = `${inf.id}|${limit}|${src.recorder.revision}`;
      if (clipped?.key !== key) {
        const visible = src.recorder.records({ sessionId: inf.id, eventTo: limit });
        clipped = { key, info: { ...inf, retained: visible.length, firstRetained: visible[0] ?? null, lastRetained: visible[visible.length - 1] ?? null } };
      }
      return clipped.info;
    };
    const isLive = (src: Source) => sid(src) === src.recorder.activeSessionId;
    const intervalOf = (src: Source) => info(src)?.context?.interval ?? src.interval();
    const metaOf = (src: Source): SymbolMeta => {
      const m = src.meta();
      const ctx = info(src)?.context;
      if (!ctx) return m;
      if (ctx.symbol === m.symbol) return { ...m, session: ctx.session };
      return { ...(findSymbol(ctx.symbol) ?? { ...m, name: ctx.symbol }), symbol: ctx.symbol, session: ctx.session };
    };

    const streamSeg = h(
      'div',
      { class: 'seg', role: 'radiogroup', 'aria-label': 'Event stream' },
      h('button', { type: 'button', role: 'radio', 'data-stream': 'market', 'aria-checked': 'true', text: 'Market data', title: 'Genuine market events from the live workspace' }),
      h('button', { type: 'button', role: 'radio', 'data-stream': 'synthetic', 'aria-checked': 'false', text: 'Chaos Lab · synthetic', title: 'Synthetic test events from Chaos Lab, kept in a separate recorder' }),
    );
    const sessionSel = h('select', { class: 'fr-select', 'aria-label': 'Recorded symbol and timeframe' });
    const streamNote = h('p', { class: 'fr-stream-note' });
    const integrity = h('div');
    const retentionBar = h('div', { class: 'fr-retention', role: 'img' }, h('span', { class: 'fr-ret-dropped' }), h('span', { class: 'fr-ret-kept' }));
    const verifyBtn = h('button', { type: 'button', class: 'btn', text: 'Verify by re-running the engine', title: 'Feed every retained event through a fresh engine and compare each result' });
    const verifyOut = h('p', { class: 'inspect-note fr-verify', role: 'status' });

    const search = h('input', { type: 'search', class: 'fr-search', placeholder: 'Event ID, #sequence or candle time', 'aria-label': 'Search by event ID, sequence number or candle time', autocomplete: 'off', spellcheck: 'false' });
    const searchNote = h('p', { class: 'inspect-note fr-search-note', role: 'status' });
    const kindSel = select('Event type', [['all', 'All types'], ['trade', 'Trades'], ['bar', 'Bars']], kind);
    const statusSel = select('Processing status', [['all', 'Any status'], ['accepted', 'Accepted'], ['rejected', 'Rejected'], ['duplicate', 'Duplicate'], ['superseded', 'Superseded']], status);
    const delaySel = select('Arrival delay', [['0', 'Any delay'], ['1000', 'Delayed ≥ 1 s'], ['5000', 'Delayed ≥ 5 s'], ['30000', 'Delayed ≥ 30 s']], '0');
    const rangeSel = select<RangeMode>('Time range', [['all', 'All retained'], ['candle', 'Selected candle'], ['visible', 'Visible on chart'], ['last-5m', 'Last 5 min processed'], ['last-1h', 'Last hour processed'], ['custom', 'Market time range…']], range);
    const fromInput = h('input', { type: 'datetime-local', class: 'fr-select', step: '1', 'aria-label': 'Market time from' });
    const toInput = h('input', { type: 'datetime-local', class: 'fr-select', step: '1', 'aria-label': 'Market time to' });
    const customRow = h('div', { class: 'fr-filter-row', hidden: true }, fromInput, toInput);
    const chips = h('div', { class: 'filter-chips', role: 'group', 'aria-label': 'Filter by outcome' });
    const clearBtn = h('button', { type: 'button', class: 'btn', text: 'Clear filters' });
    const summary = h('p', { class: 'inspect-note', role: 'status' });
    const list = h('ol', { class: 'record-list', 'aria-label': 'Processing records' });
    const detail = h('div', { class: 'record-detail' });
    const construction = h('div', { class: 'fr-construction' });

    ws.slots.panel.append(
      section('Investigation', h('div', { class: 'row' }, streamSeg), h('div', { class: 'fr-filter-row' }, sessionSel), streamNote, integrity, retentionBar, verifyBtn, verifyOut),
      section('Search and filters', search, searchNote, h('div', { class: 'fr-filter-row' }, kindSel, statusSel), h('div', { class: 'fr-filter-row' }, delaySel, rangeSel), customRow, chips, h('div', { class: 'fr-summary-row' }, summary, clearBtn)),
      section('Events', list),
      section('Event forensics', detail),
      section('Candle construction', construction),
    );

    const reconTitle = h('div', { class: 'fr-recon-title' });
    const posLabel = h('span', { class: 'mono fr-pos' });
    const navBtn = (label: string, text: string) => h('button', { type: 'button', class: 'btn fr-nav', 'aria-label': label, title: label, text });
    const firstBtn = navBtn('Earliest retained event', '⏮');
    const prevBtn = navBtn('Previous matching event', '◀');
    const nextBtn = navBtn('Next matching event', '▶');
    const lastBtn = navBtn('Latest retained event', '⏭');
    const reconHost = h('div', { class: 'fr-recon' });
    const reconEmpty = h('div', { class: 'fr-recon-empty', role: 'status' });
    const canvas = h('canvas', { class: 'fr-timeline', tabindex: '0', role: 'img', 'aria-label': 'Event timeline' });
    const axisFirst = h('span', { class: 'mono' });
    const axisLast = h('span', { class: 'mono' });
    const legend = h(
      'div',
      { class: 'strip-legend fr-legend' },
      ...(['created', 'late-update', 'out-of-order', 'revised', 'reconciled', 'duplicate', 'superseded', 'rejected'] as const).map((o) => chip(o, OUTCOME_COLOR[o])),
      h('span', { class: 'fr-legend-delay', text: 'bars: arrival − market time' }),
    );
    ws.slots.timeline.append(
      h(
        'div',
        { class: 'fr-deck' },
        h('div', { class: 'fr-deck-head' }, reconTitle, h('div', { class: 'fr-navs' }, firstBtn, prevBtn, posLabel, nextBtn, lastBtn)),
        h('div', { class: 'fr-recon-wrap' }, reconHost, reconEmpty),
        h('div', { class: 'fr-tl-wrap' }, canvas, h('div', { class: 'fr-axis' }, axisFirst, axisLast), legend),
      ),
    );
    ws.slots.timeline.hidden = false;

    const recon = createChart(reconHost, {
      theme: { ...DEFAULT_THEME, fontFamily: "'IBM Plex Sans', system-ui, sans-serif" },
      touchAction: 'pan-y',
      ariaLabel: 'Reconstructed chart at the selected processing point',
    });

    const filterFor = (src: Source): RecorderFilter => {
      const inf = info(src);
      const last = inf?.lastRetained?.processedAt ?? 0;
      const base: RecorderFilter = {
        sessionId: sid(src),
        outcomes: active,
        kinds: kind === 'all' ? undefined : new Set([kind]),
        statuses: status === 'all' ? undefined : new Set([status]),
        minDelayMs: minDelay > 0 ? minDelay : undefined,
        id: idQuery || undefined,
        eventTo: asOfLimit(src) ?? undefined,
      };
      if (range === 'candle') return { ...base, candleTime: candleFilter ?? Number.NaN };
      if (range === 'last-5m') return { ...base, processedFrom: last - 5 * 60_000 };
      if (range === 'last-1h') return { ...base, processedFrom: last - 3_600_000 };
      if (range === 'custom') return { ...base, eventFrom: customFrom ?? undefined, eventTo: customTo === null ? base.eventTo : Math.min(customTo, base.eventTo ?? customTo) };
      if (range === 'visible') {
        const vis = isLive(src) ? src.chart.getState().visibleRange : null;
        return vis ? { ...base, candleFrom: vis.from, candleTo: vis.to } : { ...base, candleTime: Number.NaN };
      }
      return base;
    };

    const renderSessions = (src: Source | null) => {
      if (!src) {
        sessionSel.replaceChildren(h('option', { text: 'No synthetic stream' }));
        sessionSel.disabled = true;
        return;
      }
      sessionSel.disabled = false;
      const sessions = src.recorder.sessions().filter((s) => s.processed > 0 || s.active).reverse();
      const opts = sessions.map((s) =>
        h('option', {
          value: String(s.id),
          text: `${s.context ? `${s.context.symbol} · ${s.context.interval.label}` : `History ${s.id}`} — ${s.retained.toLocaleString()} retained${s.active ? ' · current' : ''}${s.complete ? '' : ' · partial'}`,
        }),
      );
      sessionSel.replaceChildren(...opts);
      sessionSel.value = String(sid(src));
    };

    const renderIntegrity = (src: Source | null) => {
      if (!src) {
        streamNote.className = 'fr-stream-note synthetic';
        setText(streamNote, 'Synthetic investigation needs the Chaos Lab test stream. Open Chaos Lab once to start it; its events are recorded separately from market data.');
        integrity.replaceChildren(h('a', { class: 'btn btn-accent', href: '#/chaos-lab', text: 'Open Chaos Lab' }));
        retentionBar.hidden = true;
        verifyBtn.hidden = true;
        setText(verifyOut, '');
        return;
      }
      const limit = asOfLimit(src);
      retentionBar.hidden = limit !== null;
      verifyBtn.hidden = limit !== null;
      const inf = info(src);
      const synthetic = src.stream === 'synthetic';
      streamNote.className = `fr-stream-note ${synthetic ? 'synthetic' : 'genuine'}`;
      setText(streamNote, limit !== null ? `Historical view: only events with market time up to ${formatDateTime(limit, intervalOf(src).ms)} are listed. Use “Return to live” to see everything.` : synthetic ? 'Synthetic test events generated by Chaos Lab. They are not market data and are recorded in a separate recorder that rejects market events.' : 'Genuine market events from the workspace feed. Synthetic events are rejected by both the engine and this recorder.');
      if (!inf) {
        integrity.replaceChildren(h('p', { class: 'inspect-note', text: 'This history is no longer retained.' }));
        return;
      }
      const first = inf.firstRetained;
      const last = inf.lastRetained;
      const rows: [string, string][] = [
        ['History', inf.context ? `${inf.context.symbol} · ${inf.context.interval.label}${inf.active ? ' · current' : ' · earlier'}` : `History ${inf.id}`],
        ...(limit !== null
          ? ([['Events up to this point', inf.retained.toLocaleString()]] as [string, string][])
          : ([
              ['Events processed', inf.processed.toLocaleString()],
              ['Events retained', inf.retained.toLocaleString()],
              ['Discarded', inf.dropped ? `${inf.dropped.toLocaleString()} oldest` : 'None'],
            ] as [string, string][])),
        ['Earliest retained', first ? `#${first.seq} · ${new Date(first.processedAt).toLocaleTimeString()}` : '—'],
        ['Latest retained', last ? `#${last.seq} · ${new Date(last.processedAt).toLocaleTimeString()}` : '—'],
        ['Reconstruction', inf.complete ? 'Complete within this history' : inf.dropped ? 'Partial · older events discarded' : 'Partial · sequence gaps'],
      ];
      if (inf.sequenceGaps) rows.push(['Sequence gaps', String(inf.sequenceGaps)]);
      rows.push(['Blocked foreign events', String(inf.isolationRejected)]);
      if (limit === null) rows.push(['Recorder memory', `${src.recorder.totalRetained.toLocaleString()} / ${src.recorder.capacity.toLocaleString()} events`]);
      integrity.replaceChildren(definitionList(rows));
      const pct = inf.processed ? (inf.dropped / inf.processed) * 100 : 0;
      (retentionBar.firstElementChild as HTMLElement).style.width = `${pct}%`;
      retentionBar.setAttribute('aria-label', `${inf.retained} of ${inf.processed} processed events retained; ${inf.dropped} discarded`);
      retentionBar.title = retentionBar.getAttribute('aria-label')!;
    };

    const renderChips = (src: Source | null) => {
      const limit = src ? asOfLimit(src) : null;
      let counts: Partial<Record<ProcessingOutcome, number>> | null = src ? src.recorder.outcomeCounts(sid(src)) : null;
      if (src && limit !== null) {
        counts = {};
        for (const r of src.recorder.records({ sessionId: sid(src), eventTo: limit })) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
      }
      chips.replaceChildren(
        ...OUTCOMES.map((o) => h('button', { type: 'button', class: 'chip-btn', 'aria-pressed': String(active.has(o)), 'data-outcome': o, title: `Show ${o} records` }, chip(`${o} ${counts?.[o] ?? 0}`, OUTCOME_COLOR[o]))),
      );
    };

    const renderList = (src: Source | null) => {
      if (!src) {
        matching = [];
        list.replaceChildren(h('li', { class: 'empty', text: 'No synthetic events recorded yet.' }));
        setText(summary, '');
        return;
      }
      matching = src.recorder.records(filterFor(src));
      const shown = matching.slice(-LIST_LIMIT).reverse();
      const inf = info(src);
      setText(summary, `${matching.length.toLocaleString()} of ${(inf?.retained ?? 0).toLocaleString()} retained match · showing newest ${shown.length}`);
      const iv = intervalOf(src);
      const p = metaOf(src).precision;
      if (!shown.length) {
        list.replaceChildren(h('li', { class: 'empty', text: range === 'candle' && candleFilter === null ? 'Select a candle on the chart to filter by it.' : range === 'visible' && !isLive(src) ? 'The chart shows the current history; select it to filter by the visible range.' : 'No retained events match these filters.' }));
        return;
      }
      list.replaceChildren(
        ...shown.map((r) => {
          const e = r.event;
          const d = arrivalDelay(r);
          return h(
            'li',
            {},
            h(
              'button',
              { type: 'button', class: `record ${r.seq === viewSeq && sid(src) === viewSession ? 'selected' : ''}`, 'data-seq': r.seq },
              h('span', { class: 'mono rec-seq', text: `#${r.seq}` }),
              chip(r.outcome, OUTCOME_COLOR[r.outcome]),
              h('span', { class: 'rec-src', text: `${e.source} ${e.kind}${e.kind === 'trade' ? ` ${formatPrice(e.price, p)}` : ''}${d !== null && d >= 1000 ? ` · +${formatDuration(d)}` : ''}` }),
              h('span', { class: 'mono rec-time', text: r.candleTime !== null ? formatDateTime(r.candleTime, iv.ms) : '—' }),
              h('span', { class: 'rec-reason', text: r.reason }),
            ),
          );
        }),
      );
    };

    const ctxSize = { w: 0, h: 0 };
    const LABEL_W = 70;
    const drawTimeline = () => {
      const src = source();
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(rect.width));
      const hh = Math.max(1, Math.round(rect.height));
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(hh * dpr);
      }
      ctxSize.w = w;
      ctxSize.h = hh;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, hh);
      const inf = src ? info(src) : null;
      const log = src && inf?.firstRetained ? src.recorder.records({ sessionId: inf.id, eventTo: asOfLimit(src) ?? undefined }) : [];
      ctx.font = "10px 'IBM Plex Sans', system-ui, sans-serif";
      ctx.textBaseline = 'middle';
      const laneH = 10;
      const top = 4;
      const delayTop = top + LANES.length * laneH + 6;
      const delayH = Math.max(12, hh - delayTop - 2);
      ctx.fillStyle = '#5c584a';
      LANES.forEach((l, i) => ctx.fillText(l.label, 4, top + i * laneH + laneH / 2));
      ctx.fillText('Delay', 4, delayTop + delayH / 2);
      ctx.fillStyle = 'rgba(20, 20, 15, 0.1)';
      LANES.forEach((_, i) => i % 2 === 0 && ctx.fillRect(LABEL_W, top + i * laneH, w - LABEL_W, laneH));
      ctx.fillRect(LABEL_W, delayTop, w - LABEL_W, delayH);
      if (!log.length) {
        setText(axisFirst, '');
        setText(axisLast, '');
        canvas.setAttribute('aria-label', 'Event timeline: no retained events');
        return;
      }
      const s0 = log[0].seq;
      const s1 = log[log.length - 1].seq;
      const span = Math.max(1, s1 - s0);
      const plotW = w - LABEL_W - 4;
      const xOf = (seq: number) => LABEL_W + ((seq - s0) / span) * plotW;
      const matchSet = new Set(matching);
      let maxDelay = 1000;
      for (const r of log) {
        const d = arrivalDelay(r);
        if (d !== null && d > maxDelay) maxDelay = d;
      }
      const logMax = Math.log10(maxDelay + 1);
      const laneIndex: Record<RecordCategory, number> = { accepted: 0, late: 1, correction: 2, ignored: 3, rejected: 4 };
      for (const pass of [false, true]) {
        ctx.globalAlpha = pass ? 1 : 0.22;
        for (const r of log) {
          if (matchSet.has(r) !== pass) continue;
          const x = Math.floor(xOf(r.seq));
          ctx.fillStyle = OUTCOME_COLOR[r.outcome];
          ctx.fillRect(x, top + laneIndex[OUTCOME_CATEGORY[r.outcome]] * laneH + 1, Math.max(1, plotW / span > 3 ? 2 : 1), laneH - 2);
          const d = arrivalDelay(r);
          if (d !== null && d > 0) {
            const bh = Math.max(1, (Math.log10(d + 1) / logMax) * (delayH - 2));
            ctx.fillStyle = d >= 5000 ? '#c2570c' : d >= 1000 ? '#7d5600' : '#1a2fd6';
            ctx.fillRect(x, delayTop + delayH - bh, 1, bh);
          }
        }
      }
      ctx.globalAlpha = 1;
      if (viewSeq !== null && viewSession === inf?.id && viewSeq >= s0 && viewSeq <= s1) {
        const x = Math.round(xOf(viewSeq)) + 0.5;
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, hh);
        ctx.stroke();
      }
      ctx.fillStyle = '#676250';
      ctx.fillText(`max ${formatDuration(maxDelay)}`, w - 60, delayTop + 6);
      setText(axisFirst, `#${s0} · ${new Date(log[0].processedAt).toLocaleTimeString()}${inf?.dropped ? ` · ${inf.dropped.toLocaleString()} older discarded` : ''}`);
      setText(axisLast, `#${s1} · ${new Date(log[log.length - 1].processedAt).toLocaleTimeString()}`);
      canvas.setAttribute('aria-label', `Event timeline from record ${s0} to ${s1}: ${log.length} retained, ${matching.length} match the filters. Use the arrow keys to step through matching events.`);
    };

    const seqLinks = (records: readonly ProcessingRecord[], max = 8) => {
      if (!records.length) return h('span', { class: 'muted', text: 'none' });
      const wrap = h('span', { class: 'fr-seqs' });
      for (const r of records.slice(-max)) wrap.append(h('button', { type: 'button', class: 'fr-seq mono', 'data-seq': r.seq, text: `#${r.seq}` }));
      if (records.length > max) wrap.append(h('span', { class: 'muted', text: ` +${records.length - max} earlier` }));
      return wrap;
    };

    const linkRows = (rows: readonly (readonly [string, Node | string])[]) =>
      h('dl', { class: 'inspect-grid mono fr-links' }, ...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)]));

    const describeRecord = (r: ProcessingRecord | null) => (r ? `#${r.seq} · ${r.event.source} ${r.event.kind}${r.event.kind === 'trade' ? ` @ ${iso(r.event.eventTime).slice(11)}` : ''}` : '—');

    const renderConstruction = (src: Source | null, time: number | null, upto?: number) => {
      if (!src || time === null) {
        construction.replaceChildren(h('p', { class: 'inspect-note', text: 'Select an event or a candle to see how the candle was built from retained events.' }));
        return;
      }
      const iv = intervalOf(src);
      const p = metaOf(src).precision;
      const prev = isLive(src) ? src.chart.getCandleInfo(time)?.previous?.time : undefined;
      const c: CandleConstruction = src.recorder.construction(time, { sessionId: sid(src), uptoSeq: upto, precision: p, intervalMs: iv.ms, previousTime: prev });
      const k = c.candle;
      const fmt = (v: number | undefined) => (v === undefined ? '—' : formatPrice(v, p));
      construction.replaceChildren(
        h('p', { class: 'mono fr-candle-span', text: `${formatDateTime(c.time, iv.ms)} → ${c.end !== null ? formatDateTime(c.end, iv.ms) : '—'}${upto !== undefined ? ` · as of #${upto}` : ''}` }),
        c.historyIncomplete ? h('p', { class: 'recon-warning', role: 'status', text: 'Partial breakdown: earlier events for this candle were discarded by the retention window.' }) : '',
        definitionList([
          ['Open', fmt(k?.open)],
          ['High', fmt(k?.high)],
          ['Low', fmt(k?.low)],
          ['Close', fmt(k?.close)],
          ['Volume', !k ? '—' : k.volume === null ? 'Not provided' : formatVolume(k.volume)],
          ['Volume data', !k ? '—' : c.volumeAvailable ? 'Provided by the source' : 'Unavailable from the source (not zero)'],
          ['Start (UTC)', iso(c.time)],
          ['End (UTC)', c.end !== null ? iso(c.end) : '—'],
          ['Retained events', String(c.records.length)],
          ['Contributing', String(c.contributing.length)],
        ]),
        h('h3', { class: 'sub-title', text: 'Contributors' }),
        linkRows([
          ['First contributing', describeRecord(c.firstContributor)],
          ['Last contributing', describeRecord(c.lastContributor)],
          ['Earliest by market time', describeRecord(c.earliestMarketEvent)],
          ['Latest by market time', describeRecord(c.latestMarketEvent)],
          ['Changed open', seqLinks(c.changes.open)],
          ['Changed high', seqLinks(c.changes.high)],
          ['Changed low', seqLinks(c.changes.low)],
          ['Changed close', seqLinks(c.changes.close)],
          ['Affected volume', seqLinks(c.changes.volume)],
          ['Late / out of order', seqLinks(c.late)],
          ['Corrections', seqLinks(c.corrections)],
          ['Reconciliations', seqLinks(c.reconciliations)],
          ['Duplicates', seqLinks(c.duplicates)],
          ['Superseded', seqLinks(c.superseded)],
          ['Rejected', seqLinks(c.rejected)],
          ['Gap fill', seqLinks(c.gapFills)],
          ['Missing before', c.gapBefore ? `${c.gapBefore.missing} interval${c.gapBefore.missing === 1 ? '' : 's'} · ${c.gapBefore.scheduled ? 'scheduled closure' : 'data gap'}` : 'none'],
        ]),
        h('h3', { class: 'sub-title', text: 'Why these values' }),
        h('div', { class: 'explain' }, ...c.explanation.map((t) => h('p', { text: t }))),
        c.quality.length ? h('h3', { class: 'sub-title', text: 'Data quality' }) : '',
        c.quality.length ? h('ol', { class: 'quality-list' }, ...c.quality.slice(-8).map((q) => h('li', { class: `q-${q.kind}` }, h('span', { class: 'q-kind', text: q.kind }), h('span', { class: 'q-detail', text: q.detail })))) : '',
      );
    };

    const renderRecon = (src: Source | null, seq: number | null) => {
      if (!src || seq === null) {
        recon.setSeries(market.meta(), market.interval(), []);
        recon.setBadge(null);
        reconEmpty.hidden = false;
        setText(reconEmpty, src ? 'No retained events yet. The reconstructed chart appears once events are recorded.' : 'Synthetic stream not started.');
        setText(reconTitle, 'Reconstructed chart');
        return;
      }
      const rebuilt = rebuild(src, seq);
      const inf = info(src);
      const meta = metaOf(src);
      const iv = intervalOf(src);
      const synthetic = src.stream === 'synthetic';
      reconEmpty.hidden = rebuilt.candles.length > 0;
      setText(reconEmpty, rebuilt.status === 'unavailable' ? `Record #${seq} is older than the earliest retained record #${rebuilt.firstRetainedSeq}; it cannot be reconstructed.` : 'No candles existed at this processing point.');
      recon.setSeries({ ...meta, session: inf?.context?.session ?? meta.session }, iv, rebuilt.candles);
      recon.setBadge(
        rebuilt.status === 'complete'
          ? { label: `${synthetic ? 'SYNTHETIC · ' : ''}RECONSTRUCTED #${seq}`, color: synthetic ? SYNTH_COLOR : '#7d5600' }
          : { label: `${synthetic ? 'SYNTHETIC · ' : ''}PARTIAL #${seq} · INCOMPLETE HISTORY`, color: '#e0401c' },
      );
      reconHost.setAttribute('aria-label', rebuilt.status === 'complete' ? `Reconstructed chart after record ${seq}` : `Partial reconstructed chart after record ${seq}; older records were discarded`);
      setText(reconTitle, `${rebuilt.status === 'complete' ? 'Reconstructed' : 'Partial reconstruction'} after #${seq} · ${meta.symbol} ${iv.label} · ${rebuilt.candles.length} candles${rebuilt.recoveredFromLater ? ` (${rebuilt.recoveredFromLater} from later records)` : ''}`);
      const r = recordAt(src, seq);
      const state = rebuilt.candles;
      if (state.length) {
        const t = r?.candleTime ?? null;
        let i = t === null ? -1 : state.findIndex((c) => c.time === t);
        if (i < 0) i = state.length - 1;
        recon.setVisibleRange(state[Math.max(0, i - 60)].time, state[Math.min(state.length - 1, i + 20)].time);
        if (t !== null && state.some((c) => c.time === t)) {
          recon.select(t);
          recon.setOverlays({ markers: [{ time: t, color: r ? OUTCOME_COLOR[r.outcome] : '#7d5600', position: 'above' }] });
        } else recon.setOverlays({ markers: [] });
      }
    };

    const renderDetail = (src: Source | null) => {
      if (!src || viewSeq === null || viewSession !== sid(src)) {
        detail.replaceChildren(h('p', { class: 'inspect-note', text: 'Select an event in the list or on the timeline to inspect it: identity, market time versus processing time, the decision and the candle before and after.' }));
        return;
      }
      const r = recordAt(src, viewSeq, viewSession);
      if (!r) {
        detail.replaceChildren(h('p', { class: 'recon-warning', role: 'status', text: `Record #${viewSeq} has been discarded by the finite retention window.` }));
        return;
      }
      const e = r.event;
      const iv = intervalOf(src);
      const p = metaOf(src).precision;
      const inf = info(src);
      const synthetic = src.stream === 'synthetic';
      const delay = arrivalDelay(r);
      const st = recordStatus(r.outcome);
      const idOrigin = !e.id ? 'No ID supplied; none was invented' : synthetic ? 'Assigned by the Chaos Lab generator' : e.source === 'live' ? 'Relay sequence assigned by the NEXUS server, not a provider ID' : 'Supplied with the event';
      const marketRows: [string, string][] =
        e.kind === 'trade'
          ? [[synthetic ? 'Generator time (simulated)' : e.source === 'live' ? 'Provider timestamp' : 'Event timestamp', iso(e.eventTime)]]
          : [
              ['Bar open (from provider)', iso(e.candle.time)],
              ['Snapshot as of (derived)', iso(e.asOf)],
            ];
      marketRows.push(['Candle bucket', r.candleTime !== null ? `${formatDateTime(r.candleTime, iv.ms)} · ${iso(r.candleTime).slice(11)}` : 'None (rejected before bucketing)']);
      const procRows: [string, string][] = [
        ['Local arrival', iso(e.arrivalTime)],
        ['Arrival delay', delay === null ? 'Not applicable to bars' : `${formatDuration(delay)}${delay < 0 ? ' early' : ''}`],
        ['Processed', iso(r.processedAt)],
        ['Processing lag', formatDuration(r.processedAt - e.arrivalTime)],
      ];
      const payload = e.kind === 'trade' ? `${formatPrice(e.price, p)} × ${e.volume === null ? 'volume not provided' : formatVolume(e.volume)}` : `O ${formatPrice(e.candle.open, p)} H ${formatPrice(e.candle.high, p)} L ${formatPrice(e.candle.low, p)} C ${formatPrice(e.candle.close, p)} V ${e.candle.volume === null ? 'n/a' : formatVolume(e.candle.volume)}`;
      const sameCandle = r.candleTime !== null ? candleRecords(src, r.candleTime, viewSession) : [];
      const idx = sameCandle.indexOf(r);
      const prevC = idx > 0 ? sameCandle[idx - 1] : null;
      const nextC = idx >= 0 && idx < sameCandle.length - 1 ? sameCandle[idx + 1] : null;
      const rebuilt = rebuild(src, r.seq, viewSession);
      const now = r.candleTime !== null && isLive(src) ? (src.chart.getCandleInfo(r.candleTime)?.candle ?? null) : null;
      const later = sameCandle.filter((x) => x.seq > r.seq && x.before !== x.after).length;
      const prevBtn2 = h('button', { type: 'button', class: 'btn', text: '◀ Previous for candle', disabled: !prevC });
      const nextBtn2 = h('button', { type: 'button', class: 'btn', text: 'Next for candle ▶', disabled: !nextC });
      prevBtn2.addEventListener('click', () => prevC && view(prevC.seq));
      nextBtn2.addEventListener('click', () => nextC && view(nextC.seq));
      const filterBtn = h('button', { type: 'button', class: 'btn', text: 'Filter to this candle', disabled: r.candleTime === null });
      filterBtn.addEventListener('click', () => {
        if (r.candleTime === null) return;
        candleFilter = r.candleTime;
        range = 'candle';
        rangeSel.value = range;
        render(true);
      });
      const autopsy = h('button', { type: 'button', class: 'btn btn-accent', text: 'Open Candle Autopsy' });
      autopsy.addEventListener('click', () => r.candleTime !== null && ws.openAutopsy(r.candleTime));
      const regimeBtn = h('button', { type: 'button', class: 'btn', text: 'Volatility regime around this candle' });
      regimeBtn.addEventListener('click', () => r.candleTime !== null && handoff('volatility', { stream: 'market', symbol: ws.meta().symbol, interval: ws.interval().id, candleTime: r.candleTime }));
      const json = JSON.stringify(e, null, 2);
      detail.replaceChildren(
        h('div', { class: 'fr-detail-head' }, chip(r.outcome, OUTCOME_COLOR[r.outcome]), chip(CATEGORY_LABEL[OUTCOME_CATEGORY[r.outcome]], '#857f6b'), chip(st, STATUS_COLOR[st]), chip(synthetic ? 'synthetic test event' : 'market event', synthetic ? SYNTH_COLOR : '#1a2fd6')),
        h('p', { class: 'detail-reason', text: `Decision: ${r.reason}.` }),
        h('h3', { class: 'sub-title', text: 'Identity' }),
        definitionList([
          ['Sequence', `#${r.seq}`],
          ['Event ID', e.id ?? 'Not supplied'],
          ['ID origin', idOrigin],
          ['Symbol', e.symbol],
          ['Timeframe', iv.label],
          ['Event type', e.kind],
          ['Source', e.source],
          ['Processing mode', r.mode ?? 'not recorded'],
          ['Payload', payload],
        ]),
        h('div', { class: 'fr-times' }, h('div', { class: 'fr-time-block market' }, h('h3', { class: 'sub-title', text: 'Market time' }), definitionList(marketRows)), h('div', { class: 'fr-time-block processing' }, h('h3', { class: 'sub-title', text: 'NEXUS processing time' }), definitionList(procRows))),
        h('h3', { class: 'sub-title', text: 'Candle before → after this event' }),
        diffTable(r.before, r.after, p),
        r.filled?.length ? h('p', { class: 'inspect-note', text: `This event also inserted ${r.filled.length} flat gap-fill candle${r.filled.length === 1 ? '' : 's'} at the previous close.` }) : '',
        h('h3', { class: 'sub-title', text: 'Reconstruction at this point' }),
        rebuilt.status === 'complete' ? '' : h('p', { class: 'recon-warning', role: 'status', text: `Partial reconstruction: ${inf?.dropped ? `${inf.dropped.toLocaleString()} older records were discarded (everything before #${rebuilt.firstRetainedSeq})` : 'the recorded sequence has gaps'}. Candles built only from discarded records are missing, and the others may lack earlier updates.` }),
        definitionList([
          ['Completeness', rebuilt.status === 'complete' ? 'Complete · every record since load is retained' : `Partial · ${rebuilt.droppedRecords} oldest records discarded`],
          ['Candles then', String(rebuilt.candles.length)],
          ['This candle then', r.after ? `C ${formatPrice(r.after.close, p)} · H ${formatPrice(r.after.high, p)} · L ${formatPrice(r.after.low, p)}` : 'did not exist'],
          ['This candle now', now ? `C ${formatPrice(now.close, p)} · H ${formatPrice(now.high, p)} · L ${formatPrice(now.low, p)}` : isLive(src) ? '—' : 'earlier history; not on the live chart'],
          ['Later changes', `${later} subsequent update${later === 1 ? '' : 's'}`],
          ['History', inf?.context ? `${inf.context.symbol} · ${inf.context.interval.label}` : '—'],
        ]),
        h('div', { class: 'fr-actions' }, prevBtn2, nextBtn2, filterBtn, ...(src.stream === 'market' && isLive(src) && r.candleTime !== null ? [autopsy, regimeBtn] : [])),
        h('details', { class: 'fr-payload' }, h('summary', { text: 'Normalized event data' }), h('pre', { class: 'mono', text: json }), h('p', { class: 'inspect-note', text: 'The original provider message is not retained. This is the normalized event exactly as the engine processed it.' })),
      );
    };

    const applyMarkers = () => {
      if (stream !== 'market' || !isLive(market)) {
        ws.chart.setOverlays({ markers: [] });
        return;
      }
      const marks = new Map<number, string>();
      for (const r of ws.recorder.records({ outcomes: MARKED })) if (r.candleTime !== null) marks.set(r.candleTime, OUTCOME_COLOR[r.outcome]);
      ws.chart.setOverlays({ markers: [...marks].map(([time, color]) => ({ time, color, position: 'above' as const })) });
    };

    const renderNav = (src: Source | null) => {
      const inf = src ? info(src) : null;
      const has = !!inf?.firstRetained;
      firstBtn.disabled = !has;
      lastBtn.disabled = !has;
      const pos = viewSeq !== null && viewSession === inf?.id ? matching.findIndex((r) => r.seq === viewSeq) : -1;
      prevBtn.disabled = !matching.length || pos === 0;
      nextBtn.disabled = !matching.length || (pos >= 0 && pos === matching.length - 1);
      setText(posLabel, viewSeq === null ? `${matching.length.toLocaleString()} match` : pos >= 0 ? `${(pos + 1).toLocaleString()} / ${matching.length.toLocaleString()}` : `#${viewSeq} · not in filter`);
    };

    const render = (force = false) => {
      const src = source();
      const v = src ? src.recorder.revision : -2;
      if (!force && v === lastVersion) return;
      lastVersion = v;
      for (const b of streamSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(b.dataset.stream === stream));
      ws.root.dataset.stream = stream;
      renderSessions(src);
      renderIntegrity(src);
      renderChips(src);
      renderList(src);
      renderNav(src);
      drawTimeline();
      applyMarkers();
      if (src && viewSeq === null) {
        const latest = info(src)?.lastRetained ?? null;
        if (latest) {
          viewSeq = latest.seq;
          viewSession = sid(src);
          renderRecon(src, viewSeq);
          renderDetail(src);
          renderConstruction(src, latest.candleTime);
          renderNav(src);
          drawTimeline();
        } else renderRecon(src, null);
      } else if (!src) {
        renderRecon(null, null);
        renderDetail(null);
        renderConstruction(null, null);
      }
    };

    function view(seq: number, opts: { selectMain?: boolean; scroll?: boolean } = {}): void {
      const src = source();
      if (!src) return;
      viewSeq = seq;
      viewSession = sid(src);
      const r = recordAt(src, seq, viewSession);
      renderDetail(src);
      renderRecon(src, seq);
      renderConstruction(src, r?.candleTime ?? null, seq);
      for (const el of list.querySelectorAll<HTMLElement>('.record')) el.classList.toggle('selected', Number(el.dataset.seq) === seq);
      if (opts.scroll !== false) list.querySelector(`[data-seq="${seq}"]`)?.scrollIntoView({ block: 'nearest' });
      renderNav(src);
      drawTimeline();
      if (opts.selectMain !== false && src.stream === 'market' && isLive(src) && r?.candleTime !== null && r?.candleTime !== undefined && ws.chart.getCandleInfo(r.candleTime)) {
        candleFilter = r.candleTime;
        ws.chart.select(r.candleTime);
      }
    }

    const step = (dir: -1 | 1) => {
      if (!matching.length) return;
      if (viewSeq === null) return view(matching[dir > 0 ? 0 : matching.length - 1].seq);
      const cur = viewSeq;
      const target = dir > 0 ? matching.find((r) => r.seq > cur) : [...matching].reverse().find((r) => r.seq < cur);
      if (target) view(target.seq);
    };

    const resetView = () => {
      viewSeq = null;
      viewSession = null;
      lastVersion = -1;
    };

    const applySearch = () => {
      const q = search.value.trim();
      const src = source();
      setText(searchNote, '');
      idQuery = '';
      if (!q || !src) return render(true);
      const seqMatch = /^#(\d+)$/.exec(q);
      if (seqMatch) {
        const seq = Number(seqMatch[1]);
        if (recordAt(src, seq)) {
          render(true);
          view(seq);
          setText(searchNote, `Showing record #${seq}.`);
        } else {
          const first = info(src)?.firstRetained?.seq;
          setText(searchNote, first !== undefined && seq < first ? `#${seq} was discarded; the earliest retained record is #${first}.` : `No retained record #${seq}.`);
          render(true);
        }
        return;
      }
      const time = /^\d{1,2}:\d{2}(:\d{2})?$/.test(q) ? (() => {
        const last = info(src)?.lastRetained?.candleTime ?? Date.now();
        const d = new Date(last);
        const [hh, mm, ss] = q.split(':').map(Number);
        d.setHours(hh, mm, ss ?? 0, 0);
        return d.getTime();
      })() : /\d{4}-\d{2}-\d{2}/.test(q) ? Date.parse(q.includes('T') || q.includes(' ') ? q.replace(' ', 'T') : `${q}T00:00`) : Number.NaN;
      if (Number.isFinite(time)) {
        const ms = intervalOf(src).ms;
        const keys = src.recorder.records({ sessionId: sid(src), candleFrom: time - ms + 1, candleTo: time, eventTo: asOfLimit(src) ?? undefined });
        const hit = keys.find((r) => r.candleTime !== null && r.candleTime <= time && time < r.candleTime + ms);
        if (hit && hit.candleTime !== null) {
          candleFilter = hit.candleTime;
          range = 'candle';
          rangeSel.value = range;
          setText(searchNote, `Filtering to the candle starting ${formatDateTime(hit.candleTime, ms)}.`);
          render(true);
          renderConstruction(src, hit.candleTime);
        } else {
          setText(searchNote, 'No retained events for a candle at that time.');
          render(true);
        }
        return;
      }
      idQuery = q;
      render(true);
      setText(searchNote, matching.length ? `${matching.length} event${matching.length === 1 ? '' : 's'} with an ID containing “${q}”.` : `No retained event ID contains “${q}”.${stream === 'market' ? ' Historical bars carry no IDs.' : ''}`);
    };

    const take = () => takeHandoff('flight-recorder', { symbol: ws.meta().symbol, interval: ws.interval().id });

    const applyRequest = (req: HandoffRequest | null) => {
      if (!req) return;
      stream = req.stream;
      sessionId = null;
      resetView();
      idQuery = '';
      search.value = '';
      setText(searchNote, '');
      if (req.candleTime !== undefined) {
        candleFilter = req.candleTime;
        range = 'candle';
      } else if (req.from !== undefined || req.to !== undefined) {
        range = 'custom';
        for (const o of OUTCOMES) active.add(o);
        kind = 'all';
        status = 'all';
        minDelay = 0;
        kindSel.value = 'all';
        statusSel.value = 'all';
        delaySel.value = '0';
        customFrom = req.from ?? null;
        customTo = req.to ?? null;
        const toLocal = (t: number | null) => (t === null ? '' : new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 19));
        fromInput.value = toLocal(customFrom);
        toInput.value = toLocal(customTo);
      } else range = 'all';
      rangeSel.value = range;
      customRow.hidden = range !== 'custom';
      render(true);
      const src = source();
      if (src && req.candleTime !== undefined) {
        const recs = candleRecords(src, req.candleTime);
        const last = recs[recs.length - 1];
        if (last) view(last.seq, { selectMain: false });
        renderConstruction(src, req.candleTime);
        setText(searchNote, recs.length ? `Investigating the candle starting ${formatDateTime(req.candleTime, intervalOf(src).ms)}: ${recs.length} retained event${recs.length === 1 ? '' : 's'}.` : 'No retained events for this candle.');
      } else if (src && range === 'custom') {
        const last = matching[matching.length - 1];
        if (last) view(last.seq, { selectMain: false });
        setText(searchNote, 'Showing every retained event in the selected market-time range, including unchanged ones.');
      }
    };

    streamSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-stream]');
      if (!b || b.dataset.stream === stream) return;
      stream = b.dataset.stream as ForensicStream;
      sessionId = null;
      setText(searchNote, '');
      candleFilter = null;
      if (range === 'candle' || range === 'visible') {
        range = 'all';
        rangeSel.value = range;
      }
      resetView();
      setText(verifyOut, '');
      render(true);
    });
    sessionSel.addEventListener('change', () => {
      const src = source();
      if (!src) return;
      const id = Number(sessionSel.value);
      sessionId = id === src.recorder.activeSessionId ? null : id;
      resetView();
      setText(searchNote, '');
      setText(verifyOut, '');
      render(true);
    });
    verifyBtn.addEventListener('click', () => {
      const src = source();
      if (!src) return;
      const t0 = performance.now();
      const v = src.recorder.verifyReplay(sid(src));
      const took = performance.now() - t0;
      verifyOut.dataset.status = v.status;
      setText(verifyOut, `${v.status === 'verified' ? 'Verified' : v.status === 'mismatch' ? `Mismatch at #${v.firstMismatchSeq}` : 'Not verifiable'}: ${v.reason}${v.checked ? ` (${took.toFixed(0)} ms)` : ''}`);
    });
    let searchTimer: ReturnType<typeof setTimeout> | null = null;
    search.addEventListener('input', () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = null;
        applySearch();
      }, 200);
    });
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = null;
      applySearch();
    });
    kindSel.addEventListener('change', () => {
      kind = kindSel.value as typeof kind;
      render(true);
    });
    statusSel.addEventListener('change', () => {
      status = statusSel.value as typeof status;
      render(true);
    });
    delaySel.addEventListener('change', () => {
      minDelay = Number(delaySel.value);
      render(true);
    });
    rangeSel.addEventListener('change', () => {
      range = rangeSel.value as RangeMode;
      customRow.hidden = range !== 'custom';
      render(true);
    });
    const readCustom = () => {
      customFrom = fromInput.value ? new Date(fromInput.value).getTime() : null;
      customTo = toInput.value ? new Date(toInput.value).getTime() : null;
      render(true);
    };
    fromInput.addEventListener('change', readCustom);
    toInput.addEventListener('change', readCustom);
    clearBtn.addEventListener('click', () => {
      active.clear();
      for (const o of OUTCOMES) if (o !== 'unchanged') active.add(o);
      kind = 'all';
      status = 'all';
      minDelay = 0;
      range = 'all';
      idQuery = '';
      search.value = '';
      kindSel.value = 'all';
      statusSel.value = 'all';
      delaySel.value = '0';
      rangeSel.value = 'all';
      customRow.hidden = true;
      setText(searchNote, '');
      render(true);
    });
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
      if (b) view(Number(b.dataset.seq), { scroll: false });
    });
    construction.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-seq]');
      if (b) view(Number(b.dataset.seq));
    });
    firstBtn.addEventListener('click', () => {
      const src = source();
      const f = src ? info(src)?.firstRetained : null;
      if (f) view(f.seq);
    });
    lastBtn.addEventListener('click', () => {
      const src = source();
      const l = src ? info(src)?.lastRetained : null;
      if (l) view(l.seq);
    });
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    const pickAt = (clientX: number) => {
      const src = source();
      const inf = src ? info(src) : null;
      if (!src || !inf?.firstRetained || !inf.lastRetained) return;
      const rect = canvas.getBoundingClientRect();
      const s0 = inf.firstRetained.seq;
      const s1 = inf.lastRetained.seq;
      const frac = Math.min(1, Math.max(0, (clientX - rect.left - LABEL_W) / Math.max(1, rect.width - LABEL_W - 4)));
      const target = s0 + frac * (s1 - s0);
      const pool = matching.length ? matching : src.recorder.records({ sessionId: inf.id, eventTo: asOfLimit(src) ?? undefined });
      let lo = 0;
      let hi = pool.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pool[mid].seq < target) lo = mid + 1;
        else hi = mid;
      }
      const best = lo > 0 && Math.abs(pool[lo - 1].seq - target) < Math.abs(pool[lo].seq - target) ? pool[lo - 1] : pool[lo];
      if (best) view(best.seq);
    };
    canvas.addEventListener('click', (e) => pickAt(e.clientX));
    canvas.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        step(e.key === 'ArrowRight' ? 1 : -1);
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        (e.key === 'Home' ? firstBtn : lastBtn).click();
      }
    });

    const ro = new ResizeObserver(() => drawTimeline());
    ro.observe(canvas);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (!timer)
        timer = setTimeout(() => {
          timer = null;
          render();
          const src = source();
          if (src && viewSeq !== null && viewSession === sid(src)) {
            const r = recordAt(src, viewSeq, viewSession);
            if (!r) renderDetail(src);
          }
        }, 300);
    };
    let viewportTimer: ReturnType<typeof setTimeout> | null = null;
    let syntheticOff: (() => void) | null = null;
    const watchSynthetic = () => {
      const s = syntheticForensics();
      if (s && !syntheticOff) syntheticOff = s.chart.subscribe('data', schedule);
    };
    watchSynthetic();
    const offs = [
      ws.onChange(() => {
        watchSynthetic();
        schedule();
      }),
      ws.chart.subscribe('select', (inf) => {
        if (stream !== 'market' || !isLive(market)) return;
        candleFilter = inf?.candle.time ?? null;
        if (range === 'candle') render(true);
        if (inf && (viewSeq === null || recordAt(market, viewSeq, viewSession ?? undefined)?.candleTime !== inf.candle.time)) renderConstruction(market, inf.candle.time);
      }),
      ws.chart.subscribe('viewport', () => {
        if (range !== 'visible' || stream !== 'market' || viewportTimer) return;
        viewportTimer = setTimeout(() => {
          viewportTimer = null;
          render(true);
        }, 150);
      }),
      ws.chart.subscribe('reset', () => {
        if (stream !== 'market' || sessionId !== null) return;
        candleFilter = null;
        setText(searchNote, '');
        resetView();
        setText(verifyOut, '');
      }),
      onHandoff('flight-recorder', () => applyRequest(take())),
    ];
    render(true);
    applyRequest(take());
    return {
      destroy() {
        for (const off of offs) off();
        syntheticOff?.();
        if (timer) clearTimeout(timer);
        if (searchTimer) clearTimeout(searchTimer);
        if (viewportTimer) clearTimeout(viewportTimer);
        ro.disconnect();
        recon.destroy();
        ws.chart.setOverlays({ markers: [] });
        delete ws.root.dataset.stream;
      },
    };
  },
};
