import { createChart, type NexusChart } from '../../adapters/canvas/index.ts';
import { DEFAULT_CONFIG, DEFAULT_THEME, formatDateTime, formatPrice, formatVolume, type ProcessorCounters } from '../../core/index.ts';
import { FlightRecorder } from '../../intelligence/flight-recorder.ts';
import { investigate } from '../investigation.ts';
import { ChaosLab, SCENARIOS, type ChaosScenario, type DeliveredEvent, type LinkState, type ScenarioRun } from '../../intelligence/chaos.ts';
import { h, setText } from '../dom.ts';
import { chip, OUTCOME_COLOR } from '../widgets.ts';

const LINK_COLOR: Record<LinkState, string> = { connected: '#22d3ee', disconnected: '#f97362', recovering: '#f59e0b' };
const TAG_COLOR: Record<string, string> = { live: '#64748b', duplicate: '#94a3b8', reordered: '#f59e0b', delayed: '#fb923c', burst: '#c084fc', overlap: '#a78bfa' };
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

export interface ChaosView {
  readonly root: HTMLElement;
  readonly lab: ChaosLab;
  readonly chart: NexusChart;
  readonly recorder: FlightRecorder;
  show(): void;
  hide(): void;
  destroy(): void;
}

export function createChaosView(): ChaosView {
  const linkPill = h('div', { class: 'status-pill', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'dot' }), h('span', { class: 'label' }));
  const clock = h('span', { class: 'mono muted' });
  const toggle = h('button', { type: 'button', class: 'btn btn-accent', text: 'Pause stream' });
  const forensics = h('button', { type: 'button', class: 'btn', text: 'Investigate in Flight Recorder', title: 'Inspect these synthetic events in the Flight Recorder, separately from market data' });
  const chartHost = h('div', { class: 'chart-host chaos-chart' });
  const scenarioGrid = h('div', { class: 'scenario-grid' });
  const feed = h('ol', { class: 'event-feed mono', 'aria-label': 'Incoming test events' });
  const feedStats = h('div', { class: 'feed-stats' });
  const runs = h('div', { class: 'runs' });
  const health = h('div', { class: 'chaos-health' });

  for (const s of SCENARIOS) {
    const b = h('button', { type: 'button', class: 'scenario', 'data-scenario': s.id, title: s.expect }, h('span', { class: 'scenario-name', text: s.label }), h('span', { class: 'scenario-desc', text: s.description }));
    scenarioGrid.append(b);
  }

  const root = h(
    'section',
    { class: 'fullview chaos', hidden: true },
    h(
      'header',
      { class: 'chaos-banner', role: 'note' },
      h('div', {}, h('strong', { text: 'Controlled test stream · synthetic data' }), h('p', { text: 'CHAOS/SIM is generated locally to stress the engine. It is not market data and never touches the live feed.' })),
      h('div', { class: 'chaos-controls' }, linkPill, clock, forensics, toggle),
    ),
    h(
      'div',
      { class: 'chaos-grid' },
      h('div', { class: 'chaos-main' }, chartHost, health),
      h('aside', { class: 'chaos-side' }, h('h2', { class: 'inspect-title', text: 'Scenarios' }), scenarioGrid, h('h2', { class: 'inspect-title', text: 'Before / after' }), runs),
      h('div', { class: 'chaos-feed' }, h('div', { class: 'feed-head' }, h('h2', { class: 'inspect-title', text: 'Incoming events' }), feedStats), feed),
    ),
  );

  let lab: ChaosLab | null = null;
  const chart = createChart(chartHost, {
    fillGaps: true,
    clock: () => lab?.simNow ?? Date.now(),
    theme: { ...DEFAULT_THEME, fontFamily: "'Inter Variable', system-ui, sans-serif" },
    ariaLabel: 'Chaos Lab synthetic test chart',
  });
  const recorder = new FlightRecorder();
  const recorderOffs = [
    chart.subscribe('reset', ({ meta, interval }) =>
      recorder.begin(meta ? { symbol: meta.symbol, interval, session: meta.session ?? 'continuous', synthetic: true, maxLateBuckets: DEFAULT_CONFIG.maxLateBuckets, fillGaps: true } : null),
    ),
    chart.subscribe('record', (r) => recorder.record(r)),
    chart.subscribe('quality', (q) => recorder.quality(q)),
  ];
  forensics.addEventListener('click', () => investigate({ stream: 'synthetic' }));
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

  const feedRows: HTMLLIElement[] = [];
  const pushFeed = (items: readonly DeliveredEvent[]) => {
    const shown = items.length > 30 ? items.slice(-30) : items;
    for (const d of shown) {
      const r = d.record;
      const row = h(
        'li',
        {},
        h('span', { class: 'f-time', text: new Date(d.event.eventTime).toISOString().slice(11, 19) }),
        chip(d.tag, TAG_COLOR[d.tag] ?? '#64748b'),
        chip(r.outcome, OUTCOME_COLOR[r.outcome]),
        h('span', { class: 'f-price', text: d.event.kind === 'trade' ? `${formatPrice(d.event.price, 2)} × ${formatVolume(d.event.volume)}` : '' }),
        h('span', { class: 'f-delay', text: d.event.arrivalTime - d.event.eventTime > 0 ? `+${Math.round((d.event.arrivalTime - d.event.eventTime) / 1000)}s` : '' }),
      );
      feedRows.unshift(row);
    }
    if (items.length > shown.length) feedRows.unshift(h('li', { class: 'f-note', text: `… ${items.length - shown.length} more events in this batch` }));
    feedRows.splice(80);
    feed.replaceChildren(...feedRows);
  };

  const renderLink = (state: LinkState) => {
    linkPill.dataset.phase = state === 'connected' ? 'live' : state === 'disconnected' ? 'error' : 'reconnecting';
    setText(linkPill.querySelector('.label')!, state === 'connected' ? 'Link up' : state === 'disconnected' ? 'Disconnected' : 'Recovering');
    for (const b of scenarioGrid.querySelectorAll<HTMLButtonElement>('button[data-scenario]')) {
      const reason = theLab.available(b.dataset.scenario as ChaosScenario);
      b.setAttribute('aria-disabled', String(reason !== null));
      b.dataset.reason = reason ?? '';
    }
    void LINK_COLOR;
  };

  const counterDiff = (run: ScenarioRun) => {
    if (!run.after) return h('p', { class: 'inspect-note', text: 'Waiting for the scenario to settle…' });
    const rows = (Object.keys(COUNTER_LABEL) as (keyof ProcessorCounters)[])
      .map((k) => [k, run.before.counters[k], run.after!.counters[k]] as const)
      .filter(([, a, b]) => a !== b);
    return h(
      'table',
      { class: 'diff mono' },
      h('thead', {}, h('tr', {}, h('th', { text: '' }), h('th', { text: 'Before' }), h('th', { text: 'After' }), h('th', { text: 'Δ' }))),
      h(
        'tbody',
        {},
        ...rows.map(([k, a, b]) => h('tr', {}, h('th', { text: COUNTER_LABEL[k]! }), h('td', { text: String(a) }), h('td', { text: String(b) }), h('td', { class: 'delta', text: `+${b - a}` }))),
        h('tr', { class: run.after.mismatches ? 'changed' : '' }, h('th', { text: 'Wrong candles' }), h('td', { text: String(run.before.mismatches) }), h('td', { text: String(run.after.mismatches) }), h('td', { text: run.after.mismatches ? '!' : '✓' })),
      ),
    );
  };

  const changeTable = (run: ScenarioRun) => {
    const iv = chart.getState().interval;
    const shown = run.changes.slice(-5);
    if (!shown.length) return h('p', { class: 'inspect-note', text: 'No candles changed.' });
    return h(
      'table',
      { class: 'diff mono' },
      h('thead', {}, h('tr', {}, h('th', { text: 'Candle' }), h('th', { text: 'Before C / V' }), h('th', { text: 'After C / V' }))),
      h(
        'tbody',
        {},
        ...shown.map((c) =>
          h(
            'tr',
            { class: c.before ? '' : 'changed' },
            h('th', { text: formatDateTime(c.time, iv.ms).slice(-5) }),
            h('td', { text: c.before ? `${formatPrice(c.before.close, 2)} / ${formatVolume(c.before.volume)}` : 'new' }),
            h('td', { text: c.after ? `${formatPrice(c.after.close, 2)} / ${formatVolume(c.after.volume)}` : '—' }),
          ),
        ),
      ),
    );
  };

  const renderRuns = () => {
    const list = theLab.history.slice(-4).reverse();
    if (!list.length) {
      runs.replaceChildren(h('p', { class: 'inspect-note', text: 'Run a scenario to compare engine state before and after it.' }));
      return;
    }
    runs.replaceChildren(
      ...list.map((run) => {
        const info = SCENARIOS.find((s) => s.id === run.scenario)!;
        return h(
          'article',
          { class: `run run-${run.phase}` },
          h('header', {}, h('strong', { text: `#${run.id} ${run.label}` }), chip(run.phase, run.phase === 'settled' ? '#22d3ee' : run.phase === 'failed' ? '#f97362' : '#f59e0b')),
          run.error ? h('p', { class: 'run-error', text: run.error }) : '',
          ...run.notes.map((n) => h('p', { class: 'run-note', text: n })),
          h('p', { class: 'run-expect', text: `Expected: ${info.expect}` }),
          run.error ? '' : counterDiff(run),
          run.after && run.scenario !== 'duplicate' ? changeTable(run) : '',
        );
      }),
    );
  };

  const renderHealth = () => {
    const c = chart.getCounters();
    const s = theLab.stats;
    const mism = theLab.mismatches();
    setText(clock, `stream time ${new Date(theLab.simNow).toISOString().slice(11, 19)} · 20× speed`);
    health.replaceChildren(
      ...[
        ['Generated', s.generated],
        ['Delivered', s.delivered],
        ['Lost in transit', s.lost],
        ['Queued', theLab.queued],
        ['Accepted', c.accepted],
        ['Duplicates', c.duplicates],
        ['Delayed / reordered', c.late + c.outOfOrder],
        ['Rejected', c.rejected],
        ['Backfilled bars', s.backfilledBars],
        ['Wrong candles', mism],
      ].map(([k, v]) => h('div', { class: `kpi ${k === 'Wrong candles' && Number(v) > 0 ? 'bad' : ''}` }, h('span', { class: 'kpi-label', text: String(k) }), h('span', { class: 'kpi-value mono', text: Number(v).toLocaleString() }))),
    );
    setText(feedStats, s.lastBurstMs !== null ? `last burst ${s.lastBurstMs.toFixed(1)} ms` : '');
  };

  scenarioGrid.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-scenario]');
    if (!b) return;
    if (theLab.available(b.dataset.scenario as ChaosScenario) !== null) return;
    theLab.run(b.dataset.scenario as ChaosScenario);
    if (!theLab.running) theLab.start();
    renderLink(theLab.link);
    renderHealth();
  });
  toggle.addEventListener('click', () => {
    if (theLab.running) theLab.stop();
    else theLab.start();
    setText(toggle, theLab.running ? 'Pause stream' : 'Resume stream');
  });

  let healthTimer: ReturnType<typeof setTimeout> | null = null;
  const offs = [
    theLab.on('delivered', pushFeed),
    theLab.on('run', renderRuns),
    theLab.on('link', renderLink),
    theLab.on('tick', () => {
      if (healthTimer) return;
      healthTimer = setTimeout(() => {
        healthTimer = null;
        renderHealth();
        renderLink(theLab.link);
      }, 250);
    }),
  ];
  renderLink(theLab.link);
  renderRuns();
  renderHealth();

  return {
    root,
    lab: theLab,
    chart,
    recorder,
    show() {
      root.hidden = false;
      theLab.start();
      setText(toggle, 'Pause stream');
    },
    hide() {
      root.hidden = true;
    },
    destroy() {
      for (const off of offs) off();
      for (const off of recorderOffs) off();
      if (healthTimer) clearTimeout(healthTimer);
      theLab.destroy();
      chart.destroy();
      root.remove();
    },
  };
}
