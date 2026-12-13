import { formatDateTime } from '../core/index.ts';
import { buildBrief, type BriefSection } from '../intelligence/brief.ts';
import { VolatilityMemory } from '../intelligence/vol-memory.ts';
import { h } from './dom.ts';
import { handoff } from './handoff.ts';
import type { Workspace } from './workspace.ts';

export interface BriefDrawer {
  open(): void;
  close(): void;
  destroy(): void;
}

export function createBriefDrawer(ws: Workspace, host: HTMLElement): BriefDrawer {
  const body = h('div', { class: 'drawer-body brief' });
  const closeBtn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Close explanation', text: '✕' });
  const drawer = h(
    'div',
    { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'brief-title', hidden: true },
    h('header', { class: 'drawer-head' }, h('h2', { class: 'drawer-title', id: 'brief-title', text: 'Explain this view' }), closeBtn),
    body,
  );
  const scrim = h('div', { class: 'scrim', hidden: true });
  host.append(scrim, drawer);
  let returnFocus: HTMLElement | null = null;

  const close = () => {
    drawer.hidden = true;
    scrim.hidden = true;
    returnFocus?.focus();
    returnFocus = null;
  };

  const part = (index: number, title: string, section: BriefSection, action: HTMLButtonElement) =>
    h(
      'section',
      { class: 'brief-part' },
      h('h3', { class: 'brief-part-title' }, h('span', { class: 'brief-num mono', 'aria-hidden': 'true', text: String(index).padStart(2, '0') }), title),
      ...section.lines.map((text) => h('p', { text })),
      action,
    );

  const leave = (go: () => void) => () => {
    returnFocus = null;
    close();
    go();
  };

  const render = () => {
    ws.syncMemory();
    const range = ws.chart.getState().visibleRange;
    const asOf = ws.asOf() ?? ws.chart.getState().replayCursor;
    const iv = ws.interval();
    const meta = ws.meta();
    const now = Date.now();
    const candles = ws.chart.getAllCandles().filter((c) => (asOf === null ? c.time + iv.ms <= now : c.time <= asOf));
    let memory = ws.memory;
    if (asOf !== null && ws.asOf() === null) {
      memory = new VolatilityMemory(ws.memory.config);
      memory.update(candles);
    }
    const to = range ? Math.min(range.to, asOf ?? range.to) : 0;
    const brief = range
      ? buildBrief({
          symbol: meta.symbol,
          precision: meta.precision,
          interval: iv,
          candles,
          from: range.from,
          to,
          memory,
          records: ws.recorder.records({ candleFrom: range.from, candleTo: to, eventTo: asOf === null ? undefined : asOf + iv.ms - 1 }),
        })
      : null;
    if (!brief) {
      body.replaceChildren(h('p', { class: 'inspect-note', text: 'At least two closed candles must be on screen to explain a move. Zoom out or wait for more data.' }));
      return;
    }
    const context = { stream: 'market' as const, symbol: meta.symbol, interval: iv.id };
    const button = (text: string, go: () => void) => {
      const b = h('button', { type: 'button', class: 'btn', text });
      b.addEventListener('click', leave(go));
      return b;
    };
    body.replaceChildren(
      h('p', { class: 'brief-range mono', text: `${meta.symbol} · ${iv.label} · ${formatDateTime(brief.from, iv.ms)} → ${formatDateTime(brief.to, iv.ms)}${asOf === null ? '' : ' · replay'}` }),
      h('p', { class: 'brief-headline', text: brief.headline }),
      part(1, 'What price did', brief.price, button('Open the largest candle', () => ws.openAutopsy(brief.largest.time))),
      part(2, 'How volatile it was', brief.volatility, button('Open in Volatility Memory', () => handoff('volatility', { ...context, candleTime: brief.to }))),
      part(3, 'Whether the data can be trusted', brief.data, button('See every event in Flight Recorder', () => handoff('flight-recorder', { ...context, from: brief.from, to: brief.to + iv.ms - 1 }))),
      part(4, 'What followed similar conditions', brief.precedent, button('Replay this period in Time Machine', () => handoff('time-machine', { ...context, from: brief.from, to: brief.to }))),
    );
  };

  const onKey = (e: KeyboardEvent) => {
    if (drawer.hidden) return;
    if (e.key === 'Escape') close();
    if (e.key !== 'Tab') return;
    const items = [...drawer.querySelectorAll<HTMLElement>('button')];
    const edge = e.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement === edge || !drawer.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? items[items.length - 1] : items[0]).focus();
    }
  };
  closeBtn.addEventListener('click', close);
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  return {
    open() {
      returnFocus = document.activeElement as HTMLElement | null;
      render();
      drawer.hidden = false;
      scrim.hidden = false;
      body.scrollTop = 0;
      closeBtn.focus();
    },
    close,
    destroy() {
      document.removeEventListener('keydown', onKey);
      drawer.remove();
      scrim.remove();
    },
  };
}
