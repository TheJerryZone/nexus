import { describe, expect, it } from 'vitest';
import { isSupportedInterval } from '../server/twelve-data.ts';
import { INTERVALS } from '../src/core/index.ts';
import { parseApiError, parseClientMessage, parseHistoryPayload, parseQuotePayload, parseServerMessage } from '../src/data/wire.ts';

const bar = { time: 1_700_000_000_000, open: 10, high: 12, low: 9, close: 11, volume: null };
const history = (bars: unknown[]) => ({ symbol: 'BTC/USD', interval: '1min', fetchedAt: 1, stale: false, bars });

describe('wire contracts', () => {
  it('accepts a well-formed history and keeps unavailable volume as null', () => {
    const parsed = parseHistoryPayload(history([bar, { ...bar, time: bar.time + 60_000, volume: 5 }]));
    expect(parsed?.bars.map((b) => b.volume)).toEqual([null, 5]);
  });

  it('rejects a history containing any malformed candle instead of repairing it', () => {
    for (const bad of [{ ...bar, close: '11' }, { ...bar, high: 8 }, { ...bar, low: 0 }, { ...bar, volume: -1 }, { ...bar, volume: undefined }, { ...bar, time: Number.NaN }, null]) {
      expect(parseHistoryPayload(history([bad]))).toBeNull();
    }
    expect(parseHistoryPayload(history([bar, bar]))).toBeNull();
    expect(parseHistoryPayload({ ...history([bar]), stale: 'no' })).toBeNull();
    expect(parseHistoryPayload([])).toBeNull();
  });

  it('validates quotes and error payloads', () => {
    const quote = { symbol: 'AAPL', price: 190, previousClose: null, change: null, percentChange: null, time: 2, isMarketOpen: null, fetchedAt: 3, stale: true };
    expect(parseQuotePayload(quote)).toEqual(quote);
    expect(parseQuotePayload({ ...quote, price: 0 })).toBeNull();
    expect(parseQuotePayload({ ...quote, isMarketOpen: 'yes' })).toBeNull();
    expect(parseApiError({ error: 'slow down', code: 'rate-limited', retryAfterMs: 500 })).toEqual({ error: 'slow down', code: 'rate-limited', retryAfterMs: 500 });
    expect(parseApiError({ error: 'x', code: 'teapot' })).toBeNull();
  });

  it('validates WebSocket messages in both directions', () => {
    const price = { type: 'price', id: 'a-1', symbol: 'BTC/USD', price: 1, time: 2, dayVolume: null, receivedAt: 3 };
    expect(parseServerMessage(price)).toEqual(price);
    expect(parseServerMessage({ ...price, price: '1' })).toBeNull();
    expect(parseServerMessage({ ...price, price: -1 })).toBeNull();
    expect(parseServerMessage({ type: 'status', upstream: 'open', attempt: 0, retryInMs: null, detail: '' })).not.toBeNull();
    expect(parseServerMessage({ type: 'status', upstream: 'weird', attempt: 0, retryInMs: null, detail: '' })).toBeNull();
    expect(parseServerMessage({ type: 'unknown' })).toBeNull();
    expect(parseClientMessage({ type: 'subscribe', symbol: ' btc/usd ' })).toEqual({ type: 'subscribe', symbol: 'BTC/USD' });
    expect(parseClientMessage({ type: 'subscribe', symbol: 5 })).toBeNull();
    expect(parseClientMessage({ type: 'drop', symbol: 'X' })).toBeNull();
  });

  it('gives the server and the chart the same timeframe identifiers', () => {
    for (const i of INTERVALS) expect(isSupportedInterval(i.id)).toBe(true);
    expect(isSupportedInterval('2min')).toBe(false);
    expect(isSupportedInterval('toString')).toBe(false);
  });
});
