import type { Candle, CandleStatus } from "../types.ts";

export interface RawCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** Rounds to `precision` decimals, returning the nearest representable number (no 0.30000000000000004 tails). */
export function roundPrice(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Number((Math.round(value * factor) / factor).toFixed(precision));
}

/**
 * Turns adapter output into a valid Candle: finite positive prices rounded to the asset's precision, and
 * high/low set to the full range of all four prices (inverted input is repaired). Throws on data that cannot be repaired.
 */
export function normalizeCandle(raw: RawCandle, precision: number, status: CandleStatus): Candle {
  const prices = [raw.open, raw.high, raw.low, raw.close];
  if (!Number.isSafeInteger(raw.timestamp) || raw.timestamp < 0) throw new RangeError("Invalid candle timestamp");
  if (prices.some((price) => !Number.isFinite(price) || price <= 0)) throw new RangeError("Invalid candle price");

  const open = roundPrice(raw.open, precision);
  const close = roundPrice(raw.close, precision);
  const high = roundPrice(raw.high, precision);
  const low = roundPrice(raw.low, precision);
  // Missing or invalid volume is unknown, not zero.
  const volume = raw.volume !== undefined && Number.isFinite(raw.volume) && raw.volume >= 0 ? raw.volume : null;
  return {
    timestamp: raw.timestamp,
    open,
    high: Math.max(high, low, open, close),
    low: Math.min(high, low, open, close),
    close,
    volume,
    status,
  };
}
