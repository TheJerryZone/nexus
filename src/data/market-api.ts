import { parseApiError, parseHistoryPayload, parseQuotePayload, type ApiErrorPayload, type HistoryPayload, type QuotePayload } from './wire.ts';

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

async function getJson<T>(path: string, parse: (raw: unknown) => T | null, signal?: AbortSignal): Promise<T> {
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
  if (!res.ok) throw new ApiError(res.status, parseApiError(body) ?? { error: `Unexpected response (${res.status})`, code: 'upstream' });
  const payload = parse(body);
  if (payload === null) throw new ApiError(res.status, { error: 'The server returned market data in an unexpected format, so it was not used', code: 'upstream' });
  return payload;
}

export function httpMarketApi(base = ''): MarketApi {
  return {
    history: (symbol, interval, outputsize, signal) =>
      getJson(`${base}/api/history?${new URLSearchParams({ symbol, interval, outputsize: String(outputsize) })}`, parseHistoryPayload, signal),
    quote: (symbol, signal) => getJson(`${base}/api/quote?${new URLSearchParams({ symbol })}`, parseQuotePayload, signal),
  };
}
