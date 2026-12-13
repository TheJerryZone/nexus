import { INTERVALS, type ChartType } from '../core/index.ts';
import { findSymbol } from '../data/catalog.ts';
import type { KeyValueStore } from '../intelligence/time-machine.ts';

export const PREFERENCES_KEY = 'nexus.studio.v1';

export interface StudioPreferences {
  readonly symbol?: string;
  readonly interval?: string;
  readonly chartType?: ChartType;
  readonly volatility?: Readonly<Record<string, string | number>>;
}

export function browserStorage(): KeyValueStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function sanitize(raw: unknown): StudioPreferences {
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as Record<string, unknown>;
  const volatility: Record<string, string | number> = {};
  if (typeof r.volatility === 'object' && r.volatility !== null) {
    for (const [k, v] of Object.entries(r.volatility)) if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) volatility[k] = v;
  }
  return {
    symbol: typeof r.symbol === 'string' && findSymbol(r.symbol) ? r.symbol : undefined,
    interval: typeof r.interval === 'string' && INTERVALS.some((i) => i.id === r.interval) ? r.interval : undefined,
    chartType: r.chartType === 'candles' || r.chartType === 'line' ? r.chartType : undefined,
    volatility: Object.keys(volatility).length ? volatility : undefined,
  };
}

export class Preferences {
  private readonly storage: KeyValueStore | null;
  private current: StudioPreferences = {};
  private saved = '';

  constructor(storage: KeyValueStore | null = browserStorage()) {
    this.storage = storage;
    try {
      const text = storage?.getItem(PREFERENCES_KEY);
      if (text) this.current = sanitize(JSON.parse(text));
    } catch {
      this.current = {};
    }
    this.saved = JSON.stringify(this.current);
  }

  get value(): StudioPreferences {
    return this.current;
  }

  update(patch: StudioPreferences): void {
    this.current = sanitize({ ...this.current, ...patch });
    const text = JSON.stringify(this.current);
    if (text === this.saved) return;
    this.saved = text;
    try {
      this.storage?.setItem(PREFERENCES_KEY, text);
    } catch {
      return;
    }
  }
}
