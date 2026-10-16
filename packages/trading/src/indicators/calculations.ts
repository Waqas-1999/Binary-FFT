/**
 * Indicator math on plain number arrays, oldest first. Every function returns an array of the same
 * length as its input, so value `i` belongs to candle `i`; `null` means "not enough history yet".
 * Inputs must be finite numbers; callers validate parameters (see the registry).
 */

export type Series = Array<number | null>;

function assertPeriod(period: number) {
  if (!Number.isInteger(period) || period < 1) throw new RangeError("period must be a positive integer");
}

/** Simple moving average of the last `period` values. */
export function sma(values: readonly number[], period: number): Series {
  assertPeriod(period);
  const out: Series = new Array(values.length).fill(null);
  let sum = 0;
  for (let index = 0; index < values.length; index++) {
    sum += values[index]!;
    if (index >= period) sum -= values[index - period]!;
    if (index >= period - 1) out[index] = sum / period;
  }
  return out;
}

/**
 * Exponential moving average with alpha = 2 / (period + 1).
 * Initialization: the first value is the SMA of the first `period` values (at index period - 1);
 * earlier indexes are null. `null` inputs (e.g. a leading gap in another indicator) are skipped
 * until the first full window of real values.
 */
export function ema(values: readonly (number | null)[], period: number): Series {
  assertPeriod(period);
  const out: Series = new Array(values.length).fill(null);
  const alpha = 2 / (period + 1);
  let count = 0;
  let sum = 0;
  let previous: number | null = null;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value === null || value === undefined) continue;
    if (previous === null) {
      sum += value;
      count++;
      if (count === period) previous = sum / period;
      else continue;
    } else {
      previous = value * alpha + previous * (1 - alpha);
    }
    out[index] = previous;
  }
  return out;
}

/**
 * Relative Strength Index with Wilder smoothing. The first average gain/loss is the simple average of
 * the first `period` changes, so the first value is at index `period`. A window with no losses is 100,
 * no gains 0, and no movement at all 50.
 */
export function rsi(closes: readonly number[], period: number): Series {
  assertPeriod(period);
  const out: Series = new Array(closes.length).fill(null);
  let gain = 0;
  let loss = 0;
  const value = () => {
    if (loss === 0) return gain === 0 ? 50 : 100;
    return 100 - 100 / (1 + gain / loss);
  };
  for (let index = 1; index < closes.length; index++) {
    const change = closes[index]! - closes[index - 1]!;
    const up = Math.max(change, 0);
    const down = Math.max(-change, 0);
    if (index <= period) {
      gain += up / period;
      loss += down / period;
      if (index === period) out[index] = value();
    } else {
      gain = (gain * (period - 1) + up) / period;
      loss = (loss * (period - 1) + down) / period;
      out[index] = value();
    }
  }
  return out;
}

/** MACD line (fast EMA - slow EMA), its signal EMA, and the histogram (MACD - signal). */
export function macd(closes: readonly number[], fast: number, slow: number, signal: number) {
  if (fast >= slow) throw new RangeError("fast period must be shorter than slow period");
  const fastLine = ema(closes, fast);
  const slowLine = ema(closes, slow);
  const line: Series = closes.map((_, index) => {
    const a = fastLine[index];
    const b = slowLine[index];
    return a === null || a === undefined || b === null || b === undefined ? null : a - b;
  });
  const signalLine = ema(line, signal);
  const histogram: Series = line.map((value, index) => {
    const s = signalLine[index];
    return value === null || s === null || s === undefined ? null : value - s;
  });
  return { macd: line, signal: signalLine, histogram };
}

/** Bollinger Bands: SMA middle band, plus/minus `deviations` population standard deviations. */
export function bollinger(closes: readonly number[], period: number, deviations: number) {
  assertPeriod(period);
  const middle = sma(closes, period);
  const upper: Series = new Array(closes.length).fill(null);
  const lower: Series = new Array(closes.length).fill(null);
  for (let index = period - 1; index < closes.length; index++) {
    const mean = middle[index]!;
    let variance = 0;
    for (let offset = index - period + 1; offset <= index; offset++) variance += (closes[offset]! - mean) ** 2;
    const width = deviations * Math.sqrt(variance / period);
    upper[index] = mean + width;
    lower[index] = mean - width;
  }
  return { middle, upper, lower };
}
