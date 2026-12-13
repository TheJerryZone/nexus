import type { NexusChart } from '../adapters/canvas/index.ts';
import type { Interval, SymbolMeta } from '../core/index.ts';
import type { FlightRecorder } from '../intelligence/flight-recorder.ts';

export type ForensicStream = 'market' | 'synthetic';
export type HandoffTarget = 'flight-recorder' | 'volatility' | 'time-machine';

export interface HandoffRequest {
  readonly stream: ForensicStream;
  readonly symbol?: string;
  readonly interval?: string;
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

const pending = new Map<HandoffTarget, HandoffRequest>();
const listeners = new Map<HandoffTarget, Set<() => void>>();
let syntheticProvider: () => SyntheticForensics | null = () => null;

export function handoff(target: HandoffTarget, request: HandoffRequest): void {
  pending.set(target, request);
  for (const l of [...(listeners.get(target) ?? [])]) l();
  const route = `#/${target}`;
  if (location.hash !== route) location.hash = route;
}

export function takeHandoff(target: HandoffTarget, current?: { readonly symbol: string; readonly interval: string }): HandoffRequest | null {
  const request = pending.get(target) ?? null;
  pending.delete(target);
  if (!request || request.stream !== 'market' || !current) return request;
  const stale = (request.symbol !== undefined && request.symbol !== current.symbol) || (request.interval !== undefined && request.interval !== current.interval);
  return stale ? null : request;
}

export function onHandoff(target: HandoffTarget, listener: () => void): () => void {
  let set = listeners.get(target);
  if (!set) listeners.set(target, (set = new Set()));
  set.add(listener);
  return () => set.delete(listener);
}

export function investigate(request: HandoffRequest): void {
  handoff('flight-recorder', request);
}

export function setSyntheticForensics(provider: () => SyntheticForensics | null): void {
  syntheticProvider = provider;
}

export function syntheticForensics(): SyntheticForensics | null {
  return syntheticProvider();
}
