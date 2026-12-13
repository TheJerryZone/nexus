import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { parseClientMessage, type ClientMessage, type ServerMessage, type UpstreamState } from '../src/data/wire.ts';

export interface LiveHubOptions {
  readonly apiKey: string | null;
  readonly upstreamUrl: string;
  readonly isAllowedSymbol: (symbol: string) => boolean;
  readonly heartbeatMs?: number;
  readonly staleMs?: number;
  readonly maxBackoffMs?: number;
  readonly idleCloseMs?: number;
  readonly maxSymbolsPerClient?: number;
  readonly maxClients?: number;
  readonly maxClientsPerIp?: number;
  readonly maxUpstreamSymbols?: number;
  readonly maxMessagesPerWindow?: number;
}

interface Client {
  readonly socket: WebSocket;
  readonly symbols: Set<string>;
  readonly ip: string;
  alive: boolean;
  windowStart: number;
  messages: number;
}

function numeric(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export class LiveHub {
  readonly stats = { clients: 0, upstreamMessages: 0, upstreamRejected: 0, relayed: 0, reconnects: 0, upstreamConnects: 0, refusedConnections: 0, refusedSubscriptions: 0, throttledClients: 0 };
  private readonly options: LiveHubOptions;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private readonly clients = new Set<Client>();
  private readonly refs = new Map<string, number>();
  private readonly perIp = new Map<string, number>();
  private upstream: WebSocket | null = null;
  private state: UpstreamState;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pingTimer: ReturnType<typeof setInterval>;
  private lastUpstreamMessage = 0;
  private retryInMs: number | null = null;
  private detail = '';
  private closed = false;
  private readonly epoch = Date.now().toString(36);
  private priceSeq = 0;

  constructor(options: LiveHubOptions) {
    this.options = options;
    this.state = options.apiKey ? 'idle' : 'unconfigured';
    this.detail = options.apiKey ? 'Waiting for subscriptions' : 'Twelve Data API key is not configured on the server';
    this.pingTimer = setInterval(() => this.pingClients(), 25_000);
  }

  get upstreamState(): UpstreamState {
    return this.state;
  }

  get symbols(): string[] {
    return [...this.refs.keys()];
  }

  canAccept(ip: string): boolean {
    const ok = this.clients.size < (this.options.maxClients ?? 200) && (this.perIp.get(ip) ?? 0) < (this.options.maxClientsPerIp ?? 8);
    if (!ok) this.stats.refusedConnections++;
    return ok;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip = req.socket.remoteAddress ?? 'unknown'): void {
    this.wss.handleUpgrade(req, socket, head, (ws: WebSocket) => this.accept(ws, ip));
  }

  close(): void {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.stopUpstream();
    for (const c of this.clients) c.socket.terminate();
    this.clients.clear();
    this.refs.clear();
    this.wss.close();
  }

  private accept(socket: WebSocket, ip: string): void {
    const client: Client = { socket, symbols: new Set(), ip, alive: true, windowStart: Date.now(), messages: 0 };
    this.clients.add(client);
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    this.stats.clients = this.clients.size;
    socket.on('pong', () => (client.alive = true));
    socket.on('message', (data: RawData) => this.onClientMessage(client, data));
    socket.on('close', () => this.drop(client));
    socket.on('error', () => socket.terminate());
    this.send(client, this.statusMessage());
  }

  private drop(client: Client): void {
    if (!this.clients.delete(client)) return;
    const n = (this.perIp.get(client.ip) ?? 1) - 1;
    if (n > 0) this.perIp.set(client.ip, n);
    else this.perIp.delete(client.ip);
    for (const s of client.symbols) this.release(s);
    client.symbols.clear();
    this.stats.clients = this.clients.size;
  }

  private onClientMessage(client: Client, data: RawData): void {
    const now = Date.now();
    if (now - client.windowStart >= 10_000) {
      client.windowStart = now;
      client.messages = 0;
    }
    if (++client.messages > (this.options.maxMessagesPerWindow ?? 40)) {
      this.stats.throttledClients++;
      client.socket.close(1008, 'Too many messages');
      return;
    }
    let msg: ClientMessage | null;
    try {
      msg = parseClientMessage(JSON.parse(data.toString()));
    } catch {
      msg = null;
    }
    if (!msg) return;
    const symbol = msg.symbol;
    if (msg.type === 'subscribe') {
      if (!this.options.isAllowedSymbol(symbol)) {
        this.send(client, { type: 'subscription', symbol, ok: false, detail: 'Symbol is not supported by NEXUS' });
        return;
      }
      if (client.symbols.has(symbol)) return;
      if (client.symbols.size >= (this.options.maxSymbolsPerClient ?? 4)) {
        this.send(client, { type: 'subscription', symbol, ok: false, detail: 'Too many simultaneous subscriptions' });
        return;
      }
      if (!this.refs.has(symbol) && this.refs.size >= (this.options.maxUpstreamSymbols ?? 8)) {
        this.stats.refusedSubscriptions++;
        this.send(client, { type: 'subscription', symbol, ok: false, detail: 'Live capacity on this server is fully used; try again later' });
        return;
      }
      client.symbols.add(symbol);
      this.retain(symbol);
      if (this.state === 'unconfigured') this.send(client, { type: 'subscription', symbol, ok: false, detail: this.detail });
    } else if (msg.type === 'unsubscribe' && client.symbols.delete(symbol)) {
      this.release(symbol);
    }
  }

  private retain(symbol: string): void {
    const n = (this.refs.get(symbol) ?? 0) + 1;
    this.refs.set(symbol, n);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (n === 1) this.sendUpstream('subscribe', [symbol]);
    this.ensureUpstream();
  }

  private release(symbol: string): void {
    const n = (this.refs.get(symbol) ?? 0) - 1;
    if (n > 0) {
      this.refs.set(symbol, n);
      return;
    }
    this.refs.delete(symbol);
    this.sendUpstream('unsubscribe', [symbol]);
    if (this.refs.size === 0 && !this.idleTimer && this.upstream) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.refs.size === 0) {
          this.stopUpstream();
          this.setState('idle', 'No active subscriptions');
        }
      }, this.options.idleCloseMs ?? 30_000);
    }
  }

  private ensureUpstream(): void {
    if (this.closed || !this.options.apiKey || this.upstream || this.retryTimer || this.refs.size === 0) return;
    this.connect();
  }

  private connect(): void {
    const key = this.options.apiKey;
    if (!key) return;
    const url = new URL(this.options.upstreamUrl);
    url.searchParams.set('apikey', key);
    this.setState(this.attempt > 0 ? 'reconnecting' : 'connecting', this.attempt > 0 ? `Reconnecting (attempt ${this.attempt})` : 'Connecting to Twelve Data');
    const ws = new WebSocket(url);
    this.upstream = ws;
    ws.on('open', () => {
      if (this.upstream !== ws) return;
      if (this.attempt > 0) this.stats.reconnects++;
      this.stats.upstreamConnects++;
      this.attempt = 0;
      this.retryInMs = null;
      this.lastUpstreamMessage = Date.now();
      this.setState('open', 'Streaming from Twelve Data');
      if (this.refs.size) this.sendUpstream('subscribe', this.symbols);
      this.heartbeatTimer = setInterval(() => this.heartbeat(), this.options.heartbeatMs ?? 10_000);
    });
    ws.on('message', (data: RawData) => {
      if (this.upstream === ws) this.onUpstreamMessage(data);
    });
    ws.on('close', () => {
      if (this.upstream === ws) this.scheduleReconnect();
    });
    ws.on('error', () => {
      if (this.upstream === ws) ws.terminate();
    });
  }

  private heartbeat(): void {
    const ws = this.upstream;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastUpstreamMessage > (this.options.staleMs ?? 35_000)) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify({ action: 'heartbeat' }));
  }

  private scheduleReconnect(): void {
    this.clearUpstreamTimers();
    this.upstream = null;
    if (this.closed) return;
    if (this.refs.size === 0) {
      this.attempt = 0;
      this.setState('idle', 'No active subscriptions');
      return;
    }
    this.attempt++;
    const base = Math.min(1000 * 2 ** (this.attempt - 1), this.options.maxBackoffMs ?? 30_000);
    this.retryInMs = Math.round(base * (0.8 + Math.random() * 0.4));
    this.setState('reconnecting', `Upstream disconnected; retrying in ${Math.ceil(this.retryInMs / 1000)}s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryInMs = null;
      this.ensureUpstream();
    }, this.retryInMs);
  }

  private onUpstreamMessage(data: RawData): void {
    this.lastUpstreamMessage = Date.now();
    this.stats.upstreamMessages++;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.event === 'price') {
      const symbol = typeof msg.symbol === 'string' ? msg.symbol : '';
      const price = numeric(msg.price);
      const ts = numeric(msg.timestamp);
      if (!symbol || price === null || price <= 0 || ts === null || ts <= 0) {
        this.stats.upstreamRejected++;
        return;
      }
      const dayVolume = numeric(msg.day_volume);
      this.broadcast(symbol, {
        type: 'price',
        id: `${this.epoch}-${String(++this.priceSeq).padStart(12, '0')}`,
        symbol,
        price,
        time: ts < 1e12 ? ts * 1000 : ts,
        dayVolume: dayVolume !== null && dayVolume >= 0 ? dayVolume : null,
        receivedAt: Date.now(),
      });
    } else if (msg.event === 'subscribe-status') {
      const success = Array.isArray(msg.success) ? (msg.success as Record<string, unknown>[]) : [];
      const fails = Array.isArray(msg.fails) ? (msg.fails as Record<string, unknown>[]) : [];
      for (const s of success) this.broadcast(String(s.symbol), { type: 'subscription', symbol: String(s.symbol), ok: true, detail: 'Subscribed to live prices' });
      for (const f of fails) {
        this.broadcast(String(f.symbol), {
          type: 'subscription',
          symbol: String(f.symbol),
          ok: false,
          detail: 'Live stream is not available for this symbol on the current data plan',
        });
      }
    }
  }

  private broadcast(symbol: string, message: ServerMessage): void {
    const text = JSON.stringify(message);
    for (const c of this.clients) {
      if (!c.symbols.has(symbol) || c.socket.readyState !== WebSocket.OPEN) continue;
      c.socket.send(text);
      if (message.type === 'price') this.stats.relayed++;
    }
  }

  private sendUpstream(action: 'subscribe' | 'unsubscribe', symbols: string[]): void {
    const ws = this.upstream;
    if (!ws || ws.readyState !== WebSocket.OPEN || symbols.length === 0) return;
    ws.send(JSON.stringify({ action, params: { symbols: symbols.join(',') } }));
  }

  private statusMessage(): ServerMessage {
    return { type: 'status', upstream: this.state, attempt: this.attempt, retryInMs: this.retryInMs, detail: this.detail };
  }

  private setState(state: UpstreamState, detail: string): void {
    this.state = state;
    this.detail = detail;
    const text = JSON.stringify(this.statusMessage());
    for (const c of this.clients) if (c.socket.readyState === WebSocket.OPEN) c.socket.send(text);
  }

  private send(client: Client, message: ServerMessage): void {
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify(message));
  }

  private pingClients(): void {
    for (const c of this.clients) {
      if (!c.alive) {
        c.socket.terminate();
        continue;
      }
      c.alive = false;
      c.socket.ping();
    }
  }

  private clearUpstreamTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private stopUpstream(): void {
    this.clearUpstreamTimers();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.retryTimer = null;
    this.idleTimer = null;
    const ws = this.upstream;
    this.upstream = null;
    this.attempt = 0;
    ws?.terminate();
  }
}
