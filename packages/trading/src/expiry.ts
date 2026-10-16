/**
 * Fixed-time expiry preview. Expiry times sit on a grid aligned to the trade duration (UTC epoch
 * multiples): a 1m trade expires on a whole minute, a 5m trade on a multiple of 5 minutes. The preview
 * picks the first grid time that leaves at least half the duration, so a 1-minute preview counts down
 * from 1:30 to 0:31 and then jumps to the next minute.
 *
 * This is a preview from the device clock. A real trade's entry and expiry will come from the server,
 * and the server alone decides the outcome.
 */

/** Expiry a trade of `durationSeconds` would get if placed at `now`, or null for invalid input. */
export function previewExpiry(now: number, durationSeconds: number): number | null {
  if (!Number.isFinite(now) || now < 0 || !Number.isInteger(durationSeconds) || durationSeconds <= 0) return null;
  const step = durationSeconds * 1000;
  const earliest = now + step / 2;
  // Strictly after the earliest allowed time keeps a whole half duration on the boundary.
  return Math.floor(earliest / step) * step + step;
}

/** Whole seconds left until `expiry`, never negative; null if either time is invalid. */
export function secondsUntil(expiry: number | null, now: number): number | null {
  if (expiry === null || !Number.isFinite(expiry) || !Number.isFinite(now)) return null;
  return Math.max(0, Math.ceil((expiry - now) / 1000));
}

/** "00:29", "14:59", "1:05:00". Invalid or negative input shows "--:--". */
export function formatCountdown(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`;
}

/**
 * A trade the server has accepted. Type only: no trade is created, stored or settled in this phase.
 * When trading exists, every field comes from the server; the countdown uses `expiresAt` and the
 * server's clock, and the browser never decides the result.
 */
export interface AcceptedTrade {
  tradeId: string;
  assetId: string;
  direction: "up" | "down";
  /** Server timestamps, epoch milliseconds. */
  enteredAt: number;
  expiresAt: number;
  /** Server-recorded entry price, as a decimal string to keep exact precision. */
  entryPrice: string;
  status: "open" | "settling" | "won" | "lost" | "refunded";
}
