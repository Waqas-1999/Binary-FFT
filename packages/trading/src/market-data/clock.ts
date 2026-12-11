import type { ClockSample, MarketDataThresholds } from "./contracts.ts";

/**
 * Server clock monitoring against the provider's clock. Our receive time is a feed-health and diagnostic
 * signal only, never a settlement timestamp; this estimate exists so quiet-market timing compares like
 * with like, and so drift is visible.
 *
 * Offset = provider clock minus ours, from the sample with the shortest round trip:
 * serverTime - (sentAt + receivedAt) / 2, uncertain by half the round trip.
 */

export type ClockState =
  /** No fresh sample. */
  | "unknown"
  | "synced"
  /** |offset| + uncertainty above `clockOffsetWarnMs`: alert, keep going. */
  | "drifting"
  /** Above `clockOffsetMaxMs`: quiet-market reconciliation stops until it recovers. */
  | "unsynced";

export interface ClockEstimate {
  state: ClockState;
  offsetMs: number | null;
  uncertaintyMs: number | null;
  /** Our receive time of the sample used. */
  sampledAt: number | null;
}

export function estimateClock(samples: readonly ClockSample[], now: number, thresholds: MarketDataThresholds): ClockEstimate {
  const fresh = samples.filter((sample) => sample.receivedAt >= sample.sentAt && sample.receivedAt <= now && now - sample.receivedAt <= thresholds.clockSampleMaxAgeMs);
  if (fresh.length === 0) return { state: "unknown", offsetMs: null, uncertaintyMs: null, sampledAt: null };
  const best = fresh.reduce((a, b) => (b.receivedAt - b.sentAt < a.receivedAt - a.sentAt ? b : a));
  const offsetMs = Math.round(best.serverTime - (best.sentAt + best.receivedAt) / 2);
  const uncertaintyMs = Math.ceil((best.receivedAt - best.sentAt) / 2);
  const bound = Math.abs(offsetMs) + uncertaintyMs;
  const state: ClockState = bound > thresholds.clockOffsetMaxMs ? "unsynced" : bound > thresholds.clockOffsetWarnMs ? "drifting" : "synced";
  return { state, offsetMs, uncertaintyMs, sampledAt: best.receivedAt };
}

/** Our time translated to the provider's clock, or `null` unless the clock is `synced`. */
export function estimateProviderNow(localNow: number, clock: ClockEstimate): number | null {
  return clock.state === "synced" && clock.offsetMs !== null ? localNow + clock.offsetMs : null;
}
