import { formatDateTime, formatPercent, ordinal } from '../../core/index.ts';
import type { VolatilityAnalysis } from '../../intelligence/volatility.ts';
import { h, setText } from '../dom.ts';
import { investigate } from '../investigation.ts';
import { chip, definitionList, section } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

const WINDOWS = [10, 20, 50] as const;
const REGIME_COLOR = { expansion: '#f97362', contraction: '#38bdf8', normal: '#94a3b8' } as const;

export const volatilityDestination: WorkspaceDestination = {
  id: 'volatility',
  label: 'Volatility Memory',
  short: 'Volatility',
  icon: 'M3 12h3l3-8 4 16 3-8h5',
  description: 'Rolling volatility with regime bands, expansions, contractions and past analogs.',
  mount(ws) {
    let window = 20;
    const windowSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Volatility window' });
    for (const w of WINDOWS) windowSeg.append(h('button', { type: 'button', role: 'radio', 'data-window': w, 'aria-checked': String(w === window), text: `σ${w}`, title: `${w}-candle rolling volatility` }));
    const big = h('div', { class: 'vol-big mono' });
    const regime = h('div', { class: 'vol-regime' });
    const gauge = h('div', { class: 'gauge', role: 'meter', 'aria-label': 'Volatility percentile', 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('span', { class: 'gauge-low' }), h('span', { class: 'gauge-high' }), h('span', { class: 'gauge-needle' }));
    const compare = h('div');
    const explain = h('div', { class: 'explain' });
    const forensicBtn = h('button', { type: 'button', class: 'btn', text: 'Investigate events in this regime', title: 'Open the Flight Recorder filtered to the market-time range of the current or latest regime' });
    const analogs = h('ol', { class: 'item-list' });
    const segments = h('ol', { class: 'item-list' });
    ws.slots.panel.append(
      section('Volatility now', h('div', { class: 'row' }, windowSeg), h('div', { class: 'vol-head' }, big, regime), gauge, h('div', { class: 'gauge-scale mono' }, h('span', { text: '0' }), h('span', { text: 'percentile of loaded history' }), h('span', { text: '100' }))),
      section('Comparison windows', compare),
      section('What it means', explain, forensicBtn),
      section('Similar past episodes', analogs),
      section('Recent regimes', segments),
    );
    const strip = h('div', { class: 'regime-strip', role: 'list', 'aria-label': 'Volatility regimes over time' });
    ws.slots.timeline.append(h('div', { class: 'strip-wrap' }, h('div', { class: 'strip-legend' }, chip('Expansion', REGIME_COLOR.expansion), chip('Contraction', REGIME_COLOR.contraction)), strip));
    ws.slots.timeline.hidden = false;

    const focus = (from: number, to: number) => {
      const candles = ws.chart.getAllCandles();
      const pad = (to - from) * 0.6 + ws.interval().ms * 10;
      ws.chart.setVisibleRange(Math.max(candles[0]?.time ?? from, from - pad), to + pad);
      ws.chart.select(to);
    };

    const apply = (a: VolatilityAnalysis) => {
      ws.chart.setStudy({
        label: `Volatility σ${a.window} · % per candle`,
        color: '#c084fc',
        values: a.values,
        bands: Number.isFinite(a.low) ? [
          { value: a.high, label: 'expansion', color: 'rgba(249,115,98,0.6)' },
          { value: a.low, label: 'contraction', color: 'rgba(56,189,248,0.6)' },
        ] : [],
        format: (v) => `${v.toFixed(3)}%`,
      });
      ws.chart.setOverlays({
        regions: a.segments.map((s) => ({ from: s.from, to: s.to, color: s.kind === 'expansion' ? 'rgba(249,115,98,0.07)' : 'rgba(56,189,248,0.06)', label: s.kind === 'expansion' ? 'EXP' : 'CTR' })),
      });
    };

    const render = () => {
      const a = ws.volatility(window);
      apply(a);
      const iv = ws.interval();
      for (const b of windowSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(Number(b.dataset.window) === window));
      const c = a.current;
      setText(big, c ? `${c.value.toFixed(3)}%` : '—');
      regime.replaceChildren(c ? chip(c.regime, REGIME_COLOR[c.regime]) : '', c ? h('span', { class: 'muted', text: `${ordinal(c.percentile)} pct · ${a.regimeBars} candle${a.regimeBars === 1 ? "" : "s"}` }) : '');
      gauge.style.setProperty('--needle', `${c ? c.percentile : 0}%`);
      gauge.setAttribute('aria-valuenow', String(Math.round(c?.percentile ?? 0)));
      compare.replaceChildren(
        definitionList([
          [`Short σ${a.window}`, c ? `${c.value.toFixed(3)}%` : '—'],
          [`Long σ${a.longWindow}`, a.longValue !== null ? `${a.longValue.toFixed(3)}%` : '—'],
          ['Short ÷ long', a.ratio !== null ? `${a.ratio.toFixed(2)}×` : '—'],
          ['Contraction below', Number.isFinite(a.low) ? `${a.low.toFixed(3)}%` : '—'],
          ['Median', Number.isFinite(a.median) ? `${a.median.toFixed(3)}%` : '—'],
          ['Expansion above', Number.isFinite(a.high) ? `${a.high.toFixed(3)}%` : '—'],
        ]),
      );
      explain.replaceChildren(...a.explanation.map((t) => h('p', { text: t })));
      const latestSeg = a.segments[a.segments.length - 1];
      forensicBtn.disabled = !latestSeg;
      forensicBtn.textContent = latestSeg ? `Investigate events in the ${latestSeg.kind} from ${formatDateTime(latestSeg.from, iv.ms)}` : 'No regime to investigate';
      forensicBtn.onclick = latestSeg ? () => investigate({ stream: 'market', from: latestSeg.from, to: latestSeg.to + iv.ms - 1 }) : null;
      analogs.replaceChildren(
        ...(a.analogs.length
          ? a.analogs.map((an) => {
              const b = h(
                'button',
                { type: 'button', class: 'item' },
                h('span', { class: 'item-title mono', text: formatDateTime(an.time, iv.ms) }),
                h('span', { class: 'item-sub', text: `σ ${an.value.toFixed(3)}% → next ${a.horizon}: ${formatPercent(an.forwardMovePct)} move, ${an.forwardRangePct.toFixed(2)}% range, then ${an.nextRegime}` }),
              );
              b.addEventListener('click', () => focus(an.time, an.time + a.horizon * iv.ms));
              return h('li', {}, b);
            })
          : [h('li', { class: 'empty', text: 'No comparable episodes in the loaded history.' })]),
      );
      const recent = a.segments.slice(-6).reverse();
      segments.replaceChildren(
        ...(recent.length
          ? recent.map((s) => {
              const b = h('button', { type: 'button', class: 'item' }, chip(s.kind, REGIME_COLOR[s.kind]), h('span', { class: 'item-sub', text: `${formatDateTime(s.from, iv.ms)} · ${s.bars} candles · σ ${s.kind === 'expansion' ? 'peak' : 'low'} ${s.peak.toFixed(3)}%` }));
              b.addEventListener('click', () => focus(s.from, s.to));
              return h('li', {}, b);
            })
          : [h('li', { class: 'empty', text: 'No sustained regimes yet.' })]),
      );
      const candles = ws.chart.getAllCandles();
      const t0 = candles[0]?.time ?? 0;
      const span = Math.max(1, (candles[candles.length - 1]?.time ?? 1) - t0);
      strip.replaceChildren(
        ...a.segments.map((s) => {
          const seg = h('button', { type: 'button', class: 'strip-seg', role: 'listitem', title: `${s.kind} · ${formatDateTime(s.from, iv.ms)} · ${s.bars} candles`, 'aria-label': `${s.kind} starting ${formatDateTime(s.from, iv.ms)}` });
          seg.style.left = `${((s.from - t0) / span) * 100}%`;
          seg.style.width = `max(3px, ${((s.to - s.from + iv.ms) / span) * 100}%)`;
          seg.style.background = REGIME_COLOR[s.kind];
          seg.addEventListener('click', () => focus(s.from, s.to));
          return seg;
        }),
      );
    };

    windowSeg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-window]');
      if (!b) return;
      window = Number(b.dataset.window);
      render();
    });
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const throttled = () => {
      const now = performance.now();
      if (now - last > 400) {
        last = now;
        render();
      } else if (!pending) {
        pending = setTimeout(() => {
          pending = null;
          last = performance.now();
          render();
        }, 400);
      }
    };
    const off = ws.onChange(throttled);
    render();
    return {
      destroy() {
        off();
        if (pending) clearTimeout(pending);
        ws.chart.setStudy(null);
        ws.chart.setOverlays({ regions: [] });
      },
    };
  },
};
