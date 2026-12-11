import { providerInstruments, type FeedType, type MarketAssetId, type ProviderId, type ProviderInstrument } from "./contracts.ts";
import { isMultipleOfDecimal, isZeroDecimal, type DecimalString } from "./decimal.ts";

/**
 * Provider-independent instrument metadata. Nothing here is crypto-specific: a forex pair, a metal, an
 * index or a stock is described by the same fields. Only the instruments that are actually implemented
 * are defined; other asset classes are part of the type, not live data.
 */

export type AssetClass = "crypto" | "forex" | "metal" | "commodity" | "stock" | "index";

export type TradingSession =
  /** Trades around the clock, every day (crypto spot). */
  | { kind: "continuous" }
  /**
   * Trades in scheduled sessions in `timezone` (IANA), closed on the holidays of `calendarId`. Session
   * evaluation is not implemented yet: no scheduled instrument is defined.
   */
  | { kind: "scheduled"; timezone: string; calendarId: string };

export type InstrumentAvailability =
  /** Internal development and testing only; never shown to customers. */
  | "development-only"
  | "disabled"
  /** Customer display allowed. Requires confirmed commercial terms for its provider. */
  | "production";

export interface InstrumentDefinition {
  id: MarketAssetId;
  /** For people, e.g. "BTC/USDT". Never used to match provider symbols. */
  displaySymbol: string;
  assetClass: AssetClass;
  /** `null` where it doesn't apply (an index has no base currency). */
  baseCurrency: string | null;
  quoteCurrency: string | null;
  pricePrecision: number;
  /** `null` when quantities aren't meaningful (an index level, a quote feed). */
  quantityPrecision: number | null;
  /** Minimum price increment, where known. */
  tickSize: DecimalString | null;
  session: TradingSession;
  availability: InstrumentAvailability;
}

/** Tick and lot sizes from Binance `exchangeInfo` (2026-10-18). */
export const instrumentDefinitions: readonly InstrumentDefinition[] = [
  { id: "btc-usdt", displaySymbol: "BTC/USDT", assetClass: "crypto", baseCurrency: "BTC", quoteCurrency: "USDT", pricePrecision: 2, quantityPrecision: 5, tickSize: "0.01", session: { kind: "continuous" }, availability: "development-only" },
  { id: "eth-usdt", displaySymbol: "ETH/USDT", assetClass: "crypto", baseCurrency: "ETH", quoteCurrency: "USDT", pricePrecision: 2, quantityPrecision: 4, tickSize: "0.01", session: { kind: "continuous" }, availability: "development-only" },
  { id: "sol-usdt", displaySymbol: "SOL/USDT", assetClass: "crypto", baseCurrency: "SOL", quoteCurrency: "USDT", pricePrecision: 2, quantityPrecision: 3, tickSize: "0.01", session: { kind: "continuous" }, availability: "development-only" },
];

export function findInstrument(id: string): InstrumentDefinition | undefined {
  return instrumentDefinitions.find((entry) => entry.id === id);
}

/** Exact mapping lookup only. Unknown symbols resolve to nothing; nothing is guessed from spelling. */
export function resolveProviderSymbol(
  providerId: ProviderId,
  providerSymbol: string,
  feedType: FeedType,
  mappings: readonly ProviderInstrument[] = providerInstruments,
): { mapping: ProviderInstrument; instrument: InstrumentDefinition } | undefined {
  const mapping = mappings.find((entry) => entry.providerId === providerId && entry.providerSymbol === providerSymbol && entry.feedType === feedType);
  const instrument = mapping && findInstrument(mapping.assetId);
  return mapping && instrument ? { mapping, instrument } : undefined;
}

/** Contradictions between an instrument and its mappings; empty when coherent. */
export function instrumentProblems(instrument: InstrumentDefinition, mappings: readonly ProviderInstrument[] = providerInstruments): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(instrument.pricePrecision) || instrument.pricePrecision < 0) problems.push("price precision must be a non-negative integer");
  if (instrument.tickSize !== null) {
    if (isZeroDecimal(instrument.tickSize)) problems.push("tick size must be positive");
    else {
      const smallestStep = instrument.pricePrecision === 0 ? "1" : `0.${"0".repeat(instrument.pricePrecision - 1)}1`;
      if (!isMultipleOfDecimal(instrument.tickSize, smallestStep)) problems.push("tick size is finer than the price precision");
    }
  }
  if (instrument.session.kind === "scheduled" && !instrument.session.timezone) problems.push("scheduled sessions need a timezone");
  for (const mapping of mappings.filter((entry) => entry.assetId === instrument.id)) {
    if (instrument.quoteCurrency !== null && mapping.quoteCurrency !== instrument.quoteCurrency) problems.push(`${mapping.providerSymbol} quotes in ${mapping.quoteCurrency}, not ${instrument.quoteCurrency}`);
  }
  const keys = mappings.map((entry) => `${entry.providerId}|${entry.providerSymbol}|${entry.feedType}`);
  if (new Set(keys).size !== keys.length) problems.push("a provider symbol is mapped twice");
  return problems;
}

/** Whether data for the instrument may be shown to customers. Every implemented instrument says no. */
export function isCustomerDisplayAllowed(instrument: InstrumentDefinition): boolean {
  return instrument.availability === "production";
}
