/**
 * Normalized market and terminal models. Framework-free so the web app, a future admin screen and the
 * API can all share them.
 */

// ---------------------------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------------------------

/** Open to future categories without changing the asset model. */
export type AssetCategory = "crypto" | "forex" | "stocks" | "commodities" | "indices";

/** `open` is tradable; `closed` follows market hours; `maintenance` is a temporary halt. */
export type AssetStatus = "open" | "closed" | "maintenance";

export interface Asset {
  /** Stable identifier used in URLs and requests, e.g. `btc-usdt`. */
  id: string;
  /** Display symbol, e.g. `BTC/USDT`. */
  symbol: string;
  displayName: string;
  category: AssetCategory;
  quoteCurrency: string;
  status: AssetStatus;
  /** Whether trades may be placed. Independent from `status` so an admin can halt trading on an open market. */
  tradingEnabled: boolean;
  /** Decimal places shown for prices. Also the tick size (10^-precision). */
  pricePrecision: number;
}

// ---------------------------------------------------------------------------------------------
// Chart timeframes (candle intervals). Independent from trade durations.
// ---------------------------------------------------------------------------------------------

export type TimeframeId = "1m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d" | "1w";

export interface Timeframe {
  id: TimeframeId;
  /** Short label for compact controls, e.g. `5m`. */
  label: string;
  /** Spoken label for screen readers, e.g. `5 minutes`. */
  description: string;
  durationMs: number;
  enabled: boolean;
}

// ---------------------------------------------------------------------------------------------
// Trade durations ("How long?"). Never derived from the chart timeframe.
// ---------------------------------------------------------------------------------------------

export interface TradeDuration {
  id: string;
  label: string;
  description: string;
  seconds: number;
  enabled: boolean;
}

// ---------------------------------------------------------------------------------------------
// Candles
// ---------------------------------------------------------------------------------------------

/**
 * `historical`: loaded with the history request and final.
 * `closed`: was forming during this session and is now final.
 * `forming`: the current interval; its values change until the interval ends.
 */
export type CandleStatus = "historical" | "closed" | "forming";

export interface Candle {
  /** Interval start, Unix epoch milliseconds (UTC). */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Traded volume; `null` when the source doesn't provide it (never shown as zero). */
  volume: number | null;
  status: CandleStatus;
}

// ---------------------------------------------------------------------------------------------
// Chart
// ---------------------------------------------------------------------------------------------

/** Rendered chart styles. Add future types (area, Heikin-Ashi) here and in the chart engine. */
export type ChartType = "candles" | "line" | "bars";

export interface ChartTypeOption {
  id: ChartType;
  label: string;
}

/** Simple is the default; Advanced reveals the chart toolbar. */
export type TerminalMode = "simple" | "advanced";

// ---------------------------------------------------------------------------------------------
// Payout
// ---------------------------------------------------------------------------------------------

/**
 * A payout offer for an asset and duration. Basis points avoid floating point (8300 = 83%).
 * `development` marks a fixed value for UI work; the future risk/payout engine will supply `server`.
 */
export interface PayoutQuote {
  assetId: string;
  durationId: string;
  payoutBps: number;
  source: "development" | "server";
}

/** All amounts in minor units (cents) to keep money arithmetic exact. */
export interface PayoutBreakdown {
  stakeMinor: number;
  profitMinor: number;
  returnMinor: number;
}
