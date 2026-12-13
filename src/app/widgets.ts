import type { VolLevel } from '../intelligence/vol-memory.ts';
import { formatDateTime, formatPercent, formatPrice, formatVolume, type Candle, type CandleInfo, type ProcessingOutcome } from '../core/index.ts';
import { h } from './dom.ts';

export const OUTCOME_COLOR: Record<ProcessingOutcome, string> = {
  created: '#1a2fd6',
  updated: '#5c584a',
  'out-of-order': '#7d5600',
  'late-update': '#c2570c',
  superseded: '#b44a92',
  duplicate: '#6b6654',
  revised: '#1a2fd6',
  reconciled: '#0f7d76',
  unchanged: '#5c584a',
  rejected: '#e0401c',
};

export const LEVEL_COLOR: Record<VolLevel, string> = { low: '#0f7d76', normal: '#6b6654', high: '#6b4a00', extreme: '#e0401c' };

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
