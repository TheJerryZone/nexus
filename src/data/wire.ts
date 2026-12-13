import { isValidCandle } from '../core/data-normalizer.ts';
import type { Candle } from '../core/types.ts';

export interface HistoryPayload {
  readonly symbol: string;
  readonly interval: string;
  readonly fetchedAt: number;
  readonly stale: boolean;
  readonly bars: readonly Candle[];
}

export interface QuotePayload {
  readonly symbol: string;
  readonly price: number;
  readonly previousClose: number | null;
  readonly change: number | null;
  readonly percentChange: number | null;
  readonly time: number;
  readonly isMarketOpen: boolean | null;
  readonly fetchedAt: number;
  readonly stale: boolean;
}

export interface ApiErrorPayload {
  readonly error: string;
  readonly code: 'unconfigured' | 'rate-limited' | 'bad-request' | 'upstream' | 'unavailable' | 'not-found' | 'forbidden';
  readonly retryAfterMs?: number;
}

export type UpstreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'unconfigured';

export type ServerMessage =
  | { readonly type: 'status'; readonly upstream: UpstreamState; readonly attempt: number; readonly retryInMs: number | null; readonly detail: string }
  | { readonly type: 'price'; readonly id?: string; readonly symbol: string; readonly price: number; readonly time: number; readonly dayVolume: number | null; readonly receivedAt: number }
  | { readonly type: 'subscription'; readonly symbol: string; readonly ok: boolean; readonly detail: string };

export type ClientMessage =
  | { readonly type: 'subscribe'; readonly symbol: string }
  | { readonly type: 'unsubscribe'; readonly symbol: string };

const ERROR_CODES: readonly ApiErrorPayload['code'][] = ['unconfigured', 'rate-limited', 'bad-request', 'upstream', 'unavailable', 'not-found', 'forbidden'];
const UPSTREAM_STATES: readonly UpstreamState[] = ['idle', 'connecting', 'open', 'reconnecting', 'unconfigured'];

const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const finiteOrNull = (v: unknown): v is number | null => v === null || finite(v);

export function parseHistoryPayload(raw: unknown): HistoryPayload | null {
  const r = record(raw);
  if (!r || typeof r.symbol !== 'string' || typeof r.interval !== 'string' || !finite(r.fetchedAt) || typeof r.stale !== 'boolean' || !Array.isArray(r.bars)) return null;
  const bars: Candle[] = [];
  let previous = -Infinity;
  for (const item of r.bars) {
    const b = record(item);
    if (!b || !finite(b.time) || !finite(b.open) || !finite(b.high) || !finite(b.low) || !finite(b.close) || !finiteOrNull(b.volume)) return null;
    const candle: Candle = { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    if (!isValidCandle(candle) || candle.time <= previous) return null;
    previous = candle.time;
    bars.push(candle);
  }
  return { symbol: r.symbol, interval: r.interval, fetchedAt: r.fetchedAt, stale: r.stale, bars };
}

export function parseQuotePayload(raw: unknown): QuotePayload | null {
  const r = record(raw);
  if (!r || typeof r.symbol !== 'string' || !finite(r.price) || r.price <= 0 || !finite(r.time) || !finite(r.fetchedAt) || typeof r.stale !== 'boolean') return null;
  if (!finiteOrNull(r.previousClose) || !finiteOrNull(r.change) || !finiteOrNull(r.percentChange) || (r.isMarketOpen !== null && typeof r.isMarketOpen !== 'boolean')) return null;
  return { symbol: r.symbol, price: r.price, previousClose: r.previousClose, change: r.change, percentChange: r.percentChange, time: r.time, isMarketOpen: r.isMarketOpen, fetchedAt: r.fetchedAt, stale: r.stale };
}

export function parseApiError(raw: unknown): ApiErrorPayload | null {
  const r = record(raw);
  const code = ERROR_CODES.find((c) => c === r?.code);
  if (!r || typeof r.error !== 'string' || !code) return null;
  return finite(r.retryAfterMs) ? { error: r.error, code, retryAfterMs: r.retryAfterMs } : { error: r.error, code };
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  const r = record(raw);
  if (!r) return null;
  if (r.type === 'price') {
    if (typeof r.symbol !== 'string' || !finite(r.price) || r.price <= 0 || !finite(r.time) || !finiteOrNull(r.dayVolume) || !finite(r.receivedAt) || (r.id !== undefined && typeof r.id !== 'string')) return null;
    return { type: 'price', id: r.id, symbol: r.symbol, price: r.price, time: r.time, dayVolume: r.dayVolume, receivedAt: r.receivedAt };
  }
  if (r.type === 'subscription') {
    if (typeof r.symbol !== 'string' || typeof r.ok !== 'boolean' || typeof r.detail !== 'string') return null;
    return { type: 'subscription', symbol: r.symbol, ok: r.ok, detail: r.detail };
  }
  if (r.type === 'status') {
    const upstream = UPSTREAM_STATES.find((s) => s === r.upstream);
    if (!upstream || !finite(r.attempt) || !finiteOrNull(r.retryInMs) || typeof r.detail !== 'string') return null;
    return { type: 'status', upstream, attempt: r.attempt, retryInMs: r.retryInMs, detail: r.detail };
  }
  return null;
}

export function parseClientMessage(raw: unknown): ClientMessage | null {
  const r = record(raw);
  if (!r || typeof r.symbol !== 'string' || (r.type !== 'subscribe' && r.type !== 'unsubscribe')) return null;
  return { type: r.type, symbol: r.symbol.trim().toUpperCase() };
}
