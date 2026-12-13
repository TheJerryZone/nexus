import type { SymbolMeta } from '../core/index.ts';

function asset(symbol: string, name: string, kind: SymbolMeta['kind'], exchange: string, precision: number, session: SymbolMeta['session']): SymbolMeta {
  const currency = symbol.includes('/') ? symbol.split('/')[1] : 'USD';
  return { symbol, name, kind, currency, exchange, precision, source: 'live', session };
}

export const CATALOG: readonly SymbolMeta[] = [
  asset('BTC/USD', 'Bitcoin', 'crypto', 'Crypto', 2, 'continuous'),
  asset('ETH/USD', 'Ethereum', 'crypto', 'Crypto', 2, 'continuous'),
  asset('SOL/USD', 'Solana', 'crypto', 'Crypto', 3, 'continuous'),
  asset('XRP/USD', 'XRP', 'crypto', 'Crypto', 4, 'continuous'),
  asset('EUR/USD', 'Euro / US Dollar', 'forex', 'Forex', 5, 'forex'),
  asset('GBP/USD', 'British Pound / US Dollar', 'forex', 'Forex', 5, 'forex'),
  asset('USD/JPY', 'US Dollar / Japanese Yen', 'forex', 'Forex', 3, 'forex'),
  asset('XAU/USD', 'Gold Spot', 'commodity', 'Commodities', 2, 'forex'),
  asset('AAPL', 'Apple Inc.', 'stock', 'NASDAQ', 2, 'us-equity'),
  asset('MSFT', 'Microsoft Corporation', 'stock', 'NASDAQ', 2, 'us-equity'),
  asset('NVDA', 'NVIDIA Corporation', 'stock', 'NASDAQ', 2, 'us-equity'),
  asset('TSLA', 'Tesla, Inc.', 'stock', 'NASDAQ', 2, 'us-equity'),
  asset('SPY', 'SPDR S&P 500 ETF', 'etf', 'NYSE Arca', 2, 'us-equity'),
];

export const DEFAULT_SYMBOL = 'BTC/USD';

export function findSymbol(symbol: string): SymbolMeta | undefined {
  return CATALOG.find((s) => s.symbol === symbol);
}
