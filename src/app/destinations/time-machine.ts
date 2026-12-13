import { formatDateTime, formatPercent, formatPrice, formatVolume, ordinal, type Candle, type OverlayRegion } from '../../core/index.ts';
import { findAnalog, type AnalogMatch } from '../../intelligence/analog.ts';
import { MAX_REPLAY_SPEED, MIN_REPLAY_SPEED, REPLAY_SPEEDS, ReplayController, type ReplayState } from '../../intelligence/replay.ts';
import { BookmarkStore, comparePeriods, inspectDataset, investigateCandle, periodStats, previousNotable, regimeTransitions, replayStats, type Bookmark, type KeyValueStore, type PeriodStats } from '../../intelligence/time-machine.ts';
import { VolatilityMemory } from '../../intelligence/vol-memory.ts';
import { h, setText } from '../dom.ts';
import { handoff, investigate, onHandoff, takeHandoff } from '../handoff.ts';
import { candleDiff, chip, definitionList, section, LEVEL_COLOR } from '../widgets.ts';
import { browserStorage } from '../preferences.ts';
import type { WorkspaceDestination } from './types.ts';

const ICONS = {
  play: 'M7 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  stop: 'M6 6h12v12H6z',
};
const PERIOD_COLORS = ['#1a2fd6', '#a0237a', '#7d5600', '#0f7d76'];
const PERIOD_FILL = ['rgba(26, 47, 214, 0.1)', 'rgba(160, 35, 122, 0.1)', 'rgba(168, 116, 0, 0.1)', 'rgba(15, 125, 118, 0.1)'];
const MAX_PERIODS = 4;
const TABS = [
  ['replay', 'Replay'],
  ['inspect', 'Inspect'],
  ['compare', 'Compare'],
  ['saved', 'Saved'],
] as const;
type Tab = (typeof TABS)[number][0];

interface Period {
  readonly id: number;
  readonly label: string;
  readonly from: number;
  readonly to: number;
}

let storage: KeyValueStore | null | undefined;
let store: BookmarkStore | null = null;

export function setTimeMachineStorage(next: KeyValueStore | null): void {
  storage = next;
  store = null;
}

function bookmarks(): BookmarkStore {
  if (store) return store;
  if (storage === undefined) storage = browserStorage();
  store = new BookmarkStore(storage);
  return store;
}

function icon(path: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', path);
  p.setAttribute('fill', 'currentColor');
  svg.append(p);
  return svg;
}

function duration(ms: number): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (m < 60) return `${m}m`;
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs}h ${m % 60}m`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
}

function toLocalInput(time: number): string {
  const d = new Date(time);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function utc(time: number): string {
  return `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function note(text: string, extra = ''): HTMLParagraphElement {
  return h('p', { class: `inspect-note ${extra}`.trim(), text });
}

export const timeMachineDestination: WorkspaceDestination = {
  id: 'time-machine',
  label: 'Time Machine',
  short: 'Replay',
  icon: 'M12 7v5l3 2M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  description: 'Rewind the market, replay it at any speed and compare it with the past.',
  mount(ws) {
    const replay = new ReplayController({
      setReplayCursor: (t) => ws.chart.setReplayCursor(t),
      getAllCandles: () => ws.chart.getAllCandles(),
      setReplayHold: (on) => ws.chart.setReplayHold(on),
    });
    const saved = bookmarks();
    const memory = new VolatilityMemory();
    let memoryKey = '';

    const playBtn = h('button', { type: 'button', class: 'btn btn-icon btn-accent', 'aria-label': 'Play replay', title: 'Play / pause (Space)' });
    const stopBtn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Stop and return to the replay start', title: 'Stop and return to the replay start' }, icon(ICONS.stop));
    const back10 = h('button', { type: 'button', class: 'btn', text: '−10', title: 'Back 10 candles', 'aria-label': 'Back 10 candles' });
    const back1 = h('button', { type: 'button', class: 'btn', text: '−1', title: 'Back one candle', 'aria-label': 'Back one candle' });
    const fwd1 = h('button', { type: 'button', class: 'btn', text: '+1', title: 'Forward one candle', 'aria-label': 'Forward one candle' });
    const fwd10 = h('button', { type: 'button', class: 'btn', text: '+10', title: 'Forward 10 candles', 'aria-label': 'Forward 10 candles' });
    const liveBtn = h('button', { type: 'button', class: 'btn btn-live', text: 'Return to live', title: 'Leave replay and return to the live edge' });
    const speedSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Replay speed' });
    for (const s of REPLAY_SPEEDS) speedSeg.append(h('button', { type: 'button', role: 'radio', 'data-speed': s, 'aria-checked': 'false', text: `${s}×`, title: `${s} candles per second` }));
    const speedInput = h('input', { type: 'number', class: 'tm-speed mono', min: MIN_REPLAY_SPEED, max: MAX_REPLAY_SPEED, step: 1, 'aria-label': 'Replay speed in candles per second, 1 to 60', title: 'Candles per second (1–60)' });
    const dateInput = h('input', { type: 'datetime-local', class: 'tm-date mono', 'aria-label': 'Jump to date and time (your local time)' });
    const dateBtn = h('button', { type: 'button', class: 'btn', text: 'Go', title: 'Jump the replay to this date and time' });
    const markBtn = h('button', { type: 'button', class: 'btn', text: 'Bookmark', title: 'Bookmark the candle at the replay position' });
    const statusChip = h('span', { class: 'tm-status' });
    const statusText = h('span', { class: 'tm-status-text mono', role: 'status', 'aria-live': 'polite' });
    const barNote = h('span', { class: 'tm-bar-note', role: 'status', 'aria-live': 'polite' });
    const progress = h('div', { class: 'tm-progress', role: 'progressbar', 'aria-label': 'Replay progress', 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('span', {}));
    const scrub = h('input', { type: 'range', class: 'scrubber', min: 0, max: 0, step: 1, value: 0, 'aria-label': 'Replay position' });
    const startLabel = h('span', { class: 'mono' });
    const cursorLabel = h('span', { class: 'mono scrub-cursor' });
    const endLabel = h('span', { class: 'mono' });

    ws.slots.timeline.append(
      h(
        'div',
        { class: 'tm-bar' },
        h('div', { class: 'tm-row tm-head' }, statusChip, statusText, barNote),
        h(
          'div',
          { class: 'tm-row tm-controls' },
          h('div', { class: 'replay-controls' }, stopBtn, back10, back1, playBtn, fwd1, fwd10),
          h('div', { class: 'tm-group' }, speedSeg, speedInput),
          h('div', { class: 'tm-group' }, dateInput, dateBtn),
          h('div', { class: 'tm-group' }, markBtn, liveBtn),
        ),
        h('div', { class: 'scrub-wrap' }, scrub, progress, h('div', { class: 'scrub-labels' }, startLabel, cursorLabel, endLabel)),
      ),
    );
    ws.slots.timeline.hidden = false;

    const tabSeg = h('div', { class: 'seg vm-tabs tm-tabs', role: 'tablist', 'aria-label': 'Time Machine sections' });
    for (const [id, label] of TABS) tabSeg.append(h('button', { type: 'button', role: 'tab', 'data-tab': id, 'aria-selected': 'false', 'aria-checked': 'false', text: label }));
    const body = h('div', { class: 'vm-body tm-body', role: 'tabpanel' });
    const labelInput = h('input', { type: 'text', class: 'fr-search tm-label', maxlength: 80, placeholder: 'Label, for example “Breakout before the close”', 'aria-label': 'Bookmark label' });
    ws.slots.panel.append(h('div', { class: 'vm-tabbar' }, tabSeg), body);

    let tab: Tab = 'replay';
    let selectedTime: number | null = null;
    let revealFuture = false;
    let comparing = false;
    let analog: AnalogMatch | null = null;
    let analogKey = '';
    let markA: number | null = null;
    let markB: number | null = null;
    let periods: Period[] = [];
    let nextPeriod = 1;
    let pendingOpen: Bookmark | null = null;
    let lastN = 50;
    let similarKey = '';
    let similarNodes: Node[] = [];
    let lastRegions = '';

    const data = (): readonly Candle[] => replay.candles();
    const iv = () => ws.interval();
    const when = (t: number) => formatDateTime(t, iv().ms);
    const price = (v: number) => formatPrice(v, ws.meta().precision);
    const session = () => ws.meta().session ?? 'continuous';
    const cursorIndex = (s: ReplayState = replay.state) => (s.active ? s.index : data().length - 1);
    const say = (text: string) => {
      setText(barNote, text);
    };

    const syncMemory = (end: number) => {
      const candles = data();
      const key = `${ws.meta().symbol}|${iv().id}|${replay.state.datasetId ?? 'live'}`;
      if (key !== memoryKey) {
        memoryKey = key;
        memory.configure({ ...ws.memory.config, intervalMs: iv().ms, session: session() });
        memory.clear();
      }
      memory.update(end >= candles.length - 1 ? candles : candles.slice(0, end + 1), end >= candles.length - 1 ? Date.now() : Number.POSITIVE_INFINITY);
    };

    const visiblePeriods = (end: number) => {
      const candles = data();
      const limit = candles[end]?.time ?? -Infinity;
      const index = (t: number) => {
        let lo = 0;
        let hi = candles.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >>> 1;
          if (candles[mid].time <= t) lo = mid;
          else hi = mid - 1;
        }
        return lo;
      };
      return periods.map((p) => {
        const reached = p.to <= limit && candles.length > 0 && p.from >= candles[0].time;
        return { period: p, stats: reached ? periodStats(candles, index(p.from), index(p.to), iv().ms, session()) : null };
      });
    };

    const syncRegions = (end: number) => {
      const candles = data();
      const limit = candles[end]?.time ?? -Infinity;
      const regions: OverlayRegion[] = [];
      periods.forEach((p, i) => {
        if (p.to <= limit) regions.push({ from: p.from, to: p.to, color: PERIOD_FILL[i % PERIOD_FILL.length], label: String.fromCharCode(65 + i) });
      });
      if (markA !== null && markB !== null && Math.max(markA, markB) <= limit) regions.push({ from: Math.min(markA, markB), to: Math.max(markA, markB), color: 'rgba(20, 20, 15, 0.11)', label: 'RANGE' });
      const key = JSON.stringify(regions);
      if (key === lastRegions) return;
      lastRegions = key;
      ws.chart.setOverlays({ regions });
    };

    const addPeriod = (label: string, from: number, to: number): boolean => {
      if (!(to > from)) {
        say('A period needs at least two candles.');
        return false;
      }
      if (periods.length >= MAX_PERIODS) {
        say(`Up to ${MAX_PERIODS} periods can be compared at once. Remove one first.`);
        return false;
      }
      periods = [...periods, { id: nextPeriod++, label, from, to }];
      say('');
      return true;
    };

    const updateCompare = (s: ReplayState, host: HTMLElement) => {
      const candles = data();
      const end = cursorIndex(s);
      if (!comparing || end < 60) {
        ws.chart.setOverlays({ compare: null });
        host.replaceChildren(comparing ? note('Not enough history before the cursor to compare.') : '');
        return;
      }
      const key = `${ws.dataVersion()}|${s.datasetId}|${end}`;
      if (key !== analogKey) {
        analogKey = key;
        analog = findAnalog(candles.slice(0, end + 1), end, 30, 30);
      }
      if (!analog) {
        ws.chart.setOverlays({ compare: null });
        host.replaceChildren(note('No comparable window found.'));
        return;
      }
      const a = analog;
      ws.chart.setOverlays({ compare: { label: `Analog ${when(candles[a.startIndex].time)} · r=${a.correlation.toFixed(2)}`, color: '#a0237a', anchorTime: candles[end - 30].time, closes: a.closes } });
      const jump = h('button', { type: 'button', class: 'btn', text: 'Show this period on the chart' });
      jump.addEventListener('click', () => {
        const last = Math.min(end, a.endIndex + 30);
        replay.seekIndex(last);
        ws.chart.setVisibleRange(candles[a.startIndex].time, candles[last].time);
      });
      host.replaceChildren(
        definitionList([
          ['Matched window', `${when(candles[a.startIndex].time)} → ${when(candles[a.endIndex].time)}`],
          ['Similarity', `${(a.correlation * 100).toFixed(0)}% correlation`],
          ['What followed then', `${formatPercent(a.forwardMovePct)} over ${a.closes.length - 31} candles`],
        ]),
        note('The purple line shows that earlier path, scaled to the current price. It ended before the replay position. A similar shape does not predict what happens next.'),
        jump,
      );
    };

    const renderReplayTab = (s: ReplayState) => {
      const candles = data();
      const end = cursorIndex(s);
      const cur = candles[end];
      const hold = ws.chart.getReplayHold();
      const report = inspectDataset(candles, iv().ms, session());
      const nodes: Node[] = [];
      const mode = s.status === 'live' ? 'Live' : s.status === 'playing' ? `Playing at ${s.speed}× (${s.speed} candles per second)` : s.status === 'ended' ? 'Paused at the end of the replay range' : 'Paused';
      const rows: [string, string][] = [
        ['Mode', mode],
        ['Position', s.active ? `${(s.index + 1).toLocaleString()} / ${s.total.toLocaleString()}` : `${s.total.toLocaleString()} / ${s.total.toLocaleString()}`],
        ['Behind live', s.active ? plural(s.total - 1 - s.index, 'candle') : '—'],
      ];
      if (cur) rows.push(['Candle time', when(cur.time)], ['Same instant', utc(cur.time)]);
      if (s.active && s.startTime !== null) rows.push(['Replay start', when(s.startTime)]);
      if (s.active && s.endTime !== null && s.endIndex < s.total - 1) rows.push(['Replay end', when(s.endTime)]);
      nodes.push(section('Replay', definitionList(rows)));

      const frozen: [string, string][] = [
        ['Candles', report.count.toLocaleString()],
        ['Missing intervals', report.missing ? `${report.missing.toLocaleString()} in ${plural(report.gaps.length, 'gap')}` : 'None'],
        ['Scheduled closures', report.closures.toLocaleString()],
        ['Volume', report.volume === 'all' ? 'Provided' : report.volume === 'some' ? 'Provided for some candles' : 'Not provided'],
      ];
      if (s.active) {
        frozen.unshift(['Snapshot', s.datasetId ?? '—']);
        frozen.push(['Live updates waiting', hold.dropped ? `${hold.held.toLocaleString()} (${hold.dropped.toLocaleString()} oldest discarded)` : hold.held.toLocaleString()]);
        if (s.duplicatesRemoved || s.reordered) frozen.push(['Cleaned on freeze', `${s.duplicatesRemoved} duplicate, ${s.reordered} out of order`]);
      }
      nodes.push(
        section(
          s.active ? 'Frozen history' : 'Loaded history',
          definitionList(frozen),
          note(
            s.active
              ? 'This replay runs on a frozen copy of the loaded candles with their original timestamps. Live prices are held back and applied when you return to live.'
              : 'Starting a replay freezes these candles. Live prices are held back until you return to live.',
          ),
          report.complete ? '' : note(`This history is incomplete: ${plural(report.missing, 'interval')} missing. Replay skips them and never invents candles.`, 'tm-warn'),
          note(`Times are shown in ${Intl.DateTimeFormat().resolvedOptions().timeZone || 'your local time zone'}. Candle timestamps are stored unchanged.`),
        ),
      );

      const stats = s.active ? replayStats(candles, s.startIndex, s.index, iv().ms, session()) : null;
      if (stats) {
        const state = memory.current();
        nodes.push(
          section(
            'Since replay start',
            definitionList([
              ['Candles elapsed', stats.elapsed.toLocaleString()],
              ['Market time elapsed', duration(stats.durationMs)],
              ['Start price', price(stats.startPrice)],
              ['Price now', price(stats.price)],
              ['Change', `${stats.change >= 0 ? '+' : '−'}${price(Math.abs(stats.change))} (${formatPercent(stats.changePct)})`],
              ['Highest so far', `${price(stats.high)} · ${when(stats.highTime)}`],
              ['Lowest so far', `${price(stats.low)} · ${when(stats.lowTime)}`],
              ['Largest rise from start', formatPercent(stats.mfePct)],
              ['Largest fall from start', formatPercent(stats.maePct)],
              ['Range covered', `${stats.rangePct.toFixed(2)}%`],
              ['Volatility regime', state ? `${state.level}, ${state.direction}` : 'Not enough history'],
            ]),
            note('Calculated only from candles up to the replay position.'),
          ),
        );
        const before = s.startIndex > 1 ? periodStats(candles, 0, s.startIndex, iv().ms, session()) : null;
        if (before) {
          nodes.push(
            section(
              'History before replay start',
              definitionList([
                ['Period', `${when(before.from)} → ${when(before.to)}`],
                ['Candles', before.candles.toLocaleString()],
                ['Return', formatPercent(before.returnPct)],
                ['High-to-low range', `${before.rangePct.toFixed(2)}%`],
                ['Volatility per candle', before.volatilityPct === null ? '—' : `${before.volatilityPct.toFixed(3)}%`],
              ]),
              note('Full-period figures for the history that was already complete when the replay started.'),
            ),
          );
        }
      } else nodes.push(section('Since replay start', note('Start a replay to measure price change, highs, lows and volatility from a chosen starting candle.')));

      const setStart = h('button', { type: 'button', class: 'btn', text: 'Start measuring from this candle', title: 'Make the candle at the replay position the replay start' });
      setStart.disabled = !s.active || s.index === s.startIndex;
      setStart.addEventListener('click', () => replay.setStart());
      const reveal = h('button', { type: 'button', class: 'btn', 'aria-pressed': String(revealFuture), text: revealFuture ? 'Hide what happened afterwards' : 'Reveal what happened afterwards' });
      reveal.disabled = !s.active;
      reveal.addEventListener('click', () => {
        revealFuture = !revealFuture;
        render();
      });
      const last = candles[candles.length - 1];
      nodes.push(
        section(
          'After the replay position',
          setStart,
          reveal,
          s.active && revealFuture && cur && last
            ? definitionList([
                ['Then', `${price(cur.close)} · ${when(cur.time)}`],
                ['End of frozen history', `${price(last.close)} · ${when(last.time)}`],
                ['Move since', formatPercent(((last.close - cur.close) / cur.close) * 100)],
              ])
            : note(s.active ? 'Candles after the replay position are hidden from the chart and from every figure here until you advance to them or choose to reveal the outcome.' : 'Nothing is hidden at the live edge.'),
        ),
      );
      body.replaceChildren(...nodes);
    };

    const similarSection = (s: ReplayState, end: number): Node[] => {
      if (s.playing) return [note('Similar past conditions update when the replay is paused.')];
      const key = `${memoryKey}|${end}|${memory.revision}`;
      if (key === similarKey) return similarNodes;
      similarKey = key;
      const result = memory.findSimilar({ limit: 3 });
      if (!result.matches.length) {
        similarNodes = [note(result.reason ?? 'No earlier period is similar enough.')];
        return similarNodes;
      }
      similarNodes = [
        ...result.matches.map((m) => {
          const o = m.outcomes.find((x) => x && x.horizon === 10) ?? null;
          const jump = h('button', { type: 'button', class: 'btn', text: 'Go to this point' });
          jump.addEventListener('click', () => {
            replay.seekTime(m.time);
            ws.chart.setVisibleRange(m.from, m.time);
          });
          return h(
            'div',
            { class: 'tm-card' },
            h('div', { class: 'tm-card-head' }, h('strong', { text: `${Math.round(m.score)}%` }), chip(m.level, LEVEL_COLOR[m.level]), h('span', { class: 'mono', text: when(m.time) })),
            note(o ? `In the 10 candles after it, price moved ${formatPercent(o.returnPct)}. Those candles are also before the replay position.` : 'Fewer than 10 candles separate it from the replay position, so no outcome is shown.'),
            jump,
          );
        }),
        note(`Scored from ${plural(result.considered, 'earlier window')} that ended before the replay position. Past resemblance does not predict what comes next.`),
      ];
      return similarNodes;
    };

    const renderInspectTab = (s: ReplayState) => {
      const candles = data();
      const end = cursorIndex(s);
      if (end < 0) {
        body.replaceChildren(section('Candle', note('Waiting for data.')));
        return;
      }
      syncMemory(end);
      let index = end;
      if (selectedTime !== null) {
        const i = replay.indexAt(selectedTime);
        if (candles[i]?.time === selectedTime && i <= end) index = i;
      }
      const inv = investigateCandle(candles, index, iv().ms, session());
      if (!inv) return;
      const c = inv.candle;
      const nodes: Node[] = [];
      const head = index === end ? (s.active ? 'Candle at the replay position' : 'Latest candle') : 'Selected candle';
      nodes.push(
        section(
          head,
          definitionList([
            ['Time', when(c.time)],
            ['UTC', utc(c.time)],
            ['Open', price(c.open)],
            ['High', price(c.high)],
            ['Low', price(c.low)],
            ['Close', price(c.close)],
            ['Volume', c.volume === null ? 'Not provided' : formatVolume(c.volume)],
            ['Change', inv.changePct === null ? '—' : formatPercent(inv.changePct)],
            ['Range', `${price(c.high - c.low)} (${inv.rangePct.toFixed(2)}%)`],
            ['Body', `${Math.round(inv.bodyShare * 100)}% of the range, ${inv.direction}`],
          ]),
          index === end ? note('Click a candle on the chart to inspect it instead. Only candles up to the replay position can be selected.') : note(`${plural(end - index, 'candle')} before the replay position.`),
        ),
      );
      const structure: [string, string][] = [
        ['Last 5 candles', inv.return5Pct === null ? '—' : formatPercent(inv.return5Pct)],
        ['Last 20 candles', inv.return20Pct === null ? '—' : formatPercent(inv.return20Pct)],
        ['Trend efficiency', inv.efficiency === null ? '—' : `${Math.round(inv.efficiency * 100)}%`],
        ['Close within 20-candle range', inv.positionInRange === null ? '—' : `${Math.round(inv.positionInRange)}% from the low`],
        ['Range vs 20-candle average', inv.rangeRatio === null ? '—' : `${inv.rangeRatio.toFixed(2)}×`],
        ['Consecutive closes', inv.streak === 0 ? '—' : `${Math.abs(inv.streak)} ${inv.streak > 0 ? 'higher' : 'lower'}`],
        ['Open vs previous close', inv.openGapPct === null ? '—' : formatPercent(inv.openGapPct)],
        ['Join to previous candle', inv.join === 'gap' ? `${plural(inv.missingBefore, 'interval')} missing` : inv.join === 'closure' ? 'Scheduled market closure' : inv.join === 'first' ? 'First loaded candle' : 'Consecutive'],
      ];
      if (inv.volumeRatio !== null) structure.push(['Volume vs 20-candle average', `${inv.volumeRatio.toFixed(2)}×`]);
      const prevNotable = h('button', { type: 'button', class: 'btn', text: 'Go to the previous notable candle', title: 'Jump back to the nearest earlier candle whose range is at least twice its 20-candle average' });
      const pn = previousNotable(candles, index);
      prevNotable.disabled = pn < 0;
      prevNotable.addEventListener('click', () => {
        selectedTime = null;
        replay.seekIndex(pn);
      });
      nodes.push(
        section(
          'Structure before this candle',
          definitionList(structure),
          inv.notable.length ? h('ul', { class: 'tm-list' }, ...inv.notable.map((t) => h('li', { text: t }))) : note('Nothing unusual about this candle against the 20 before it.'),
          inv.lookback < 20 ? note(`Only ${plural(inv.lookback, 'earlier candle')} loaded, so 20-candle figures are not available.`) : '',
          prevNotable,
        ),
      );

      const mi = memory.indexOf(c.time);
      const state = mi >= 0 ? memory.stateAt(mi) : null;
      const regimes = memory.regimes();
      const here = memory.regimeAt(c.time);
      const volNodes: Node[] = [];
      if (state) {
        volNodes.push(
          h('div', { class: 'vol-regime' }, chip(`${state.level} volatility`, LEVEL_COLOR[state.level]), chip(state.direction, '#6b6654'), state.pending ? chip(`transition → ${state.pending.level} ${state.pending.bars}/${state.pending.needed}`, '#a0237a') : ''),
          definitionList([
            ['Reading', `${state.value.toFixed(3)}%`],
            ['Percentile', `${ordinal(Math.round(state.percentile))} of earlier candles`],
            ['In this regime', plural(state.barsInRegime, 'candle')],
            ['Regime began', here ? when(here.from) : '—'],
            ['Entered from', here?.previous ? `${here.previous} volatility` : '—'],
          ]),
        );
      } else volNodes.push(note(`Volatility needs ${memory.minimumCandles} closed candles before this point.`));
      const recent = regimes.filter((r) => r.from <= c.time).slice(-6).reverse();
      if (recent.length) {
        volNodes.push(
          h('h4', { class: 'tm-sub', text: 'Regimes identified so far' }),
          h(
            'div',
            { class: 'tm-regimes' },
            ...recent.map((r) => {
              const b = h('button', { type: 'button', class: 'tm-regime', 'data-from': r.from, title: 'Jump the replay to the start of this regime' }, chip(r.level, LEVEL_COLOR[r.level]), h('span', { class: 'mono', text: `${when(r.from)} · ${plural(Math.min(r.bars, Math.max(1, replay.indexAt(c.time) - r.startIndex + 1)), 'candle')}${r.significant ? ' · significant' : ''}` }));
              b.addEventListener('click', () => {
                selectedTime = null;
                replay.seekTime(r.from);
              });
              return b;
            }),
          ),
        );
      }
      nodes.push(section('Volatility at this point', ...volNodes, note('Classified with the Volatility Memory settings from candles up to the replay position only.')));
      nodes.push(section('Similar past conditions', ...(index === end ? similarSection(s, end) : [note('Shown for the candle at the replay position.')])));

      const records = ws.recorder.forCandle(c.time);
      const counts = new Map<string, number>();
      for (const r of records) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
      const changed = [...records].reverse().find((r) => r.outcome === 'revised' || r.outcome === 'reconciled' || r.outcome === 'late-update' || r.outcome === 'out-of-order');
      const open = h('button', { type: 'button', class: 'btn', text: 'Investigate events at cursor', title: 'Open the Flight Recorder on this candle' });
      open.disabled = records.length === 0;
      open.addEventListener('click', () => investigate({ stream: 'market', symbol: ws.meta().symbol, interval: iv().id, candleTime: c.time }));
      const regime = h('button', { type: 'button', class: 'btn', text: 'Open Volatility Memory at this point', title: 'Volatility Memory will show only what was known at the replay position' });
      regime.addEventListener('click', () => handoff('volatility', { stream: 'market', symbol: ws.meta().symbol, interval: iv().id, candleTime: c.time }));
      nodes.push(
        section(
          'Recorded events',
          records.length ? definitionList([...counts].map(([k, v]) => [k, String(v)] as const)) : '',
          changed ? h('div', {}, note(`Latest correction: ${changed.reason}`), candleDiff(changed.before, changed.after, ws.meta().precision)) : '',
          note(records.length ? `${plural(records.length, 'retained event')} for this candle.` : 'No retained events for this candle.'),
          ws.recorder.complete ? '' : note('The event history is incomplete: older events were discarded, so earlier changes to this candle may be missing.', 'tm-warn'),
          h('div', { class: 'tm-inline' }, open, regime),
        ),
      );
      body.replaceChildren(...nodes);
    };

    const periodChart = (list: readonly PeriodStats[]): SVGSVGElement => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const W = 300;
      const H = 120;
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.setAttribute('class', 'tm-chart');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'Percentage change from the start of each period');
      let lo = 0;
      let hi = 0;
      let len = 2;
      for (const p of list) {
        len = Math.max(len, p.normalized.length);
        for (const v of p.normalized) {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      const span = hi - lo || 1;
      const y = (v: number) => 6 + (1 - (v - lo) / span) * (H - 12);
      const zero = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      zero.setAttribute('x1', '0');
      zero.setAttribute('x2', String(W));
      zero.setAttribute('y1', y(0).toFixed(1));
      zero.setAttribute('y2', y(0).toFixed(1));
      zero.setAttribute('class', 'tm-zero');
      svg.append(zero);
      list.forEach((p, i) => {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        line.setAttribute('points', [`0,${y(0).toFixed(1)}`, ...p.normalized.map((v, k) => `${(((k + 1) / len) * W).toFixed(1)},${y(v).toFixed(1)}`)].join(' '));
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', PERIOD_COLORS[i % PERIOD_COLORS.length]);
        line.setAttribute('stroke-width', '1.5');
        svg.append(line);
      });
      return svg;
    };

    const renderCompareTab = (s: ReplayState) => {
      const candles = data();
      const end = cursorIndex(s);
      const cur = candles[end];
      syncMemory(end);
      const nSelect = h('select', { class: 'fr-select', 'aria-label': 'Number of candles' }, ...[20, 50, 100, 200].map((n) => h('option', { value: n, text: `${n} candles` })));
      nSelect.value = String(lastN);
      nSelect.addEventListener('change', () => (lastN = Number(nSelect.value)));
      const addLast = h('button', { type: 'button', class: 'btn', text: 'Add period ending here' });
      addLast.addEventListener('click', () => {
        lastN = Number(nSelect.value);
        if (!cur || end - lastN + 1 < 0) return say('Not enough candles before the replay position.');
        if (addPeriod(`${lastN} candles to ${when(cur.time)}`, candles[end - lastN + 1].time, cur.time)) render();
      });
      const setA = h('button', { type: 'button', class: 'btn', text: 'Mark range start' });
      const setB = h('button', { type: 'button', class: 'btn', text: 'Mark range end' });
      const addRange = h('button', { type: 'button', class: 'btn', text: 'Add marked range' });
      setA.addEventListener('click', () => {
        markA = cur?.time ?? null;
        render();
      });
      setB.addEventListener('click', () => {
        markB = cur?.time ?? null;
        render();
      });
      addRange.disabled = markA === null || markB === null || markA === markB;
      addRange.addEventListener('click', () => {
        if (markA === null || markB === null) return;
        const from = Math.min(markA, markB);
        const to = Math.max(markA, markB);
        if (addPeriod(`${when(from)} → ${when(to)}`, from, to)) render();
      });
      const nodes: Node[] = [
        section(
          'Choose periods',
          h('div', { class: 'tm-inline' }, nSelect, addLast),
          h('div', { class: 'tm-inline' }, setA, setB),
          note(markA === null && markB === null ? 'Move the replay to a candle and mark it as the start or end of a range.' : `Marked: ${markA === null ? '—' : when(markA)} → ${markB === null ? '—' : when(markB)}`),
          addRange,
          note('Saved ranges can be added from the Saved tab.'),
        ),
      ];
      const list = visiblePeriods(end);
      const ready = list.filter((x) => x.stats !== null) as { period: Period; stats: PeriodStats }[];
      const letter = (p: Period) => String.fromCharCode(65 + periods.indexOf(p));
      if (periods.length) {
        nodes.push(
          section(
            'Periods',
            h(
              'ul',
              { class: 'tm-periods' },
              ...list.map(({ period: p, stats }) => {
                const rm = h('button', { type: 'button', class: 'tm-x', 'aria-label': `Remove period ${letter(p)}`, title: 'Remove', text: '×' });
                rm.addEventListener('click', () => {
                  periods = periods.filter((x) => x.id !== p.id);
                  render();
                });
                const dot = h('span', { class: 'tm-dot' });
                dot.style.background = PERIOD_COLORS[periods.indexOf(p) % PERIOD_COLORS.length];
                return h('li', {}, dot, h('span', { class: 'tm-period-label', text: `${letter(p)} · ${p.label}${stats ? '' : ' · not reached in this replay yet'}` }), rm);
              }),
            ),
          ),
        );
      }
      if (ready.length >= 1) {
        const cmp = comparePeriods(ready.map((x) => x.stats));
        const asOf = cur?.time ?? Infinity;
        const regimes = memory.regimes();
        const cols = ready.map((x) => letter(x.period));
        const row = (name: string, f: (p: PeriodStats) => string) => h('tr', {}, h('th', { text: name }), ...ready.map((x) => h('td', { text: f(x.stats) })));
        nodes.push(
          section(
            'Price path from each start',
            periodChart(cmp.periods),
            note('Each line is the percentage change from that period’s first open, so different price levels share one scale.'),
            h(
              'table',
              { class: 'vm-table tm-table mono' },
              h('thead', {}, h('tr', {}, h('th', { text: 'Measure' }), ...cols.map((c) => h('th', { text: c })))),
              h(
                'tbody',
                {},
                row('Candles', (p) => p.candles.toLocaleString()),
                row('Duration', (p) => duration(p.durationMs)),
                row('Return', (p) => formatPercent(p.returnPct)),
                row('Highest', (p) => formatPercent(p.highPct)),
                row('Lowest', (p) => formatPercent(p.lowPct)),
                row('High-to-low range', (p) => `${p.rangePct.toFixed(2)}%`),
                row('Volatility per candle', (p) => (p.volatilityPct === null ? '—' : `${p.volatilityPct.toFixed(3)}%`)),
                row('Average candle range', (p) => `${p.avgCandleRangePct.toFixed(3)}%`),
                row('Largest candle range', (p) => `${p.maxCandleRangePct.toFixed(3)}%`),
                row('Trend', (p) => `${p.trend} ${Math.round(p.efficiency * 100)}%`),
                row('Up / down candles', (p) => `${p.upCandles} / ${p.downCandles}`),
                row('Largest candle move', (p) => formatPercent(p.largestMovePct)),
                row('Largest rise', (p) => `${formatPercent(p.maxRunupPct)} in ${p.runupCandles}`),
                row('Largest fall', (p) => `${formatPercent(p.maxDrawdownPct)} in ${p.drawdownCandles}`),
                row('Volume', (p) => (cmp.volumeComparable ? formatVolume(p.volume) : 'n/a')),
                row('Regime changes', (p) => String(regimeTransitions(regimes, p.from, p.to, asOf))),
                row('Missing intervals', (p) => String(p.gaps)),
              ),
            ),
            ...cmp.differences.map((d) => {
              const b = cols[d.index];
              const parts = [`return ${d.returnDiff >= 0 ? '+' : ''}${d.returnDiff.toFixed(2)} points`];
              if (d.volatilityRatio !== null) parts.push(`volatility ${d.volatilityRatio.toFixed(2)}×`);
              if (d.rangeRatio !== null) parts.push(`candle range ${d.rangeRatio.toFixed(2)}×`);
              if (d.pathCorrelation !== null) parts.push(`path correlation ${d.pathCorrelation.toFixed(2)}`);
              parts.push(d.sameTrend ? 'same trend direction' : 'different trend direction');
              return note(`${b} against ${cols[0]}: ${parts.join(', ')}.`);
            }),
            ...cmp.notes.map((t) => note(t)),
            note('These figures describe what happened in each period. Similar periods do not mean the same thing will follow.'),
          ),
        );
      } else nodes.push(section('Comparison', note(periods.length ? 'None of the chosen periods has been reached in this replay yet.' : 'Add two or more periods to compare their price movement, returns, volatility, candle ranges, trend, volume and regime changes.')));

      const compareToggle = h('button', { type: 'button', class: 'btn', 'aria-pressed': String(comparing), text: 'Compare with the most similar past window' });
      const compareBody = h('div', { class: 'compare-body' });
      compareToggle.addEventListener('click', () => {
        comparing = !comparing;
        analogKey = '';
        render();
      });
      nodes.push(section('Historical comparison', note('Finds the earlier stretch whose candle-by-candle returns best match the 30 candles before the cursor, then draws what happened next.'), compareToggle, compareBody));
      body.replaceChildren(...nodes);
      updateCompare(s, compareBody);
    };

    const openBookmark = (b: Bookmark) => {
      if (b.symbol !== ws.meta().symbol || b.interval !== iv().id) {
        if (!ws.open(b.symbol, b.interval)) return say(`${b.symbol} ${b.interval} is not available in NEXUS.`);
        pendingOpen = b;
        say(`Loading ${b.symbol} to open “${b.label}”…`);
        return;
      }
      const live = ws.chart.getAllCandles();
      const candles = replay.state.active ? data() : live;
      if (!candles.length) {
        pendingOpen = b;
        return;
      }
      const first = candles[0].time;
      const last = candles[candles.length - 1].time;
      if (b.time < first || b.time > last || (b.to !== null && b.to > last)) {
        say(`“${b.label}” is outside the loaded history (${when(first)} → ${when(last)}). NEXUS replays only candles it has loaded.`);
        return;
      }
      selectedTime = null;
      if (b.kind === 'range' && b.to !== null) {
        replay.seekTime(b.time);
        replay.setRange(replay.indexAt(b.time), replay.indexAt(b.to));
        ws.chart.setVisibleRange(b.time - iv().ms * 20, b.to + iv().ms * 5);
      } else {
        replay.pause();
        if (b.kind === 'start') replay.start(replay.state.active ? replay.indexAt(b.time) : indexIn(live, b.time));
        else {
          replay.seekTime(b.time);
          selectedTime = b.time;
          ws.chart.select(b.time);
        }
      }
      const at = data()[replay.state.index]?.time;
      say(at === b.time ? `Opened “${b.label}”.` : `Opened “${b.label}” at the nearest earlier loaded candle.`);
    };

    const indexIn = (candles: readonly Candle[], time: number) => {
      let lo = 0;
      let hi = candles.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (candles[mid].time <= time) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    const save = (kind: Bookmark['kind']) => {
      const s = replay.state;
      const candles = data();
      const cur = candles[cursorIndex(s)];
      if (!cur) return say('No candle to save.');
      let time = cur.time;
      let to: number | null = null;
      let fallback = `Candle ${when(cur.time)}`;
      if (kind === 'start') {
        time = s.active && s.startTime !== null ? s.startTime : cur.time;
        fallback = `Replay from ${when(time)}`;
      } else if (kind === 'range') {
        if (markA === null || markB === null || markA === markB) return say('Mark a range start and end on the Compare tab first.');
        time = Math.min(markA, markB);
        to = Math.max(markA, markB);
        fallback = `${when(time)} → ${when(to)}`;
      }
      const b = saved.add({ kind, label: labelInput.value || fallback, symbol: ws.meta().symbol, interval: iv().id, time, to });
      if (!b) return say('That could not be saved.');
      labelInput.value = '';
      say(saved.persistent ? `Saved “${b.label}”.` : `Saved “${b.label}” for this visit only: browser storage is unavailable.`);
    };

    const renderSavedTab = () => {
      const mk = (text: string, kind: Bookmark['kind'], title: string) => {
        const b = h('button', { type: 'button', class: 'btn', text, title });
        b.addEventListener('click', () => save(kind));
        return b;
      };
      const all = saved.list();
      const here = all.filter((b) => b.symbol === ws.meta().symbol && b.interval === iv().id);
      const others = all.filter((b) => !here.includes(b));
      const item = (b: Bookmark) => {
        const open = h('button', { type: 'button', class: 'btn', text: 'Open', 'data-open': b.id });
        open.addEventListener('click', () => openBookmark(b));
        const rename = h('button', { type: 'button', class: 'btn', text: 'Rename', 'data-rename': b.id, title: 'Rename to the text in the label box' });
        rename.addEventListener('click', () => {
          if (!saved.rename(b.id, labelInput.value)) return say('Type the new name in the label box first.');
          labelInput.value = '';
          say('Renamed.');
        });
        const del = h('button', { type: 'button', class: 'btn', text: 'Delete', 'data-delete': b.id });
        del.addEventListener('click', () => saved.remove(b.id));
        const actions: Node[] = [open];
        if (b.kind === 'range' && b.to !== null && here.includes(b)) {
          const cmp = h('button', { type: 'button', class: 'btn', text: 'Compare', 'data-compare': b.id, title: 'Add this saved range to the comparison' });
          cmp.addEventListener('click', () => {
            if (addPeriod(b.label, b.time, b.to as number)) {
              tab = 'compare';
              render();
            }
          });
          actions.push(cmp);
        }
        actions.push(rename, del);
        return h(
          'li',
          { class: 'tm-card', 'data-id': b.id },
          h('div', { class: 'tm-card-head' }, h('strong', { text: b.label }), chip(b.kind === 'candle' ? 'candle' : b.kind === 'start' ? 'replay start' : 'range', '#6b6654')),
          h('span', { class: 'mono tm-meta', text: `${b.symbol} · ${b.interval} · ${formatDateTime(b.time, iv().ms)}${b.to !== null ? ` → ${formatDateTime(b.to, iv().ms)}` : ''}` }),
          h('div', { class: 'tm-inline' }, ...actions),
        );
      };
      body.replaceChildren(
        section('Save', labelInput, h('div', { class: 'tm-inline' }, mk('Save candle', 'candle', 'Bookmark the candle at the replay position'), mk('Save replay start', 'start', 'Save the replay starting point'), mk('Save marked range', 'range', 'Save the range marked on the Compare tab')), note(saved.persistent ? 'Saved in this browser only.' : 'Browser storage is unavailable, so these last only until the page is closed.')),
        section(`This market (${here.length})`, here.length ? h('ul', { class: 'tm-saved' }, ...here.map(item)) : note('Nothing saved for this market and timeframe yet.')),
        others.length ? section(`Other markets (${others.length})`, h('ul', { class: 'tm-saved' }, ...others.map(item)), note('Opening one switches the market and timeframe.')) : '',
      );
    };

    const render = (s: ReplayState = replay.state) => {
      const candles = data();
      const end = cursorIndex(s);
      playBtn.replaceChildren(icon(s.playing ? ICONS.pause : ICONS.play));
      playBtn.setAttribute('aria-label', s.playing ? 'Pause replay' : 'Play replay');
      for (const b of speedSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(Number(b.dataset.speed) === s.speed));
      if (document.activeElement !== speedInput) speedInput.value = String(s.speed);
      liveBtn.disabled = !s.active;
      stopBtn.disabled = !s.active;
      const none = candles.length === 0;
      for (const b of [playBtn, back1, back10, fwd1, fwd10, dateBtn, markBtn]) b.disabled = none;
      scrub.disabled = none;
      scrub.max = String(Math.max(0, candles.length - 1));
      if (document.activeElement !== scrub) scrub.value = String(Math.max(0, end));
      const pct = Math.round(s.progress * 100);
      progress.setAttribute('aria-valuenow', String(pct));
      (progress.firstElementChild as HTMLElement).style.width = `${pct}%`;
      progress.hidden = !s.active;
      const cur = candles[end];
      setText(startLabel, candles[0] ? when(candles[0].time) : '');
      setText(endLabel, candles.length ? (s.active ? when(candles[candles.length - 1].time) : 'LIVE') : '');
      setText(cursorLabel, cur ? `${s.active ? 'Replaying' : 'At live edge'} · ${when(cur.time)}` : 'No data');
      const phase = ws.feed.status.phase;
      const label = none ? (phase === 'loading' ? 'LOADING' : 'UNAVAILABLE') : s.status === 'live' ? 'LIVE' : s.status === 'playing' ? `REPLAY · ${s.speed}×` : s.status === 'ended' ? 'REPLAY · END' : 'REPLAY · PAUSED';
      setText(statusChip, label);
      statusChip.dataset.state = none ? 'none' : s.status;
      setText(statusText, none ? (phase === 'loading' ? 'Loading history…' : 'No history is loaded, so there is nothing to replay.') : s.active ? `${(s.index + 1).toLocaleString()} of ${s.total.toLocaleString()} candles · ${pct}% of the replay range` : 'Showing live data. Press play, drag the timeline or pick a date to start a replay.');
      if (candles.length) {
        dateInput.min = toLocalInput(candles[0].time);
        dateInput.max = toLocalInput(candles[candles.length - 1].time);
        if (document.activeElement !== dateInput && cur) dateInput.value = toLocalInput(cur.time);
      }
      ws.root.classList.toggle('replaying', s.active);
      ws.setQuoteHidden(s.active && !revealFuture);
      for (const b of tabSeg.querySelectorAll<HTMLButtonElement>('button')) {
        const on = b.dataset.tab === tab;
        b.setAttribute('aria-selected', String(on));
        b.setAttribute('aria-checked', String(on));
      }
      if (tab !== 'compare') {
        if (comparing && end >= 60) updateCompare(s, document.createElement('div'));
        else if (!comparing) ws.chart.setOverlays({ compare: null });
      }
      if (tab === 'replay') {
        if (s.active) syncMemory(end);
        renderReplayTab(s);
      } else if (tab === 'inspect') renderInspectTab(s);
      else if (tab === 'compare') renderCompareTab(s);
      else renderSavedTab();
      syncRegions(end);
    };

    const resetSession = () => {
      selectedTime = null;
      markA = null;
      markB = null;
      periods = [];
      analogKey = '';
      similarKey = '';
      revealFuture = false;
      memoryKey = '';
      memory.clear();
    };

    playBtn.addEventListener('click', () => replay.toggle());
    stopBtn.addEventListener('click', () => replay.stop());
    back10.addEventListener('click', () => replay.step(-10));
    back1.addEventListener('click', () => replay.step(-1));
    fwd1.addEventListener('click', () => replay.step(1));
    fwd10.addEventListener('click', () => replay.step(10));
    liveBtn.addEventListener('click', () => {
      replay.exit();
      revealFuture = false;
      ws.chart.resetView();
      say('');
    });
    speedSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
      if (b) replay.setSpeed(Number(b.dataset.speed));
    });
    speedInput.addEventListener('change', () => {
      const v = Number(speedInput.value);
      if (Number.isFinite(v) && v > 0) replay.setSpeed(v);
      speedInput.value = String(replay.state.speed);
    });
    const jump = () => {
      const t = new Date(dateInput.value).getTime();
      const candles = replay.state.active ? data() : ws.chart.getAllCandles();
      if (!Number.isFinite(t) || !candles.length) return say('Choose a date and time first.');
      const first = candles[0].time;
      const last = candles[candles.length - 1].time;
      if (t < first || t >= last + iv().ms) return say(`That time is outside the loaded history (${when(first)} → ${when(last)}).`);
      selectedTime = null;
      replay.pause();
      replay.seekTime(t);
      const at = data()[replay.state.index].time;
      say(t - at >= iv().ms ? `No candle exists at that time; showing the last one before it, ${when(at)}.` : '');
    };
    dateBtn.addEventListener('click', jump);
    dateInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') jump();
    });
    markBtn.addEventListener('click', () => {
      save('candle');
      render();
    });
    scrub.addEventListener('input', () => replay.seekIndex(Number(scrub.value)));
    tabSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
      if (!b) return;
      tab = b.dataset.tab as Tab;
      render();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        replay.toggle();
      }
    };
    const onVisibility = () => {
      if (document.hidden) replay.suspend();
      else replay.resume();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisibility);
    const offs = [
      replay.on(render),
      saved.on(() => render()),
      ws.onChange(() => {
        if (pendingOpen && pendingOpen.symbol === ws.meta().symbol && pendingOpen.interval === iv().id && ws.chart.getAllCandles().length && ws.feed.status.phase !== 'loading') {
          const b = pendingOpen;
          pendingOpen = null;
          openBookmark(b);
          return;
        }
        if (replay.state.active) return;
        render();
      }),
      ws.chart.subscribe('reset', () => {
        replay.exit();
        resetSession();
        if (!pendingOpen) say('');
      }),
      ws.chart.subscribe('select', (info) => {
        const next = info?.candle.time ?? null;
        if (next === selectedTime) return;
        selectedTime = next;
        if (tab === 'inspect') render();
      }),
    ];
    render();
    const carried = ws.asOf();
    ws.setAsOf(null);
    const applyRequest = (carried: number | null) => {
      const request = takeHandoff('time-machine');
      const transient = (time: number, to: number | null, label: string): Bookmark => ({ id: '', kind: to === null ? 'start' : 'range', label, symbol: request?.symbol ?? ws.meta().symbol, interval: request?.interval ?? iv().id, time, to, createdAt: 0 });
      if (request?.from !== undefined && request.to !== undefined && request.to > request.from) openBookmark(transient(request.from, request.to, 'the selected period'));
      else if (request?.candleTime !== undefined) openBookmark(transient(request.candleTime, null, 'the selected candle'));
      else if (carried !== null) openBookmark(transient(carried, null, 'the replay point'));
    };
    applyRequest(carried);
    offs.push(onHandoff('time-machine', () => applyRequest(null)));
    let destroyed = false;
    return {
      destroy() {
        if (destroyed) return;
        destroyed = true;
        document.removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVisibility);
        for (const off of offs) off();
        replay.exit();
        replay.destroy();
        memory.clear();
        ws.chart.setOverlays({ compare: null, regions: [] });
        ws.root.classList.remove('replaying');
        ws.setQuoteHidden(false);
      },
    };
  },
};
