import { findProviderInstrument, type NormalizedTrade } from "./contracts.ts";
import { canonicalDecimal, isZeroDecimal } from "./decimal.ts";

/**
 * Binance spot `<symbol>@trade` message, as documented (ms timestamps by default). Validated at the
 * boundary by `binanceTradeMessageSchema` in @repo/validation before it reaches `normalizeBinanceTrade`.
 * Pure mapping only: no connection, no network. Use is limited to internal development and testing until
 * Binance's commercial terms are confirmed for production display.
 */
export interface BinanceTradeMessage {
  e: "trade";
  /** Event time. */
  E: number;
  s: string;
  /** Trade id. */
  t: number | string;
  p: string;
  q: string;
  /** Trade time. */
  T: number;
  /** Buyer is the maker. */
  m: boolean;
}

export type NormalizeResult = { ok: true; trade: NormalizedTrade } | { ok: false; reason: "unknown-symbol" | "invalid-price" | "unsafe-id" };

/**
 * Quotes every bare-integer value of `field` in raw JSON, so `JSON.parse` keeps ids as exact strings
 * instead of rounding them through Number. Binance sends trade ids as JSON numbers (`"t"` on the stream,
 * `"id"` in REST history). Matches the key exactly: `"T"` (trade time) is a different key.
 */
export function quoteJsonIntegerField(raw: string, field: "t" | "id"): string {
  return raw.replace(new RegExp(`"${field}":(\\d+)`, "g"), `"${field}":"$1"`);
}

/** One row of `GET /api/v3/historicalTrades`, after `quoteJsonIntegerField(raw, "id")` and validation. */
export interface BinanceHistoricalTrade {
  id: string;
  price: string;
  qty: string;
  time: number;
  isBuyerMaker: boolean;
}

/** REST rows go through the same normalization contract as stream messages. REST has no event time. */
export function normalizeBinanceHistoricalTrade(
  providerSymbol: string,
  row: BinanceHistoricalTrade,
  receivedAt: number,
  processedAt: number,
  clockOffsetMs: number | null,
): NormalizeResult {
  const result = normalizeBinanceTrade({ e: "trade", E: 0, s: providerSymbol, t: row.id, p: row.price, q: row.qty, T: row.time, m: row.isBuyerMaker }, receivedAt, processedAt, clockOffsetMs);
  return result.ok ? { ok: true, trade: { ...result.trade, eventTime: null } } : result;
}

/**
 * `receivedAt` is our socket read time; `processedAt` is when this ran. Both come from the injected clock.
 * `clockOffsetMs` is the current `estimateClock` offset, recorded as is and never applied to the times.
 */
export function normalizeBinanceTrade(message: BinanceTradeMessage, receivedAt: number, processedAt: number, clockOffsetMs: number | null): NormalizeResult {
  const instrument = findProviderInstrument("binance-spot", message.s);
  if (!instrument) return { ok: false, reason: "unknown-symbol" };
  // A numeric id has already been through Number; above 2^53 it may have been rounded.
  if (typeof message.t === "number" && !Number.isSafeInteger(message.t)) return { ok: false, reason: "unsafe-id" };
  const price = canonicalDecimal(message.p);
  if (isZeroDecimal(price)) return { ok: false, reason: "invalid-price" };
  return {
    ok: true,
    trade: {
      assetId: instrument.assetId,
      providerId: instrument.providerId,
      providerSymbol: message.s,
      tradeId: String(message.t),
      price,
      quantity: canonicalDecimal(message.q),
      exchangeTime: message.T,
      eventTime: message.E,
      receivedAt,
      processedAt,
      clockOffsetMs,
    },
  };
}
