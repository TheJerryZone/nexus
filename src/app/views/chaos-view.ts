import { regimeDrift } from '../../intelligence/vol-memory.ts';
import { createChart, type NexusChart } from '../../adapters/canvas/index.ts';
import { DEFAULT_CONFIG, DEFAULT_THEME, formatPrice, formatVolume, type Candle, type ProcessingOutcome, type ProcessorCounters } from '../../core/index.ts';
import { FlightRecorder } from '../../intelligence/flight-recorder.ts';
import { REPLAY_SPEEDS, ReplayController } from '../../intelligence/replay.ts';
import { investigate } from '../investigation.ts';
import {
  ChaosLab,
  METRIC_DEFS,
  SCENARIOS,
  normalizeConfig,
  scenarioInfo,
  type ChaosEntry,
  type ChaosScenario,
  type DeliveredEvent,
  type EntryKind,
  type RunMetrics,
  type ScenarioConfig,
  type ScenarioRun,
} from '../../intelligence/chaos.ts';
import { h, setText } from '../dom.ts';
import { chip, OUTCOME_COLOR } from '../widgets.ts';
import { requestEngineMode } from './engine-room.ts';

const TAG_COLOR: Record<string, string> = { live: '#64748b', duplicate: '#94a3b8', reordered: '#f59e0b', delayed: '#fb923c', burst: '#c084fc', overlap: '#a78bfa' };
const LANES: readonly { readonly kind: EntryKind; readonly label: string; readonly color: string }[] = [
  { kind: 'normal', label: 'Normal', color: '#475569' },
  { kind: 'injected', label: 'Injected', color: '#c084fc' },
  { kind: 'delayed', label: 'Delayed', color: '#fb923c' },
  { kind: 'link', label: 'Link', color: '#f97362' },
  { kind: 'reconcile', label: 'Reconcile', color: '#2dd4bf' },
  { kind: 'revision', label: 'Revision', color: '#22d3ee' },
  { kind: 'rejected', label: 'Rejected', color: '#f43f5e' },
  { kind: 'recovered', label: 'Recovery', color: '#4ade80' },
];
const LANE_OF = new Map<EntryKind, number>(LANES.map((l, i) => [l.kind, i]));
LANE_OF.set('error', LANE_OF.get('rejected')!);
const COUNTER_LABEL: Partial<Record<keyof ProcessorCounters, string>> = {
  received: 'Received',
  accepted: 'Accepted',
  duplicates: 'Duplicates',
  outOfOrder: 'Out of order',
  late: 'Late',
  superseded: 'Superseded',
  rejected: 'Rejected',
  revisions: 'Revisions',
  reconciled: 'Reconciled',
  created: 'Candles created',
  updated: 'Candle updates',
  gaps: 'Gaps',
};
const RECOVERY_COLOR = { pending: '#f59e0b', recovered: '#4ade80', unrecovered: '#f97362', failed: '#f97362' } as const;
const LANE_H = 15;
const AXIS_H = 18;
const LABEL_W = 72;

export interface ChaosView {
  readonly root: HTMLElement;
  readonly lab: ChaosLab;
  readonly chart: NexusChart;
  readonly recorder: FlightRecorder;
  show(): void;
  hide(): void;
  destroy(): void;
}

const clockText = (t: number) => new Date(t).toISOString().slice(11, 19);
const secs = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${Math.round(ms / 1000)}s`);

function fmtMetric(key: keyof RunMetrics, v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  if (key === 'processingMs') return `${v.toFixed(2)} ms`;
  if (key === 'throughput') return `${Math.round(v).toLocaleString('en-US')} ev/s`;
  if (key === 'recoveryMs') return `${secs(v)} stream`;
  return v.toLocaleString('en-US');
}

function configText(run: { scenario: ChaosScenario; config: ScenarioConfig }): string {
  const params = scenarioInfo(run.scenario).params;
  return params.length ? params.map((p) => `${p.label} ${run.config[p.key].toLocaleString('en-US')}${p.unit === '×' ? '×' : ` ${p.unit}`}`).join(' · ') : 'No parameters';
}

function candleText(c: Candle | null): string {
  if (!c) return 'missing';
  return `${formatPrice(c.open, 2)} / ${formatPrice(c.high, 2)} / ${formatPrice(c.low, 2)} / ${formatPrice(c.close, 2)} · ${formatVolume(c.volume)}`;
}

export function createChaosView(): ChaosView {
  const linkPill = h('div', { class: 'status-pill', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'dot' }), h('span', { class: 'label' }));
  const clock = h('span', { class: 'mono muted chaos-clock' });
  const engineBtn = h('button', { type: 'button', class: 'btn', text: 'Engine Room', title: 'Open Engine Room on the synthetic Chaos Lab engine' });
  const forensics = h('button', { type: 'button', class: 'btn', text: 'Flight Recorder', title: 'Inspect these synthetic events in the Flight Recorder, separately from market data' });
  const chartHost = h('div', { class: 'chart-host chaos-chart' });

  const scenarioList = h('div', { class: 'scenario-list', role: 'radiogroup', 'aria-label': 'Scenario' });
  const detailTitle = h('h3', { class: 'scenario-title' });
  const detailDesc = h('p', { class: 'scenario-desc' });
  const detailExpect = h('p', { class: 'scenario-expect' });
  const params = h('div', { class: 'param-list' });
  const rateInput = h('input', { type: 'range', min: '1', max: '10', step: '1', value: '1', id: 'chaos-rate', 'aria-describedby': 'chaos-rate-hint' });
  const rateOut = h('output', { class: 'mono', for: 'chaos-rate' });
  const seedInput = h('input', { type: 'number', min: '1', max: '999999', step: '1', class: 'seed-input mono', id: 'chaos-seed', 'aria-label': 'Seed used by Reset' });
  const runBtn = h('button', { type: 'button', class: 'btn btn-run', text: 'Run experiment' });
  const pauseBtn = h('button', { type: 'button', class: 'btn', text: 'Pause' });
  const stopBtn = h('button', { type: 'button', class: 'btn', text: 'Stop' });
  const repeatBtn = h('button', { type: 'button', class: 'btn', text: 'Repeat', title: 'Reset to the selected run’s seed and replay its exact sequence' });
  const resetBtn = h('button', { type: 'button', class: 'btn', text: 'Reset', title: 'Rebuild the synthetic stream from the seed. Market data is never touched.' });
  const controlNote = h('p', { class: 'control-note', role: 'status', 'aria-live': 'polite' });

  const rpStart = h('button', { type: 'button', class: 'btn', text: 'Replay selected run', title: 'Step through the candles of the selected completed experiment. Synthetic data only.' });
  const rpPlay = h('button', { type: 'button', class: 'btn', text: 'Play' });
  const rpBack = h('button', { type: 'button', class: 'btn', text: '−1', 'aria-label': 'Back one candle' });
  const rpFwd = h('button', { type: 'button', class: 'btn', text: '+1', 'aria-label': 'Forward one candle' });
  const rpSpeed = h('select', { class: 'fr-select', 'aria-label': 'Synthetic replay speed' }, ...REPLAY_SPEEDS.map((v) => h('option', { value: v, text: `${v}×` })));
  const rpScrub = h('input', { type: 'range', class: 'scrubber', min: 0, max: 0, step: 1, value: 0, 'aria-label': 'Synthetic replay position' });
  const rpLabel = h('span', { class: 'mono rp-label', role: 'status', 'aria-live': 'polite' });
  const rpBar = h('div', { class: 'chaos-replay' }, h('span', { class: 'synth-badge', text: 'SYNTHETIC' }), rpStart, rpBack, rpPlay, rpFwd, rpSpeed, rpScrub, rpLabel);

  const timeline = h('canvas', { class: 'chaos-timeline', tabindex: '0', role: 'img', 'aria-label': 'Chaos timeline. Use left and right arrow keys to move between events.' });
  const tlRange = h('span', { class: 'mono tl-range' });
  const tlCaption = h('p', { class: 'tl-caption mono' });
  const kpis = h('div', { class: 'chaos-health' });

  const tabs = h(
    'div',
    { class: 'seg chaos-tabs', role: 'tablist', 'aria-label': 'Experiment details' },
    h('button', { type: 'button', role: 'tab', 'data-tab': 'investigate', 'aria-selected': 'true', 'aria-checked': 'true', text: 'Investigation' }),
    h('button', { type: 'button', role: 'tab', 'data-tab': 'compare', 'aria-selected': 'false', 'aria-checked': 'false', text: 'Compare runs' }),
    h('button', { type: 'button', role: 'tab', 'data-tab': 'events', 'aria-selected': 'false', 'aria-checked': 'false', text: 'Event feed' }),
  );
  const investigatePanel = h('div', { class: 'chaos-panel', role: 'tabpanel', 'data-panel': 'investigate' });
  const comparePanel = h('div', { class: 'chaos-panel', role: 'tabpanel', 'data-panel': 'compare', hidden: true });
  const feed = h('ol', { class: 'event-feed mono', 'aria-label': 'Incoming test events' });
  const feedStats = h('div', { class: 'feed-stats' });
  const eventsPanel = h('div', { class: 'chaos-panel', role: 'tabpanel', 'data-panel': 'events', hidden: true }, h('div', { class: 'feed-head' }, h('h2', { class: 'inspect-title', text: 'Incoming events' }), feedStats), feed);

  const root = h(
    'section',
    { class: 'fullview chaos', hidden: true },
    h(
      'header',
      { class: 'chaos-banner', role: 'note' },
      h('div', { class: 'chaos-id' }, h('span', { class: 'synth-badge', text: 'SYNTHETIC' }), h('div', {}, h('strong', { text: 'Chaos Lab · CHAOS/SIM controlled test stream' }), h('p', { text: 'Generated locally to stress the engine. Not market data; it never touches the live feed, market history or the market Flight Recorder.' }))),
      h('div', { class: 'chaos-controls' }, linkPill, clock, engineBtn, forensics),
    ),
    h(
      'div',
      { class: 'chaos-grid' },
      h(
        'aside',
        { class: 'chaos-setup', 'aria-label': 'Experiment setup' },
        h('h2', { class: 'inspect-title', text: 'Scenario' }),
        scenarioList,
        h('div', { class: 'scenario-detail' }, detailTitle, detailDesc, detailExpect),
        h('h2', { class: 'inspect-title', text: 'Configuration' }),
        params,
        h('div', { class: 'param global' }, h('div', { class: 'param-head' }, h('label', { for: 'chaos-rate', text: 'Event arrival speed' }), rateOut), rateInput, h('p', { class: 'param-hint', id: 'chaos-rate-hint', text: 'Multiplies the 1–3 trades generated every 2 s of stream time.' })),
        h('div', { class: 'param global seed-row' }, h('label', { for: 'chaos-seed', text: 'Seed for Reset' }), seedInput),
        h('div', { class: 'chaos-actionbar' }, h('div', { class: 'chaos-actions' }, runBtn, pauseBtn, stopBtn, repeatBtn, resetBtn), controlNote),
      ),
      h(
        'div',
        { class: 'chaos-main' },
        chartHost,
        rpBar,
        h('div', { class: 'chaos-tl' }, h('div', { class: 'tl-head' }, h('h2', { class: 'inspect-title', text: 'Chaos timeline' }), tlRange), timeline, tlCaption),
        kpis,
      ),
      h('aside', { class: 'chaos-inspect', 'aria-label': 'Experiment details' }, tabs, investigatePanel, comparePanel, eventsPanel),
    ),
  );

  let lab: ChaosLab | null = null;
  const chart = createChart(chartHost, {
    fillGaps: true,
    clock: () => lab?.simNow ?? Date.now(),
    theme: { ...DEFAULT_THEME, fontFamily: "'Inter Variable', system-ui, sans-serif" },
    ariaLabel: 'Chaos Lab synthetic test chart',
  });
  const runReplay = new ReplayController({ setReplayCursor: (t) => chart.setReplayCursor(t), getAllCandles: () => chart.getAllCandles(), setReplayHold: (on) => chart.setReplayHold(on) });
  let replayRunId: number | null = null;
  let replayResume = false;
  const exitRunReplay = () => {
    if (!runReplay.state.active) return;
    runReplay.exit();
    replayRunId = null;
    chart.resetView();
    if (replayResume && !theLab.running) theLab.resume();
    replayResume = false;
  };
  const renderRunReplay = () => {
    const s = runReplay.state;
    const target = selectedRun();
    const busy = theLab.activeRun?.phase === 'running';
    setText(rpStart, s.active ? 'Exit replay' : 'Replay selected run');
    rpStart.disabled = !s.active && (!target || target.phase === 'running' || busy);
    for (const b of [rpPlay, rpBack, rpFwd]) b.disabled = !s.active;
    rpScrub.disabled = !s.active;
    rpSpeed.value = String(s.speed);
    setText(rpPlay, s.playing ? 'Pause' : 'Play');
    rpScrub.min = String(s.startIndex);
    rpScrub.max = String(Math.max(s.startIndex, s.endIndex));
    if (document.activeElement !== rpScrub) rpScrub.value = String(s.active ? s.index : 0);
    const run = theLab.history.find((r) => r.id === replayRunId);
    setText(
      rpLabel,
      s.active && s.cursor !== null
        ? `Synthetic replay of run #${run?.id ?? '—'} ${run?.label ?? ''} · candle ${clockText(s.cursor)} UTC · ${s.index - s.startIndex + 1} of ${s.endIndex - s.startIndex + 1} · stream paused`
        : busy
          ? 'Available when the running experiment has finished.'
          : target
            ? `Replays the synthetic candles of run #${target.id} on this chart only.`
            : 'Run an experiment to replay it.',
    );
  };
  const recorder = new FlightRecorder();
  const recorderOffs = [
    chart.subscribe('reset', ({ meta, interval }) =>
      recorder.begin(meta ? { symbol: meta.symbol, interval, session: meta.session ?? 'continuous', synthetic: true, maxLateBuckets: DEFAULT_CONFIG.maxLateBuckets, fillGaps: true } : null),
    ),
    chart.subscribe('record', (r) => recorder.record(r)),
    chart.subscribe('quality', (q) => recorder.quality(q)),
  ];
  lab = new ChaosLab(
    {
      setSeries: (m, i, c, o) => chart.setSeries(m, i, c, o),
      pushEvents: (e) => chart.pushEvents(e),
      loadHistory: (c, o) => chart.loadHistory(c, o),
      getAllCandles: () => chart.getAllCandles(),
      getCounters: () => chart.getCounters(),
      logQuality: (q) => chart.logQuality(q),
    },
    { interval: chart.getState().interval },
  );
  const theLab = lab;
  chart.setBadge({ label: 'CHAOS · SYNTHETIC', color: '#c084fc' });
  seedInput.value = String(theLab.seed);

  let selected: ChaosScenario = 'duplicate';
  const configs = new Map<ChaosScenario, Record<string, number>>();
  let selectedRunId: number | null = null;
  let selectedEntry: ChaosEntry | null = null;
  let tab: 'investigate' | 'compare' | 'events' = 'investigate';
  let userPaused = false;
  let tlEntries: ChaosEntry[] = [];
  let tlFrom = 0;
  let tlTo = 1;

  const configFor = (id: ChaosScenario) => normalizeConfig(id, configs.get(id));
  const selectedRun = (): ScenarioRun | null => {
    const list = theLab.history;
    if (selectedRunId !== null) {
      const r = list.find((x) => x.id === selectedRunId);
      if (r) return r;
    }
    return [...list].reverse().find((r) => !r.auxiliary && !r.error) ?? [...list].reverse().find((r) => !r.auxiliary) ?? null;
  };

  const groupHead = (text: string) => h('p', { class: 'scenario-group', text });
  for (const group of ['single', 'combined'] as const) {
    scenarioList.append(groupHead(group === 'single' ? 'Single failures' : 'Combined failures'));
    for (const s of SCENARIOS.filter((x) => x.group === group)) scenarioList.append(h('button', { type: 'button', role: 'radio', class: 'scenario-item', 'data-scenario': s.id, 'aria-checked': 'false', title: s.description }, h('span', { text: s.label })));
  }

  const renderDetail = () => {
    const info = scenarioInfo(selected);
    const cfg = configFor(selected);
    for (const b of scenarioList.querySelectorAll<HTMLButtonElement>('button[data-scenario]')) b.setAttribute('aria-checked', String(b.dataset.scenario === selected));
    setText(detailTitle, info.label);
    setText(detailDesc, info.describe(cfg));
    setText(detailExpect, `Expected: ${info.expectation(cfg, theLab.interval.ms)}`);
  };

  const renderParams = () => {
    const info = scenarioInfo(selected);
    const cfg = configFor(selected);
    if (!info.params.length) {
      params.replaceChildren(h('p', { class: 'inspect-note', text: 'This scenario has no parameters.' }));
      return;
    }
    params.replaceChildren(
      ...info.params.map((p) => {
        const id = `chaos-p-${selected}-${p.key}`;
        const out = h('output', { class: 'mono', for: id, text: `${cfg[p.key].toLocaleString('en-US')} ${p.unit}` });
        const input = h('input', { type: 'range', id, min: String(p.min), max: String(p.max), step: String(p.step), value: String(cfg[p.key]), 'data-key': p.key, 'aria-describedby': `${id}-hint` });
        input.addEventListener('input', () => {
          configs.set(selected, { ...configFor(selected), [p.key]: Number(input.value) });
          setText(out, `${Number(input.value).toLocaleString('en-US')} ${p.unit}`);
          renderDetail();
        });
        return h('div', { class: 'param' }, h('div', { class: 'param-head' }, h('label', { for: id, text: p.label }), out), input, h('p', { class: 'param-hint', id: `${id}-hint`, text: p.hint }));
      }),
    );
  };

  const renderControls = () => {
    const reason = theLab.available(selected);
    const active = theLab.activeRun;
    runBtn.disabled = reason !== null;
    stopBtn.disabled = !active || active.phase !== 'running';
    const target = selectedRun();
    repeatBtn.disabled = !target || !!target.error || (active?.phase === 'running');
    setText(pauseBtn, theLab.running ? 'Pause' : 'Resume');
    pauseBtn.setAttribute('aria-pressed', String(!theLab.running));
    renderRunReplay();
    setText(controlNote, reason ? reason : active ? `Run #${active.id} ${active.label} is ${active.phase}.` : theLab.running ? 'Ready. The stream is running.' : 'Ready. The stream is paused; running an experiment resumes it.');
    linkPill.dataset.phase = theLab.link === 'connected' ? 'live' : theLab.link === 'disconnected' ? 'error' : 'reconnecting';
    setText(linkPill.querySelector('.label')!, theLab.link === 'connected' ? 'Link up' : theLab.link === 'disconnected' ? 'Disconnected' : 'Recovering');
    setText(rateOut, `${theLab.rate}×`);
    rateInput.value = String(theLab.rate);
  };

  const feedRows: HTMLLIElement[] = [];
  const pushFeed = (items: readonly DeliveredEvent[]) => {
    const shown = items.length > 30 ? items.slice(-30) : items;
    for (const d of shown) {
      const r = d.record;
      feedRows.unshift(
        h(
          'li',
          {},
          h('span', { class: 'f-time', text: clockText(d.event.eventTime) }),
          chip(d.tag, TAG_COLOR[d.tag] ?? '#64748b'),
          chip(r.outcome, OUTCOME_COLOR[r.outcome]),
          h('span', { class: 'f-price', text: d.event.kind === 'trade' ? `${formatPrice(d.event.price, 2)} × ${formatVolume(d.event.volume)}` : '' }),
          h('span', { class: 'f-delay', text: d.event.arrivalTime - d.event.eventTime > 0 ? `+${Math.round((d.event.arrivalTime - d.event.eventTime) / 1000)}s` : '' }),
        ),
      );
    }
    if (items.length > shown.length) feedRows.unshift(h('li', { class: 'f-note', text: `… ${items.length - shown.length} more events in this batch` }));
    feedRows.splice(80);
    if (tab === 'events') feed.replaceChildren(...feedRows);
  };

  const renderKpis = () => {
    const c = chart.getCounters();
    const s = theLab.stats;
    const mism = theLab.mismatches();
    setText(clock, `stream ${clockText(theLab.simNow)} UTC · ${theLab.speed}× speed`);
    kpis.replaceChildren(
      ...(
        [
          ['Generated', s.generated, 'Synthetic trades created by the test source'],
          ['Delivered', s.delivered, 'Events that crossed the simulated network'],
          ['Lost in transit', s.lost, 'Dropped by the simulated network'],
          ['Backlog', theLab.queued, 'Events waiting in the simulated network now'],
          ['Accepted', c.accepted, 'Engine accepted events'],
          ['Duplicates', c.duplicates, 'Engine rejected as already processed'],
          ['Late / out of order', c.late + c.outOfOrder, 'Engine merged late or out-of-order trades'],
          ['Rejected', c.rejected, 'Engine refused as invalid or too late'],
          ['Errors', s.errors, 'Exceptions thrown by the engine'],
          ['Differing candles', mism, 'Closed candles that do not equal the source right now'],
        ] as const
      ).map(([k, v, t]) => h('div', { class: `kpi ${(k === 'Differing candles' || k === 'Errors') && v > 0 ? 'bad' : ''}`, title: t }, h('span', { class: 'kpi-label', text: k }), h('span', { class: 'kpi-value mono', text: v.toLocaleString('en-US') }))),
    );
    setText(feedStats, s.lastBurstMs !== null ? `last burst ${s.lastBurstMs.toFixed(1)} ms` : '');
  };

  const statusBox = (run: ScenarioRun) => {
    if (run.error) return h('div', { class: 'integrity bad' }, h('strong', { text: 'Not run' }), h('span', { text: run.error }));
    if (run.phase === 'running') return h('div', { class: 'integrity warn' }, h('strong', { text: 'Running' }), h('span', { text: `Started ${secs(theLab.simNow - run.startedAt)} of stream time ago. Final values appear when it settles.` }));
    const m = run.metrics!;
    if (run.recovery === 'recovered') return h('div', { class: 'integrity ok' }, h('strong', { text: 'Data integrity restored' }), h('span', { text: `Every closed candle equals the source; recovered ${secs(run.recoveryMs ?? 0)} of stream time after the run started.` }));
    if (run.recovery === 'pending') return h('div', { class: 'integrity warn' }, h('strong', { text: 'Recovering' }), h('span', { text: `${theLab.mismatches()} closed candle(s) still differ from the source; watching for up to 10 intervals.` }));
    return h('div', { class: 'integrity bad' }, h('strong', { text: 'Not recovered' }), h('span', { text: `${m.candlesDiffering} closed candle(s) differed from the source when the run settled and did not recover.` }));
  };

  const metricsTable = (run: ScenarioRun) => {
    let values: Partial<Record<keyof RunMetrics, number | null>>;
    if (run.metrics) values = run.metrics;
    else if (run.error) return '';
    else {
      const c = chart.getCounters();
      const b = run.before.counters;
      values = { received: c.received - b.received, accepted: c.accepted - b.accepted, rejected: c.rejected - b.rejected, duplicates: c.duplicates - b.duplicates, late: c.late - b.late, outOfOrder: c.outOfOrder - b.outOfOrder, superseded: c.superseded - b.superseded, gaps: c.gaps - b.gaps, maxBacklog: run.maxBacklog };
    }
    return h(
      'table',
      { class: 'diff mono metric-table' },
      h('tbody', {}, ...METRIC_DEFS.filter((d) => d.key in values).map((d) => h('tr', { title: d.definition }, h('th', { text: d.label }), h('td', { text: fmtMetric(d.key, values[d.key]) })))),
    );
  };

  const decisions = (run: ScenarioRun) => {
    const entries = (Object.entries(run.outcomes) as [ProcessingOutcome, number][]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    if (!entries.length) return h('p', { class: 'inspect-note', text: 'No engine decisions recorded yet.' });
    return h('div', { class: 'chip-row' }, ...entries.map(([k, v]) => chip(`${k} ${v.toLocaleString('en-US')}`, OUTCOME_COLOR[k])));
  };

  const compareTable = (run: ScenarioRun) => {
    if (!run.compare.length) return h('p', { class: 'inspect-note', text: run.metrics ? 'No candles changed or differed.' : 'Available when the run settles.' });
    const rows = run.compare.slice(-12).reverse();
    return h(
      'div',
      { class: 'table-scroll' },
      h(
        'table',
        { class: 'diff mono compare-table' },
        h('thead', {}, h('tr', {}, h('th', { text: 'Candle' }), h('th', { text: 'Expected close · vol' }), h('th', { text: 'Actual close · vol' }), h('th', { text: 'Status' }))),
        h(
          'tbody',
          {},
          ...rows.map((c) =>
            h(
              'tr',
              { class: `row-btn ${c.fields.length && !c.open ? 'changed' : ''}`, tabindex: '0', 'data-candle': String(c.time), title: `Expected ${candleText(c.expected)}\nActual ${candleText(c.actual)}` },
              h('th', { text: clockText(c.time).slice(0, 5) }),
              h('td', { text: c.expected ? `${formatPrice(c.expected.close, 2)} · ${formatVolume(c.expected.volume)}` : '—' }),
              h('td', { text: c.actual ? `${formatPrice(c.actual.close, 2)} · ${formatVolume(c.actual.volume)}` : '—' }),
              h('td', { text: c.open ? 'forming' : c.fields.length ? c.fields.join(', ') : 'match' }),
            ),
          ),
        ),
      ),
    );
  };

  const counterDiff = (run: ScenarioRun) => {
    if (!run.after) return '';
    const rows = (Object.keys(COUNTER_LABEL) as (keyof ProcessorCounters)[]).map((k) => [k, run.before.counters[k], run.after!.counters[k]] as const).filter(([, a, b]) => a !== b);
    return h(
      'details',
      { class: 'chaos-details' },
      h('summary', { text: 'Engine counters before and after' }),
      h(
        'table',
        { class: 'diff mono' },
        h('thead', {}, h('tr', {}, h('th', { text: '' }), h('th', { text: 'Before' }), h('th', { text: 'After' }), h('th', { text: 'Δ' }))),
        h(
          'tbody',
          {},
          ...rows.map(([k, a, b]) => h('tr', {}, h('th', { text: COUNTER_LABEL[k]! }), h('td', { text: String(a) }), h('td', { text: String(b) }), h('td', { class: 'delta', text: `+${b - a}` }))),
          h('tr', { class: run.after.mismatches ? 'changed' : '' }, h('th', { text: 'Differing candles' }), h('td', { text: String(run.before.mismatches) }), h('td', { text: String(run.after.mismatches) }), h('td', { text: run.after.mismatches ? '!' : '✓' })),
        ),
      ),
    );
  };

  const entryInspector = () => {
    const e = selectedEntry;
    if (!e) return h('p', { class: 'inspect-note', text: 'Select an event on the timeline to inspect it.' });
    const cmp = e.candleTime !== undefined && e.candleTime !== null ? theLab.compareCandle(e.candleTime) : null;
    const rows: [string, string][] = [
      ['Kind', LANES[LANE_OF.get(e.kind) ?? 0].label],
      ['Stream time', clockText(e.at)],
      ...(e.seq !== undefined ? ([['Engine sequence', `#${e.seq}`]] as [string, string][]) : []),
      ...(e.eventId ? ([['Event ID', e.eventId]] as [string, string][]) : []),
      ...(e.tag ? ([['Delivery', e.tag]] as [string, string][]) : []),
      ...(e.outcome ? ([['Decision', e.outcome]] as [string, string][]) : []),
      ...(e.eventTime !== undefined ? ([['Market time', clockText(e.eventTime)]] as [string, string][]) : []),
      ...(e.delayMs !== undefined ? ([['Arrival delay', `${(e.delayMs / 1000).toFixed(1)} s`]] as [string, string][]) : []),
      ...(e.price !== undefined ? ([['Price', formatPrice(e.price, 2)]] as [string, string][]) : []),
      ...(cmp ? ([['Candle', clockText(cmp.time).slice(0, 5)], ['Expected', candleText(cmp.expected)], ['Actual', candleText(cmp.actual)], ['Status', cmp.open ? 'candle still forming' : cmp.fields.length ? `differs: ${cmp.fields.join(', ')}` : 'matches the source']] as [string, string][]) : []),
    ];
    const open = h('button', { type: 'button', class: 'btn', text: 'Open in Flight Recorder' });
    open.disabled = !cmp;
    open.addEventListener('click', () => cmp && investigate({ stream: 'synthetic', candleTime: cmp.time }));
    return h('div', { class: 'entry-inspector' }, h('p', { class: 'entry-label', text: e.label }), h('dl', { class: 'kv mono' }, ...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])), open);
  };

  const volatilityCheck = () => {
    const actual = chart.getAllCandles();
    const truth = actual.map((c) => theLab.truthCandle(c.time) ?? c);
    const d = regimeDrift(actual, truth, { intervalMs: theLab.interval.ms, window: 10 });
    const line = (s: typeof d.actual) => (s.ready ? `${s.level}, ${s.direction}, ${s.value!.toFixed(3)}% per candle` : (s.reason ?? 'not enough candles'));
    return h(
      'details',
      { class: 'chaos-details' },
      h('summary', { text: 'Volatility regime on the synthetic stream' }),
      h('p', { class: 'inspect-note', text: 'SYNTHETIC DATA. Volatility Memory’s classifier run on this Chaos stream only, comparing the candles the engine built with the fault-free source. It never reads or changes market data.' }),
      h(
        'dl',
        { class: 'kv mono' },
        ...(
          [
            ['Regime from engine candles', line(d.actual)],
            ['Regime from source candles', line(d.truth)],
            ['Candles compared', String(d.compared)],
            ['Candles classified differently', String(d.levelMismatches)],
            ['Largest volatility difference', `${d.maxValueDiffPct.toFixed(2)}%`],
          ] as [string, string][]
        ).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]),
      ),
    );
  };

  const renderInvestigation = () => {
    const run = selectedRun();
    if (!run) {
      investigatePanel.replaceChildren(h('div', { class: 'empty-state' }, h('strong', { text: 'No experiment yet' }), h('p', { text: 'Pick a scenario, adjust its configuration and press Run experiment. The engine’s decisions, the expected and actual candles, and the recovery are recorded here.' })), h('h2', { class: 'inspect-title', text: 'Selected event' }), entryInspector());
      return;
    }
    const info = scenarioInfo(run.scenario);
    investigatePanel.replaceChildren(
      h('header', { class: 'run-head' }, h('div', {}, h('strong', { text: `#${run.id} ${run.label}` }), run.stopped ? h('span', { class: 'run-tag', text: 'stopped early' }) : '', h('span', { class: 'run-meta mono', text: `seed ${run.seed} · experiment ${run.experiment} · started ${clockText(run.startedAt)}` })), chip(run.phase === 'running' ? 'running' : run.recovery, run.phase === 'running' ? '#f59e0b' : RECOVERY_COLOR[run.recovery])),
      h('p', { class: 'run-config mono', text: configText(run) }),
      h('p', { class: 'run-expect', text: `Expected: ${info.expectation(run.config, theLab.interval.ms)}` }),
      statusBox(run),
      selectedEntry ? h('h2', { class: 'inspect-title', text: 'Selected event' }) : '',
      selectedEntry ? entryInspector() : '',
      h('h2', { class: 'inspect-title', text: run.metrics ? 'Measurements' : 'Measurements so far' }),
      metricsTable(run),
      h('h2', { class: 'inspect-title', text: 'Engine decisions' }),
      decisions(run),
      h('h2', { class: 'inspect-title', text: 'Expected vs actual candles' }),
      compareTable(run),
      h('h2', { class: 'inspect-title', text: 'Injected faults and recovery actions' }),
      h('ol', { class: 'action-list mono' }, ...run.notes.map((n) => h('li', { class: 'note', text: n })), ...run.actions.map((a) => h('li', {}, h('span', { class: 'f-time', text: clockText(a.at) }), h('span', { text: a.text })))),
      counterDiff(run),
      volatilityCheck(),
      selectedEntry ? '' : h('h2', { class: 'inspect-title', text: 'Selected event' }),
      selectedEntry ? '' : entryInspector(),
      h(
        'details',
        { class: 'chaos-details' },
        h('summary', { text: 'How these values are measured' }),
        h('dl', { class: 'defs' }, ...METRIC_DEFS.flatMap((d) => [h('dt', { text: d.label }), h('dd', { text: d.definition })])),
        h('p', { class: 'inspect-note', text: 'These are measurements of the synthetic CHAOS/SIM experiment on this device. They are not a real-world reliability guarantee, and no combined score is computed.' }),
      ),
    );
  };

  const renderCompare = () => {
    const list = theLab.history.filter((r) => !r.auxiliary).slice(-20).reverse();
    if (!list.length) {
      comparePanel.replaceChildren(h('p', { class: 'inspect-note', text: 'Completed runs are stored here so you can compare configurations and outcomes.' }));
      return;
    }
    comparePanel.replaceChildren(
      h('p', { class: 'inspect-note', text: 'Stored results from this session, newest first. Select a run to investigate it.' }),
      h(
        'ol',
        { class: 'cmp-list' },
        ...list.map((r) => {
          const m = r.metrics;
          const outcome = r.error ? 'not run' : r.phase === 'running' ? 'running' : r.recovery;
          const stat = (label: string, value: string) => h('div', {}, h('dt', { text: label }), h('dd', { class: 'mono', text: value }));
          return h(
            'li',
            { class: `cmp-card row-btn ${r.id === selectedRun()?.id ? 'selected' : ''}`, tabindex: '0', role: 'button', 'data-run': String(r.id), 'aria-label': `Investigate run ${r.id}, ${r.label}` },
            h('div', { class: 'cmp-head' }, h('strong', { text: `#${r.id} ${r.label}` }), r.stopped ? h('span', { class: 'run-tag', text: 'stopped' }) : '', chip(outcome, r.error ? '#f97362' : r.phase === 'running' ? '#f59e0b' : RECOVERY_COLOR[r.recovery])),
            h('p', { class: 'cmp-cfg mono', text: r.error ? r.error : `${configText(r)} · seed ${r.seed}` }),
            m
              ? h(
                  'dl',
                  { class: 'cmp-stats' },
                  stat('Events', m.received.toLocaleString('en-US')),
                  stat('Engine time', `${m.processingMs.toFixed(2)} ms`),
                  stat('Recovery', r.recoveryMs !== null ? secs(r.recoveryMs) : r.recovery === 'pending' ? '…' : 'none'),
                  stat('Differing', String(m.candlesDiffering)),
                  stat('Rejected', String(m.rejected + m.duplicates)),
                  stat('Corrections', String(m.corrections)),
                )
              : '',
          );
        }),
      ),
      h('p', { class: 'inspect-note', text: '“Rejected” counts duplicates plus invalid or too-late events. Engine time is wall-clock time spent inside the engine for that run. Recovery is stream time until every closed candle matched the source.' }),
    );
  };

  const applyChartOverlay = () => {
    const run = selectedRun();
    if (!run || run.error) {
      chart.setOverlays({ regions: [], markers: [] });
      return;
    }
    const iv = theLab.interval.ms;
    const from = Math.floor(run.startedAt / iv) * iv;
    const to = Math.floor((run.settledAt ?? theLab.simNow) / iv) * iv;
    const markers = run.compare.filter((c) => c.fields.length && !c.open).map((c) => ({ time: c.time, color: '#f97362', position: 'above' as const }));
    chart.setOverlays({ regions: [{ from, to, color: 'rgba(192, 132, 252, 0.09)', label: `Run #${run.id}` }], markers });
  };

  const drawTimeline = () => {
    const dpr = window.devicePixelRatio || 1;
    const w = timeline.clientWidth;
    const hgt = LANES.length * LANE_H + AXIS_H;
    if (!w) return;
    if (timeline.width !== Math.round(w * dpr) || timeline.height !== Math.round(hgt * dpr)) {
      timeline.width = Math.round(w * dpr);
      timeline.height = Math.round(hgt * dpr);
      timeline.style.height = `${hgt}px`;
    }
    const ctx = timeline.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const run = selectedRun();
    const pad = 10_000;
    if (run && !run.error) {
      tlFrom = run.startedAt - pad;
      tlTo = Math.max(tlFrom + 60_000, (run.phase === 'running' || run.recovery === 'pending' ? theLab.simNow : (run.settledAt ?? theLab.simNow)) + pad);
    } else {
      tlTo = theLab.simNow;
      tlFrom = tlTo - 180_000;
    }
    const plotW = Math.max(10, w - LABEL_W - 8);
    const x = (t: number) => LABEL_W + ((t - tlFrom) / (tlTo - tlFrom)) * plotW;
    tlEntries = theLab.entries.filter((e) => e.at >= tlFrom && e.at <= tlTo);
    ctx.font = "500 10px 'Inter Variable', system-ui, sans-serif";
    ctx.textBaseline = 'middle';
    LANES.forEach((l, i) => {
      const y = i * LANE_H;
      ctx.fillStyle = i % 2 ? 'rgba(148, 163, 184, 0.03)' : 'rgba(148, 163, 184, 0.06)';
      ctx.fillRect(LABEL_W, y, plotW, LANE_H);
      ctx.fillStyle = l.color;
      ctx.fillRect(4, y + LANE_H / 2 - 3, 6, 6);
      ctx.fillStyle = '#7d8da4';
      ctx.textAlign = 'left';
      ctx.fillText(l.label, 14, y + LANE_H / 2);
    });
    if (run && !run.error) {
      const x1 = x(run.startedAt);
      const x2 = x(run.settledAt ?? theLab.simNow);
      ctx.fillStyle = 'rgba(192, 132, 252, 0.10)';
      ctx.fillRect(x1, 0, Math.max(2, x2 - x1), LANES.length * LANE_H);
      ctx.fillStyle = 'rgba(192, 132, 252, 0.7)';
      ctx.fillRect(x1, 0, 1, LANES.length * LANE_H);
    }
    for (const e of tlEntries) {
      const lane = LANE_OF.get(e.kind) ?? 0;
      const ex = x(e.at);
      ctx.fillStyle = e.kind === 'error' ? '#f43f5e' : LANES[lane].color;
      if (lane === 0) ctx.fillRect(ex - 0.5, lane * LANE_H + 4, 1, LANE_H - 8);
      else ctx.fillRect(ex - 1, lane * LANE_H + 2, 2.5, LANE_H - 4);
    }
    if (selectedEntry && selectedEntry.at >= tlFrom && selectedEntry.at <= tlTo) {
      const lane = LANE_OF.get(selectedEntry.kind) ?? 0;
      const ex = x(selectedEntry.at);
      ctx.strokeStyle = '#eaf7ff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(ex - 4, lane * LANE_H + 1, 8, LANE_H - 2);
      ctx.fillStyle = 'rgba(234, 247, 255, 0.35)';
      ctx.fillRect(ex, 0, 1, LANES.length * LANE_H);
    }
    const axisY = LANES.length * LANE_H;
    ctx.fillStyle = '#4f5d72';
    ctx.fillRect(LABEL_W, axisY, plotW, 1);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const ticks = Math.max(2, Math.min(6, Math.floor(plotW / 110)));
    for (let i = 0; i <= ticks; i++) {
      const t = tlFrom + ((tlTo - tlFrom) * i) / ticks;
      ctx.textAlign = i === 0 ? 'left' : i === ticks ? 'right' : 'center';
      ctx.fillText(clockText(t), x(t), axisY + 4);
    }
    setText(tlRange, `${tlEntries.length.toLocaleString('en-US')} events · ${secs(tlTo - tlFrom)} window`);
    if (!selectedEntry) setText(tlCaption, 'Click or tap an event, or focus the timeline and use ← →.');
  };

  const nearestEntry = (px: number, py: number): ChaosEntry | null => {
    const w = timeline.clientWidth;
    const plotW = Math.max(10, w - LABEL_W - 8);
    const lane = Math.floor(py / LANE_H);
    const t = tlFrom + ((px - LABEL_W) / plotW) * (tlTo - tlFrom);
    const tol = (12 / plotW) * (tlTo - tlFrom);
    let best: ChaosEntry | null = null;
    let bestD = Number.POSITIVE_INFINITY;
    for (const e of tlEntries) {
      const sameLane = (LANE_OF.get(e.kind) ?? 0) === lane;
      const d = Math.abs(e.at - t) + (sameLane ? 0 : tol * 2);
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
    return best && bestD <= tol * 3 ? best : null;
  };

  const selectEntry = (e: ChaosEntry | null) => {
    selectedEntry = e;
    if (e) {
      setText(tlCaption, `${clockText(e.at)} · ${e.label}`);
      if (e.candleTime !== undefined && e.candleTime !== null) chart.select(e.candleTime);
      if (tab !== 'investigate') setTab('investigate');
    }
    drawTimeline();
    renderInvestigation();
  };

  const setTab = (next: typeof tab) => {
    tab = next;
    for (const b of tabs.querySelectorAll<HTMLButtonElement>('button[data-tab]')) {
      const on = b.dataset.tab === next;
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('aria-checked', String(on));
    }
    investigatePanel.hidden = next !== 'investigate';
    comparePanel.hidden = next !== 'compare';
    eventsPanel.hidden = next !== 'events';
    if (next === 'events') feed.replaceChildren(...feedRows);
    if (next === 'compare') renderCompare();
    if (next === 'investigate') renderInvestigation();
  };

  const renderAll = () => {
    renderControls();
    renderKpis();
    drawTimeline();
    applyChartOverlay();
    if (tab === 'investigate') renderInvestigation();
    if (tab === 'compare') renderCompare();
  };

  scenarioList.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-scenario]');
    if (!b) return;
    selected = b.dataset.scenario as ChaosScenario;
    renderDetail();
    renderParams();
    renderControls();
  });
  scenarioList.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const idx = SCENARIOS.findIndex((s) => s.id === selected);
    selected = SCENARIOS[(idx + (e.key === 'ArrowDown' ? 1 : SCENARIOS.length - 1)) % SCENARIOS.length].id;
    renderDetail();
    renderParams();
    renderControls();
    scenarioList.querySelector<HTMLButtonElement>(`button[data-scenario="${selected}"]`)?.focus();
  });
  rateInput.addEventListener('input', () => {
    theLab.setRate(Number(rateInput.value));
    renderControls();
  });
  runBtn.addEventListener('click', () => {
    exitRunReplay();
    if (theLab.available(selected) !== null) return;
    const run = theLab.run(selected, configFor(selected));
    selectedRunId = run.id;
    selectedEntry = null;
    if (!theLab.running) {
      userPaused = false;
      theLab.start();
    }
    setTab('investigate');
    renderAll();
  });
  pauseBtn.addEventListener('click', () => {
    if (runReplay.state.active) {
      exitRunReplay();
      renderControls();
      return;
    }
    if (theLab.running) {
      theLab.pause();
      userPaused = true;
    } else {
      theLab.resume();
      userPaused = false;
    }
    renderControls();
  });
  stopBtn.addEventListener('click', () => {
    theLab.stopRun();
    renderAll();
  });
  repeatBtn.addEventListener('click', () => {
    exitRunReplay();
    const target = selectedRun();
    if (!target) return;
    const run = theLab.replay(target.id);
    if (!run) return;
    selectedRunId = run.id;
    selectedEntry = null;
    feedRows.length = 0;
    renderAll();
  });
  rpStart.addEventListener('click', () => {
    if (runReplay.state.active) {
      exitRunReplay();
      renderAll();
      return;
    }
    const target = selectedRun();
    if (!target || target.phase === 'running' || theLab.activeRun?.phase === 'running') return;
    replayResume = theLab.running;
    theLab.pause();
    const ms = theLab.interval.ms;
    runReplay.seekTime(target.startedAt - ms * 3);
    const from = runReplay.indexAt(target.startedAt - ms * 3);
    const to = runReplay.indexAt((target.settledAt ?? theLab.simNow) + ms);
    replayRunId = target.id;
    runReplay.setRange(from, to);
    const candles = runReplay.candles();
    if (candles.length) chart.setVisibleRange(candles[Math.max(0, from - 30)].time, candles[Math.min(candles.length - 1, to + 5)].time);
    renderControls();
  });
  rpPlay.addEventListener('click', () => runReplay.toggle());
  rpBack.addEventListener('click', () => runReplay.step(-1));
  rpFwd.addEventListener('click', () => runReplay.step(1));
  rpSpeed.addEventListener('change', () => runReplay.setSpeed(Number(rpSpeed.value)));
  rpScrub.addEventListener('input', () => runReplay.seekIndex(Number(rpScrub.value)));
  resetBtn.addEventListener('click', () => {
    exitRunReplay();
    const seed = Math.max(1, Math.min(999_999, Math.round(Number(seedInput.value)) || theLab.seed));
    theLab.reset(seed);
    seedInput.value = String(theLab.seed);
    selectedRunId = null;
    selectedEntry = null;
    feedRows.length = 0;
    feed.replaceChildren();
    chart.select(null);
    renderAll();
  });
  tabs.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
    if (b) setTab(b.dataset.tab as typeof tab);
  });
  const rowActivate = (e: Event) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-run], tr[data-candle]');
    if (!row) return;
    if (e instanceof KeyboardEvent && e.key !== 'Enter' && e.key !== ' ') return;
    if (e instanceof KeyboardEvent) e.preventDefault();
    if (row.dataset.run) {
      selectedRunId = Number(row.dataset.run);
      selectedEntry = null;
      setTab('investigate');
      renderAll();
    } else if (row.dataset.candle) {
      chart.select(Number(row.dataset.candle));
    }
  };
  for (const panel of [investigatePanel, comparePanel]) {
    panel.addEventListener('click', rowActivate);
    panel.addEventListener('keydown', rowActivate);
  }
  timeline.addEventListener('click', (e) => {
    const r = timeline.getBoundingClientRect();
    selectEntry(nearestEntry(e.clientX - r.left, e.clientY - r.top));
  });
  timeline.addEventListener('mousemove', (e) => {
    const r = timeline.getBoundingClientRect();
    const near = nearestEntry(e.clientX - r.left, e.clientY - r.top);
    timeline.style.cursor = near ? 'pointer' : 'default';
    if (near && near !== selectedEntry) setText(tlCaption, `${clockText(near.at)} · ${near.label}`);
    else if (selectedEntry) setText(tlCaption, `${clockText(selectedEntry.at)} · ${selectedEntry.label}`);
  });
  timeline.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    if (!tlEntries.length) return;
    const i = selectedEntry ? tlEntries.findIndex((x) => x.id === selectedEntry!.id) : -1;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tlEntries.length - 1 : i < 0 ? (e.key === 'ArrowLeft' ? tlEntries.length - 1 : 0) : Math.max(0, Math.min(tlEntries.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)));
    selectEntry(tlEntries[next]);
  });
  forensics.addEventListener('click', () => investigate({ stream: 'synthetic' }));
  engineBtn.addEventListener('click', () => {
    requestEngineMode('chaos');
    location.hash = '#/engine-room';
  });

  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (frameTimer) return;
    frameTimer = setTimeout(() => {
      frameTimer = null;
      if (root.hidden) return;
      renderControls();
      renderKpis();
      drawTimeline();
      const run = selectedRun();
      if (run && (run.phase === 'running' || run.recovery === 'pending')) {
        applyChartOverlay();
        if (tab === 'investigate') renderInvestigation();
      }
    }, 300);
  };
  const ro = new ResizeObserver(() => drawTimeline());
  ro.observe(timeline);
  const offs = [
    theLab.on('delivered', pushFeed),
    theLab.on('run', () => {
      if (theLab.history.at(-1)?.auxiliary) return;
      applyChartOverlay();
      if (tab === 'investigate') renderInvestigation();
      if (tab === 'compare') renderCompare();
      renderControls();
    }),
    theLab.on('link', () => renderControls()),
    theLab.on('tick', schedule),
    theLab.on('reset', () => chart.setOverlays({ regions: [], markers: [] })),
    runReplay.on(renderRunReplay),
    chart.subscribe('reset', () => {
      if (!runReplay.state.active) return;
      runReplay.exit();
      replayRunId = null;
      replayResume = false;
    }),
  ];
  renderDetail();
  renderParams();
  renderAll();

  return {
    root,
    lab: theLab,
    chart,
    recorder,
    show() {
      root.hidden = false;
      if (!userPaused && !runReplay.state.active) theLab.start();
      renderAll();
    },
    hide() {
      runReplay.pause();
      root.hidden = true;
    },
    destroy() {
      for (const off of offs) off();
      for (const off of recorderOffs) off();
      if (frameTimer) clearTimeout(frameTimer);
      ro.disconnect();
      runReplay.exit();
      runReplay.destroy();
      theLab.destroy();
      chart.destroy();
      root.remove();
    },
  };
}
