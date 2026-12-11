/**
 * Exact decimal arithmetic for prices and quantities, on strings and BigInt. Market data arrives as
 * decimal strings ("50123.45000000"); converting to binary floating point would make sums and
 * comparisons inexact, so financial values stay decimal strings end to end. Numbers are produced only at
 * the display edge (`toDisplayNumber`).
 *
 * Only non-negative values are supported: prices and quantities are never negative.
 */

/** A canonical non-negative decimal string: no leading zeros, no trailing fractional zeros, no exponent. */
export type DecimalString = string;

const decimalPattern = /^(0|[1-9]\d*)(\.\d+)?$/;

interface Scaled {
  units: bigint;
  scale: number;
}

export function isDecimalString(value: string): boolean {
  return decimalPattern.test(value);
}

function parse(value: DecimalString): Scaled {
  if (!decimalPattern.test(value)) throw new RangeError(`Not a decimal string: ${JSON.stringify(value)}`);
  const [whole, fraction = ""] = value.split(".");
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

function format({ units, scale }: Scaled): DecimalString {
  const digits = units.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function align(a: Scaled, b: Scaled): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.units * 10n ** BigInt(scale - a.scale), b.units * 10n ** BigInt(scale - b.scale), scale];
}

/** "50123.4500" → "50123.45", "0.0" → "0". Throws on anything that isn't a plain non-negative decimal. */
export function canonicalDecimal(value: string): DecimalString {
  return format(parse(value));
}

export function compareDecimal(a: DecimalString, b: DecimalString): -1 | 0 | 1 {
  const [x, y] = align(parse(a), parse(b));
  return x < y ? -1 : x > y ? 1 : 0;
}

export function addDecimal(a: DecimalString, b: DecimalString): DecimalString {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x + y, scale });
}

/** Exact midpoint (a + b) / 2: one extra decimal place is always enough, so nothing is rounded. */
export function midpointDecimal(a: DecimalString, b: DecimalString): DecimalString {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: (x + y) * 5n, scale: scale + 1 });
}

/** Whether `value` is a whole multiple of `step` (e.g. a price on the tick grid). `step` must be positive. */
export function isMultipleOfDecimal(value: DecimalString, step: DecimalString): boolean {
  const [x, y] = align(parse(value), parse(step));
  if (y === 0n) throw new RangeError("Step must be positive");
  return x % y === 0n;
}

export function maxDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return compareDecimal(a, b) >= 0 ? a : b;
}

export function minDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return compareDecimal(a, b) <= 0 ? a : b;
}

export function isZeroDecimal(value: DecimalString): boolean {
  return parse(value).units === 0n;
}

/**
 * True when `price` is more than `bandBps` basis points away from `reference`, computed exactly:
 * |price - reference| × 10 000 > bandBps × reference.
 */
export function outsideBand(price: DecimalString, reference: DecimalString, bandBps: number): boolean {
  if (!Number.isInteger(bandBps) || bandBps < 0) throw new RangeError("bandBps must be a non-negative integer");
  const [p, r] = align(parse(price), parse(reference));
  const distance = p > r ? p - r : r - p;
  return distance * 10_000n > BigInt(bandBps) * r;
}

/** Median of decimal strings (lower middle for an even count, so the result is always an observed value). */
export function medianDecimal(values: readonly DecimalString[]): DecimalString | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort(compareDecimal);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/** For rendering only: the chart library needs numbers. Never feed the result back into calculations. */
export function toDisplayNumber(value: DecimalString): number {
  return Number(value);
}
