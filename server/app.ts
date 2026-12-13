import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { CATALOG, findSymbol } from '../src/data/catalog.ts';
import { LiveHub } from './live-hub.ts';
import { isSupportedInterval, TwelveDataClient, UpstreamError } from './twelve-data.ts';

export interface NexusServerOptions {
  readonly apiKey: string | null;
  readonly restBase?: string;
  readonly wsUrl?: string;
  readonly ratePerMinute?: number;
  readonly staticDir?: string | null;
  readonly allowedOrigins?: readonly string[];
  readonly clientRatePerMinute?: number;
  readonly trustProxy?: boolean;
  readonly hubOptions?: {
    heartbeatMs?: number;
    staleMs?: number;
    maxBackoffMs?: number;
    idleCloseMs?: number;
    maxSymbolsPerClient?: number;
    maxClients?: number;
    maxClientsPerIp?: number;
    maxUpstreamSymbols?: number;
    maxMessagesPerWindow?: number;
  };
}

export interface NexusServer {
  readonly server: Server;
  readonly client: TwelveDataClient;
  readonly hub: LiveHub;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
};

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

export function isAllowedOrigin(req: IncomingMessage, allowed: readonly string[] = []): boolean {
  const origin = req.headers.origin;
  if (!origin) return req.headers['sec-fetch-site'] !== 'cross-site';
  if (allowed.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export class ClientRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(limit: number, windowMs = 60_000, now: () => number = Date.now) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  take(id: string): number {
    const t = this.now();
    let w = this.windows.get(id);
    if (!w || t - w.start >= this.windowMs) {
      if (this.windows.size >= 10_000) {
        for (const [k, v] of this.windows) if (t - v.start >= this.windowMs) this.windows.delete(k);
        if (this.windows.size >= 50_000) this.windows.clear();
      }
      w = { start: t, count: 0 };
      this.windows.set(id, w);
    }
    if (w.count >= this.limit) return Math.max(1, w.start + this.windowMs - t);
    w.count++;
    return 0;
  }
}

export function createNexusServer(options: NexusServerOptions): NexusServer {
  const client = new TwelveDataClient({
    apiKey: options.apiKey,
    restBase: options.restBase ?? 'https://api.twelvedata.com',
    ratePerMinute: options.ratePerMinute ?? 8,
  });
  const hub = new LiveHub({
    apiKey: options.apiKey,
    upstreamUrl: options.wsUrl ?? 'wss://ws.twelvedata.com/v1/quotes/price',
    isAllowedSymbol: (s) => Boolean(findSymbol(s)),
    ...options.hubOptions,
  });
  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;
  const allowedOrigins = options.allowedOrigins ?? [];
  const limiter = new ClientRateLimiter(options.clientRatePerMinute ?? 240);
  const clientId = (req: IncomingMessage): string => {
    const forwarded = options.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
    return forwarded || req.socket.remoteAddress || 'unknown';
  };

  const fail = (res: ServerResponse, err: unknown) => {
    if (err instanceof UpstreamError) {
      const headers: Record<string, string> = err.payload.retryAfterMs ? { 'retry-after': String(Math.ceil(err.payload.retryAfterMs / 1000)) } : {};
      json(res, err.status, err.payload, headers);
      return;
    }
    json(res, 500, { error: 'Unexpected server error', code: 'upstream' });
  };

  const serveStatic = async (pathname: string, res: ServerResponse) => {
    if (!staticRoot) return json(res, 404, { error: 'Not found', code: 'not-found' });
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return json(res, 400, { error: 'Malformed path', code: 'bad-request' });
    }
    if (decoded.includes('\0')) return json(res, 400, { error: 'Malformed path', code: 'bad-request' });
    const rel = normalize(decoded).replace(/^([/\\])+/, '');
    let file = join(staticRoot, rel);
    if (file !== staticRoot && !file.startsWith(staticRoot + sep)) return json(res, 403, { error: 'Forbidden', code: 'forbidden' });
    try {
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    } catch {
      file = join(staticRoot, 'index.html');
    }
    try {
      const data = await readFile(file);
      const immutable = file.includes(`${join(staticRoot, 'assets')}`);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...SECURITY_HEADERS,
        'content-security-policy': CONTENT_SECURITY_POLICY,
      });
      res.end(data);
    } catch {
      json(res, 404, { error: 'Not found', code: 'not-found' });
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed', code: 'bad-request' });
    if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
    if (!isAllowedOrigin(req, allowedOrigins)) return json(res, 403, { error: 'Cross-origin access to the NEXUS API is not allowed', code: 'forbidden' });
    if (url.pathname === '/api/history' || url.pathname === '/api/quote') {
      const retryMs = limiter.take(clientId(req));
      if (retryMs > 0) {
        return json(res, 429, { error: 'Too many requests from this client', code: 'rate-limited', retryAfterMs: retryMs }, { 'retry-after': String(Math.ceil(retryMs / 1000)) });
      }
    }
    try {
      switch (url.pathname) {
        case '/api/health':
          return json(res, 200, {
            ok: true,
            configured: client.configured,
            upstream: hub.upstreamState,
            liveSymbols: hub.symbols,
            rest: client.stats,
            live: hub.stats,
          });
        case '/api/symbols':
          return json(res, 200, { symbols: CATALOG });
        case '/api/history': {
          const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
          const interval = url.searchParams.get('interval') ?? '';
          const size = Number(url.searchParams.get('outputsize') ?? 500);
          if (!findSymbol(symbol)) return json(res, 400, { error: `Unsupported symbol ${symbol}`, code: 'bad-request' });
          if (!isSupportedInterval(interval)) return json(res, 400, { error: `Unsupported interval ${interval}`, code: 'bad-request' });
          const outputsize = Number.isFinite(size) ? Math.min(Math.max(Math.round(size), 10), 5000) : 500;
          return json(res, 200, await client.history(symbol, interval, outputsize));
        }
        case '/api/quote': {
          const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
          if (!findSymbol(symbol)) return json(res, 400, { error: `Unsupported symbol ${symbol}`, code: 'bad-request' });
          return json(res, 200, await client.quote(symbol));
        }
        default:
          return json(res, 404, { error: 'Not found', code: 'not-found' });
      }
    } catch (err) {
      fail(res, err);
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'Unexpected server error', code: 'upstream' });
      else res.destroy();
    });
  });
  const refuseUpgrade = (socket: Duplex, status: number, text: string) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname !== '/ws') return void socket.destroy();
    if (!isAllowedOrigin(req, allowedOrigins)) return refuseUpgrade(socket, 403, 'Forbidden');
    const id = clientId(req);
    if (!hub.canAccept(id)) return refuseUpgrade(socket, 429, 'Too Many Requests');
    hub.handleUpgrade(req, socket, head, id);
  });

  return {
    server,
    client,
    hub,
    listen: (port, host = '0.0.0.0') =>
      new Promise((done, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          done(typeof addr === 'object' && addr ? addr.port : port);
        });
      }),
    close: () =>
      new Promise((done) => {
        hub.close();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
