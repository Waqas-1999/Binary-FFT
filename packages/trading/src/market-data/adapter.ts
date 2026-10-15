import type { Candle, TimeframeId } from "../types.ts";

/**
 * Where prices come from. The terminal only talks to this interface, so the demo feed can be replaced by
 * a server-backed (e.g. WebSocket) adapter without touching the chart or the page.
 */
export interface MarketDataAdapter {
  readonly source: MarketDataSource;
  /** Most recent `limit` candles, oldest first. The last one may be `forming`. */
  getHistory(request: HistoryRequest): Promise<Candle[]>;
  /** Streams updates to the current candle. Returns an unsubscribe function. */
  subscribe(request: FeedRequest, listener: (event: MarketDataEvent) => void): () => void;
}

export interface MarketDataSource {
  id: string;
  /** `demo` data is generated and must always be labelled as such in the UI. */
  kind: "demo" | "live";
  label: string;
}

export interface FeedRequest {
  assetId: string;
  timeframeId: TimeframeId;
}

export interface HistoryRequest extends FeedRequest {
  limit?: number;
}

/**
 * `candle`: the forming candle changed, or (status `closed`) an interval just ended.
 * Future events (status, halts, reconnects) extend this union.
 */
export type MarketDataEvent = { type: "candle"; candle: Candle };

export type MarketDataErrorCode = "UNKNOWN_ASSET" | "UNSUPPORTED_TIMEFRAME" | "UNAVAILABLE";

export class MarketDataError extends Error {
  readonly code: MarketDataErrorCode;

  constructor(code: MarketDataErrorCode, message: string) {
    super(message);
    this.name = "MarketDataError";
    this.code = code;
  }
}
