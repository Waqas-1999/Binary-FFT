import type { Timeframe, TimeframeId } from "./types.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** Chart intervals, shortest first. Add one here and every selector and the demo feed pick it up. */
export const timeframes: readonly Timeframe[] = [
  { id: "1m", label: "1m", description: "1 minute", durationMs: minute, enabled: true },
  { id: "5m", label: "5m", description: "5 minutes", durationMs: 5 * minute, enabled: true },
  { id: "15m", label: "15m", description: "15 minutes", durationMs: 15 * minute, enabled: true },
  { id: "30m", label: "30m", description: "30 minutes", durationMs: 30 * minute, enabled: true },
  { id: "1h", label: "1h", description: "1 hour", durationMs: hour, enabled: true },
  { id: "4h", label: "4h", description: "4 hours", durationMs: 4 * hour, enabled: true },
  { id: "1d", label: "1D", description: "1 day", durationMs: day, enabled: true },
  { id: "1w", label: "1W", description: "1 week", durationMs: 7 * day, enabled: true },
];

export const defaultTimeframeId: TimeframeId = "1m";

export function enabledTimeframes(): Timeframe[] {
  return timeframes.filter((timeframe) => timeframe.enabled);
}

/** Returns the enabled timeframe with this id, or `undefined` for unknown or disabled ids (e.g. from a URL). */
export function findTimeframe(id: string | null | undefined): Timeframe | undefined {
  return timeframes.find((timeframe) => timeframe.id === id && timeframe.enabled);
}

// The Unix epoch was a Thursday; weekly candles start on Monday 00:00 UTC.
const weekOffset = 4 * day;

/** Start (epoch ms, UTC) of the interval containing `time`. */
export function bucketStart(time: number, timeframe: Timeframe): number {
  const offset = timeframe.durationMs === 7 * day ? weekOffset : 0;
  return Math.floor((time - offset) / timeframe.durationMs) * timeframe.durationMs + offset;
}
