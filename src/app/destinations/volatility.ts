import { formatDateTime, formatPercent, INTERVALS, intervalById, ordinal, type Candle } from '../../core/index.ts';
import { CATALOG, findSymbol } from '../../data/catalog.ts';
import { httpMarketApi } from '../../data/market-api.ts';
import {
  ALERT_TYPES,
  compareFingerprints,
  compareSummaries,
  MEASURES,
  OUTCOME_HORIZONS,
  regimeAgreement,
  summarizeOutcomes,
  VOL_WINDOWS,
  VolatilityMemory,
  type AlertConfig,
  type Fingerprint,
  type MemoryConfig,
  type Regime,
  type RegimeSummary,
  type SimilarMatch,
  type VolDirection,
  type VolLevel,
  type VolMeasure,
} from '../../intelligence/vol-memory.ts';
import { h, setText } from '../dom.ts';
import { handoff, investigate, onHandoff, takeHandoff } from '../handoff.ts';
import { chip, definitionList, section, LEVEL_COLOR } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

const LEVEL_FILL: Record<VolLevel, string> = { low: 'rgba(26, 47, 214, 0.07)', normal: 'rgba(20, 20, 15, 0.08)', high: 'rgba(168, 116, 0, 0.07)', extreme: 'rgba(224, 64, 28, 0.1)' };
const LEVEL_SHORT: Record<VolLevel, string> = { low: 'LOW', normal: 'NORM', high: 'HIGH', extreme: 'EXT' };
const DIRECTION_COLOR: Record<VolDirection, string> = { expanding: '#e0401c', contracting: '#1a2fd6', stable: '#6b6654' };
const TABS = [
  ['regime', 'Regime'],
  ['matches', 'Matches'],
  ['outcomes', 'Outcomes'],
  ['markets', 'Markets'],
  ['alerts', 'Alerts'],
] as const;
type Tab = (typeof TABS)[number][0];

const SETTINGS: readonly (readonly [keyof MemoryConfig, string, number, number, number, string])[] = [
  ['lowPct', 'Low below percentile', 1, 49, 1, 'Readings below this percentile of the lookback are low volatility.'],
  ['highPct', 'High from percentile', 51, 98, 1, 'Readings at or above this percentile are high volatility.'],
  ['extremePct', 'Extreme from percentile', 52, 99.5, 0.5, 'Readings at or above this percentile are extreme volatility.'],
  ['lookback', 'Lookback candles', 20, 20000, 10, 'How many earlier closed candles each reading is ranked against.'],
  ['smoothing', 'Smoothing candles', 1, 50, 1, 'The reading is averaged over this many candles before it is ranked.'],
  ['minDuration', 'Minimum regime candles', 1, 200, 1, 'A new level must hold this many candles in a row before the regime changes.'],
  ['hysteresis', 'Threshold margin (points)', 0, 15, 0.5, 'How far past a threshold the percentile must go before the level changes.'],
  ['rateSpan', 'Rate span candles', 1, 200, 1, 'The rate of change compares the reading with this many candles earlier.'],
  ['rateThreshold', 'Expanding/contracting at %', 1, 500, 1, 'A rate of change at or beyond this counts as expanding or contracting.'],
];

const ALERT_SETTINGS: readonly (readonly [Exclude<keyof AlertConfig, 'enabled'>, string, number, number, number])[] = [
  ['cooldownBars', 'Cooldown candles per alert type', 0, 500, 1],
  ['rapidRate', 'Rapid expansion at % rise', 5, 500, 5],
  ['contractionRate', 'Significant contraction at % fall', 5, 95, 5],
  ['unusualPct', 'Unusual beyond percentile', 90, 99.9, 0.1],
];

interface CompareRow {
  readonly key: string;
  readonly symbol: string;
  readonly intervalId: string;
  status: 'loading' | 'ready' | 'error';
  bars: readonly Candle[];
  fetchedAt: number;
  error: string;
  memory: VolatilityMemory | null;
  memoryKey: string;
}

function pct(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : formatPercent(v, digits);
}

function vol(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(3)}%`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function peerOf(symbol: string): string | null {
  const pairs: Record<string, string> = { 'BTC/USD': 'ETH/USD', 'ETH/USD': 'BTC/USD', 'XAU/USD': 'EUR/USD', 'EUR/USD': 'XAU/USD', AAPL: 'NVDA', NVDA: 'AAPL' };
  if (pairs[symbol]) return pairs[symbol];
  const meta = findSymbol(symbol);
  return CATALOG.find((m) => m.symbol !== symbol && m.kind === meta?.kind)?.symbol ?? null;
}

export const volatilityDestination: WorkspaceDestination = {
  id: 'volatility',
  label: 'Volatility Memory',
  short: 'Volatility',
  icon: 'M3 12h3l3-8 4 16 3-8h5',
  description: 'Volatility regimes, their history, similar past conditions and what followed them.',
  mount(ws) {
    const api = httpMarketApi();
    const abort = new AbortController();
    let tab: Tab = 'regime';
    let selectedRegime: string | null = null;
    let selectedMatch: number | null = null;
    let horizon = 10;
    let minScore = 60;
    let compareRows: CompareRow[] = [];
    let compareVersion = 0;
    let lastKey = '';
    let lastStudyKey = '';
    let seenAlerts = ws.alerts.alerts.length ? ws.alerts.alerts[0].id : 0;
    let destroyed = false;

    const measureSelect = h('select', { class: 'vm-select', 'aria-label': 'Volatility measure' }, ...MEASURES.map((m) => h('option', { value: m.id, text: m.label })));
    const windowSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Measurement window in candles' });
    for (const w of VOL_WINDOWS) windowSeg.append(h('button', { type: 'button', role: 'radio', 'data-window': w, 'aria-checked': 'false', text: String(w), title: `Measure over ${w} candles` }));
    const big = h('div', { class: 'vol-big mono' });
    const regimeChips = h('div', { class: 'vol-regime' });
    const gauge = h('div', { class: 'gauge', role: 'meter', 'aria-label': 'Volatility percentile', 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('span', { class: 'gauge-needle' }));
    const nowNote = h('p', { class: 'inspect-note vm-now-note' });
    const tabSeg = h('div', { class: 'seg vm-tabs', role: 'tablist', 'aria-label': 'Volatility Memory sections' });
    for (const [id, label] of TABS) tabSeg.append(h('button', { type: 'button', role: 'tab', 'data-tab': id, 'aria-selected': 'false', 'aria-checked': 'false', text: label }));
    const body = h('div', { class: 'vm-body', role: 'tabpanel' });
    const live = h('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
    ws.slots.panel.append(
      section('Volatility now', h('div', { class: 'row vm-controls' }, measureSelect, windowSeg), h('div', { class: 'vol-head' }, big, regimeChips), gauge, h('div', { class: 'gauge-scale mono' }, h('span', { text: '0' }), h('span', { text: 'percentile of earlier candles' }), h('span', { text: '100' })), nowNote),
      h('div', { class: 'vm-tabbar' }, tabSeg),
      body,
      live,
    );
    const strip = h('div', { class: 'regime-strip vm-strip', role: 'listbox', 'aria-label': 'Volatility regimes over the loaded history. Use the arrow keys to move between regimes.' });
    const stripInfo = h('span', { class: 'vm-strip-info mono' });
    ws.slots.timeline.append(h('div', { class: 'strip-wrap' }, h('div', { class: 'strip-legend' }, ...(['low', 'normal', 'high', 'extreme'] as const).map((l) => chip(l, LEVEL_COLOR[l])), h('span', { class: 'vm-mark-key', text: '▲ significant transition' }), stripInfo), strip));
    ws.slots.timeline.hidden = false;

    const m = ws.memory;
    const iv = () => ws.interval();
    const when = (t: number) => formatDateTime(t, iv().ms);
    const here = () => ({ stream: 'market' as const, symbol: ws.meta().symbol, interval: iv().id });

    const focusRange = (from: number, to: number, select: number) => {
      const candles = ws.chart.getAllCandles();
      if (!candles.length) return;
      const pad = (to - from) * 0.5 + iv().ms * 12;
      ws.chart.setVisibleRange(Math.max(candles[0].time, from - pad), to + pad);
      ws.chart.select(select);
    };

    const selectRegime = (r: Regime, focus: boolean) => {
      selectedRegime = r.id;
      if (focus) focusRange(r.from, r.to, r.to);
      render(true);
    };

    const applyChart = () => {
      const c = m.config;
      const measure = MEASURES.find((x) => x.id === c.measure)!;
      const th = m.thresholds();
      const key = `${m.revision}|${m.stats.total}|${selectedRegime}|${selectedMatch}`;
      ws.chart.setStudy({
        label: `${measure.label} · ${c.window} candles · % per candle`,
        color: '#a0237a',
        values: m.series(),
        bands: th
          ? [
              { value: th.extreme, label: 'extreme', color: 'rgba(224, 64, 28, 0.65)' },
              { value: th.high, label: 'high', color: 'rgba(168, 116, 0, 0.6)' },
              { value: th.low, label: 'low', color: 'rgba(26, 47, 214, 0.6)' },
            ]
          : [],
        format: (v) => `${v.toFixed(3)}%`,
      });
      if (key === lastStudyKey) return;
      lastStudyKey = key;
      const regions = m
        .regimes()
        .filter((r) => r.level !== 'normal' || r.id === selectedRegime)
        .map((r) => ({ from: r.from, to: r.to, color: r.id === selectedRegime ? LEVEL_FILL[r.level].replace(/[\d.]+\)$/, '0.2)') : LEVEL_FILL[r.level], label: LEVEL_SHORT[r.level] }));
      const match = selectedMatch !== null ? m.findSimilar({ minScore, limit: 12 }).matches.find((x) => x.time === selectedMatch) : null;
      if (match) regions.push({ from: match.from, to: match.time, color: 'rgba(160, 35, 122, 0.18)', label: 'MATCH' });
      ws.chart.setOverlays({ regions });
    };

    const fingerprintRows = (now: Fingerprint, other: Fingerprint | null) =>
      h(
        'div',
        { class: 'vm-fp' },
        ...now.axes.map((a, i) => {
          const bar = h('span', { class: 'vm-fp-bar' }, h('span', { class: 'vm-fp-fill' }));
          (bar.firstElementChild as HTMLElement).style.width = `${a.value}%`;
          if (other) {
            const mark = h('span', { class: 'vm-fp-mark' });
            mark.style.left = `${other.axes[i].value}%`;
            bar.append(mark);
          }
          return h('div', { class: 'vm-fp-row', title: a.hint }, h('span', { class: 'vm-fp-label', text: a.label }), bar, h('span', { class: 'vm-fp-val mono', text: other ? `${a.value.toFixed(0)} · ${other.axes[i].value.toFixed(0)}` : a.value.toFixed(0) }), h('span', { class: 'vm-fp-reading', text: other ? `now ${a.reading}; then ${other.axes[i].reading}` : a.reading }));
        }),
      );

    const regimeDetails = (r: Regime) => {
      const open = h('button', { type: 'button', class: 'btn', text: 'Investigate this regime in Flight Recorder', title: 'Open the Flight Recorder filtered to this regime’s market-time range' });
      open.addEventListener('click', () => investigate({ ...here(), from: r.from, to: r.to + iv().ms - 1 }));
      const replay = h('button', { type: 'button', class: 'btn', text: 'Replay this regime in Time Machine' });
      replay.addEventListener('click', () => handoff('time-machine', { ...here(), from: r.from, to: r.to }));
      const show = h('button', { type: 'button', class: 'btn', text: 'Show on chart' });
      show.addEventListener('click', () => focusRange(r.from, r.to, r.to));
      return h(
        'div',
        { class: 'vm-regime-detail' },
        h('div', { class: 'vm-detail-head' }, chip(`${r.level} volatility`, LEVEL_COLOR[r.level]), r.ongoing ? chip('current', '#1a2fd6') : '', r.significant ? chip('significant transition', '#a0237a') : ''),
        definitionList([
          ['Started', when(r.from)],
          [r.ongoing ? 'Latest closed candle' : 'Ended', when(r.to)],
          ['Confirmed', when(r.confirmedAt)],
          ['Duration', plural(r.bars, 'candle')],
          ['Entered from', r.previous ? `${r.previous} volatility` : 'start of measurement'],
          ['Maximum volatility', vol(r.maxVol)],
          ['Minimum volatility', vol(r.minVol)],
          ['Average percentile', Number.isFinite(r.avgPercentile) ? ordinal(r.avgPercentile) : '—'],
          ['Price movement', pct(r.priceMovePct)],
          ['High-to-low range', Number.isFinite(r.priceRangePct) ? `${r.priceRangePct.toFixed(2)}%` : '—'],
          ['Candles expanding', String(r.expandingBars)],
          ['Candles contracting', String(r.contractingBars)],
        ]),
        h('div', { class: 'vm-actions' }, show, open, replay),
      );
    };

    const settingsBlock = () => {
      const c = m.config;
      const grid = h('div', { class: 'vm-settings' });
      for (const [key, label, min, max, step, hint] of SETTINGS) {
        const input = h('input', { type: 'number', min, max, step, value: String(c[key]), 'aria-label': label });
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          m.configure({ [key]: v } as Partial<MemoryConfig>);
          ws.syncMemory();
          render(true);
        });
        grid.append(h('label', { title: hint }, h('span', { text: label }), input));
      }
      const reset = h('button', { type: 'button', class: 'btn', text: 'Restore default thresholds' });
      reset.addEventListener('click', () => {
        m.configure({ lowPct: 20, highPct: 80, extremePct: 95, lookback: 500, smoothing: 3, minDuration: 5, hysteresis: 3, rateSpan: 5, rateThreshold: 15 });
        ws.syncMemory();
        render(true);
      });
      return h('details', { class: 'chaos-details vm-details', 'data-keep': 'settings' }, h('summary', { text: 'Classification settings' }), grid, reset);
    };

    const regimeTab = () => {
      const s = m.current();
      const sum = m.summary();
      const out: (Node | string)[] = [];
      const idx = m.targetIndex;
      const c = m.config;
      const selected = m.regimes().find((r) => r.id === selectedRegime) ?? null;
      if (selected) out.push(section('Selected regime', regimeDetails(selected)));
      out.push(section('What it means', h('div', { class: 'explain' }, ...m.explain().map((t) => h('p', { text: t })))));
      if (s) {
        out.push(
          section(
            'Measurements',
            definitionList([
              ...MEASURES.map((x) => [`${x.label} (${c.window})`, vol(m.valueAt(idx, x.id, c.window))] as const),
              [`Same measure over ${c.longWindow}`, vol(s.longValue)],
              ['Short ÷ long', s.ratio !== null ? `${s.ratio.toFixed(2)}×` : '—'],
              ['Range ÷ longer average', s.rangeRatio !== null ? `${s.rangeRatio.toFixed(2)}×` : '—'],
              [`Rate of change (${c.rateSpan} candles)`, s.rate !== null ? formatPercent(s.rate, 0) : '—'],
              ['Percentile', `${ordinal(s.percentile)} of ${s.sample}`],
              ['Annualized σ', sum.annualized !== null ? `${sum.annualized.toFixed(1)}%` : '—'],
            ]),
            h('p', { class: 'inspect-note', text: MEASURES.find((x) => x.id === c.measure)!.definition }),
          ),
        );
        const fp = m.fingerprint();
        if (fp) out.push(section('Volatility fingerprint', fingerprintRows(fp, null), h('p', { class: 'inspect-note', text: 'Six characteristics of the current state, each from 0 to 100. Hover a row for what it measures. The Matches tab compares this fingerprint with each earlier period.' })));
      }
      const recent = m.regimes().slice(-12).reverse();
      out.push(
        section(
          'Regime history',
          h(
            'ol',
            { class: 'item-list' },
            ...(recent.length
              ? recent.map((r) => {
                  const b = h('button', { type: 'button', class: 'item', 'aria-pressed': String(r.id === selectedRegime) }, h('span', { class: 'vm-item-head' }, chip(r.level, LEVEL_COLOR[r.level]), r.ongoing ? h('span', { class: 'muted', text: 'current' }) : '', h('span', { class: 'item-title mono', text: when(r.from) })), h('span', { class: 'item-sub', text: `${plural(r.bars, 'candle')} · vol ${vol(r.minVol)} to ${vol(r.maxVol)} · price ${pct(r.priceMovePct)}` }));
                  b.addEventListener('click', () => selectRegime(r, true));
                  return h('li', {}, b);
                })
              : [h('li', { class: 'empty', text: sum.reason ?? 'No regimes measured yet.' })]),
          ),
        ),
      );
      out.push(section('Settings', settingsBlock()));
      return out;
    };

    const matchDetail = (match: SimilarMatch) => {
      const now = m.fingerprint();
      const then = m.fingerprint(match.index);
      const cmp = now && then ? compareFingerprints(now, then) : null;
      const show = h('button', { type: 'button', class: 'btn', text: 'Show on chart' });
      show.addEventListener('click', () => focusRange(match.from, match.time + 50 * iv().ms, match.time));
      const open = h('button', { type: 'button', class: 'btn', text: 'Investigate in Flight Recorder' });
      open.addEventListener('click', () => investigate({ ...here(), from: match.from, to: match.time + iv().ms - 1 }));
      const replay = h('button', { type: 'button', class: 'btn', text: 'Replay this period in Time Machine' });
      replay.addEventListener('click', () => handoff('time-machine', { ...here(), from: match.from, to: match.time }));
      return h(
        'div',
        { class: 'vm-match-detail' },
        h('p', { class: 'vm-sub-title', text: 'How the score is built' }),
        h(
          'table',
          { class: 'diff mono vm-table' },
          h('thead', {}, h('tr', {}, h('th', { text: 'Measure' }), h('th', { text: 'Now' }), h('th', { text: 'Then' }), h('th', { text: 'Match' }), h('th', { text: 'Wt' }))),
          h('tbody', {}, ...match.components.map((c) => h('tr', { title: c.note ?? '' }, h('td', { text: c.label }), h('td', { text: c.current }), h('td', { text: c.match }), h('td', { text: c.similarity === null ? 'not used' : `${(c.similarity * 100).toFixed(0)}%` }), h('td', { text: c.similarity === null ? '—' : String(c.weight) })))),
        ),
        h('p', { class: 'inspect-note', text: 'The score is the weighted average of the Match column. It uses only candles up to the end of each window.' }),
        cmp && now && then ? h('p', { class: 'vm-sub-title', text: `Fingerprint · bar is now, marker is then · ${cmp.similarity.toFixed(0)}% alike` }) : '',
        cmp && now && then ? fingerprintRows(now, then) : '',
        cmp ? h('p', { class: 'inspect-note', text: `Closest on ${cmp.closest.join(' and ').toLowerCase()}.${cmp.furthest.length ? ` Differs most on ${cmp.furthest.join(' and ').toLowerCase()}.` : ''}` }) : '',
        h('p', { class: 'vm-sub-title', text: 'What followed (not used in the score)' }),
        h(
          'table',
          { class: 'diff mono vm-table' },
          h('thead', {}, h('tr', {}, h('th', { text: 'Candles' }), h('th', { text: 'Return' }), h('th', { text: 'Best' }), h('th', { text: 'Worst' }), h('th', { text: 'Volatility' }))),
          h(
            'tbody',
            {},
            ...OUTCOME_HORIZONS.map((hz, i) => {
              const o = match.outcomes[i];
              return o
                ? h('tr', { title: o.gaps ? 'This period contains a missing interval' : '' }, h('td', { text: `${hz}${o.gaps ? ' *' : ''}` }), h('td', { text: pct(o.returnPct) }), h('td', { text: pct(o.mfePct) }), h('td', { text: pct(o.maePct) }), h('td', { text: o.volOutcome ? `${o.volOutcome} ${pct(o.volChangePct, 0)}` : '—' }))
                : h('tr', {}, h('td', { text: String(hz) }), h('td', { colspan: 4, class: 'vm-incomplete', text: 'incomplete: not enough candles yet' }));
            }),
          ),
        ),
        h('div', { class: 'vm-actions' }, show, open, replay),
      );
    };

    const matchesTab = () => {
      const res = m.findSimilar({ minScore, limit: 12 });
      const slider = h('input', { type: 'range', min: 40, max: 90, step: 5, value: String(minScore), 'aria-label': 'Minimum similarity score' });
      const sliderLabel = h('span', { class: 'mono', text: `${minScore}%` });
      slider.addEventListener('input', () => setText(sliderLabel, `${slider.value}%`));
      slider.addEventListener('change', () => {
        minScore = Number(slider.value);
        render(true);
      });
      const meta = ws.meta();
      const head = section(
        'Similar past conditions',
        h('p', { class: 'inspect-note', text: res.targetTime ? `Comparing the ${m.config.window} candles ending ${when(res.targetTime)} on ${meta.symbol} ${iv().label} with ${plural(res.considered, 'earlier window')}. Volume is ${res.volumeUsed ? 'included' : 'left out because the provider does not supply it'}.` : (res.reason ?? '') }),
        h('label', { class: 'vm-slider' }, h('span', { text: 'Minimum similarity' }), slider, sliderLabel),
      );
      const list = h(
        'ol',
        { class: 'item-list' },
        ...(res.matches.length
          ? res.matches.map((match) => {
              const active = selectedMatch === match.time;
              const b = h(
                'button',
                { type: 'button', class: 'item', 'aria-expanded': String(active) },
                h('span', { class: 'vm-item-head' }, h('span', { class: 'vm-score mono', text: `${match.score.toFixed(0)}%` }), chip(match.level, LEVEL_COLOR[match.level]), chip(match.direction, DIRECTION_COLOR[match.direction]), h('span', { class: 'item-title mono', text: when(match.time) })),
                h('span', { class: 'item-sub', text: match.matching.length ? `Matches on ${match.matching.join(', ').toLowerCase()}` : 'No single characteristic matches closely' }),
              );
              b.addEventListener('click', () => {
                selectedMatch = active ? null : match.time;
                if (!active) focusRange(match.from, match.time + 20 * iv().ms, match.time);
                render(true);
              });
              return h('li', {}, b, active ? matchDetail(match) : '');
            })
          : [h('li', { class: 'empty', text: res.reason ?? 'No matches.' })]),
      );
      return [head, h('section', { class: 'panel' }, list)];
    };

    const outcomesTab = () => {
      const res = m.findSimilar({ minScore, limit: 12 });
      const o = summarizeOutcomes(res.matches, horizon);
      const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Outcome horizon in candles' }, ...OUTCOME_HORIZONS.map((hz) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(hz === horizon), text: `${hz}`, title: `${hz} candles after each match` })));
      seg.addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest('button');
        if (!b) return;
        horizon = Number(b.textContent);
        render(true);
      });
      const out: (Node | string)[] = [section('What followed similar conditions', h('div', { class: 'row vm-controls' }, h('span', { class: 'muted', text: 'Candles afterwards' }), seg), h('p', { class: o.sufficient ? 'inspect-note' : 'vm-warning', text: o.note }))];
      if (o.n > 0) {
        out.push(
          section(
            `After ${horizon} candles`,
            definitionList([
              ['Matches found', String(o.matches)],
              ['With a complete outcome', String(o.n)],
              ['Price ended higher', String(o.positive)],
              ['Price ended lower', String(o.negative)],
              ...(o.flat ? ([['Unchanged', String(o.flat)]] as [string, string][]) : []),
              ['Median return', o.sufficient ? pct(o.median) : 'too few'],
              ['Average return', o.sufficient ? pct(o.mean) : 'too few'],
              ['Middle half of returns', o.sufficient ? `${pct(o.q1)} to ${pct(o.q3)}` : 'too few'],
              ['Lowest to highest return', `${pct(o.min)} to ${pct(o.max)}`],
              ['Share higher, 95% range', o.positiveShare ? `${o.positiveShare[0].toFixed(0)}% to ${o.positiveShare[1].toFixed(0)}%` : 'too few'],
              ['Largest favourable move', pct(o.bestMfe)],
              ['Median favourable move', o.sufficient ? pct(o.medianMfe) : 'too few'],
              ['Largest adverse move', pct(o.worstMae)],
              ['Median adverse move', o.sufficient ? pct(o.medianMae) : 'too few'],
              ['Volatility expanded after', `${o.expanded} of ${o.n}`],
              ['Volatility contracted after', `${o.contracted} of ${o.n}`],
              ['Volatility little changed', `${o.unchanged} of ${o.n}`],
            ]),
          ),
        );
        if (o.bins.length) {
          const peak = Math.max(...o.bins.map((b) => b.count), 1);
          out.push(
            section(
              'Distribution of returns',
              h(
                'div',
                { class: 'vm-hist', role: 'img', 'aria-label': `Histogram of ${o.n} returns after ${horizon} candles` },
                ...o.bins.map((b) => {
                  const bar = h('span', { class: `vm-hist-bar ${b.to <= 0 ? 'neg' : 'pos'}`, title: `${pct(b.from)} to ${pct(b.to)}: ${plural(b.count, 'match')}` });
                  bar.style.height = `${(b.count / peak) * 100}%`;
                  return h('span', { class: 'vm-hist-col' }, h('span', { class: 'vm-hist-n mono', text: b.count ? String(b.count) : '' }), bar);
                }),
              ),
              h('div', { class: 'gauge-scale mono' }, h('span', { text: pct(o.bins[0].from) }), h('span', { text: '0' }), h('span', { text: pct(o.bins[o.bins.length - 1].to) })),
            ),
          );
        }
        const idx = OUTCOME_HORIZONS.indexOf(horizon);
        out.push(
          section(
            'Each match',
            h(
              'table',
              { class: 'diff mono vm-table' },
              h('thead', {}, h('tr', {}, h('th', { text: 'Match' }), h('th', { text: 'Score' }), h('th', { text: 'Return' }), h('th', { text: 'Best' }), h('th', { text: 'Worst' }))),
              h(
                'tbody',
                {},
                ...res.matches.map((match) => {
                  const r = match.outcomes[idx];
                  return h('tr', {}, h('td', { text: when(match.time) }), h('td', { text: `${match.score.toFixed(0)}%` }), ...(r ? [h('td', { text: pct(r.returnPct) }), h('td', { text: pct(r.mfePct) }), h('td', { text: pct(r.maePct) })] : [h('td', { colspan: 3, class: 'vm-incomplete', text: 'incomplete' })]));
                }),
              ),
            ),
          ),
        );
      }
      out.push(h('section', { class: 'panel' }, h('p', { class: 'inspect-note', text: 'These are descriptions of loaded history, measured from the close of each matched window. They are not predictions or recommendations.' })));
      return out;
    };

    const rowMemory = (row: CompareRow): VolatilityMemory | null => {
      if (row.status !== 'ready') return null;
      const c = m.config;
      const at = ws.asOf();
      const key = `${c.measure}|${c.window}|${c.lowPct}|${c.highPct}|${c.extremePct}|${c.lookback}|${c.smoothing}|${c.minDuration}|${c.hysteresis}|${c.rateSpan}|${c.rateThreshold}|${at}`;
      if (!row.memory || row.memoryKey !== key) {
        const meta = findSymbol(row.symbol);
        row.memory = new VolatilityMemory({ ...c, intervalMs: intervalById(row.intervalId).ms, session: meta?.session ?? 'continuous' });
        if (at === null) row.memory.update(row.bars, row.fetchedAt);
        else row.memory.update(row.bars.filter((b) => b.time <= at));
        row.memoryKey = key;
      }
      return row.memory;
    };

    const addCompare = (symbol: string, intervalId: string) => {
      const key = `${symbol}|${intervalId}`;
      if (symbol === ws.meta().symbol && intervalId === iv().id) return;
      const existing = compareRows.find((r) => r.key === key);
      if (existing && (existing.status === 'loading' || Date.now() - existing.fetchedAt < 60_000)) return;
      const row: CompareRow = existing ?? { key, symbol, intervalId, status: 'loading', bars: [], fetchedAt: 0, error: '', memory: null, memoryKey: '' };
      row.status = 'loading';
      if (!existing) compareRows = [...compareRows, row].slice(-6);
      compareVersion++;
      render(true);
      api
        .history(symbol, intervalId, 600, abort.signal)
        .then((payload) => {
          row.bars = payload.bars.slice().sort((a, b) => a.time - b.time);
          row.fetchedAt = Date.now();
          row.status = 'ready';
          row.memory = null;
        })
        .catch((err: Error) => {
          if (err.name === 'AbortError') return;
          row.status = 'error';
          row.error = err.message || 'Could not load this market.';
        })
        .finally(() => {
          if (destroyed) return;
          compareVersion++;
          render(true);
        });
    };

    const summaryLine = (s: RegimeSummary) => (s.ready ? `${ordinal(s.percentile!)} pct · ${s.direction} · annualized σ ${s.annualized !== null ? `${s.annualized.toFixed(1)}%` : '—'} · ${plural(s.barsInRegime!, 'candle')} in regime` : (s.reason ?? 'Not enough data'));

    const marketsTab = () => {
      const meta = ws.meta();
      const here = m.summary();
      const symbolSel = h('select', { class: 'vm-select', 'aria-label': 'Market to compare' }, ...CATALOG.map((c) => h('option', { value: c.symbol, text: c.symbol })));
      const intervalSel = h('select', { class: 'vm-select', 'aria-label': 'Timeframe to compare' }, ...INTERVALS.map((i) => h('option', { value: i.id, text: i.label })));
      const peer = peerOf(meta.symbol);
      symbolSel.value = peer ?? meta.symbol;
      intervalSel.value = iv().id;
      const add = h('button', { type: 'button', class: 'btn', text: 'Compare' });
      add.addEventListener('click', () => addCompare(symbolSel.value, intervalSel.value));
      const quick = h('div', { class: 'vm-quick' });
      const suggestions: [string, string][] = [];
      if (peer) suggestions.push([peer, iv().id]);
      for (const id of ['15min', '1h', '1day']) if (id !== iv().id) suggestions.push([meta.symbol, id]);
      for (const [sym, id] of suggestions) {
        const b = h('button', { type: 'button', class: 'btn', text: `${sym} ${intervalById(id).label}` });
        b.addEventListener('click', () => addCompare(sym, id));
        quick.append(b);
      }
      const rows = compareRows.map((row) => {
        const remove = h('button', { type: 'button', class: 'vm-x', 'aria-label': `Remove ${row.symbol} ${intervalById(row.intervalId).label}`, text: '×' });
        remove.addEventListener('click', () => {
          compareRows = compareRows.filter((r) => r !== row);
          compareVersion++;
          render(true);
        });
        const title = h('span', { class: 'item-title mono', text: `${row.symbol} · ${intervalById(row.intervalId).label}` });
        if (row.status === 'loading') return h('li', { class: 'vm-cmp' }, h('div', { class: 'vm-item-head' }, title, h('span', { class: 'muted', text: 'loading…' }), remove));
        if (row.status === 'error') return h('li', { class: 'vm-cmp' }, h('div', { class: 'vm-item-head' }, title, chip('unavailable', '#e0401c'), remove), h('p', { class: 'item-sub', text: row.error }));
        const mem = rowMemory(row)!;
        const s = mem.summary();
        const cmp = compareSummaries(here, s);
        const agree = regimeAgreement(m, mem);
        const regimes = mem.regimes();
        const latest = regimes[regimes.length - 1];
        const replayRow = h('button', { type: 'button', class: 'btn', text: `Replay its ${latest?.level ?? ''} regime in Time Machine`, title: `Switches the workspace to ${row.symbol} ${intervalById(row.intervalId).label}` });
        if (latest) replayRow.addEventListener('click', () => handoff('time-machine', { stream: 'market', symbol: row.symbol, interval: row.intervalId, from: latest.from, to: latest.to }));
        const volumeMissing = row.bars.length > 0 && row.bars.every((b) => b.volume === null);
        return h(
          'li',
          { class: 'vm-cmp' },
          h('div', { class: 'vm-item-head' }, title, s.ready ? chip(s.level!, LEVEL_COLOR[s.level!]) : chip('insufficient', '#6b6654'), remove),
          h('p', { class: 'item-sub', text: summaryLine(s) }),
          h('p', { class: 'vm-verdict', text: cmp.verdict }),
          latest ? h('div', { class: 'vm-actions' }, replayRow) : '',
          h('p', { class: 'item-sub', text: [agree ? `Same regime on ${agree.share.toFixed(0)}% of ${plural(agree.shared, 'shared candle')}.` : row.intervalId === iv().id ? 'No shared candle times to compare candle by candle.' : 'Different timeframe: compared by percentile and annualized σ only.', `${plural(s.candles, 'candle')} loaded${s.gaps ? `, ${plural(s.gaps, 'missing interval')} excluded` : ''}.`, volumeMissing ? 'Volume not provided.' : ''].filter(Boolean).join(' ') }),
        );
      });
      return [
        section('Compare markets and timeframes', h('p', { class: 'inspect-note', text: `Each market is ranked against its own history, so percentiles and regimes are comparable across prices, sessions and timeframes. Annualized σ uses each market’s own trading calendar.` }), h('div', { class: 'row vm-controls' }, symbolSel, intervalSel, add), quick),
        section(`${meta.symbol} · ${iv().label} (this chart)`, h('div', { class: 'vm-item-head' }, here.ready ? chip(here.level!, LEVEL_COLOR[here.level!]) : chip('insufficient', '#6b6654')), h('p', { class: 'item-sub', text: summaryLine(here) })),
        h('section', { class: 'panel' }, h('ol', { class: 'item-list' }, ...(rows.length ? rows : [h('li', { class: 'empty', text: 'Pick a market or timeframe above. Each comparison loads 600 candles from the data provider.' })]))),
      ];
    };

    const alertsTab = () => {
      const c = ws.alerts.config;
      const toggles = h('div', { class: 'vm-toggles' });
      for (const t of ALERT_TYPES) {
        const box = h('input', { type: 'checkbox' });
        box.checked = c.enabled[t.id];
        box.addEventListener('change', () => {
          ws.alerts.configure({ enabled: { ...ws.alerts.config.enabled, [t.id]: box.checked } });
          render(true);
        });
        toggles.append(h('label', { class: 'vm-toggle' }, box, h('span', {}, h('strong', { text: t.label }), h('span', { class: 'item-sub', text: t.description }))));
      }
      const grid = h('div', { class: 'vm-settings' });
      for (const [key, label, min, max, step] of ALERT_SETTINGS) {
        const input = h('input', { type: 'number', min, max, step, value: String(c[key]), 'aria-label': label });
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          ws.alerts.configure({ [key]: Math.min(max, Math.max(min, v)) } as Partial<AlertConfig>);
          render(true);
        });
        grid.append(h('label', {}, h('span', { text: label }), input));
      }
      const clear = h('button', { type: 'button', class: 'btn', text: 'Clear alerts' });
      clear.disabled = !ws.alerts.alerts.length;
      clear.addEventListener('click', () => {
        ws.alerts.dismiss();
        render(true);
      });
      const log = ws.alerts.alerts.map((a) => {
        const b = h('button', { type: 'button', class: 'item' }, h('span', { class: 'vm-item-head' }, chip(a.level, LEVEL_COLOR[a.level]), h('span', { class: 'item-title', text: a.title })), h('span', { class: 'item-sub mono', text: when(a.time) }), h('span', { class: 'item-sub', text: a.detail }));
        b.addEventListener('click', () => {
          const r = m.regimeAt(a.time);
          if (r) selectedRegime = r.id;
          focusRange(a.time - 20 * iv().ms, a.time, a.time);
          render(true);
        });
        return h('li', {}, b);
      });
      return [
        section('Alert log', h('ol', { class: 'item-list' }, ...(log.length ? log : [h('li', { class: 'empty', text: 'No alerts yet. Alerts are raised only for candles that close while this market is open in NEXUS, never for loaded history.' })])), clear),
        section('Triggers', toggles),
        section('Limits', grid, h('p', { class: 'inspect-note', text: 'After an alert fires, the same type stays quiet for the cooldown. Alerts appear only inside NEXUS and reset when the market or timeframe changes.' })),
      ];
    };

    const renderStrip = () => {
      const regimes = m.regimes();
      const total = Math.max(1, m.size);
      strip.replaceChildren(
        ...regimes.map((r) => {
          const seg = h('button', { type: 'button', class: 'strip-seg vm-seg', role: 'option', 'aria-selected': String(r.id === selectedRegime), 'data-id': r.id, tabindex: r.id === selectedRegime || (!selectedRegime && r.ongoing) ? 0 : -1, title: `${r.level} volatility · ${when(r.from)} · ${plural(r.bars, 'candle')} · price ${pct(r.priceMovePct)}`, 'aria-label': `${r.level} volatility from ${when(r.from)}, ${plural(r.bars, 'candle')}${r.significant ? ', significant transition' : ''}` });
          seg.style.left = `${(r.startIndex / total) * 100}%`;
          seg.style.width = `max(3px, ${(r.bars / total) * 100}%)`;
          seg.style.background = LEVEL_COLOR[r.level];
          if (r.significant) seg.append(h('span', { class: 'vm-mark', 'aria-hidden': 'true', text: '▲' }));
          return seg;
        }),
      );
      const sel = regimes.find((r) => r.id === selectedRegime);
      setText(stripInfo, sel ? `${sel.level} · ${when(sel.from)} → ${when(sel.to)} · ${plural(sel.bars, 'candle')}` : regimes.length ? `${plural(regimes.length, 'regime')} in ${plural(m.size, 'candle')}` : '');
    };

    const renderHead = () => {
      const c = m.config;
      const s = m.current();
      measureSelect.value = c.measure;
      for (const b of windowSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(Number(b.dataset.window) === c.window));
      setText(big, s ? `${s.value.toFixed(3)}%` : '—');
      regimeChips.replaceChildren(...(s ? [chip(`${s.level} volatility`, LEVEL_COLOR[s.level]), chip(s.direction, DIRECTION_COLOR[s.direction]), s.pending ? chip(`transition → ${s.pending.level} ${s.pending.bars}/${s.pending.needed}`, '#a0237a') : ''] : [chip('insufficient history', '#6b6654')]));
      gauge.style.background = `linear-gradient(90deg, rgba(26, 47, 214, 0.5) 0 ${c.lowPct}%, #cfc8b5 ${c.lowPct}% ${c.highPct}%, rgba(168, 116, 0, 0.55) ${c.highPct}% ${c.extremePct}%, rgba(224, 64, 28, 0.7) ${c.extremePct}%)`;
      gauge.style.setProperty('--needle', `${s ? s.percentile : 0}%`);
      gauge.setAttribute('aria-valuenow', String(Math.round(s?.percentile ?? 0)));
      setText(nowNote, s ? `${ordinal(s.percentile)} percentile · ${plural(s.barsInRegime, 'candle')} in this regime · as of ${when(s.time)}` : (m.summary().reason ?? ''));
      const unseen = ws.alerts.alerts.filter((a) => a.id > seenAlerts).length;
      for (const b of tabSeg.querySelectorAll<HTMLButtonElement>('button')) {
        const on = b.dataset.tab === tab;
        b.setAttribute('aria-selected', String(on));
        b.setAttribute('aria-checked', String(on));
        if (b.dataset.tab === 'alerts') b.textContent = unseen && tab !== 'alerts' ? `Alerts (${unseen})` : 'Alerts';
      }
    };

    function render(force = false): void {
      if (destroyed) return;
      applyChart();
      const newest = ws.alerts.alerts[0]?.id ?? 0;
      if (tab === 'alerts') seenAlerts = newest;
      const key = `${m.revision}|${tab}|${selectedRegime}|${selectedMatch}|${horizon}|${minScore}|${compareVersion}|${newest}|${ws.alerts.alerts.length}|${ws.meta().symbol}|${iv().id}`;
      if (!force && key === lastKey) return;
      lastKey = key;
      if (selectedRegime && !m.regimes().some((r) => r.id === selectedRegime)) selectedRegime = null;
      renderHead();
      renderStrip();
      const active = document.activeElement;
      if (!force && active instanceof HTMLElement && body.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) return;
      const openDetails = new Set([...body.querySelectorAll<HTMLDetailsElement>('details[data-keep]')].filter((d) => d.open).map((d) => d.dataset.keep));
      const scroll = body.scrollTop;
      const content = tab === 'regime' ? regimeTab() : tab === 'matches' ? matchesTab() : tab === 'outcomes' ? outcomesTab() : tab === 'markets' ? marketsTab() : alertsTab();
      body.replaceChildren(...content);
      for (const d of body.querySelectorAll<HTMLDetailsElement>('details[data-keep]')) if (openDetails.has(d.dataset.keep)) d.open = true;
      body.scrollTop = scroll;
    }

    const sync = () => {
      const fired = ws.syncMemory();
      if (fired.length) setText(live, fired.map((a) => `${a.title}. ${a.detail}`).join(' '));
    };

    measureSelect.addEventListener('change', () => {
      m.configure({ measure: measureSelect.value as VolMeasure });
      selectedMatch = null;
      sync();
      render(true);
    });
    windowSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-window]');
      if (!b) return;
      const w = Number(b.dataset.window);
      m.configure({ window: w, longWindow: Math.max(w * 5, 100) });
      selectedMatch = null;
      sync();
      render(true);
    });
    tabSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
      if (!b) return;
      tab = b.dataset.tab as Tab;
      body.scrollTop = 0;
      render(true);
    });
    strip.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-id]');
      const r = b && m.regimes().find((x) => x.id === b.dataset.id);
      if (!r) return;
      tab = 'regime';
      selectRegime(r, true);
      strip.querySelector<HTMLButtonElement>(`button[data-id="${r.id}"]`)?.focus();
    });
    strip.addEventListener('keydown', (e) => {
      const regimes = m.regimes();
      if (!regimes.length) return;
      const at = regimes.findIndex((r) => r.id === ((e.target as HTMLElement).dataset.id ?? selectedRegime));
      const next = e.key === 'ArrowLeft' ? at - 1 : e.key === 'ArrowRight' ? at + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? regimes.length - 1 : -2;
      if (next === -2) return;
      e.preventDefault();
      const r = regimes[Math.min(regimes.length - 1, Math.max(0, next))];
      tab = 'regime';
      selectRegime(r, true);
      strip.querySelector<HTMLButtonElement>(`button[data-id="${r.id}"]`)?.focus();
    });
    const offSelect = ws.chart.subscribe('select', (info) => {
      if (!info) return;
      const r = m.regimeAt(info.candle.time);
      if (!r || r.id === selectedRegime) return;
      selectedRegime = r.id;
      render(true);
    });

    let last = 0;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      last = performance.now();
      sync();
      render();
    };
    const throttled = () => {
      if (performance.now() - last > 400) tick();
      else if (!pending) {
        pending = setTimeout(() => {
          pending = null;
          tick();
        }, 400);
      }
    };
    const off = ws.onChange(throttled);
    tick();
    const applyRequest = () => {
      const request = takeHandoff('volatility', { symbol: ws.meta().symbol, interval: iv().id });
      const target = request?.candleTime ?? ws.asOf();
      const regime = target === null ? null : (m.regimeAt(target) ?? null);
      if (regime) selectRegime(regime, true);
      if (target !== null) ws.chart.select(target);
    };
    applyRequest();
    const offHandoff = onHandoff('volatility', applyRequest);
    return {
      destroy() {
        destroyed = true;
        off();
        offHandoff();
        offSelect();
        abort.abort();
        if (pending) clearTimeout(pending);
        compareRows = [];
        ws.chart.setStudy(null);
        ws.chart.setOverlays({ regions: [] });
      },
    };
  },
};
