import type { VolLevel } from '../intelligence/vol-memory.ts';
import { formatDateTime, formatPercent, formatPrice, formatVolume, type Candle, type CandleInfo, type ProcessingOutcome } from '../core/index.ts';
import { h } from './dom.ts';

export const OUTCOME_COLOR: Record<ProcessingOutcome, string> = {
  created: '#38bdf8',
  updated: '#64748b',
  'out-of-order': '#f59e0b',
  'late-update': '#fb923c',
  superseded: '#a78bfa',
  duplicate: '#94a3b8',
  revised: '#22d3ee',
  reconciled: '#2dd4bf',
  unchanged: '#334155',
  rejected: '#f97362',
};

export const LEVEL_COLOR: Record<VolLevel, string> = { low: '#38bdf8', normal: '#94a3b8', high: '#f59e0b', extreme: '#f97362' };

export function chip(text: string, color: string, extra = ''): HTMLSpanElement {
  const el = h('span', { class: `chip ${extra}`.trim(), text });
  el.style.setProperty('--chip', color);
  return el;
}

export function definitionList(rows: readonly (readonly [string, string])[], className = 'inspect-grid mono'): HTMLDListElement {
  return h('dl', { class: className }, ...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
}

export function candleRows(info: CandleInfo, precision: number, intervalMs: number): [string, string][] {
  const c = info.candle;
  const delta = info.previous ? ((c.close - info.previous.close) / info.previous.close) * 100 : null;
  return [
    ['Time', formatDateTime(c.time, intervalMs)],
    ['Open', formatPrice(c.open, precision)],
    ['High', formatPrice(c.high, precision)],
    ['Low', formatPrice(c.low, precision)],
    ['Close', formatPrice(c.close, precision)],
    ['Change', delta === null ? '—' : formatPercent(delta)],
    ['Range', formatPrice(c.high - c.low, precision)],
    ['Volume', c.volume === null ? 'Not provided' : formatVolume(c.volume)],
    ['Events', String(info.meta?.events ?? 0)],
    ['Revisions', String(info.meta?.revisions ?? 0)],
    ['Late', String(info.meta?.lateEvents ?? 0)],
  ];
}

export function candleDiff(before: Candle | null, after: Candle | null, precision: number): HTMLTableElement {
  const fields = ['open', 'high', 'low', 'close', 'volume'] as const;
  const fmt = (c: Candle | null, f: (typeof fields)[number]) => (c ? (f === 'volume' ? formatVolume(c.volume) : formatPrice(c[f], precision)) : '—');
  return h(
    'table',
    { class: 'diff mono' },
    h('thead', {}, h('tr', {}, h('th', { text: '' }), h('th', { text: 'Before' }), h('th', { text: 'After' }))),
    h(
      'tbody',
      {},
      ...fields.map((f) => {
        const changed = (before?.[f] ?? null) !== (after?.[f] ?? null);
        return h('tr', { class: changed ? 'changed' : '' }, h('th', { text: f[0].toUpperCase() + f.slice(1) }), h('td', { text: fmt(before, f) }), h('td', { text: fmt(after, f) }));
      }),
    ),
  );
}

export function section(title: string, ...children: (Node | string | null | false)[]): HTMLElement {
  return h('section', { class: 'panel' }, h('h2', { class: 'inspect-title', text: title }), ...children);
}
