import { z } from "zod";

// Market-data boundary schemas (Phase 4). Everything from a provider or a browser is checked here before
// the trading package's pure functions see it. Prices and quantities stay decimal strings: no floats.

const decimalString = z.string().regex(/^(0|[1-9]\d*)(\.\d+)?$/, "Use a plain non-negative decimal");
/** Canonical form, as the aggregator requires: no trailing fractional zeros ("100.1", never "100.10"). */
const canonicalDecimalString = decimalString.refine((value) => !/\.\d*0$/.test(value), "Use the canonical decimal form");
const epochMs = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const tradeId = z.union([z.int().min(0), z.string().regex(/^(0|[1-9]\d*)$/)]);

export const marketAssetIdSchema = z.enum(["btc-usdt", "eth-usdt", "sol-usdt"]);
export const marketIntervalIdSchema = z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]);

/**
 * Binance spot trade stream message. Not strict: Binance may add fields, which are dropped. The
 * documented "ignore" field `M` is accepted and dropped too.
 */
export const binanceTradeMessageSchema = z.object({
  e: z.literal("trade"),
  E: epochMs,
  s: z.string().regex(/^[A-Z0-9]{2,20}$/),
  t: tradeId,
  p: decimalString,
  q: decimalString,
  T: epochMs,
  m: z.boolean(),
});

/** Combined-stream envelope (`/stream?streams=...`). */
export const binanceStreamEnvelopeSchema = z.object({
  stream: z.string().min(1),
  data: z.unknown(),
});

/**
 * `GET /api/v3/historicalTrades` response, parsed after its ids were quoted (`quoteJsonIntegerField`), so
 * `id` must be a digit string: a JSON number here means the ids went through Number and are refused.
 */
export const binanceHistoricalTradesSchema = z.array(
  z.object({
    id: z.string().regex(/^(0|[1-9]\d*)$/),
    price: decimalString,
    qty: decimalString,
    quoteQty: decimalString,
    time: epochMs,
    isBuyerMaker: z.boolean(),
    isBestMatch: z.boolean(),
  }),
);

/** `GET /api/v3/time`. */
export const binanceServerTimeSchema = z.object({ serverTime: epochMs });

/** Binance error body (`{"code":-1121,"msg":"Invalid symbol."}`). */
export const binanceErrorSchema = z.object({ code: z.int(), msg: z.string() });

/** A provider capability declaration. Contradictions are checked in @repo/trading (`capabilityProblems`). */
export const providerCapabilitiesSchema = z.strictObject({
  streamingTrades: z.boolean(),
  streamingQuotes: z.boolean(),
  historicalTrades: z.boolean(),
  historicalQuotes: z.boolean(),
  historicalCandles: z.boolean(),
  sequenceIds: z.enum(["contiguous", "monotonic", "none"]),
  recoverableSequenceGaps: z.boolean(),
  eventTimestamps: z.boolean(),
  marketSessions: z.boolean(),
  volume: z.boolean(),
  reconnectRecovery: z.boolean(),
});

/** Provider-independent instrument metadata. */
export const instrumentDefinitionSchema = z.strictObject({
  id: marketAssetIdSchema,
  displaySymbol: z.string().min(1).max(32),
  assetClass: z.enum(["crypto", "forex", "metal", "commodity", "stock", "index"]),
  baseCurrency: z.string().regex(/^[A-Z0-9]{2,12}$/).nullable(),
  quoteCurrency: z.string().regex(/^[A-Z0-9]{2,12}$/).nullable(),
  pricePrecision: z.int().min(0).max(18),
  quantityPrecision: z.int().min(0).max(18).nullable(),
  tickSize: canonicalDecimalString.refine((value) => /[1-9]/.test(value), "Tick size must be positive").nullable(),
  session: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("continuous") }),
    z.strictObject({ kind: z.literal("scheduled"), timezone: z.string().min(1), calendarId: z.string().min(1) }),
  ]),
  availability: z.enum(["development-only", "disabled", "production"]),
});

/** Quote feed boundary (contract; no quote provider is implemented). */
export const normalizedQuoteSchema = z
  .strictObject({
    assetId: marketAssetIdSchema,
    providerId: z.literal("binance-spot"),
    providerSymbol: z.string().min(1),
    bid: canonicalDecimalString.refine((value) => /[1-9]/.test(value), "Bid must be positive"),
    ask: canonicalDecimalString.refine((value) => /[1-9]/.test(value), "Ask must be positive"),
    sequence: z.string().regex(/^(0|[1-9]\d*)$/).nullable(),
    providerTime: epochMs.nullable(),
    receivedAt: epochMs,
    processedAt: epochMs,
    clockOffsetMs: z.int().min(-86_400_000).max(86_400_000).nullable(),
  });

export const normalizedTradeSchema = z.strictObject({
  assetId: marketAssetIdSchema,
  providerId: z.literal("binance-spot"),
  providerSymbol: z.string().min(1),
  tradeId: z.string().regex(/^(0|[1-9]\d*)$/),
  price: canonicalDecimalString.refine((value) => /[1-9]/.test(value), "Price must be positive"),
  quantity: canonicalDecimalString.nullable(),
  exchangeTime: epochMs,
  eventTime: epochMs.nullable(),
  receivedAt: epochMs,
  processedAt: epochMs,
  /** Provider clock minus ours; diagnostic. Bounded at a day either way. */
  clockOffsetMs: z.int().min(-86_400_000).max(86_400_000).nullable(),
});

/** Market-data thresholds. All configurable; cross-field rules keep them coherent. */
export const marketDataThresholdsSchema = z
  .strictObject({
    staleAfterMs: z.int().min(500).max(600_000),
    unavailableAfterMs: z.int().min(1_000).max(3_600_000),
    symbolInactivityMs: z.int().min(1_000).max(3_600_000),
    quoteStaleAfterMs: z.int().min(100).max(3_600_000),
    quietReconcileAfterMs: z.int().min(1_000).max(3_600_000),
    // Binance clamps larger limits to 1 000 without an error (verified), so the cap is not optional.
    restPageLimit: z.int().min(1).max(1_000),
    restMaxPages: z.int().min(1).max(100),
    recoveryMaxAttempts: z.int().min(1).max(100),
    recoveryBaseDelayMs: z.int().min(100).max(600_000),
    recoveryMaxDelayMs: z.int().min(100).max(3_600_000),
    clockOffsetWarnMs: z.int().min(1).max(60_000),
    clockOffsetMaxMs: z.int().min(1).max(600_000),
    clockSampleMaxAgeMs: z.int().min(1_000).max(86_400_000),
    outlierBandBps: z.int().min(1).max(10_000),
    outlierWindowMs: z.int().min(1_000).max(3_600_000),
    outlierRunToUnavailable: z.int().min(1).max(1_000),
  })
  .refine((value) => value.staleAfterMs < value.unavailableAfterMs, {
    message: "The stale threshold must be shorter than the unavailable threshold",
    path: ["unavailableAfterMs"],
  })
  .refine((value) => value.recoveryBaseDelayMs <= value.recoveryMaxDelayMs, {
    message: "The base retry delay can't exceed the maximum",
    path: ["recoveryMaxDelayMs"],
  })
  .refine((value) => value.clockOffsetWarnMs < value.clockOffsetMaxMs, {
    message: "The clock warning bound must be below the maximum",
    path: ["clockOffsetMaxMs"],
  });

/** Browser → server stream messages (contract; the WebSocket itself arrives in a later checkpoint). */
export const marketStreamClientMessageSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("subscribe"), assetId: marketAssetIdSchema, intervalId: marketIntervalIdSchema }),
  z.strictObject({ op: z.literal("unsubscribe"), assetId: marketAssetIdSchema, intervalId: marketIntervalIdSchema }),
  z.strictObject({ op: z.literal("ping") }),
]);

/** `GET /market/:assetId/candles` query (contract). */
export const marketCandlesQuerySchema = z.strictObject({
  interval: marketIntervalIdSchema,
  limit: z.coerce.number().int().min(1).max(1_000).default(500),
  before: z.coerce.number().int().min(0).optional(),
});
