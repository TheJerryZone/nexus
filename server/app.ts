import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { CATALOG, findSymbol } from '../src/data/catalog.ts';
import { LiveHub } from './live-hub.ts';
import { isSupportedInterval, TwelveDataClient, UpstreamError } from './twelve-data.ts';

export interface NexusServerOptions {
  readonly apiKey: string | null;
  readonly restBase?: string;
  readonly wsUrl?: string;
  readonly ratePerMinute?: number;
  readonly staticDir?: string | null;
  readonly hubOptions?: { heartbeatMs?: number; staleMs?: number; maxBackoffMs?: number; idleCloseMs?: number };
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

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(JSON.stringify(body));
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
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
    let file = join(staticRoot, rel);
    if (!file.startsWith(staticRoot)) return json(res, 403, { error: 'Forbidden', code: 'bad-request' });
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
        'x-content-type-options': 'nosniff',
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

  const server = createServer((req, res) => void handle(req, res));
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname === '/ws') hub.handleUpgrade(req, socket, head);
    else socket.destroy();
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
