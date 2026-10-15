import type { PayoutBreakdown, PayoutQuote, TradeDuration } from "./types.ts";

/** "How long?" choices. Unrelated to chart timeframes; the future trading engine owns the real list. */
export const tradeDurations: readonly TradeDuration[] = [
  { id: "30s", label: "30s", description: "30 seconds", seconds: 30, enabled: true },
  { id: "1m", label: "1m", description: "1 minute", seconds: 60, enabled: true },
  { id: "2m", label: "2m", description: "2 minutes", seconds: 120, enabled: true },
  { id: "5m", label: "5m", description: "5 minutes", seconds: 300, enabled: true },
  { id: "15m", label: "15m", description: "15 minutes", seconds: 900, enabled: true },
];

export const defaultTradeDurationId = "1m";

/** "How much?" limits in minor units (cents). Placeholder values until per-account limits exist. */
export const stakeLimits = {
  minMinor: 100,
  maxMinor: 100_000,
  stepMinor: 100,
  defaultMinor: 1_000,
} as const;

/** Development payout for visual testing. The future payout engine replaces this with server quotes. */
export const developmentPayoutBps = 8_300;

export function developmentPayoutQuote(assetId: string, durationId: string): PayoutQuote {
  return { assetId, durationId, payoutBps: developmentPayoutBps, source: "development" };
}

/** Profit is rounded down to whole cents so a displayed return is never more than the true value. */
export function calculatePayout(stakeMinor: number, payoutBps: number): PayoutBreakdown {
  if (!Number.isSafeInteger(stakeMinor) || stakeMinor < 0) throw new RangeError("stake must be whole minor units");
  if (!Number.isSafeInteger(payoutBps) || payoutBps < 0) throw new RangeError("payout must be whole basis points");
  const profitMinor = Math.floor((stakeMinor * payoutBps) / 10_000);
  return { stakeMinor, profitMinor, returnMinor: stakeMinor + profitMinor };
}

/** Parses typed dollars ("10", "10.5", "10.50") into cents without floating point. `null` if not a valid amount. */
export function parseAmountToMinor(input: string): number | null {
  const match = /^(\d{1,9})(?:\.(\d{0,2}))?$/.exec(input.trim());
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(2, "0"));
  return whole * 100 + fraction;
}

export function formatPercentBps(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}
