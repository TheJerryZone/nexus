import { formatDateTime, formatPercent, formatPrice } from '../../core/index.ts';
import { findAnalog, type AnalogMatch } from '../../intelligence/analog.ts';
import { REPLAY_SPEEDS, ReplayController, type ReplayState } from '../../intelligence/replay.ts';
import { h, setText } from '../dom.ts';
import { investigate } from '../investigation.ts';
import { definitionList, section } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

const ICONS = {
  play: 'M7 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
};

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

export const timeMachineDestination: WorkspaceDestination = {
  id: 'time-machine',
  label: 'Time Machine',
  short: 'Replay',
  icon: 'M12 7v5l3 2M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  description: 'Rewind the market, replay it at any speed and compare it with the past.',
  mount(ws) {
    const replay = new ReplayController({ setReplayCursor: (t) => ws.chart.setReplayCursor(t), getAllCandles: () => ws.chart.getAllCandles() });
    const playBtn = h('button', { type: 'button', class: 'btn btn-icon btn-accent', 'aria-label': 'Play replay', title: 'Play / pause (Space)' });
    const back10 = h('button', { type: 'button', class: 'btn', text: '−10', title: 'Back 10 candles', 'aria-label': 'Back 10 candles' });
    const back1 = h('button', { type: 'button', class: 'btn', text: '−1', title: 'Back one candle', 'aria-label': 'Back one candle' });
    const fwd1 = h('button', { type: 'button', class: 'btn', text: '+1', title: 'Forward one candle', 'aria-label': 'Forward one candle' });
    const fwd10 = h('button', { type: 'button', class: 'btn', text: '+10', title: 'Forward 10 candles', 'aria-label': 'Forward 10 candles' });
    const liveBtn = h('button', { type: 'button', class: 'btn btn-live', text: 'Return to live', title: 'Leave replay and return to the live edge' });
    const speedSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Replay speed' });
    for (const s of REPLAY_SPEEDS) speedSeg.append(h('button', { type: 'button', role: 'radio', 'data-speed': s, 'aria-checked': 'false', text: `${s}×`, title: `${s} candles per second` }));
    const stateRows = h('div');
    const compareToggle = h('button', { type: 'button', class: 'btn', 'aria-pressed': 'false', text: 'Compare with the most similar past window' });
    const compareBody = h('div', { class: 'compare-body' });
    const thenNow = h('div');
    const forensicBtn = h('button', { type: 'button', class: 'btn', text: 'Investigate events at cursor', title: 'Open the Flight Recorder on the candle at the replay cursor' });
    const forensicNote = h('p', { class: 'inspect-note' });
    let cursorTime: number | null = null;

    ws.slots.panel.append(
      section('Replay', h('div', { class: 'replay-controls' }, back10, back1, playBtn, fwd1, fwd10), h('div', { class: 'row' }, speedSeg), stateRows, liveBtn),
      section('Then vs now', thenNow, forensicBtn, forensicNote),
      section('Historical comparison', h('p', { class: 'inspect-note', text: 'Finds the earlier stretch whose candle-by-candle returns best match the 30 candles before the cursor, then draws what happened next.' }), compareToggle, compareBody),
    );

    const scrub = h('input', { type: 'range', class: 'scrubber', min: 0, max: 0, step: 1, value: 0, 'aria-label': 'Replay position' });
    const startLabel = h('span', { class: 'mono' });
    const cursorLabel = h('span', { class: 'mono scrub-cursor' });
    const endLabel = h('span', { class: 'mono' });
    ws.slots.timeline.append(h('div', { class: 'scrub-wrap' }, scrub, h('div', { class: 'scrub-labels' }, startLabel, cursorLabel, endLabel)));
    ws.slots.timeline.hidden = false;

    let comparing = false;
    let analog: AnalogMatch | null = null;
    let analogKey = '';

    const updateCompare = (s: ReplayState) => {
      const candles = ws.chart.getAllCandles();
      const end = s.active ? s.index : candles.length - 1;
      if (!comparing || end < 60) {
        ws.chart.setOverlays({ compare: null });
        compareBody.replaceChildren(comparing ? h('p', { class: 'inspect-note', text: 'Not enough history before the cursor to compare.' }) : '');
        return;
      }
      const key = `${ws.dataVersion()}|${end}`;
      if (key !== analogKey) {
        analogKey = key;
        analog = findAnalog(candles, end, 30, 30);
      }
      if (!analog) {
        ws.chart.setOverlays({ compare: null });
        compareBody.replaceChildren(h('p', { class: 'inspect-note', text: 'No comparable window found.' }));
        return;
      }
      const a = analog;
      const iv = ws.interval();
      ws.chart.setOverlays({ compare: { label: `Analog ${formatDateTime(candles[a.startIndex].time, iv.ms)} · r=${a.correlation.toFixed(2)}`, color: '#c084fc', anchorTime: candles[end - 30].time, closes: a.closes } });
      const jump = h('button', { type: 'button', class: 'btn', text: 'Show this period on the chart' });
      jump.addEventListener('click', () => {
        replay.seekIndex(Math.min(candles.length - 1, a.endIndex + 30));
        ws.chart.setVisibleRange(candles[a.startIndex].time, candles[Math.min(candles.length - 1, a.endIndex + 30)].time);
      });
      compareBody.replaceChildren(
        definitionList([
          ['Matched window', `${formatDateTime(candles[a.startIndex].time, iv.ms)} → ${formatDateTime(candles[a.endIndex].time, iv.ms)}`],
          ['Similarity', `${(a.correlation * 100).toFixed(0)}% correlation`],
          ['What followed', `${formatPercent(a.forwardMovePct)} over ${a.closes.length - 31} candles`],
        ]),
        h('p', { class: 'inspect-note', text: 'The purple line shows that earlier path, scaled to the current price. A similar shape does not predict what happens next.' }),
        jump,
      );
    };

    const render = (s: ReplayState = replay.state) => {
      const candles = ws.chart.getAllCandles();
      const iv = ws.interval();
      const p = ws.meta().precision;
      playBtn.replaceChildren(icon(s.playing ? ICONS.pause : ICONS.play));
      playBtn.setAttribute('aria-label', s.playing ? 'Pause replay' : 'Play replay');
      for (const b of speedSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(Number(b.dataset.speed) === s.speed));
      liveBtn.disabled = !s.active;
      scrub.max = String(Math.max(0, candles.length - 1));
      if (document.activeElement !== scrub) scrub.value = String(s.active ? s.index : candles.length - 1);
      setText(startLabel, candles[0] ? formatDateTime(candles[0].time, iv.ms) : '');
      setText(endLabel, candles.length ? 'LIVE' : '');
      const cursorCandle = s.active ? candles[s.index] : candles[candles.length - 1];
      setText(cursorLabel, cursorCandle ? `${s.active ? 'Replaying' : 'At live edge'} · ${formatDateTime(cursorCandle.time, iv.ms)}` : 'No data');
      ws.root.classList.toggle('replaying', s.active);
      cursorTime = cursorCandle?.time ?? null;
      const recorded = cursorTime === null ? 0 : ws.recorder.forCandle(cursorTime).length;
      forensicBtn.disabled = recorded === 0;
      setText(forensicNote, cursorTime === null ? '' : recorded ? `${recorded} retained event${recorded === 1 ? '' : 's'} for the candle at the cursor.` : 'No retained events for the candle at the cursor.');
      stateRows.replaceChildren(
        definitionList([
          ['Mode', s.active ? (s.playing ? `Playing at ${s.speed}×` : 'Paused') : 'Live'],
          ['Position', s.active ? `${s.index + 1} / ${s.total}` : `${s.total} / ${s.total}`],
          ['Behind live', s.active ? `${s.total - 1 - s.index} candles` : '—'],
        ]),
      );
      const last = candles[candles.length - 1];
      if (cursorCandle && last) {
        const move = ((last.close - cursorCandle.close) / cursorCandle.close) * 100;
        thenNow.replaceChildren(
          definitionList([
            ['Then', `${formatPrice(cursorCandle.close, p)} · ${formatDateTime(cursorCandle.time, iv.ms)}`],
            ['Now', `${formatPrice(last.close, p)} · ${formatDateTime(last.time, iv.ms)}`],
            ['Move since', s.active ? formatPercent(move) : '—'],
          ]),
        );
      } else thenNow.replaceChildren(h('p', { class: 'inspect-note', text: 'Waiting for data.' }));
      updateCompare(s);
    };

    playBtn.addEventListener('click', () => replay.toggle());
    forensicBtn.addEventListener('click', () => cursorTime !== null && investigate({ stream: 'market', candleTime: cursorTime }));
    back10.addEventListener('click', () => replay.step(-10));
    back1.addEventListener('click', () => replay.step(-1));
    fwd1.addEventListener('click', () => replay.step(1));
    fwd10.addEventListener('click', () => replay.step(10));
    liveBtn.addEventListener('click', () => {
      replay.exit();
      ws.chart.resetView();
    });
    speedSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
      if (b) replay.setSpeed(Number(b.dataset.speed));
    });
    scrub.addEventListener('input', () => {
      const i = Number(scrub.value);
      if (i >= ws.chart.getAllCandles().length - 1 && replay.state.active && !replay.state.playing) replay.exit();
      else replay.seekIndex(i);
    });
    compareToggle.addEventListener('click', () => {
      comparing = !comparing;
      compareToggle.setAttribute('aria-pressed', String(comparing));
      analogKey = '';
      render();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        replay.toggle();
      }
    };
    document.addEventListener('keydown', onKey);
    const offs = [
      replay.on(render),
      ws.onChange(() => {
        replay.refresh();
        render();
      }),
      ws.chart.subscribe('reset', () => replay.exit()),
    ];
    render();
    return {
      destroy() {
        document.removeEventListener('keydown', onKey);
        for (const off of offs) off();
        replay.exit();
        replay.destroy();
        ws.chart.setOverlays({ compare: null });
        ws.root.classList.remove('replaying');
      },
    };
  },
};
