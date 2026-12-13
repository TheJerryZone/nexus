export type ChartType = 'candles' | 'line';

export type DataSource = 'historical' | 'live' | 'synthetic' | 'chaos';

export interface Candle {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number | null;
}

export interface TradeEvent {
  readonly kind: 'trade';
  readonly id: string | null;
  readonly symbol: string;
  readonly source: DataSource;
  readonly eventTime: number;
  readonly arrivalTime: number;
  readonly price: number;
  readonly volume: number | null;
}

export interface BarEvent {
  readonly kind: 'bar';
  readonly id: string | null;
  readonly symbol: string;
  readonly source: DataSource;
  readonly eventTime: number;
  readonly arrivalTime: number;
  readonly asOf: number;
  readonly candle: Candle;
}

export type MarketEvent = TradeEvent | BarEvent;

export type ProcessingOutcome =
  | 'created'
  | 'updated'
  | 'out-of-order'
  | 'late-update'
  | 'superseded'
  | 'duplicate'
  | 'revised'
  | 'reconciled'
  | 'unchanged'
  | 'rejected';

export interface ProcessingRecord {
  readonly seq: number;
  readonly event: MarketEvent;
  readonly outcome: ProcessingOutcome;
  readonly candleTime: number | null;
  readonly before: Candle | null;
  readonly after: Candle | null;
  readonly reason: string;
  readonly processedAt: number;
  readonly mode?: 'ingest' | 'reconcile';
  readonly filled?: readonly Candle[];
}

export type QualityKind =
  | 'duplicate'
  | 'out-of-order'
  | 'late'
  | 'gap'
  | 'closure'
  | 'revision'
  | 'reconciliation'
  | 'rejected'
  | 'superseded'
  | 'disconnect'
  | 'reconnect';

export interface DataQualityEvent {
  readonly id: number;
  readonly kind: QualityKind;
  readonly symbol: string;
  readonly candleTime: number | null;
  readonly at: number;
  readonly detail: string;
}

export type MarketSession = 'continuous' | 'forex' | 'us-equity';

export type AssetKind = 'crypto' | 'forex' | 'stock' | 'etf' | 'index' | 'commodity' | 'synthetic';

export interface SymbolMeta {
  readonly symbol: string;
  readonly name: string;
  readonly kind: AssetKind;
  readonly currency: string;
  readonly exchange: string;
  readonly precision: number;
  readonly source: DataSource;
  readonly session?: MarketSession;
}

export interface Interval {
  readonly id: string;
  readonly label: string;
  readonly ms: number;
}

export interface ViewportState {
  readonly width: number;
  readonly height: number;
  readonly barSpacing: number;
  readonly rightOffset: number;
}

export interface PriceRange {
  readonly min: number;
  readonly max: number;
}

export interface VisibleRange {
  readonly from: number;
  readonly to: number;
}

export interface CandleMeta {
  readonly snapshotAsOf: number;
  readonly lastTradeTime: number;
  readonly events: number;
  readonly revisions: number;
  readonly lateEvents: number;
  readonly outOfOrderEvents: number;
}

export interface ChartTheme {
  readonly background: string;
  readonly grid: string;
  readonly text: string;
  readonly textMuted: string;
  readonly axisBorder: string;
  readonly up: string;
  readonly down: string;
  readonly upVolume: string;
  readonly downVolume: string;
  readonly line: string;
  readonly lineFill: string;
  readonly crosshair: string;
  readonly crosshairLabel: string;
  readonly crosshairLabelText: string;
  readonly selection: string;
  readonly accent: string;
  readonly alert: string;
  readonly fontFamily: string;
}

export interface ChartConfig {
  readonly chartType: ChartType;
  readonly theme: ChartTheme;
  readonly priceAxisWidth: number;
  readonly timeAxisHeight: number;
  readonly headerHeight: number;
  readonly volumeRatio: number;
  readonly studyRatio: number;
  readonly initialBarSpacing: number;
  readonly minBarSpacing: number;
  readonly maxBarSpacing: number;
  readonly rightOffset: number;
  readonly maxLateBuckets: number;
  readonly fillGaps: boolean;
  readonly showVolume: boolean;
}

export interface OverlayRegion {
  readonly from: number;
  readonly to: number;
  readonly color: string;
  readonly label?: string;
}

export interface OverlayMarker {
  readonly time: number;
  readonly color: string;
  readonly position: 'above' | 'below';
}

export interface CompareSeries {
  readonly label: string;
  readonly color: string;
  readonly anchorTime: number;
  readonly closes: readonly number[];
}

export interface LinePoint {
  readonly time: number;
  readonly value: number;
}

export interface LineSeries {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly points: readonly LinePoint[];
  readonly width?: number;
  readonly dash?: readonly number[];
}

export interface Overlays {
  readonly regions: readonly OverlayRegion[];
  readonly markers: readonly OverlayMarker[];
  readonly compare: CompareSeries | null;
  readonly lines: readonly LineSeries[];
}

export interface StudyBand {
  readonly value: number;
  readonly label: string;
  readonly color: string;
}

export interface Study {
  readonly label: string;
  readonly color: string;
  readonly values: ReadonlyMap<number, number>;
  readonly bands: readonly StudyBand[];
  readonly format: (value: number) => string;
}
