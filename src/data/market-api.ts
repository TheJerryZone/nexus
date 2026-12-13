import type { ApiErrorPayload, HistoryPayload, QuotePayload } from './wire.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorPayload['code'];
  readonly retryAfterMs: number | null;

  constructor(status: number, payload: ApiErrorPayload) {
    super(payload.error);
    this.status = status;
    this.code = payload.code;
    this.retryAfterMs = payload.retryAfterMs ?? null;
  }
}

export interface MarketApi {
  history(symbol: string, interval: string, outputsize: number, signal?: AbortSignal): Promise<HistoryPayload>;
  quote(symbol: string, signal?: AbortSignal): Promise<QuotePayload>;
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { signal, headers: { accept: 'application/json' } });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, { error: 'NEXUS server is unreachable', code: 'unavailable' });
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ApiError(res.status, { error: `Unexpected response (${res.status})`, code: 'upstream' });
  }
  if (!res.ok) throw new ApiError(res.status, body as ApiErrorPayload);
  return body as T;
}

export function httpMarketApi(base = ''): MarketApi {
  return {
    history: (symbol, interval, outputsize, signal) =>
      getJson<HistoryPayload>(`${base}/api/history?${new URLSearchParams({ symbol, interval, outputsize: String(outputsize) })}`, signal),
    quote: (symbol, signal) => getJson<QuotePayload>(`${base}/api/quote?${new URLSearchParams({ symbol })}`, signal),
  };
}
