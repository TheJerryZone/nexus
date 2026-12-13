import { SubscriptionManager } from '../core/index.ts';
import { parseServerMessage, type ClientMessage, type ServerMessage, type UpstreamState } from './wire.ts';

export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface StreamStatus {
  readonly connection: StreamState;
  readonly upstream: UpstreamState | null;
  readonly detail: string;
  readonly attempt: number;
  readonly retryInMs: number | null;
}

export interface LiveStreamEvents {
  status: StreamStatus;
  price: Extract<ServerMessage, { type: 'price' }>;
  subscription: Extract<ServerMessage, { type: 'subscription' }>;
}

export interface LiveSource {
  subscribe(symbol: string): void;
  unsubscribe(symbol: string): void;
  on<K extends keyof LiveStreamEvents>(type: K, handler: (payload: LiveStreamEvents[K]) => void): () => void;
  readonly status: StreamStatus;
}

export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LiveStreamOptions {
  readonly url: string;
  readonly createSocket?: (url: string) => SocketLike;
  readonly maxBackoffMs?: number;
  readonly staleMs?: number;
}

const OPEN = 1;

export class LiveStream implements LiveSource {
  readonly counters = { messages: 0, rejected: 0, reconnects: 0, connects: 0 };
  private readonly options: LiveStreamOptions;
  private readonly subs = new SubscriptionManager<LiveStreamEvents>();
  private readonly wanted = new Set<string>();
  private socket: SocketLike | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastMessage = 0;
  private attempt = 0;
  private current: StreamStatus = { connection: 'idle', upstream: null, detail: 'Not connected', attempt: 0, retryInMs: null };
  private destroyed = false;

  constructor(options: LiveStreamOptions) {
    this.options = options;
  }

  get status(): StreamStatus {
    return this.current;
  }

  get subscriptions(): number {
    return this.subs.size;
  }

  on<K extends keyof LiveStreamEvents>(type: K, handler: (payload: LiveStreamEvents[K]) => void): () => void {
    return this.subs.on(type, handler);
  }

  subscribe(symbol: string): void {
    if (this.wanted.has(symbol)) return;
    this.wanted.add(symbol);
    this.write({ type: 'subscribe', symbol });
    this.connect();
  }

  unsubscribe(symbol: string): void {
    if (!this.wanted.delete(symbol)) return;
    this.write({ type: 'unsubscribe', symbol });
  }

  reconnectNow(): void {
    if (this.destroyed) return;
    this.socket?.close();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.retryTimer = null;
    this.watchdog = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = s.onclose = s.onerror = s.onmessage = null;
      s.close();
    }
    this.wanted.clear();
    this.setStatus({ connection: 'closed', detail: 'Stream closed' });
    this.subs.clear();
  }

  private connect(): void {
    if (this.destroyed || this.socket || this.retryTimer) return;
    const create = this.options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
    const socket = create(this.options.url);
    this.socket = socket;
    this.setStatus({ connection: this.attempt > 0 ? 'reconnecting' : 'connecting', detail: this.attempt > 0 ? `Reconnecting (attempt ${this.attempt})` : 'Connecting to NEXUS server' });
    socket.onopen = () => {
      if (this.socket !== socket) return;
      if (this.attempt > 0) this.counters.reconnects++;
      this.counters.connects++;
      this.attempt = 0;
      this.lastMessage = Date.now();
      for (const symbol of this.wanted) this.write({ type: 'subscribe', symbol });
      this.setStatus({ connection: 'open', detail: 'Connected to NEXUS server', retryInMs: null });
      this.watchdog = setInterval(() => {
        if (Date.now() - this.lastMessage > (this.options.staleMs ?? 60_000)) socket.close();
      }, 5_000);
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      this.lastMessage = Date.now();
      this.counters.messages++;
      let msg: ServerMessage | null;
      try {
        msg = parseServerMessage(JSON.parse(String(ev.data)));
      } catch {
        msg = null;
      }
      if (!msg) {
        this.counters.rejected++;
        return;
      }
      if (msg.type === 'price') this.subs.emit('price', msg);
      else if (msg.type === 'subscription') this.subs.emit('subscription', msg);
      else if (msg.type === 'status') this.setStatus({ upstream: msg.upstream, detail: msg.detail });
    };
    socket.onerror = () => {
      if (this.socket === socket) socket.close();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.watchdog) clearInterval(this.watchdog);
      this.watchdog = null;
      if (this.destroyed) return;
      this.attempt++;
      const delay = Math.round(Math.min(500 * 2 ** (this.attempt - 1), this.options.maxBackoffMs ?? 15_000) * (0.8 + Math.random() * 0.4));
      this.setStatus({ connection: 'reconnecting', upstream: null, detail: `Connection lost; retrying in ${Math.ceil(delay / 1000)}s`, retryInMs: delay });
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, delay);
    };
  }

  private write(message: ClientMessage): void {
    if (this.socket && this.socket.readyState === OPEN) this.socket.send(JSON.stringify(message));
  }

  private setStatus(patch: Partial<StreamStatus>): void {
    this.current = { ...this.current, ...patch, attempt: this.attempt };
    this.subs.emit('status', this.current);
  }
}
