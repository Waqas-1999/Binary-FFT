import type { ProviderId } from "./contracts.ts";

/**
 * What a provider adapter can actually do. The core never assumes a capability because another provider
 * has it: optional operations go through `requireCapability`, and `capabilityProblems` rejects
 * declarations that contradict themselves.
 */
export interface ProviderCapabilities {
  streamingTrades: boolean;
  streamingQuotes: boolean;
  historicalTrades: boolean;
  historicalQuotes: boolean;
  historicalCandles: boolean;
  /**
   * `contiguous`: ids increase by exactly one per instrument, so a jump is a gap. `monotonic`: ids
   * increase but may skip, so a jump proves nothing. `none`: no sequence id.
   */
  sequenceIds: "contiguous" | "monotonic" | "none";
  /** Missing sequence ids can be fetched by id from history. Needs contiguous ids and history. */
  recoverableSequenceGaps: boolean;
  /** The provider stamps when it emitted each message, separate from the execution time. */
  eventTimestamps: boolean;
  /** The provider publishes trading sessions or market hours. */
  marketSessions: boolean;
  /** Trades carry a quantity. Quotes never imply volume, whatever this says. */
  volume: boolean;
  /** After a reconnect, missed data can be recovered (by sequence-gap recovery or history). */
  reconnectRecovery: boolean;
}

export type Capability = Exclude<keyof ProviderCapabilities, "sequenceIds">;

export class UnsupportedCapabilityError extends Error {
  constructor(
    readonly providerId: string,
    readonly capability: Capability,
  ) {
    super(`Provider ${providerId} does not support ${capability}`);
    this.name = "UnsupportedCapabilityError";
  }
}

/** Throws `UnsupportedCapabilityError` unless the provider declares `capability`. */
export function requireCapability(providerId: string, capabilities: ProviderCapabilities, capability: Capability): void {
  if (!capabilities[capability]) throw new UnsupportedCapabilityError(providerId, capability);
}

/** Contradictions in a declaration; empty when it is coherent. */
export function capabilityProblems(capabilities: ProviderCapabilities): string[] {
  const problems: string[] = [];
  if (!capabilities.streamingTrades && !capabilities.streamingQuotes) problems.push("streams neither trades nor quotes");
  if (capabilities.recoverableSequenceGaps && capabilities.sequenceIds !== "contiguous") problems.push("gap recovery needs contiguous sequence ids");
  if (capabilities.recoverableSequenceGaps && !capabilities.historicalTrades && !capabilities.historicalQuotes) problems.push("gap recovery needs history");
  if (capabilities.reconnectRecovery && !capabilities.recoverableSequenceGaps && !capabilities.historicalCandles) problems.push("reconnect recovery needs gap recovery or historical candles");
  if (capabilities.volume && !capabilities.streamingTrades) problems.push("volume needs trades; quotes have no volume");
  return problems;
}

/**
 * Binance spot `@trade` stream plus `/api/v3/historicalTrades`, as verified in Checkpoint 2.1. Contiguous
 * ids are an observed behaviour, monitored at runtime, not a guarantee. Quotes (book ticker), historical
 * candles (klines) and session data exist at Binance but are not implemented here, so they are `false`.
 */
export const binanceSpotCapabilities: ProviderCapabilities = {
  streamingTrades: true,
  streamingQuotes: false,
  historicalTrades: true,
  historicalQuotes: false,
  historicalCandles: false,
  sequenceIds: "contiguous",
  recoverableSequenceGaps: true,
  eventTimestamps: true,
  marketSessions: false,
  volume: true,
  reconnectRecovery: true,
};

export const providerCapabilities: Readonly<Record<ProviderId, ProviderCapabilities>> = {
  "binance-spot": binanceSpotCapabilities,
};
