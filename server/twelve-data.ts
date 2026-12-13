import { normalizeBars, parseTimestamp } from '../src/core/data-normalizer.ts';
import type { ApiErrorPayload, HistoryPayload, QuotePayload } from '../src/data/wire.ts';

export interface TwelveDataOptions {
  readonly apiKey: string | null;
  readonly restBase: string;
  readonly ratePerMinute: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class UpstreamError extends Error {
  readonly status: number;
  readonly payload: ApiErrorPayload;

  constructor(status: number, payload: ApiErrorPayload) {
    super(payload.error);
    this.status = status;
    this.payload = payload;
  }
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expires: number;
}

const INTERVAL_MS: Record<string, number> = {
  '1min': 60_000,
  '5min': 300_000,
  '15min': 900_000,
  '30min': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1day': 86_400_000,
  '1week': 604_800_000,
};

export function isSupportedInterval(id: string): boolean {
  return id in INTERVAL_MS;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export class TwelveDataClient {
  readonly stats = { upstreamRequests: 0, cacheHits: 0, rateLimited: 0, errors: 0 };
  private readonly options: TwelveDataOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly window: number[] = [];

  constructor(options: TwelveDataOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return Boolean(this.options.apiKey);
  }

  async history(symbol: string, interval: string, outputsize: number): Promise<HistoryPayload> {
    const ttl = Math.min(Math.max(INTERVAL_MS[interval] / 4, 5_000), 30_000);
    return this.cached(`h|${symbol}|${interval}|${outputsize}`, ttl, async () => {
      const body = await this.request('time_series', { symbol, interval, outputsize: String(outputsize), timezone: 'UTC', order: 'asc' });
      const values = Array.isArray(body.values) ? (body.values as Record<string, unknown>[]) : [];
      const bars = normalizeBars(
        values.map((v) => ({
          time: String(v.datetime ?? ''),
          open: v.open as string,
          high: v.high as string,
          low: v.low as string,
          close: v.close as string,
          volume: (v.volume as string | undefined) ?? null,
        })),
      );
      return { symbol, interval, fetchedAt: this.now(), stale: false, bars } satisfies HistoryPayload;
    });
  }

  async quote(symbol: string): Promise<QuotePayload> {
    return this.cached(`q|${symbol}`, 15_000, async () => {
      const body = await this.request('quote', { symbol, timezone: 'UTC' });
      const price = toNumber(body.close);
      if (price === null) throw new UpstreamError(502, { error: 'Quote response did not include a price', code: 'upstream' });
      const ts = toNumber(body.last_quote_at) ?? toNumber(body.timestamp);
      return {
        symbol,
        price,
        previousClose: toNumber(body.previous_close),
        change: toNumber(body.change),
        percentChange: toNumber(body.percent_change),
        time: ts !== null ? parseTimestamp(ts) : this.now(),
        isMarketOpen: typeof body.is_market_open === 'boolean' ? body.is_market_open : null,
        fetchedAt: this.now(),
        stale: false,
      } satisfies QuotePayload;
    });
  }

  private async cached<T extends { stale: boolean }>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const now = this.now();
    const hit = this.cache.get(key) as CacheEntry<T> | undefined;
    if (hit && hit.expires > now) {
      this.stats.cacheHits++;
      return hit.value;
    }
    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;
    const task = load()
      .then((value) => {
        this.cache.set(key, { value, expires: this.now() + ttl });
        if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value as string);
        return value;
      })
      .catch((err: unknown) => {
        if (hit && err instanceof UpstreamError && err.payload.code !== 'bad-request') return { ...hit.value, stale: true };
        throw err;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  private takeCredit(): void {
    const now = this.now();
    while (this.window.length && now - this.window[0] >= 60_000) this.window.shift();
    if (this.window.length >= this.options.ratePerMinute) {
      this.stats.rateLimited++;
      const retryAfterMs = 60_000 - (now - this.window[0]) + 250;
      throw new UpstreamError(429, { error: 'Request budget exhausted for this minute', code: 'rate-limited', retryAfterMs });
    }
    this.window.push(now);
  }

  private async request(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const key = this.options.apiKey;
    if (!key) throw new UpstreamError(503, { error: 'Twelve Data API key is not configured on the server', code: 'unconfigured' });
    this.takeCredit();
    const url = new URL(path, this.options.restBase.endsWith('/') ? this.options.restBase : `${this.options.restBase}/`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    this.stats.upstreamRequests++;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { Authorization: `apikey ${key}` }, signal: AbortSignal.timeout(12_000) });
    } catch {
      this.stats.errors++;
      throw new UpstreamError(502, { error: 'Market data provider is unreachable', code: 'unavailable' });
    }
    let body: Record<string, unknown>;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      this.stats.errors++;
      throw new UpstreamError(502, { error: `Market data provider returned an unreadable response (${res.status})`, code: 'upstream' });
    }
    const code = toNumber(body.code) ?? (res.ok ? null : res.status);
    if (body.status === 'error' || code !== null) {
      this.stats.errors++;
      const message = redact(String(body.message ?? `Provider error ${code}`), key);
      if (code === 429) {
        this.stats.rateLimited++;
        throw new UpstreamError(429, { error: message, code: 'rate-limited', retryAfterMs: 60_000 });
      }
      if (code === 400 || code === 404) throw new UpstreamError(code === 404 ? 404 : 400, { error: message, code: code === 404 ? 'not-found' : 'bad-request' });
      if (code === 401 || code === 403) throw new UpstreamError(502, { error: 'Market data provider rejected the server credentials or plan', code: 'upstream' });
      throw new UpstreamError(502, { error: message, code: 'upstream' });
    }
    return body;
  }
}

export function redact(text: string, secret: string | null): string {
  if (!secret) return text;
  let out = text;
  for (const v of new Set([secret, encodeURIComponent(secret)])) out = out.split(v).join('***');
  return out;
}
