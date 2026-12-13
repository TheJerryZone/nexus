import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createNexusServer, type NexusServer } from '../server/app.ts';

const KEY = 'td-secret-key-0123456789';

interface MockRest {
  server: Server;
  url: string;
  requests: { path: string; query: URLSearchParams; auth: string | undefined }[];
  respond: (req: IncomingMessage, url: URL) => unknown;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

async function mockRest(respond: MockRest['respond']): Promise<MockRest> {
  const mock = { requests: [] as MockRest['requests'], respond } as MockRest;
  mock.server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    mock.requests.push({ path: url.pathname, query: url.searchParams, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mock.respond(req, url)));
  });
  mock.url = `http://127.0.0.1:${await listen(mock.server)}`;
  return mock;
}

const series = {
  meta: { symbol: 'BTC/USD', interval: '1min' },
  values: [
    { datetime: '2026-01-01 00:02:00', open: '101', high: '103', low: '100', close: '102' },
    { datetime: '2026-01-01 00:00:00', open: '100', high: '101', low: '99', close: '100.5', volume: '12' },
    { datetime: '2026-01-01 00:01:00', open: 'x', high: '1', low: '1', close: '1' },
  ],
  status: 'ok',
};

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function start(options: Parameters<typeof createNexusServer>[0]): Promise<{ nexus: NexusServer; base: string; port: number }> {
  const nexus = createNexusServer(options);
  const port = await nexus.listen(0, '127.0.0.1');
  cleanup.push(() => nexus.close());
  return { nexus, base: `http://127.0.0.1:${port}`, port };
}

async function withRest(respond: MockRest['respond'], rate = 8) {
  const rest = await mockRest(respond);
  cleanup.push(() => new Promise<void>((r) => rest.server.close(() => r())));
  const app = await start({ apiKey: KEY, restBase: rest.url, wsUrl: 'ws://127.0.0.1:1', ratePerMinute: rate });
  return { rest, ...app };
}

describe('NEXUS server proxy', () => {
  it('normalizes history, authenticates by header and never leaks the key', async () => {
    const { rest, base } = await withRest(() => series);
    const res = await fetch(`${base}/api/history?symbol=BTC/USD&interval=1min&outputsize=50`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(KEY);
    const body = JSON.parse(text);
    expect(body.bars.map((b: { time: number }) => b.time)).toEqual([Date.UTC(2026, 0, 1, 0, 0), Date.UTC(2026, 0, 1, 0, 2)]);
    expect(body.bars[0].volume).toBe(12);
    expect(body.bars[1].volume).toBeNull();
    expect(rest.requests[0].path).toBe('/time_series');
    expect(rest.requests[0].auth).toBe(`apikey ${KEY}`);
    expect(rest.requests[0].query.get('apikey')).toBeNull();
    expect(rest.requests[0].query.get('timezone')).toBe('UTC');
  });

  it('caches identical requests and shares in-flight lookups', async () => {
    const { rest, base } = await withRest(() => series);
    const url = `${base}/api/history?symbol=BTC/USD&interval=5min&outputsize=50`;
    await Promise.all([fetch(url), fetch(url)]);
    await fetch(url);
    expect(rest.requests).toHaveLength(1);
  });

  it('enforces the request budget before hitting the provider', async () => {
    const { rest, base } = await withRest(() => series, 2);
    for (const i of ['1min', '5min']) expect((await fetch(`${base}/api/history?symbol=ETH/USD&interval=${i}`)).status).toBe(200);
    const res = await fetch(`${base}/api/history?symbol=ETH/USD&interval=15min`);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await res.json()).code).toBe('rate-limited');
    expect(rest.requests).toHaveLength(2);
  });

  it('maps provider errors and redacts credentials', async () => {
    let next: unknown = { code: 429, message: 'You have run out of API credits', status: 'error' };
    const { base } = await withRest(() => next);
    const limited = await fetch(`${base}/api/quote?symbol=BTC/USD`);
    expect(limited.status).toBe(429);
    next = { code: 400, message: `bad symbol for key ${KEY}`, status: 'error' };
    const bad = await fetch(`${base}/api/history?symbol=AAPL&interval=1h`);
    const body = await bad.json();
    expect(bad.status).toBe(400);
    expect(body.error).not.toContain(KEY);
  });

  it('validates parameters and reports missing configuration', async () => {
    const { base } = await start({ apiKey: null });
    expect((await fetch(`${base}/api/history?symbol=FAKE&interval=1min`)).status).toBe(400);
    expect((await fetch(`${base}/api/history?symbol=BTC/USD&interval=2min`)).status).toBe(400);
    const res = await fetch(`${base}/api/history?symbol=BTC/USD&interval=1min`);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('unconfigured');
    expect((await (await fetch(`${base}/api/health`)).json()).configured).toBe(false);
  });

  it('parses quotes', async () => {
    const { base } = await withRest(() => ({ symbol: 'BTC/USD', close: '100', previous_close: '80', change: '20', percent_change: '25', timestamp: 1767225600, is_market_open: true }));
    const q = await (await fetch(`${base}/api/quote?symbol=BTC/USD`)).json();
    expect(q).toMatchObject({ price: 100, previousClose: 80, percentChange: 25, time: 1767225600000, isMarketOpen: true });
  });
});

describe('NEXUS server security', () => {
  it('refuses cross-origin API calls before they reach the provider', async () => {
    const rest = await mockRest(() => series);
    cleanup.push(() => new Promise<void>((r) => rest.server.close(() => r())));
    const { base } = await start({ apiKey: KEY, restBase: rest.url, wsUrl: 'ws://127.0.0.1:1', allowedOrigins: ['https://nexus.example'] });
    const url = `${base}/api/history?symbol=BTC/USD&interval=1min`;
    const evil = await fetch(url, { headers: { origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await evil.json()).code).toBe('forbidden');
    expect((await fetch(url, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await fetch(url, { headers: { origin: 'null' } })).status).toBe(403);
    expect(rest.requests).toHaveLength(0);
    expect((await fetch(url, { headers: { origin: base } })).status).toBe(200);
    expect((await fetch(url, { headers: { origin: 'https://nexus.example' } })).status).toBe(200);
    expect((await fetch(url)).status).toBe(200);
  });

  it('limits each client independently of the shared provider budget', async () => {
    const rest = await mockRest(() => series);
    cleanup.push(() => new Promise<void>((r) => rest.server.close(() => r())));
    const { base } = await start({ apiKey: KEY, restBase: rest.url, wsUrl: 'ws://127.0.0.1:1', clientRatePerMinute: 3 });
    const url = `${base}/api/history?symbol=BTC/USD&interval=1min`;
    for (let i = 0; i < 3; i++) expect((await fetch(url)).status).toBe(200);
    const res = await fetch(url);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await res.json()).code).toBe('rate-limited');
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect(rest.requests).toHaveLength(1);
  });

  it('redacts raw and URL-encoded credentials from provider errors', async () => {
    const key = 'ab+cd/ef==gh';
    const rest = await mockRest(() => ({ code: 400, message: `bad key ${key} or ${encodeURIComponent(key)}`, status: 'error' }));
    cleanup.push(() => new Promise<void>((r) => rest.server.close(() => r())));
    const { base } = await start({ apiKey: key, restBase: rest.url, wsUrl: 'ws://127.0.0.1:1' });
    const text = await (await fetch(`${base}/api/history?symbol=AAPL&interval=1h`)).text();
    expect(text).not.toContain(key);
    expect(text).not.toContain(encodeURIComponent(key));
    expect(text).toContain('***');
  });

  it('serves static files with security headers and survives hostile paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nexus-static-'));
    mkdirSync(join(root, 'dist'));
    mkdirSync(join(root, 'dist-private'));
    writeFileSync(join(root, 'dist', 'index.html'), '<!doctype html><title>app</title>');
    writeFileSync(join(root, 'dist-private', 'secret.txt'), 'TOP-SECRET');
    const { base } = await start({ apiKey: null, staticDir: join(root, 'dist') });
    const page = await fetch(`${base}/`);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    for (const p of ['/../dist-private/secret.txt', '/%2e%2e/dist-private/secret.txt', '/..%2fdist-private%2fsecret.txt']) {
      expect(await (await fetch(`${base}${p}`)).text()).not.toContain('TOP-SECRET');
    }
    expect((await fetch(`${base}/%E0%A4%A`)).status).toBe(400);
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
  });

  it('guards the live relay against foreign origins, connection floods, message floods and symbol exhaustion', async () => {
    const { port } = await start({ apiKey: null, hubOptions: { maxClientsPerIp: 2, maxUpstreamSymbols: 1, maxMessagesPerWindow: 5 } });
    const refused = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('open', () => resolve(101));
        ws.on('error', () => undefined);
        cleanup.push(() => ws.terminate());
      });
    expect(await refused({ origin: 'https://evil.example' })).toBe(403);
    const a = await client(port);
    await client(port);
    expect(await refused({})).toBe(429);
    a.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'BTC/USD' }));
    await a.next((m) => m.type === 'subscription' && m.symbol === 'BTC/USD');
    a.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'ETH/USD' }));
    expect(String((await a.next((m) => m.type === 'subscription' && m.symbol === 'ETH/USD')).detail)).toContain('capacity');
    const closed = new Promise<number>((r) => a.ws.on('close', (code) => r(code)));
    for (let i = 0; i < 10; i++) a.ws.send(JSON.stringify({ type: 'unsubscribe', symbol: 'SOL/USD' }));
    expect(await closed).toBe(1008);
  });
});

function client(port: number): Promise<{ ws: WebSocket; messages: Record<string, unknown>[]; next: (pred: (m: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>> }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages: Record<string, unknown>[] = [];
    const waiters: { pred: (m: Record<string, unknown>) => boolean; done: (m: Record<string, unknown>) => void }[] = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      messages.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.done(m); }
    });
    const next = (pred: (m: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((done) => {
        const found = messages.find(pred);
        if (found) done(found);
        else waiters.push({ pred, done });
      });
    cleanup.push(() => ws.terminate());
    ws.on('open', () => resolve({ ws, messages, next }));
  });
}

describe('NEXUS live hub', () => {
  it('relays prices, forwards subscription failures and reconnects upstream', async () => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => upstream.on('listening', () => r()));
    cleanup.push(() => new Promise<void>((r) => { for (const c of upstream.clients) c.terminate(); upstream.close(() => r()); }));
    const port = (upstream.address() as { port: number }).port;
    const connections: { url: string; actions: Record<string, unknown>[]; socket: WebSocket }[] = [];
    upstream.on('connection', (socket, req) => {
      const conn = { url: req.url ?? '', actions: [] as Record<string, unknown>[], socket };
      connections.push(conn);
      socket.on('message', (d) => {
        const msg = JSON.parse(d.toString());
        conn.actions.push(msg);
        if (msg.action === 'subscribe') {
          const symbols = String(msg.params.symbols).split(',');
          socket.send(JSON.stringify({ event: 'subscribe-status', status: 'ok', success: symbols.filter((s) => s !== 'AAPL').map((symbol) => ({ symbol })), fails: symbols.filter((s) => s === 'AAPL').map((symbol) => ({ symbol })) }));
        }
      });
    });
    const { port: appPort } = await start({ apiKey: KEY, wsUrl: `ws://127.0.0.1:${port}`, hubOptions: { maxBackoffMs: 100 } });
    const c = await client(appPort);
    c.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'BTC/USD' }));
    await c.next((m) => m.type === 'subscription' && m.ok === true);
    expect(connections[0].url).toContain(`apikey=${KEY}`);
    connections[0].socket.send(JSON.stringify({ event: 'price', symbol: 'BTC/USD', price: 64000.5, timestamp: 1767225600, day_volume: 10 }));
    const price = await c.next((m) => m.type === 'price');
    expect(price).toMatchObject({ symbol: 'BTC/USD', price: 64000.5, time: 1767225600000, dayVolume: 10 });
    connections[0].socket.send(JSON.stringify({ event: 'price', symbol: 'BTC/USD', price: 64000.5, timestamp: 1767225600, day_volume: 10 }));
    await c.next((m) => m.type === 'price' && m.id !== price.id);
    const ids = c.messages.filter((m) => m.type === 'price').map((m) => String(m.id));
    expect(ids).toHaveLength(2);
    expect(ids[1] > ids[0]).toBe(true);
    expect(JSON.stringify(c.messages)).not.toContain(KEY);

    c.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'AAPL' }));
    const fail = await c.next((m) => m.type === 'subscription' && m.symbol === 'AAPL');
    expect(fail.ok).toBe(false);
    c.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'NOPE' }));
    expect((await c.next((m) => m.symbol === 'NOPE')).ok).toBe(false);

    connections[0].socket.terminate();
    await c.next((m) => m.type === 'status' && m.upstream === 'reconnecting');
    await c.next((m) => m.type === 'status' && m.upstream === 'open' && c.messages.indexOf(m) > 3);
    await new Promise((r) => setTimeout(r, 50));
    expect(connections).toHaveLength(2);
    const resub = connections[1].actions.find((a) => a.action === 'subscribe') as { params: { symbols: string } };
    expect(resub.params.symbols.split(',').sort()).toEqual(['AAPL', 'BTC/USD']);
  });

  it('reports unconfigured upstream to clients', async () => {
    const { port } = await start({ apiKey: null });
    const c = await client(port);
    expect((await c.next((m) => m.type === 'status')).upstream).toBe('unconfigured');
    c.ws.send(JSON.stringify({ type: 'subscribe', symbol: 'BTC/USD' }));
    expect((await c.next((m) => m.type === 'subscription')).ok).toBe(false);
  });
});
