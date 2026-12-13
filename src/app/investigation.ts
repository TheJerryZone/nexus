import type { NexusChart } from '../adapters/canvas/index.ts';
import type { Interval, SymbolMeta } from '../core/index.ts';
import type { FlightRecorder } from '../intelligence/flight-recorder.ts';

export type ForensicStream = 'market' | 'synthetic';

export interface InvestigationRequest {
  readonly stream: ForensicStream;
  readonly candleTime?: number;
  readonly from?: number;
  readonly to?: number;
}

export interface SyntheticForensics {
  readonly recorder: FlightRecorder;
  readonly chart: NexusChart;
  meta(): SymbolMeta;
  interval(): Interval;
}

const ROUTE = '#/flight-recorder';
let pending: InvestigationRequest | null = null;
const listeners = new Set<() => void>();
let syntheticProvider: () => SyntheticForensics | null = () => null;

export function investigate(request: InvestigationRequest): void {
  pending = request;
  for (const l of [...listeners]) l();
  if (location.hash !== ROUTE) location.hash = ROUTE;
}

export function takeInvestigation(): InvestigationRequest | null {
  const p = pending;
  pending = null;
  return p;
}

export function onInvestigation(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setSyntheticForensics(provider: () => SyntheticForensics | null): void {
  syntheticProvider = provider;
}

export function syntheticForensics(): SyntheticForensics | null {
  return syntheticProvider();
}
