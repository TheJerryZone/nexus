import { formatDuration } from './format.ts';
import { ordinal } from '../core/index.ts';
import type { Candle, CandleMeta, DataQualityEvent, Interval, ProcessingOutcome, ProcessingRecord } from '../core/index.ts';
import type { VolatilityAnalysis, VolPoint } from './volatility.ts';

export interface CandleAutopsy {
  readonly candle: Candle;
  readonly previous: Candle | null;
  readonly start: number;
  readonly end: number;
  readonly status: 'forming' | 'closed';
  readonly direction: 'up' | 'down' | 'flat';
  readonly changePct: number | null;
  readonly bodyPct: number;
  readonly upperWickPct: number;
  readonly lowerWickPct: number;
  readonly rangePct: number;
  readonly outcomes: Partial<Record<ProcessingOutcome, number>>;
  readonly sources: Record<string, number>;
  readonly lateUpdates: readonly ProcessingRecord[];
  readonly revisions: readonly ProcessingRecord[];
  readonly firstEventAt: number | null;
  readonly lastEventAt: number | null;
  readonly maxDelayMs: number | null;
  readonly quality: readonly DataQualityEvent[];
  readonly volatility: VolPoint | null;
  readonly verdict: 'clean' | 'corrected' | 'disputed';
  readonly narrative: readonly string[];
}

export function buildAutopsy(
  candle: Candle,
  previous: Candle | null,
  interval: Interval,
  meta: CandleMeta | undefined,
  records: readonly ProcessingRecord[],
  quality: readonly DataQualityEvent[],
  analysis: VolatilityAnalysis | null,
  now: number,
): CandleAutopsy {
  const end = candle.time + interval.ms;
  const range = candle.high - candle.low;
  const body = Math.abs(candle.close - candle.open);
  const top = Math.max(candle.open, candle.close);
  const bottom = Math.min(candle.open, candle.close);
  const outcomes: Partial<Record<ProcessingOutcome, number>> = {};
  const sources: Record<string, number> = {};
  let maxDelay: number | null = null;
  for (const r of records) {
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    sources[r.event.source] = (sources[r.event.source] ?? 0) + 1;
    if (r.event.kind === 'trade') {
      const d = r.event.arrivalTime - r.event.eventTime;
      maxDelay = maxDelay === null ? d : Math.max(maxDelay, d);
    }
  }
  const lateUpdates = records.filter((r) => r.outcome === 'late-update' || r.outcome === 'out-of-order');
  const revisions = records.filter((r) => r.outcome === 'revised' || r.outcome === 'reconciled');
  const rejected = (outcomes.rejected ?? 0) + (outcomes.duplicate ?? 0);
  const volatility = analysis?.points.find((p) => p.time === candle.time) ?? null;
  const direction = candle.close > candle.open ? 'up' : candle.close < candle.open ? 'down' : 'flat';
  const changePct = previous ? ((candle.close - previous.close) / previous.close) * 100 : null;
  const verdict = revisions.length || lateUpdates.length ? (rejected ? 'disputed' : 'corrected') : rejected ? 'disputed' : 'clean';

  const narrative: string[] = [];
  const pct = (v: number) => (range ? (v / range) * 100 : 0);
  narrative.push(
    `${direction === 'up' ? 'Bullish' : direction === 'down' ? 'Bearish' : 'Neutral'} candle: the body covers ${pct(body).toFixed(0)}% of a ${((range / candle.low) * 100).toFixed(3)}% range${
      pct(candle.high - top) > 45 ? ', with a long upper wick showing rejected highs' : pct(bottom - candle.low) > 45 ? ', with a long lower wick showing absorbed selling' : ''
    }.`,
  );
  const total = records.length;
  if (total) {
    const parts = Object.entries(sources).map(([s, n]) => `${n} ${s}`);
    narrative.push(`Built from ${total} recorded event${total === 1 ? '' : 's'} (${parts.join(', ')}).`);
  } else if (meta?.events) {
    narrative.push(`${meta.events} events contributed before the flight recorder window.`);
  } else {
    narrative.push('No processing events were recorded for this candle.');
  }
  if (revisions.length) narrative.push(`Revised ${revisions.length} time${revisions.length === 1 ? '' : 's'} after authoritative data arrived: ${revisions[revisions.length - 1].reason.toLowerCase()}.`);
  if (lateUpdates.length) narrative.push(`${lateUpdates.length} late or out-of-order update${lateUpdates.length === 1 ? '' : 's'} were merged without breaking the close.`);
  if (rejected) narrative.push(`${rejected} event${rejected === 1 ? ' was' : 's were'} rejected as duplicate or invalid.`);
  if (maxDelay !== null && maxDelay > 1000) narrative.push(`The slowest trade arrived ${formatDuration(maxDelay)} after it happened.`);
  if (volatility) narrative.push(`Volatility at this candle was in the ${ordinal(volatility.percentile)} percentile (${volatility.regime}).`);
  if (end > now) narrative.push('This candle is still forming; its values can change.');

  return {
    candle,
    previous,
    start: candle.time,
    end,
    status: end > now ? 'forming' : 'closed',
    direction,
    changePct,
    bodyPct: pct(body),
    upperWickPct: pct(candle.high - top),
    lowerWickPct: pct(bottom - candle.low),
    rangePct: (range / candle.low) * 100,
    outcomes,
    sources,
    lateUpdates,
    revisions,
    firstEventAt: records.length ? records[0].processedAt : null,
    lastEventAt: records.length ? records[records.length - 1].processedAt : null,
    maxDelayMs: maxDelay,
    quality,
    volatility,
    verdict,
    narrative,
  };
}
