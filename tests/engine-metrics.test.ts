import { describe, expect, it } from 'vitest';
import { ChartEngine, tradeEvent } from '../src/core/index.ts';
import { findSymbol } from '../src/data/catalog.ts';
import { pipelineStages, visiblePriceRange } from '../src/app/engine-metrics.ts';
import { ChaosLab } from '../src/intelligence/chaos.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 0, 30);

const input = (engine: ChartEngine) => ({
  counters: engine.counters,
  stats: engine.stats,
  candles: engine.allCandles(),
  visibleRange: engine.visibleRange(),
  barSpacing: 8,
  qualityEvents: engine.qualityEvents().length,
  precision: 2,
});
const metric = (stages: ReturnType<typeof pipelineStages>, id: string, label: string) => stages.find((s) => s.id === id)!.metrics.find((m) => m.label === label)!.value;

describe('Engine Room pipeline metrics', () => {
  it('reports the synthetic engine counters exactly and never mixes in the live engine', () => {
    const box: { lab?: ChaosLab } = {};
    const engine = new ChartEngine({ fillGaps: true }, { requestFrame: () => undefined, now: () => box.lab?.simNow ?? T0 });
    const live = new ChartEngine({}, { requestFrame: () => undefined, now: () => T0 });
    live.setSeries(findSymbol('BTC/USD')!, engine.state.interval, [], {});
    live.pushEvents([tradeEvent('BTC/USD', 'live', T0, T0, 95_000, 1, 'L1'), tradeEvent('BTC/USD', 'live', T0, T0, 95_000, 1, 'L1')]);
    const lab = new ChaosLab(
      { setSeries: engine.setSeries.bind(engine), pushEvents: engine.pushEvents.bind(engine), loadHistory: engine.loadHistory.bind(engine), getAllCandles: () => engine.allCandles(), getCounters: () => engine.counters, logQuality: engine.logQuality.bind(engine) },
      { startTime: T0, history: 60, seed: 3 },
    );
    box.lab = lab;
    for (let i = 0; i < 20; i++) lab.tick();
    const run = lab.run('duplicate-storm', { size: 2000, dupPercent: 10 });
    for (let i = 0; i < 5; i++) lab.tick();
    const stages = pipelineStages(input(engine));
    expect(stages.map((s) => s.id)).toEqual(['validation', 'dedup', 'ordering', 'aggregation', 'store', 'scale', 'rendering']);
    const c = engine.counters;
    expect(metric(stages, 'validation', 'Received')).toBe(c.received);
    expect(metric(stages, 'validation', 'Rejected')).toBe(c.rejected);
    expect(metric(stages, 'dedup', 'Duplicates')).toBe(c.duplicates);
    expect(metric(stages, 'dedup', 'Duplicates')).toBeGreaterThanOrEqual(run.metrics!.duplicates);
    expect(metric(stages, 'ordering', 'Out of order')).toBe(c.outOfOrder);
    expect(metric(stages, 'aggregation', 'Created')).toBe(c.created);
    expect(metric(stages, 'store', 'Candles')).toBe(engine.allCandles().length);
    const liveStages = pipelineStages(input(live));
    expect(metric(liveStages, 'validation', 'Received')).toBe(2);
    expect(metric(liveStages, 'dedup', 'Duplicates')).toBe(1);
    expect(metric(stages, 'validation', 'Received')).not.toBe(metric(liveStages, 'validation', 'Received'));
    lab.destroy();
  });

  it('computes the visible price range from candles in view only', () => {
    const candles = [10, 20, 30, 40].map((t, i) => ({ time: t, open: 1, high: 5 + i, low: 1 - i, close: 2, volume: null }));
    expect(visiblePriceRange(candles, { from: 20, to: 30 })).toEqual({ min: -1, max: 7 });
    expect(visiblePriceRange(candles, null)).toBeNull();
    expect(visiblePriceRange([], { from: 0, to: 1 })).toBeNull();
  });
});
