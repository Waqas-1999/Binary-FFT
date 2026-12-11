import type { TimeframeId } from "../types.ts";
import type { ProviderCapabilities } from "./capabilities.ts";
import type { DecimalString } from "./decimal.ts";
import type { RestFailure } from "./recovery.ts";

/**
 * Provider-independent market-data contracts (Phase 4). Server-side ingestion, storage and delivery all
 * speak these types; a provider adapter's only job is turning its own messages into `NormalizedTrade`.
 *
 * Not a settlement contract. The display price is the last traded price from the configured source;
 * how trades are entered and settled is decided in Phase 5. In particular `receivedAt` is our socket
 * read time, used for feed health and diagnostics only, and is never a settlement-price timestamp.
 *
 * Provider behaviour the logic relies on (sequential trade ids, trade time non-decreasing with id) is an
 * observed hypothesis, not a guarantee: see `ProviderViolation`. Violations are detected and block
 * finalization; they are never trusted away.
 */

/** Stable provider ids. Adding a provider means adding an id here and an adapter; nothing else changes. */
export type ProviderId = "binance-spot";

/** Versioned candle methodology. Changing how candles are built means a new version, never an edit. */
export const candleMethodology = "trade-agg-v1" as const;
export type CandleMethodology = typeof candleMethodology;

/** Phase 4 instruments. Mapping is explicit per provider: no instrument is ever substituted for another. */
export type MarketAssetId = "btc-usdt" | "eth-usdt" | "sol-usdt";

/** What a provider symbol delivers. Trades and quotes are different data and are never converted into each other. */
export type FeedType = "trade" | "quote";

/**
 * One explicit provider-symbol mapping. Symbols are never matched by spelling: "XAUUSD" at one provider
 * and "XAU/USD" or "GOLD" at another are separate mappings, possibly to separate instruments.
 */
export interface ProviderInstrument {
  providerId: ProviderId;
  /** The provider's own symbol, exactly as it sends it. */
  providerSymbol: string;
  assetId: MarketAssetId;
  /** Quote currency of the provider instrument; must equal the asset's (USDT is not USD). */
  quoteCurrency: string;
  feedType: FeedType;
  /** Where the data comes from, for labels and audit. */
  provenance: string;
}

const binanceProvenance = "Binance Spot public market data (development and testing only)";

export const providerInstruments: readonly ProviderInstrument[] = [
  { providerId: "binance-spot", providerSymbol: "BTCUSDT", assetId: "btc-usdt", quoteCurrency: "USDT", feedType: "trade", provenance: binanceProvenance },
  { providerId: "binance-spot", providerSymbol: "ETHUSDT", assetId: "eth-usdt", quoteCurrency: "USDT", feedType: "trade", provenance: binanceProvenance },
  { providerId: "binance-spot", providerSymbol: "SOLUSDT", assetId: "sol-usdt", quoteCurrency: "USDT", feedType: "trade", provenance: binanceProvenance },
];

/** Who decided an audited action, and why. The API layer authorizes the operator before building one. */
export interface OperatorDecision {
  operatorUserId: string;
  reason: string;
  decidedAt: number;
}

export function findProviderInstrument(providerId: ProviderId, providerSymbol: string): ProviderInstrument | undefined {
  return providerInstruments.find((entry) => entry.providerId === providerId && entry.providerSymbol === providerSymbol);
}

/**
 * Where data may be shown. `internal`: development and testing only. Production display stays off until
 * the provider's commercial terms are confirmed; nothing in code assumes they are.
 */
export type DisplayPermission = "internal" | "production";

/** One trade, normalized. Times are Unix epoch milliseconds (UTC). */
export interface NormalizedTrade {
  assetId: MarketAssetId;
  providerId: ProviderId;
  providerSymbol: string;
  /** Provider trade id as a decimal-digit string (ids can exceed 2^53). */
  tradeId: string;
  price: DecimalString;
  /** `null` when the provider didn't send a usable quantity: unknown, never zero. */
  quantity: DecimalString | null;
  /** When the trade happened, per the provider. Decides which candle the trade belongs to. */
  exchangeTime: number;
  /** When the provider emitted the message; `null` when it doesn't say (REST history, some providers). */
  eventTime: number | null;
  /** When our process read it off the socket, by our clock. Feed health and diagnostics only. */
  receivedAt: number;
  /** When normalization finished, by our clock. */
  processedAt: number;
  /**
   * Estimated provider clock minus our clock (ms) at receive time, or `null` without a current estimate.
   * Diagnostic only: never applied to `exchangeTime`, never used for settlement.
   */
  clockOffsetMs: number | null;
}

export type CandleQuality =
  /** Every trade id in range was seen and the interval's end was established (`FinalizationEvidence`). */
  | "complete"
  /** Ingestion started (or restarted after an unrecovered break) inside this interval: earlier trades unseen. */
  | "partial"
  /** A trade-id gap overlapped this candle and was given up as unrecoverable. */
  | "gap";

/** Canonical OHLCV candle with provenance. Prices stay decimal strings. */
export interface MarketCandle {
  assetId: MarketAssetId;
  intervalId: TimeframeId;
  /** Interval start, epoch ms UTC, inclusive. */
  openTime: number;
  /** Interval end, epoch ms UTC, exclusive. */
  closeTime: number;
  open: DecimalString;
  high: DecimalString;
  low: DecimalString;
  close: DecimalString;
  /** Sum of quantities; `null` if any contributing trade's quantity is unknown. */
  volume: DecimalString | null;
  tradeCount: number;
  firstTradeId: string;
  lastTradeId: string;
  providerId: ProviderId;
  methodology: CandleMethodology;
  quality: CandleQuality;
  status: "forming" | "final";
  /** Starts at 1; each audited correction adds one. */
  revision: number;
}

/**
 * How a candle's end was established when it became final. A timer alone never finalizes a candle.
 * `boundary-trade`: a trade at or after `closeTime` arrived, by stream or REST history, with every lower
 * id accounted for. There is deliberately no "quiet" method: Checkpoint 2.1 verification found no REST
 * evidence that proves no earlier trade can still appear (docs/05-market-data.md), so a quiet candle stays
 * provisional until a boundary trade exists.
 */
export interface FinalizationEvidence {
  method: "boundary-trade";
  /** Every id up to and including this one was received or explicitly abandoned. */
  throughTradeId: string;
  /** Exchange time of the boundary trade. */
  boundaryTime: number;
}

/** Returned beside each candle when it becomes final; store it with revision 1. */
export interface FinalizationRecord {
  assetId: MarketAssetId;
  openTime: number;
  closeTime: number;
  evidence: FinalizationEvidence;
}

/**
 * An id range given up on after recovery was exhausted. Never automatic: an authorized operator decides
 * it, and the decision is kept with the attempts and last error.
 */
export interface GapAbandonment {
  fromId: string;
  toId: string;
  /** Exchange time of the trade before the gap. */
  afterTime: number;
  /** Exchange time of the trade after the gap. */
  beforeTime: number;
  attempts: number;
  lastError: string | null;
  abandonedAt: number;
  decidedBy: OperatorDecision;
}

/** The fields that identify one observation of a trade. Two observations of one id must agree on all of them. */
export interface TradeFingerprint {
  price: DecimalString;
  quantity: DecimalString | null;
  exchangeTime: number;
}

/**
 * A provider observation contradicting an assumed behaviour. Recorded in aggregator state as a
 * `ViolationRecord`, which blocks finalization of the candles it could affect until it is resolved.
 */
export type ProviderViolation =
  /** A trade's exchange time is earlier than a lower id's, or later than a higher id's. */
  | { kind: "time-order"; tradeId: string; exchangeTime: number; neighbourId: string; neighbourTime: number; detectedAt: number }
  /** REST history disagreed with itself or the stream (broken pagination, skipped ids, bad order). */
  | { kind: "rest-inconsistent"; detail: string; detectedAt: number; fromId: string }
  /** Critical: the same provider, symbol and trade id was observed with different price, quantity or time. */
  | { kind: "conflicting-observation"; tradeId: string; recorded: TradeFingerprint; observed: TradeFingerprint; observedSource: TradeSource; detectedAt: number };

/** How a trade reached us. Both go through the same validation and aggregation path. */
export type TradeSource = "stream" | "rest";

/** An audited change to a final candle. The previous revision is kept, never overwritten silently. */
export interface CandleCorrection {
  assetId: MarketAssetId;
  intervalId: TimeframeId;
  openTime: number;
  fromRevision: number;
  toRevision: number;
  reason: "late-trades" | "gap-recovered" | "manual-backfill";
  correctedAt: number;
  previous: MarketCandle;
  next: MarketCandle;
  /** The authorized operator who applied it. Corrections are never automatic. */
  authorizedBy: OperatorDecision;
  /** Trade ids the rebuilt candle was built from, for audit. */
  tradeIds: string[];
}

export type FeedState = "connecting" | "live" | "stale" | "disconnected" | "recovering" | "unavailable";

export type FeedReason =
  | "provider-disconnect"
  | "no-updates"
  | "anomaly"
  | "circuit-open"
  | "disabled";

export interface FeedStatus {
  assetId: MarketAssetId;
  providerId: ProviderId;
  state: FeedState;
  /** When `state` was entered. */
  since: number;
  reason: FeedReason | null;
  /** Exchange time of this asset's last accepted trade. */
  lastTradeTime: number | null;
  /** Our receive time of this asset's last accepted trade. Informational (symbol inactivity) only. */
  lastReceivedAt: number | null;
  /** Our receive time of the last message of any kind on the provider connection. Drives stale/unavailable. */
  lastConnectionActivityAt: number | null;
}

/** All thresholds are configuration, validated by `marketDataThresholdsSchema` in @repo/validation. */
export interface MarketDataThresholds {
  /** Connection level: no message of any kind on the provider connection for this long: `stale`. */
  staleAfterMs: number;
  /** Connection level: no message of any kind for this long: `unavailable`. */
  unavailableAfterMs: number;
  /** Per symbol, informational: no trade for this long is reported inactive. Never changes feed state. */
  symbolInactivityMs: number;
  /** Quote feeds only: a quote older than this is not fresh. Unused by trade feeds. */
  quoteStaleAfterMs: number;
  /**
   * Provisional quiet-market timeout: this long after an interval ends with no boundary trade, REST
   * history is read to look for one. Not proof of completeness; the candle stays forming until a
   * boundary trade exists.
   */
  quietReconcileAfterMs: number;
  /**
   * Trades requested per REST history page. At most 1 000: Binance silently clamps larger values to
   * 1 000 (verified), which would make a full page look short.
   */
  restPageLimit: number;
  /** Pages per reconciliation attempt; more than this and the attempt fails as incomplete. */
  restMaxPages: number;
  /** Recovery attempts (gap or quiet reconciliation) before the task is exhausted. */
  recoveryMaxAttempts: number;
  /** First retry delay; doubles per attempt, capped at `recoveryMaxDelayMs`. */
  recoveryBaseDelayMs: number;
  recoveryMaxDelayMs: number;
  /** Clock offset bound (|offset| + uncertainty) beyond which the clock is `drifting`. */
  clockOffsetWarnMs: number;
  /** Bound beyond which the clock is `unsynced`. Quiet-market reconciliation requires `synced`. */
  clockOffsetMaxMs: number;
  /** Clock samples older than this are ignored; with none left the clock is `unknown`. */
  clockSampleMaxAgeMs: number;
  /** A trade farther than this from the recent median is an outlier (basis points). */
  outlierBandBps: number;
  /** Window of recent prices the outlier median is taken over. */
  outlierWindowMs: number;
  /** Consecutive outliers that mark the asset unavailable (reason `anomaly`). */
  outlierRunToUnavailable: number;
}

/** Provisional defaults (Checkpoint 2 approval), still to be validated against more recorded data. */
export const defaultMarketDataThresholds: MarketDataThresholds = {
  staleAfterMs: 5_000,
  unavailableAfterMs: 30_000,
  symbolInactivityMs: 15_000,
  quoteStaleAfterMs: 5_000,
  quietReconcileAfterMs: 35_000,
  restPageLimit: 1_000,
  restMaxPages: 10,
  recoveryMaxAttempts: 5,
  recoveryBaseDelayMs: 1_000,
  recoveryMaxDelayMs: 30_000,
  clockOffsetWarnMs: 250,
  clockOffsetMaxMs: 1_000,
  clockSampleMaxAgeMs: 300_000,
  outlierBandBps: 500,
  outlierWindowMs: 60_000,
  outlierRunToUnavailable: 5,
};

/** What a provider adapter emits. The ingestor never sees provider-specific shapes. */
export type ProviderEvent =
  | { type: "connecting"; at: number }
  | { type: "connected"; at: number }
  | { type: "trade"; trade: NormalizedTrade }
  /** Any other frame on the connection (pings, control messages). Connection-level health only. */
  | { type: "activity"; at: number }
  | { type: "rejected"; at: number; reason: "invalid-message" | "unknown-symbol"; sample: string }
  | { type: "disconnected"; at: number; reason: string };

/**
 * A REST call's outcome. Failures are values, not exceptions, so every caller has to classify them
 * (`classifyRestFailure`). `usedWeight` is the provider's own count (e.g. `X-MBX-USED-WEIGHT-1M`), if sent.
 */
export type RestResult<T> =
  | { ok: true; value: T; usedWeight: number | null }
  | { ok: false; failure: RestFailure; usedWeight: number | null };

/**
 * A trade-feed provider adapter. What it can actually do is declared in `ProviderCapabilities`; callers
 * check `requireCapability` before using an optional operation.
 */
export interface MarketDataProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  /** REST request weight of one `fetchTradePage` call, for the shared rate budget. */
  readonly tradePageWeight: number;
  start(instruments: readonly ProviderInstrument[], onEvent: (event: ProviderEvent) => void): void;
  stop(): Promise<void>;
  /**
   * One REST history page: trades with id >= `fromId`, oldest first, at most `limit`. Callers paginate
   * and check the pages with `assessRestHistory`; one page is never taken as proof of completeness.
   */
  fetchTradePage(instrument: ProviderInstrument, fromId: string, limit: number): Promise<RestResult<RestTradePage>>;
  /** One clock sample against the provider's server time. */
  sampleClock(): Promise<RestResult<ClockSample>>;
}

/**
 * One REST history response, as received. There is no server time: the endpoint returns none (only an
 * HTTP `Date` header at 1 s resolution), and a separate `/api/v3/time` read says nothing about when the
 * history snapshot was taken.
 */
export interface RestTradePage {
  requestedFromId: string;
  limit: number;
  trades: NormalizedTrade[];
}

/** Our send and receive times around one read of the provider's server time. */
export interface ClockSample {
  sentAt: number;
  receivedAt: number;
  serverTime: number;
}
