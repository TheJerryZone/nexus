import type { Candle } from '../core/index.ts';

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
