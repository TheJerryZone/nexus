import type { NexusChart } from '../adapters/canvas/index.ts';
import { alignCandles, SubscriptionManager, tradeEvent, type Interval, type SymbolMeta, type TradeEvent } from '../core/index.ts';
import type { LiveSource, StreamStatus } from './live-stream.ts';
import { ApiError, type MarketApi } from './market-api.ts';
import type { QuotePayload } from './wire.ts';

export type FeedTarget = Pick<
  NexusChart,
  'setSeries' | 'loadHistory' | 'pushEvents' | 'setLoading' | 'setEmptyMessage' | 'setBadge' | 'getAllCandles' | 'logQuality'
>;

export type FeedPhase = 'idle' | 'loading' | 'connecting' | 'live' | 'polling' | 'reconnecting' | 'rate-limited' | 'unconfigured' | 'error';

export interface FeedStatus {
  readonly phase: FeedPhase;
  readonly detail: string;
  readonly symbol: string | null;
  readonly interval: Interval | null;
  readonly lastEventAt: number | null;
  readonly lastHistoryAt: number | null;
  readonly retryInMs: number | null;
}

export interface FeedQuote {
  readonly symbol: string;
  readonly price: number;
  readonly previousClose: number | null;
  readonly change: number | null;
  readonly percentChange: number | null;
  readonly time: number;
  readonly source: 'quote' | 'live' | 'history';
}

export interface FeedEvents {
  status: FeedStatus;
  quote: FeedQuote;
  history: { readonly symbol: string; readonly interval: Interval; readonly bars: number; readonly stale: boolean; readonly kind: 'initial' | 'reconcile' | 'backfill' };
}

export interface FeedStats {
  historyRequests: number;
  reconciles: number;
  backfills: number;
  buffered: number;
  foreign: number;
  liveEvents: number;
  rateLimited: number;
  disconnects: number;
}

export interface MarketFeedOptions {
  readonly api: MarketApi;
  readonly live: LiveSource;
  readonly now?: () => number;
  readonly historySize?: number;
  readonly reconcileSize?: number;
}

const MAX_BUFFER = 5000;

export class MarketFeed {
  readonly stats: FeedStats = { historyRequests: 0, reconciles: 0, backfills: 0, buffered: 0, foreign: 0, liveEvents: 0, rateLimited: 0, disconnects: 0 };
  private readonly target: FeedTarget;
  private readonly api: MarketApi;
  private readonly live: LiveSource;
  private readonly now: () => number;
  private readonly options: MarketFeedOptions;
  private readonly subs = new SubscriptionManager<FeedEvents>();
  private readonly unbind: (() => void)[];
  private meta: SymbolMeta | null = null;
  private interval: Interval | null = null;
  private generation = 0;
  private abort: AbortController | null = null;
  private ready = false;
  private buffer: TradeEvent[] = [];
  private liveSupported: boolean | null = null;
  private connected = false;
  private disconnectedAt: number | null = null;
  private lastDayVolume: number | null = null;
  private quoteState: FeedQuote | null = null;
  private failure: { phase: FeedPhase; detail: string; retryInMs: number | null } | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;
  private lastEventAt: number | null = null;
  private lastHistoryAt: number | null = null;
  private current: FeedStatus = { phase: 'idle', detail: 'Choose a market', symbol: null, interval: null, lastEventAt: null, lastHistoryAt: null, retryInMs: null };

  constructor(target: FeedTarget, options: MarketFeedOptions) {
    this.target = target;
    this.options = options;
    this.api = options.api;
    this.live = options.live;
    this.now = options.now ?? Date.now;
    this.unbind = [
      this.live.on('price', (m) => this.onPrice(m.symbol, m.price, m.time, m.receivedAt, m.dayVolume, m.id ?? null)),
      this.live.on('subscription', (m) => this.onSubscription(m.symbol, m.ok, m.detail)),
      this.live.on('status', (s) => this.onStream(s)),
    ];
    this.connected = this.isConnected(this.live.status);
  }

  get status(): FeedStatus {
    return this.current;
  }

  get lastLiveAt(): number | null {
    return this.lastEventAt;
  }

  get quote(): FeedQuote | null {
    return this.quoteState;
  }

  get symbol(): SymbolMeta | null {
    return this.meta;
  }

  on<K extends keyof FeedEvents>(type: K, handler: (payload: FeedEvents[K]) => void): () => void {
    return this.subs.on(type, handler);
  }

  load(meta: SymbolMeta, interval: Interval): void {
    const symbolChanged = this.meta?.symbol !== meta.symbol;
    if (symbolChanged && this.meta) this.live.unsubscribe(this.meta.symbol);
    this.generation++;
    this.abort?.abort();
    this.abort = new AbortController();
    this.clearRetry();
    this.meta = meta;
    this.interval = interval;
    this.ready = false;
    this.buffer = [];
    this.failure = null;
    this.lastHistoryAt = null;
    if (symbolChanged) {
      this.liveSupported = null;
      this.lastDayVolume = null;
      this.lastEventAt = null;
      this.quoteState = null;
      this.live.subscribe(meta.symbol);
    }
    this.target.setSeries(meta, interval, []);
    this.target.setLoading(`Loading ${meta.symbol} · ${interval.label}`);
    this.update();
    this.requestHistory(this.generation, 0);
    if (symbolChanged) this.requestQuote(this.generation);
    this.scheduleReconcile();
  }

  setInterval(interval: Interval): void {
    if (this.meta) this.load(this.meta, interval);
  }

  refresh(): Promise<void> {
    return this.fetchRecent('reconcile', this.options.reconcileSize ?? 40);
  }

  destroy(): void {
    this.generation++;
    this.abort?.abort();
    this.clearRetry();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    for (const off of this.unbind) off();
    if (this.meta) this.live.unsubscribe(this.meta.symbol);
    this.meta = null;
    this.buffer = [];
    this.subs.clear();
  }

  private requestHistory(gen: number, attempt: number): void {
    const meta = this.meta;
    const interval = this.interval;
    if (!meta || !interval) return;
    this.stats.historyRequests++;
    this.api
      .history(meta.symbol, interval.id, this.options.historySize ?? 600, this.abort?.signal)
      .then((payload) => {
        if (gen !== this.generation) return;
        this.target.setSeries(meta, interval, alignCandles(payload.bars, interval, meta.session), { source: 'historical', asOf: payload.fetchedAt });
        this.target.setLoading(null);
        if (!payload.bars.length) this.target.setEmptyMessage(`No historical data returned for ${meta.symbol} · ${interval.label}`);
        this.ready = true;
        this.failure = null;
        this.lastHistoryAt = payload.fetchedAt;
        if (this.buffer.length) {
          const queued = this.buffer;
          this.buffer = [];
          this.target.pushEvents(queued);
        }
        const last = payload.bars[payload.bars.length - 1];
        if (last && (!this.quoteState || this.quoteState.source === 'history')) {
          this.setQuote({ symbol: meta.symbol, price: last.close, previousClose: null, change: null, percentChange: null, time: last.time, source: 'history' });
        }
        this.subs.emit('history', { symbol: meta.symbol, interval, bars: payload.bars.length, stale: payload.stale, kind: 'initial' });
        this.update();
      })
      .catch((err: unknown) => {
        if (gen !== this.generation || (err as Error).name === 'AbortError') return;
        this.target.setLoading(null);
        const delay = this.handleFailure(err, attempt);
        this.target.setEmptyMessage(this.failure?.detail ?? 'Unable to load market data');
        if (delay !== null) this.retryTimer = setTimeout(() => this.requestHistory(gen, attempt + 1), delay);
      });
  }

  private requestQuote(gen: number): void {
    const meta = this.meta;
    if (!meta) return;
    this.api
      .quote(meta.symbol, this.abort?.signal)
      .then((q: QuotePayload) => {
        if (gen !== this.generation || this.meta?.symbol !== q.symbol) return;
        const live = this.quoteState?.source === 'live' ? this.quoteState : null;
        const price = live ? live.price : q.price;
        const previousClose = q.previousClose;
        const change = previousClose !== null ? price - previousClose : q.change;
        const percentChange = previousClose ? ((price - previousClose) / previousClose) * 100 : q.percentChange;
        this.setQuote({ symbol: q.symbol, price, previousClose, change, percentChange, time: live ? live.time : q.time, source: live ? 'live' : 'quote' });
      })
      .catch(() => undefined);
  }

  private handleFailure(err: unknown, attempt: number): number | null {
    if (err instanceof ApiError) {
      if (err.code === 'unconfigured') {
        this.failure = { phase: 'unconfigured', detail: 'Twelve Data API key is not configured on the NEXUS server', retryInMs: null };
        this.update();
        return null;
      }
      if (err.code === 'rate-limited') {
        this.stats.rateLimited++;
        const wait = Math.max(err.retryAfterMs ?? 15_000, 2_000);
        this.failure = { phase: 'rate-limited', detail: `Provider rate limit reached; retrying in ${Math.ceil(wait / 1000)}s`, retryInMs: wait };
        this.update();
        return wait;
      }
      if (err.code === 'bad-request' || err.code === 'not-found') {
        this.failure = { phase: 'error', detail: err.message, retryInMs: null };
        this.update();
        return null;
      }
    }
    const wait = Math.min(2_000 * 2 ** attempt, 60_000);
    const message = err instanceof Error ? err.message : 'Unknown error';
    this.failure = { phase: 'error', detail: `${message}; retrying in ${Math.ceil(wait / 1000)}s`, retryInMs: wait };
    this.update();
    return wait;
  }

  private async fetchRecent(kind: 'reconcile' | 'backfill', size: number): Promise<void> {
    const meta = this.meta;
    const interval = this.interval;
    if (!meta || !interval || !this.ready || this.refreshing) return;
    const gen = this.generation;
    this.refreshing = true;
    this.stats.historyRequests++;
    try {
      const payload = await this.api.history(meta.symbol, interval.id, Math.min(Math.max(size, 10), 5000), this.abort?.signal);
      if (gen !== this.generation || payload.stale) return;
      this.target.loadHistory(alignCandles(payload.bars, interval, meta.session), { source: 'historical', asOf: payload.fetchedAt, reconcile: true });
      this.lastHistoryAt = payload.fetchedAt;
      if (kind === 'backfill') this.stats.backfills++;
      else this.stats.reconciles++;
      this.subs.emit('history', { symbol: meta.symbol, interval, bars: payload.bars.length, stale: false, kind });
      if (this.failure?.phase === 'rate-limited') this.failure = null;
      this.update();
    } catch (err) {
      if (gen === this.generation && err instanceof ApiError && err.code === 'rate-limited') this.stats.rateLimited++;
    } finally {
      this.refreshing = false;
    }
  }

  private scheduleReconcile(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    const ms = Math.min(Math.max(this.interval?.ms ?? 60_000, 60_000), 300_000);
    this.reconcileTimer = setInterval(() => void this.refresh(), ms);
  }

  private onPrice(symbol: string, price: number, time: number, receivedAt: number, dayVolume: number | null, id: string | null): void {
    const meta = this.meta;
    if (!meta || symbol !== meta.symbol) {
      this.stats.foreign++;
      return;
    }
    let volume: number | null = null;
    if (dayVolume !== null) {
      if (this.lastDayVolume !== null && dayVolume >= this.lastDayVolume) volume = dayVolume - this.lastDayVolume;
      this.lastDayVolume = dayVolume;
    }
    const event = tradeEvent(symbol, 'live', time, receivedAt, price, volume, id);
    this.stats.liveEvents++;
    const first = this.lastEventAt === null;
    this.lastEventAt = receivedAt;
    if (this.liveSupported === null) this.liveSupported = true;
    const prev = this.quoteState;
    const previousClose = prev?.previousClose ?? null;
    if (!prev || time >= prev.time || prev.source !== 'live') {
      this.setQuote({
        symbol,
        price,
        previousClose,
        change: previousClose !== null ? price - previousClose : null,
        percentChange: previousClose ? ((price - previousClose) / previousClose) * 100 : null,
        time,
        source: 'live',
      });
    }
    if (!this.ready) {
      if (this.buffer.length < MAX_BUFFER) this.buffer.push(event);
      this.stats.buffered++;
    } else {
      this.target.pushEvents([event]);
    }
    if (first || this.current.phase !== 'live') this.update();
  }

  private onSubscription(symbol: string, ok: boolean, detail: string): void {
    if (symbol !== this.meta?.symbol) return;
    this.liveSupported = ok;
    this.update(ok ? undefined : detail);
  }

  private isConnected(s: StreamStatus): boolean {
    return s.connection === 'open' && s.upstream === 'open';
  }

  private onStream(s: StreamStatus): void {
    const connected = this.isConnected(s);
    const symbol = this.meta?.symbol ?? '';
    const now = this.now();
    if (this.connected && !connected) {
      this.stats.disconnects++;
      this.disconnectedAt = now;
      if (this.meta) this.target.logQuality({ kind: 'disconnect', symbol, candleTime: null, at: now, detail: s.detail });
    } else if (!this.connected && connected && this.disconnectedAt !== null) {
      const downMs = now - this.disconnectedAt;
      this.disconnectedAt = null;
      if (this.meta && this.interval) {
        this.target.logQuality({ kind: 'reconnect', symbol, candleTime: null, at: now, detail: `Live stream restored after ${Math.round(downMs / 1000)}s; backfilling missed intervals` });
        void this.fetchRecent('backfill', Math.ceil(downMs / this.interval.ms) + 5);
      }
    }
    this.connected = connected;
    this.update();
  }

  private setQuote(q: FeedQuote): void {
    this.quoteState = q;
    this.subs.emit('quote', q);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private update(subscriptionDetail?: string): void {
    const s = this.live.status;
    let phase: FeedPhase;
    let detail: string;
    let retryInMs: number | null = null;
    if (!this.meta) {
      phase = 'idle';
      detail = 'Choose a market';
    } else if (this.failure) {
      ({ phase, detail, retryInMs } = this.failure);
    } else if (!this.ready) {
      phase = 'loading';
      detail = `Loading ${this.meta.symbol} history`;
    } else if (s.upstream === 'unconfigured') {
      phase = 'unconfigured';
      detail = 'Live stream unavailable: Twelve Data key is not configured on the server';
    } else if (this.liveSupported === false) {
      phase = 'polling';
      detail = subscriptionDetail ?? 'Live stream unavailable for this symbol; refreshing history periodically';
    } else if (this.connected) {
      phase = 'live';
      detail = this.lastEventAt ? 'Streaming live prices' : 'Connected; waiting for the first trade';
    } else if (s.connection === 'reconnecting' || s.upstream === 'reconnecting') {
      phase = 'reconnecting';
      detail = s.detail;
      retryInMs = s.retryInMs;
    } else {
      phase = 'connecting';
      detail = s.detail;
    }
    this.current = { phase, detail, symbol: this.meta?.symbol ?? null, interval: this.interval, lastEventAt: this.lastEventAt, lastHistoryAt: this.lastHistoryAt, retryInMs };
    this.target.setBadge(BADGES[phase] ?? null);
    this.subs.emit('status', this.current);
  }
}

const BADGES: Partial<Record<FeedPhase, { label: string; color: string }>> = {
  live: { label: 'LIVE', color: '#1a2fd6' },
  polling: { label: 'DELAYED', color: '#6b6654' },
  connecting: { label: 'HISTORICAL', color: '#6b6654' },
  reconnecting: { label: 'RECONNECTING', color: '#7d5600' },
  'rate-limited': { label: 'RATE LIMITED', color: '#7d5600' },
  unconfigured: { label: 'HISTORICAL', color: '#6b6654' },
  error: { label: 'ERROR', color: '#e0401c' },
};
