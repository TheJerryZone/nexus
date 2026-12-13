<p align="center"><img src=".github/banner.svg" alt="NEXUS: a chart that can explain itself. BTC/USD 15-minute candles from Twelve Data." width="100%"></p>

<p align="center">
  <a href="https://nexus-engine.up.railway.app"><img src="https://img.shields.io/badge/LIVE-nexus--engine.up.railway.app-1a2fd6?style=flat-square&labelColor=14140f" alt="Live site"></a>
  <img src="https://img.shields.io/badge/TypeScript-Canvas_2D-e0401c?style=flat-square&labelColor=14140f" alt="TypeScript and Canvas 2D">
  <img src="https://img.shields.io/badge/charting_libraries-none-5c584a?style=flat-square&labelColor=14140f" alt="No charting libraries">
  <img src="https://img.shields.io/badge/Node.js-24-5c584a?style=flat-square&labelColor=14140f" alt="Node.js 24">
</p>

# NEXUS

**A chart that can explain itself.**

NEXUS is a real-time market charting and market intelligence app. Its charting engine is written from scratch in TypeScript and draws with Canvas 2D. It uses no charting library and no frontend framework.

**Live:** https://nexus-engine.up.railway.app

## What it does

| Part | What it is |
|---|---|
| **NEXUS Engine** | The charting engine: candles, scales, zoom, pan and a live price stream, all drawn on Canvas 2D. **Engine Room** shows its event pipeline running. |
| **Flight Recorder** | Keeps every event that built each candle. Any candle can be rebuilt from its events and checked against what was drawn. |
| **Volatility Memory** | Sorts the market into volatility regimes and finds similar earlier periods. It only uses data available at each point. |
| **Time Machine** | Replays history from a frozen snapshot. During a replay, every screen stops at the replay point. |
| **Chaos Lab** | Injects bursts, duplicates, reordering and disconnects into a separate synthetic engine. Its data is always labelled as simulation. |
| **NEXUS Studio** | The workspace that links the parts above. **Explain this view** writes a brief about the candles on screen: what price did, how volatile it was, whether the data can be trusted, and what followed similar conditions before. |

## Technical decisions

- **Framework-independent core:** `src/core` is plain TypeScript with no DOM dependency, so it can be ported to other platforms. The Canvas renderer and input handling are a separate adapter in `src/adapters/canvas`.
- **One deterministic event processor:** every tick, bar and correction goes through it. Duplicates are rejected and late or out-of-order events are merged. The same input always produces the same candles.
- **Server-side API key:** the Twelve Data key stays on the Node server in `server/`. The server validates provider data, caches history, rate-limits each client, rejects other origins and shares one upstream WebSocket between all viewers.
- **No look-ahead:** Volatility Memory, Time Machine and Explain only read data up to the point being viewed.
- **Labelled data sources:** live, replayed and synthetic data are always labelled, and synthetic events are rejected by the live engine.

## Run locally

Requires Node.js 24 and a [Twelve Data](https://twelvedata.com/) API key.

```bash
npm install
cp .env.example .env   # then set TWELVE_DATA_API_KEY
npm run dev            # app on http://localhost:5173, API on port 8787
```

| Command | What it does |
|---|---|
| `npm test` | Runs the test suite (Vitest) |
| `npm run typecheck` | Type-checks the app and the engine core |
| `npm run build` | Builds the app into `dist/` |
| `npm start` | Serves the built app and the API in production mode |

`/demo.html` is a standalone engine demo on synthetic data, with a 100,000-candle load test.

## Deploy

The `Dockerfile` builds and runs the production server. Set `TWELVE_DATA_API_KEY` as an environment variable on the host. The other settings are listed in `.env.example`.
