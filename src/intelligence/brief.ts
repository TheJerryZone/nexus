import { formatDateTime, formatPercent, formatPrice, ordinal } from '../core/index.ts';
import type { Candle, Interval, ProcessingRecord } from '../core/index.ts';
import { summarizeOutcomes, type VolatilityMemory, type VolLevel } from './vol-memory.ts';

const PRECEDENT_HORIZON = 10;
const MIN_COMPARABLE_MOVES = 20;

export interface BriefSection {
  readonly lines: readonly string[];
}

export interface MoveBrief {
  readonly from: number;
  readonly to: number;
  readonly candles: number;
  readonly changePct: number;
  readonly headline: string;
  readonly largest: Candle;
  readonly lastLevel: VolLevel | null;
  readonly dataVerdict: 'clean' | 'corrected' | 'unrecorded';
  readonly price: BriefSection;
  readonly volatility: BriefSection;
  readonly data: BriefSection;
  readonly precedent: BriefSection;
}

export interface BriefInput {
  readonly symbol: string;
  readonly precision: number;
  readonly interval: Interval;
  readonly candles: readonly Candle[];
  readonly from: number;
  readonly to: number;
  readonly memory: VolatilityMemory;
  readonly records: readonly ProcessingRecord[];
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

export function buildBrief(input: BriefInput): MoveBrief | null {
  const { candles, interval, memory, precision } = input;
  let start = candles.findIndex((c) => c.time >= input.from);
  if (start < 0) return null;
  let end = start;
  while (end + 1 < candles.length && candles[end + 1].time <= input.to) end++;
  if (candles[start].time > input.to || end - start < 1) return null;
  const first = candles[start];
  const last = candles[end];
  const n = end - start + 1;
  const when = (t: number) => formatDateTime(t, interval.ms);
  const price = (v: number) => formatPrice(v, precision);

  let high = first;
  let low = first;
  let largest = first;
  let up = 0;
  for (let i = start; i <= end; i++) {
    const c = candles[i];
    if (c.high > high.high) high = c;
    if (c.low < low.low) low = c;
    if (Math.abs(c.close - c.open) / c.open > Math.abs(largest.close - largest.open) / largest.open) largest = c;
    if (c.close > c.open) up++;
  }
  const changePct = ((last.close - first.open) / first.open) * 100;
  const verb = changePct > 0 ? 'rose' : changePct < 0 ? 'fell' : 'was unchanged';

  const earlier: number[] = [];
  for (let i = n - 1; i < start; i++) earlier.push(Math.abs((candles[i].close - candles[i - n + 1].open) / candles[i - n + 1].open) * 100);
  const smaller = earlier.filter((v) => v < Math.abs(changePct)).length;
  const rank = earlier.length >= MIN_COMPARABLE_MOVES ? Math.round((smaller / earlier.length) * 100) : null;

  const priceLines = [
    `Opened at ${price(first.open)} and closed at ${price(last.close)}; ${up} of ${n} candles closed higher.`,
    `High ${price(high.high)} at ${when(high.time)}, low ${price(low.low)} at ${when(low.time)}.`,
    `The largest single candle was ${when(largest.time)} (${formatPercent(((largest.close - largest.open) / largest.open) * 100)}).`,
    rank === null
      ? `Only ${earlier.length} earlier ${n}-candle moves are loaded, too few to say how unusual this one is.`
      : `Larger than ${rank}% of the ${earlier.length.toLocaleString()} earlier ${n}-candle moves in the loaded history.`,
  ];

  const regimes = memory.regimes().filter((r) => r.to >= first.time && r.from <= last.time);
  const state = memory.stateAt(memory.indexOf(last.time));
  const volLines: string[] = [];
  if (!regimes.length || !state) {
    volLines.push('Not enough earlier candles to classify volatility for this period.');
  } else {
    const levels = regimes.map((r) => r.level);
    volLines.push(levels.length === 1 ? `Volatility stayed ${levels[0]} throughout.` : `Volatility moved through ${levels.length} regimes: ${levels.join(' → ')}.`);
    volLines.push(`At the end it was in the ${ordinal(state.percentile)} percentile of earlier candles and ${state.direction}.`);
    const jump = regimes.find((r) => r.significant && r.from >= first.time);
    if (jump) volLines.push(`A significant change to ${jump.level} volatility began at ${when(jump.from)}.`);
  }

  const outcomes: Record<string, number> = {};
  const touched = new Set<number>();
  const records = input.records.filter((r) => r.candleTime !== null && r.candleTime >= first.time && r.candleTime <= last.time);
  for (const r of records) {
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    if (r.candleTime !== null && (r.outcome === 'revised' || r.outcome === 'reconciled' || r.outcome === 'late-update' || r.outcome === 'out-of-order')) touched.add(r.candleTime);
  }
  const rejected = (outcomes.rejected ?? 0) + (outcomes.duplicate ?? 0);
  const dataVerdict = !records.length ? 'unrecorded' : touched.size ? 'corrected' : 'clean';
  const dataLines: string[] = [];
  if (dataVerdict === 'unrecorded') {
    dataLines.push('No processing events are retained for this period, so how these candles were built cannot be shown.');
  } else {
    dataLines.push(`Built from ${plural(records.length, 'recorded event')}.`);
    dataLines.push(touched.size ? `${plural(touched.size, 'candle')} changed after first being drawn, through late data or provider corrections.` : 'No candle was changed after it was first drawn.');
    if (rejected) dataLines.push(`${plural(rejected, 'event')} rejected as duplicate or invalid; none reached the chart.`);
  }
  let missing = 0;
  for (let i = start + 1; i <= end; i++) missing += Math.max(0, Math.round((candles[i].time - candles[i - 1].time) / interval.ms) - 1);
  if (missing) dataLines.push(`${plural(missing, 'interval')} between these candles had no data (closures or gaps).`);

  const precedentLines: string[] = [];
  const similar = state ? memory.findSimilar({ targetIndex: state.index }) : null;
  const summary = similar ? summarizeOutcomes(similar.matches, PRECEDENT_HORIZON) : null;
  if (!similar || !summary || !similar.matches.length) {
    precedentLines.push(similar?.reason ?? 'No comparable earlier conditions in the loaded history.');
  } else if (!summary.sufficient || summary.median === null) {
    precedentLines.push(`${plural(similar.matches.length, 'similar earlier period')} found, but only ${summary.n} have ${PRECEDENT_HORIZON} later candles. That is too few to summarise.`);
  } else {
    precedentLines.push(`${plural(summary.n, 'similar earlier period')} found. ${PRECEDENT_HORIZON} candles later, price was higher in ${summary.positive} and lower in ${summary.negative}.`);
    precedentLines.push(`Median change ${formatPercent(summary.median)}; volatility expanded in ${summary.expanded} and contracted in ${summary.contracted}.`);
    precedentLines.push('This describes what followed before. It is not a forecast.');
  }

  const headline =
    `${input.symbol} ${verb}${changePct === 0 ? '' : ` ${Math.abs(changePct).toFixed(2)}%`} over ${n} candles` +
    `${state ? ` in ${state.level} volatility` : ''}${dataVerdict === 'clean' ? ', on data that was never corrected' : dataVerdict === 'corrected' ? `, with ${plural(touched.size, 'candle')} corrected along the way` : ''}.`;

  return {
    from: first.time,
    to: last.time,
    candles: n,
    changePct,
    headline,
    largest,
    lastLevel: state?.level ?? null,
    dataVerdict,
    price: { lines: priceLines },
    volatility: { lines: volLines },
    data: { lines: dataLines },
    precedent: { lines: precedentLines },
  };
}
