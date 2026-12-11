import type { MarketAssetId, MarketDataThresholds, ProviderId } from "./contracts.ts";
import { compareDecimal, isZeroDecimal, midpointDecimal, type DecimalString } from "./decimal.ts";

/**
 * Quote-based feeds (forex, metals, indices are usually quoted, not traded). Contract only: no quote
 * provider is implemented yet. A quote is not a trade: it never creates a trade, a last-traded price, or
 * volume, and it never enters trade-agg-v1. Bid, ask and midpoint stay distinct values.
 */
export interface NormalizedQuote {
  assetId: MarketAssetId;
  providerId: ProviderId;
  providerSymbol: string;
  bid: DecimalString;
  ask: DecimalString;
  /** Provider sequence id as a decimal-digit string, when the provider sends one. */
  sequence: string | null;
  /** When the provider says the quote was valid, if it says. */
  providerTime: number | null;
  receivedAt: number;
  processedAt: number;
  clockOffsetMs: number | null;
}

export type QuoteProblem = "non-positive" | "crossed";

/** A quote with a non-positive side, or bid above ask, is rejected. Bid equal to ask (locked) is allowed. */
export function quoteProblem(quote: Pick<NormalizedQuote, "bid" | "ask">): QuoteProblem | null {
  if (isZeroDecimal(quote.bid) || isZeroDecimal(quote.ask)) return "non-positive";
  if (compareDecimal(quote.bid, quote.ask) > 0) return "crossed";
  return null;
}

/** Exact (bid + ask) / 2. A derived value, labelled as such; never a traded price. */
export function quoteMidpoint(quote: Pick<NormalizedQuote, "bid" | "ask">): DecimalString {
  return midpointDecimal(quote.bid, quote.ask);
}

export type QuoteSequenceOutcome = "first" | "next" | "duplicate" | "regressed" | "skipped" | "unsequenced";

/**
 * Compares a quote's sequence with the last accepted one. `skipped` is only meaningful for contiguous
 * sequences; for monotonic ones a jump is normal. Quote gaps are never recovered with the trade-id model:
 * a missed quote is simply superseded by the next one.
 */
export function assessQuoteSequence(last: string | null, next: string | null, sequenceIds: "contiguous" | "monotonic" | "none"): QuoteSequenceOutcome {
  if (sequenceIds === "none" || next === null) return "unsequenced";
  if (last === null) return "first";
  const a = BigInt(last);
  const b = BigInt(next);
  if (b === a) return "duplicate";
  if (b < a) return "regressed";
  return sequenceIds === "contiguous" && b !== a + 1n ? "skipped" : "next";
}

/** Quote freshness, separate from connection health and trade activity. */
export function quoteFreshness(lastQuoteReceivedAt: number | null, now: number, thresholds: MarketDataThresholds): { ageMs: number | null; fresh: boolean } {
  if (lastQuoteReceivedAt === null) return { ageMs: null, fresh: false };
  const ageMs = Math.max(0, now - lastQuoteReceivedAt);
  return { ageMs, fresh: ageMs < thresholds.quoteStaleAfterMs };
}
