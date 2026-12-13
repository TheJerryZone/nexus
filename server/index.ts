import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createNexusServer } from './app.ts';

const root = resolve(import.meta.dirname, '..');
const envFile = resolve(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const production = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT ?? process.env.NEXUS_API_PORT ?? 8787);
const nexus = createNexusServer({
  apiKey: process.env.TWELVE_DATA_API_KEY?.trim() || null,
  ratePerMinute: Number(process.env.TWELVE_DATA_RATE_PER_MIN ?? 8),
  restBase: process.env.TWELVE_DATA_REST_BASE || undefined,
  wsUrl: process.env.TWELVE_DATA_WS_URL || undefined,
  staticDir: production ? resolve(root, 'dist') : null,
});

const bound = await nexus.listen(port, production ? '0.0.0.0' : '127.0.0.1');
console.log(`NEXUS server on :${bound} (${nexus.client.configured ? 'Twelve Data configured' : 'no Twelve Data key'})`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void nexus.close().then(() => process.exit(0)));
}
