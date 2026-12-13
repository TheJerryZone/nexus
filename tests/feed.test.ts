import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChartEngine, intervalById, SubscriptionManager, type Candle } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { LiveStream, type LiveSource, type LiveStreamEvents, type SocketLike, type StreamStatus } from '../src/data/live-stream.ts';
import { ApiError, type MarketApi } from '../src/data/market-api.ts';
import { MarketFeed, type FeedTarget } from '../src/data/market-feed.ts';
import type { HistoryPayload, QuotePayload } from '../src/data/wire.ts';

const M = 60_000;
const T0 = Date.UTC(2026, 0, 5, 12, 0);
const BTC = findSymbol('BTC/USD')!;
const ETH = findSymbol('ETH/USD')!;
const ONE = intervalById('1min');

class FakeLive implements LiveSource {
  readonly subs = new SubscriptionManager<LiveStreamEvents>();
  readonly subscribed = new Set<string>();
  status: StreamStatus = { connection: 'connecting', upstream: null, detail: '', attempt: 0, retryInMs: null };
  subscribe(s: string) { this.subscribed.add(s); }
  unsubscribe(s: string) { this.subscribed.delete(s); }
  on<K extends keyof LiveStreamEvents>(t: K, h: (p: LiveStreamEvents[K]) => void) { return this.subs.on(t, h); }
  setStatus(connection: StreamStatus['connection'], upstream: StreamStatus['upstream']) {
    this.status = { ...this.status, connection, upstream, detail: `${connection}/${upstream}` };
    this.subs.emit('status', this.status);
  }
  price(symbol: string, price: number, time: number, dayVolume: number | null = null, id?: string) {
    this.subs.emit('price', { type: 'price', id, symbol, price, time, dayVolume, receivedAt: time + 50 });
  }
}

function bars(count: number, end: number, base = 100): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const p = base + i;
    return { time: end - (count - 1 - i) * M, open: p, high: p + 2, low: p - 1, close: p + 1, volume: 10 };
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

let clock = T0;
function setup(history: MarketApi['history'], quote?: MarketApi['quote']) {
  const engine = new ChartEngine({}, { requestFrame: () => undefined, now: () => clock });
  engine.resize(800, 400);
  const target: FeedTarget = {
    setSeries: (...a) => engine.setSeries(...a),
    loadHistory: (...a) => engine.loadHistory(...a),
    pushEvents: (e) => engine.pushEvents(e),
    setLoading: (m) => engine.setLoading(m),
    setEmptyMessage: (m) => engine.setEmptyMessage(m),
    setBadge: (b) => engine.setBadge(b),
    getAllCandles: () => engine.allCandles(),
    logQuality: (q) => engine.logQuality(q),
  };
  const api: MarketApi = {
    history: vi.fn(history),
    quote: vi.fn(quote ?? (async (symbol: string): Promise<QuotePayload> => ({ symbol, price: 100, previousClose: 80, change: 20, percentChange: 25, time: clock, isMarketOpen: true, fetchedAt: clock, stale: false }))),
  };
  const live = new FakeLive();
  const feed = new MarketFeed(target, { api, live, now: () => clock });
  return { engine, api, live, feed };
}

const payload = (symbol: string, b: Candle[], fetchedAt = clock): HistoryPayload => ({ symbol, interval: '1min', fetchedAt, stale: false, bars: b });
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  clock = T0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('MarketFeed', () => {
  it('loads history, goes live and aggregates trades into the live candle', async () => {
    const { engine, live, feed } = setup(async (s) => payload(s, bars(50, T0)));
    feed.load(BTC, ONE);
    expect(live.subscribed.has('BTC/USD')).toBe(true);
    expect(feed.status.phase).toBe('loading');
    await flush();
    expect(engine.allCandles()).toHaveLength(50);
    live.setStatus('open', 'open');
    expect(feed.status.phase).toBe('live');
    clock = T0 + 30_000;
    live.price('BTC/USD', 200, T0 + 30_000);
    const last = engine.allCandles().at(-1)!;
    expect(last.high).toBe(200);
    expect(last.close).toBe(200);
    expect(feed.quote).toMatchObject({ price: 200, previousClose: 80, source: 'live' });
    expect(feed.quote!.percentChange).toBeCloseTo(150);
    feed.destroy();
  });

  it('buffers trades that arrive before history and reconciles them against the snapshot', async () => {
    const d = deferred<HistoryPayload>();
    const { engine, live, feed } = setup(() => d.promise);
    feed.load(BTC, ONE);
    live.price('BTC/USD', 500, T0 + 10_000);
    live.price('BTC/USD', 600, T0 + 40_000);
    expect(feed.stats.buffered).toBe(2);
    d.resolve(payload('BTC/USD', bars(20, T0), T0 + 20_000));
    await flush();
    const last = engine.allCandles().at(-1)!;
    expect(last.high).toBe(600);
    expect(last.close).toBe(600);
    expect(engine.counters.superseded).toBe(1);
    feed.destroy();
  });

  it('ignores stale responses and foreign ticks after a fast symbol switch', async () => {
    const pending = new Map<string, ReturnType<typeof deferred<HistoryPayload>>>();
    const { engine, live, feed } = setup((s) => {
      const d = deferred<HistoryPayload>();
      pending.set(s, d);
      return d.promise;
    });
    feed.load(BTC, ONE);
    feed.load(ETH, ONE);
    expect(live.subscribed.has('BTC/USD')).toBe(false);
    expect(live.subscribed.has('ETH/USD')).toBe(true);
    pending.get('ETH/USD')!.resolve(payload('ETH/USD', bars(10, T0, 3000)));
    await flush();
    pending.get('BTC/USD')!.resolve(payload('BTC/USD', bars(30, T0, 60000)));
    await flush();
    expect(engine.allCandles()).toHaveLength(10);
    expect(engine.allCandles()[0].open).toBe(3000);
    live.price('BTC/USD', 70000, T0 + 1000);
    expect(feed.stats.foreign).toBe(1);
    expect(engine.allCandles().at(-1)!.high).toBeLessThan(70000);
    feed.destroy();
  });

  it('rejects duplicated websocket ticks and derives volume from day volume', async () => {
    const { engine, live, feed } = setup(async (s) => payload(s, bars(5, T0)));
    feed.load(BTC, ONE);
    await flush();
    live.price('BTC/USD', 110, T0 + 5000, 1000, 'e-1');
    live.price('BTC/USD', 111, T0 + 6000, 1004, 'e-2');
    live.price('BTC/USD', 111, T0 + 6000, 1004, 'e-2');
    expect(engine.counters.duplicates).toBe(1);
    expect(engine.allCandles().at(-1)!.volume).toBe(14);
    const accepted = engine.counters.accepted;
    live.price('BTC/USD', 111, T0 + 6000, 1004, 'e-3');
    expect(engine.counters.duplicates).toBe(1);
    expect(engine.counters.accepted).toBe(accepted + 1);
    expect(engine.allCandles().at(-1)!.volume).toBe(14);
    live.price('BTC/USD', 112, T0 + M + 1000, null, 'e-4');
    expect(engine.allCandles().at(-1)!.volume).toBeNull();
    feed.destroy();
  });

  it('preserves session-anchored provider timestamps for US equity hourly history', async () => {
    clock = Date.UTC(2026, 0, 2, 19, 50);
    const aapl = findSymbol('AAPL')!;
    const hourly = [14, 15, 16, 17, 18, 19].map((h, i) => ({ time: Date.UTC(2026, 0, 2, h, 30), open: 200 + i, high: 202 + i, low: 199 + i, close: 201 + i, volume: 1000 }));
    const { engine, live, feed } = setup(async (s) => payload(s, hourly));
    feed.load(aapl, intervalById('1h'));
    await flush();
    expect(engine.allCandles().map((c) => c.time)).toEqual(hourly.map((c) => c.time));
    expect(engine.counters.rejected).toBe(0);
    live.price('AAPL', 210, Date.UTC(2026, 0, 2, 19, 52), 5000, 'a-1');
    expect(engine.allCandles()).toHaveLength(6);
    expect(engine.allCandles().at(-1)).toMatchObject({ time: Date.UTC(2026, 0, 2, 19, 30), close: 210, high: 210 });
    feed.destroy();
    clock = T0;
  });

  it('records disconnects and backfills after reconnecting', async () => {
    const { engine, api, live, feed } = setup(async (s) => payload(s, bars(40, clock - (clock % M))));
    feed.load(BTC, ONE);
    await flush();
    live.setStatus('open', 'open');
    live.setStatus('reconnecting', null);
    expect(feed.status.phase).toBe('reconnecting');
    clock = T0 + 7 * M;
    live.setStatus('open', 'open');
    await flush();
    const kinds = engine.qualityEvents().map((q) => q.kind);
    expect(kinds).toContain('disconnect');
    expect(kinds).toContain('reconnect');
    const call = vi.mocked(api.history).mock.calls.at(-1)!;
    expect(call[2]).toBe(12);
    expect(feed.stats.backfills).toBe(1);
    expect(engine.allCandles().at(-1)!.time).toBe(T0 + 7 * M);
    feed.destroy();
  });

  it('waits out provider rate limits and retries', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { engine, feed } = setup(async (s) => {
      if (calls++ === 0) throw new ApiError(429, { error: 'limit', code: 'rate-limited', retryAfterMs: 5000 });
      return payload(s, bars(8, T0));
    });
    feed.load(BTC, ONE);
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.status.phase).toBe('rate-limited');
    expect(feed.status.retryInMs).toBe(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(engine.allCandles()).toHaveLength(8);
    expect(feed.status.phase).toBe('connecting');
    feed.destroy();
  });

  it('reports unconfigured servers without retrying and falls back to polling for unsupported streams', async () => {
    vi.useFakeTimers();
    const { api, feed } = setup(async () => {
      throw new ApiError(503, { error: 'nope', code: 'unconfigured' });
    });
    feed.load(BTC, ONE);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(feed.status.phase).toBe('unconfigured');
    expect(vi.mocked(api.history).mock.calls.filter((c) => c[2] === 600)).toHaveLength(1);
    feed.destroy();
    vi.useRealTimers();
    const s2 = setup(async (s) => payload(s, bars(5, T0)));
    s2.feed.load(findSymbol('AAPL')!, ONE);
    await flush();
    s2.live.setStatus('open', 'open');
    s2.live.subs.emit('subscription', { type: 'subscription', symbol: 'AAPL', ok: false, detail: 'not on plan' });
    expect(s2.feed.status.phase).toBe('polling');
    s2.feed.destroy();
  });
});

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.({}); }
  open() { this.readyState = 1; this.onopen?.({}); }
}

describe('LiveStream', () => {
  it('reconnects with backoff, resubscribes and cleans up on destroy', async () => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    const stream = new LiveStream({ url: 'ws://x/ws', createSocket: () => new FakeSocket(), maxBackoffMs: 1000 });
    const prices: number[] = [];
    stream.on('price', (p) => prices.push(p.price));
    stream.subscribe('BTC/USD');
    FakeSocket.all[0].open();
    expect(FakeSocket.all[0].sent).toContain(JSON.stringify({ type: 'subscribe', symbol: 'BTC/USD' }));
    FakeSocket.all[0].onmessage?.({ data: JSON.stringify({ type: 'price', symbol: 'BTC/USD', price: 5, time: 1, dayVolume: null, receivedAt: 1 }) });
    expect(prices).toEqual([5]);
    FakeSocket.all[0].close();
    expect(stream.status.connection).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1].open();
    expect(stream.counters.reconnects).toBe(1);
    expect(FakeSocket.all[1].sent).toContain(JSON.stringify({ type: 'subscribe', symbol: 'BTC/USD' }));
    stream.destroy();
    expect(stream.subscriptions).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });
});
