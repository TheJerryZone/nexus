import type { NexusChart } from '../../adapters/canvas/index.ts';
import { h, setText } from '../dom.ts';
import { drawSpark } from '../spark.ts';
import { pipelineStages } from '../engine-metrics.ts';
import { METRIC_DEFS, type RunMetrics } from '../../intelligence/chaos.ts';
import type { ChaosView } from './chaos-view.ts';
import type { Workspace } from '../workspace.ts';

interface Metric {
  readonly label: string;
  readonly value: string | number;
  readonly hint?: string;
}

interface Stage {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly metrics: Metric[];
  readonly rate: number;
  readonly state?: 'ok' | 'warn' | 'bad' | 'idle';
  readonly key?: string;
}

let requestedMode: 'live' | 'chaos' | null = null;

export function requestEngineMode(mode: 'live' | 'chaos'): void {
  requestedMode = mode;
}

interface HealthPayload {
  readonly configured: boolean;
  readonly upstream: string;
  readonly liveSymbols: readonly string[];
  readonly rest: { upstreamRequests: number; cacheHits: number; rateLimited: number; errors: number };
  readonly live: { clients: number; upstreamMessages: number; relayed: number; reconnects: number; upstreamConnects: number };
}

const KPI_DEFS = [
  { id: 'received', label: 'Events received', color: '#38bdf8' },
  { id: 'accepted', label: 'Accepted', color: '#22d3ee' },
  { id: 'duplicates', label: 'Duplicates rejected', color: '#94a3b8' },
  { id: 'delayed', label: 'Delayed / reordered', color: '#f59e0b' },
  { id: 'reconnects', label: 'Reconnects', color: '#fb923c' },
  { id: 'updated', label: 'Candles updated', color: '#2dd4bf' },
  { id: 'renders', label: 'Frames rendered', color: '#c084fc' },
  { id: 'subscriptions', label: 'Subscriptions', color: '#a78bfa' },
] as const;
type KpiId = (typeof KPI_DEFS)[number]['id'];

export function mountEngineRoom(host: HTMLElement, ws: Workspace, getChaos: () => ChaosView | null): { destroy(): void } {
  let mode: 'live' | 'chaos' = requestedMode ?? (getChaos()?.lab.activeRun ? 'chaos' : 'live');
  requestedMode = null;
  const modeSeg = h(
    'div',
    { class: 'seg', role: 'radiogroup', 'aria-label': 'Engine instance' },
    h('button', { type: 'button', role: 'radio', 'data-mode': 'live', 'aria-checked': String(mode === 'live'), text: 'Live market engine' }),
    h('button', { type: 'button', role: 'radio', 'data-mode': 'chaos', 'aria-checked': String(mode === 'chaos'), text: 'Chaos Lab engine · synthetic' }),
  );
  const subtitle = h('p', { class: 'muted' });
  const synthNote = h('div', { class: 'er-synth', role: 'note', hidden: true });
  const experiment = h('section', { class: 'er-experiment', hidden: true, 'aria-label': 'Chaos Lab experiment measurements' });
  const kpis = h('div', { class: 'kpi-grid' });
  const pipeline = h('ol', { class: 'pipeline', 'aria-label': 'Processing pipeline' });
  const perf = h('div', { class: 'perf' });
  const root = h(
    'section',
    { class: 'fullview engine-room' },
    h('header', { class: 'er-head' }, h('div', {}, h('h1', { class: 'er-title', text: 'Engine Room' }), subtitle), modeSeg),
    synthNote,
    experiment,
    kpis,
    h('h2', { class: 'inspect-title', text: 'Pipeline · incoming → validation → deduplication → ordering → aggregation → candle store → scale → rendering' }),
    pipeline,
    h('h2', { class: 'inspect-title', text: 'Rendering and memory' }),
    perf,
  );
  host.append(root);

  const kpiEls = new Map<KpiId, { value: HTMLElement; rate: HTMLElement; canvas: HTMLCanvasElement }>();
  for (const k of KPI_DEFS) {
    const value = h('span', { class: 'kpi-value mono' });
    const rate = h('span', { class: 'kpi-rate mono' });
    const canvas = h('canvas', { class: 'kpi-spark', 'aria-hidden': 'true' });
    kpis.append(h('div', { class: 'kpi big' }, h('span', { class: 'kpi-label', text: k.label }), value, rate, canvas));
    kpiEls.set(k.id, { value, rate, canvas });
  }

  const history = new Map<string, number[]>();
  const prev = new Map<string, number>();
  let health: HealthPayload | null = null;
  let healthError = '';
  let lastSample = performance.now();

  const sample = (key: string, total: number, dt: number) => {
    const last = prev.get(key);
    prev.set(key, total);
    const rate = last === undefined ? 0 : Math.max(0, (total - last) / dt);
    const arr = history.get(key) ?? [];
    arr.push(rate);
    if (arr.length > 60) arr.shift();
    history.set(key, arr);
    return rate;
  };

  const fetchHealth = async () => {
    try {
      const res = await fetch('/api/health');
      health = (await res.json()) as HealthPayload;
      healthError = '';
    } catch (e) {
      healthError = e instanceof Error ? e.message : 'Server unreachable';
    }
  };

  const liveStages = (chart: NexusChart): Stage[] => {
    const c = chart.getCounters();
    const s = chart.getStats();
    const f = ws.feed.stats;
    const lc = ws.live.counters;
    const r = chart.resources();
    const upstreamOk = health?.upstream === 'open';
    return [
      {
        id: 'provider',
        name: 'Twelve Data',
        role: 'Market data provider (REST history + WebSocket prices)',
        state: !health ? 'idle' : !health.configured ? 'bad' : upstreamOk ? 'ok' : 'warn',
        rate: 0,
        metrics: [
          { label: 'Upstream', value: health ? (health.configured ? health.upstream : 'no API key') : healthError || '…' },
          { label: 'REST requests', value: health?.rest.upstreamRequests ?? '—' },
          { label: 'Rate limited', value: health?.rest.rateLimited ?? '—' },
          { label: 'Errors', value: health?.rest.errors ?? '—' },
        ],
      },
      {
        id: 'server',
        name: 'NEXUS server',
        role: 'Keeps the key server-side, caches history, fans out prices',
        state: health ? 'ok' : 'bad',
        rate: sample('server', health?.live.relayed ?? 0, 1),
        metrics: [
          { label: 'Cache hits', value: health?.rest.cacheHits ?? '—' },
          { label: 'Upstream msgs', value: health?.live.upstreamMessages ?? '—' },
          { label: 'Relayed', value: health?.live.relayed ?? '—' },
          { label: 'Upstream reconnects', value: health?.live.reconnects ?? '—' },
          { label: 'Clients', value: health?.live.clients ?? '—' },
        ],
      },
      {
        id: 'stream',
        name: 'Browser stream',
        role: 'WebSocket client with backoff and stale detection',
        state: ws.live.status.connection === 'open' ? 'ok' : ws.live.status.connection === 'closed' ? 'idle' : 'warn',
        rate: sample('stream', lc.messages, 1),
        metrics: [
          { label: 'Status', value: ws.live.status.connection },
          { label: 'Messages', value: lc.messages },
          { label: 'Connects', value: lc.connects },
          { label: 'Reconnects', value: lc.reconnects },
        ],
      },
      {
        id: 'feed',
        name: 'Market feed',
        role: 'Buffers ticks until history lands, reconciles, backfills',
        state: ws.feed.status.phase === 'live' ? 'ok' : ws.feed.status.phase === 'error' || ws.feed.status.phase === 'unconfigured' ? 'bad' : 'warn',
        rate: sample('feed', f.liveEvents, 1),
        metrics: [
          { label: 'Live events', value: f.liveEvents },
          { label: 'Buffered', value: f.buffered },
          { label: 'History loads', value: f.historyRequests },
          { label: 'Reconciles', value: f.reconciles },
          { label: 'Backfills', value: f.backfills },
          { label: 'Foreign dropped', value: f.foreign },
        ],
      },
      ...coreStages(chart, c, s, r),
    ];
  };

  const coreStages = (chart: NexusChart, _c: ReturnType<NexusChart['getCounters']>, s: ReturnType<NexusChart['getStats']>, r: ReturnType<NexusChart['resources']>): Stage[] => {
    const state = chart.getState();
    const stages = pipelineStages({
      counters: chart.getCounters(),
      stats: s,
      candles: chart.getAllCandles(),
      visibleRange: state.visibleRange,
      barSpacing: state.viewport.barSpacing,
      qualityEvents: chart.getQualityEvents().length,
      precision: state.meta?.precision ?? 2,
    });
    return [
      ...stages.map((p) => ({ id: p.id, name: p.name, role: p.role, state: p.state, metrics: [...p.metrics], key: `${mode}-${p.id}`, rate: sample(`${mode}-${p.id}`, p.total, 1) })),
      {
        id: 'subscribers',
        name: 'Subscribers',
        role: 'Panels and tools listening to engine events',
        state: 'ok',
        key: `${mode}-subscribers`,
        rate: sample(`${mode}-subscribers`, s.dataUpdates, 1),
        metrics: [
          { label: 'Subscriptions', value: r.subscriptions },
          { label: 'DOM listeners', value: r.listeners },
          { label: 'Data updates', value: s.dataUpdates },
          { label: 'Recorder records', value: mode === 'live' ? ws.recorder.size : view()?.recorder.size ?? '—' },
        ],
      },
    ];
  };
  const view = () => getChaos();

  const chaosStages = (view: ChaosView): Stage[] => {
    const lab = view.lab;
    const st = lab.stats;
    return [
      {
        id: 'generator',
        key: 'chaos-gen',
        name: 'Incoming · generator',
        role: 'Synthetic CHAOS/SIM trades with a ground-truth copy',
        state: lab.running ? 'ok' : 'idle',
        rate: sample('chaos-gen', st.generated, 1),
        metrics: [
          { label: 'Generated', value: st.generated },
          { label: 'Burst events', value: st.burst },
          { label: 'Running', value: lab.running ? 'yes' : 'paused' },
        ],
      },
      {
        id: 'network',
        key: 'chaos-net',
        name: 'Incoming · network simulator',
        role: 'Injects duplicates, delays, reordering, gaps and disconnects',
        state: lab.link === 'connected' ? 'ok' : lab.link === 'disconnected' ? 'bad' : 'warn',
        rate: sample('chaos-net', st.delivered, 1),
        metrics: [
          { label: 'Link', value: lab.link },
          { label: 'Delivered', value: st.delivered },
          { label: 'Lost', value: st.lost },
          { label: 'Queued', value: lab.queued },
          { label: 'Duplicates injected', value: st.injectedDuplicates },
          { label: 'Reordered', value: st.reordered },
          { label: 'Delayed', value: st.delayed },
          { label: 'Reconnects', value: st.reconnects },
          { label: 'Backfilled bars', value: st.backfilledBars },
        ],
      },
      ...coreStages(view.chart, view.chart.getCounters(), view.chart.getStats(), view.chart.resources()),
    ];
  };

  const renderStages = (stages: Stage[]) => {
    const existing = new Map([...pipeline.children].map((el) => [(el as HTMLElement).dataset.id!, el as HTMLElement]));
    const next: HTMLElement[] = stages.map((st, i) => {
      let el = existing.get(st.id);
      if (!el) {
        el = h('li', { class: 'stage', 'data-id': st.id }, h('div', { class: 'stage-head' }, h('span', { class: 'stage-index mono' }), h('strong', { class: 'stage-name' }), h('span', { class: 'stage-rate mono' })), h('p', { class: 'stage-role' }), h('canvas', { class: 'stage-spark', 'aria-hidden': 'true' }), h('dl', { class: 'stage-metrics mono' }));
      }
      el.dataset.state = st.state ?? 'ok';
      setText(el.querySelector('.stage-index')!, String(i + 1).padStart(2, '0'));
      setText(el.querySelector('.stage-name')!, st.name);
      setText(el.querySelector('.stage-rate')!, `${st.rate.toFixed(st.rate < 10 ? 1 : 0)}/s`);
      setText(el.querySelector('.stage-role')!, st.role);
      el.querySelector('.stage-metrics')!.replaceChildren(...st.metrics.flatMap((m) => [h('dt', { text: m.label }), h('dd', { text: typeof m.value === 'number' ? m.value.toLocaleString() : m.value })]));
      return el;
    });
    pipeline.replaceChildren(...next);
    for (const st of stages) {
      const key = st.key ?? st.id;
      const canvas = pipeline.querySelector<HTMLCanvasElement>(`[data-id="${st.id}"] .stage-spark`);
      if (canvas) drawSpark(canvas, history.get(key) ?? [], st.state === 'bad' ? '#f97362' : st.state === 'warn' ? '#f59e0b' : '#38bdf8');
    }
  };

  const tick = () => {
    const now = performance.now();
    const dt = Math.max(0.25, (now - lastSample) / 1000);
    lastSample = now;
    const chaos = getChaos();
    const chart = mode === 'chaos' && chaos ? chaos.chart : ws.chart;
    const c = chart.getCounters();
    const s = chart.getStats();
    const r = chart.resources();
    const reconnects = mode === 'chaos' && chaos ? chaos.lab.stats.reconnects : ws.live.counters.reconnects + (health?.live.reconnects ?? 0);
    const totals: Record<KpiId, number> = {
      received: c.received,
      accepted: c.accepted,
      duplicates: c.duplicates,
      delayed: c.late + c.outOfOrder,
      reconnects,
      updated: c.updated + c.created,
      renders: s.sceneRenders + s.overlayRenders,
      subscriptions: r.subscriptions,
    };
    for (const k of KPI_DEFS) {
      const el = kpiEls.get(k.id)!;
      const rate = sample(`kpi-${mode}-${k.id}`, totals[k.id], dt);
      setText(el.value, totals[k.id].toLocaleString());
      setText(el.rate, k.id === 'subscriptions' ? 'active now' : `${rate.toFixed(rate < 10 ? 1 : 0)}/s`);
      drawSpark(el.canvas, history.get(`kpi-${mode}-${k.id}`) ?? [], k.color);
    }
    renderStages(mode === 'chaos' && chaos ? chaosStages(chaos) : liveStages(ws.chart));
    renderExperiment(mode === 'chaos' ? chaos : null);
    const mem = chart.getAllCandles().length;
    perf.replaceChildren(
      ...[
        ['Candles in memory', mem.toLocaleString()],
        ['Visible bars drawn', s.visibleBars.toLocaleString()],
        ['Last scene draw', `${s.lastSceneMs.toFixed(2)} ms`],
        ['Last overlay draw', `${s.lastOverlayMs.toFixed(2)} ms`],
        ['Device pixel ratio', String(window.devicePixelRatio || 1)],
        ['Pending frame', r.pendingFrame ? 'yes' : 'no'],
        ['Resize observer', r.observing ? 'active' : 'off'],
        ['Quality events', chart.getQualityEvents().length.toLocaleString()],
      ].map(([k, v]) => h('div', { class: 'kpi' }, h('span', { class: 'kpi-label', text: k }), h('span', { class: 'kpi-value mono', text: v }))),
    );
    setText(subtitle, mode === 'chaos' ? (chaos ? 'Instrumenting the Chaos Lab engine (CHAOS/SIM, synthetic test stream).' : 'Open Chaos Lab once to start its engine.') : `Instrumenting the live engine for ${ws.meta().symbol} · ${ws.interval().label}. Counters are measured, not estimated.`);
  };

  const fmtMetric = (k: keyof RunMetrics, v: number | null) => (v === null ? '—' : k === 'processingMs' ? `${v.toFixed(2)} ms` : k === 'throughput' ? `${Math.round(v).toLocaleString()} ev/s` : k === 'recoveryMs' ? `${(v / 1000).toFixed(0)} s stream` : v.toLocaleString());
  const renderExperiment = (chaos: ChaosView | null) => {
    synthNote.hidden = mode !== 'chaos';
    experiment.hidden = mode !== 'chaos' || !chaos;
    if (mode !== 'chaos') return;
    setText(synthNote, 'SYNTHETIC ENGINE · Every number below comes from the separate Chaos Lab engine (CHAOS/SIM). It is never combined with the live market engine.');
    if (!chaos) return;
    const lab = chaos.lab;
    const run = lab.activeRun ?? [...lab.history].reverse().find((r) => !r.auxiliary) ?? null;
    if (!run) {
      experiment.replaceChildren(h('p', { class: 'inspect-note', text: 'No experiment has run yet. Start one in Chaos Lab to see its measurements here.' }));
      return;
    }
    const c = chaos.chart.getCounters();
    const live = !run.metrics;
    const partial: Partial<Record<keyof RunMetrics, number | null>> = run.metrics ?? {
      received: c.received - run.before.counters.received,
      accepted: c.accepted - run.before.counters.accepted,
      rejected: c.rejected - run.before.counters.rejected,
      duplicates: c.duplicates - run.before.counters.duplicates,
      late: c.late - run.before.counters.late,
      outOfOrder: c.outOfOrder - run.before.counters.outOfOrder,
      maxBacklog: run.maxBacklog,
    };
    experiment.replaceChildren(
      h('header', { class: 'er-exp-head' }, h('strong', { text: `Experiment #${run.id} · ${run.label}` }), h('span', { class: 'chip', style: `--chip:${run.phase === 'running' ? '#f59e0b' : run.recovery === 'recovered' ? '#22d3ee' : '#f97362'}`, text: run.phase === 'running' ? 'running' : run.recovery })),
      h('p', { class: 'inspect-note', text: live ? 'Measuring; values so far, taken from the synthetic engine counters.' : `Settled. Measured on the synthetic engine; seed ${run.seed}, experiment ${run.experiment}.` }),
      h('dl', { class: 'er-exp-metrics mono' }, ...METRIC_DEFS.filter((d) => d.key in partial).flatMap((d) => [h('dt', { text: d.label, title: d.definition }), h('dd', { text: fmtMetric(d.key, partial[d.key] ?? null) })])),
    );
  };

  modeSeg.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-mode]');
    if (!b) return;
    mode = b.dataset.mode as 'live' | 'chaos';
    for (const x of modeSeg.querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
    pipeline.replaceChildren();
    tick();
  });

  void fetchHealth().then(tick);
  const timer = setInterval(tick, 1000);
  const healthTimer = setInterval(() => void fetchHealth(), 2000);
  tick();
  return {
    destroy() {
      clearInterval(timer);
      clearInterval(healthTimer);
      root.remove();
    },
  };
}
