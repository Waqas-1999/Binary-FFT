import type { Candle } from "../types.ts";
import { bollinger, ema, macd, rsi, sma, type Series } from "./calculations.ts";

export type IndicatorCategory = "trend" | "momentum" | "volatility" | "volume";
export type IndicatorParams = Record<string, number>;

export interface IndicatorParamSpec {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  integer: boolean;
}

/**
 * How an output is drawn. Colors are roles, not values: the chart resolves them from the theme.
 * `accent` and `accent2` take the instance's palette slot, so two EMAs get different colors.
 */
export interface IndicatorOutput {
  key: string;
  label: string;
  style: "line" | "histogram";
  color: "accent" | "accent2" | "muted" | "direction";
}

export interface IndicatorDefinition {
  id: string;
  name: string;
  shortName: string;
  category: IndicatorCategory;
  description: string;
  /** `price` overlays the candles; `separate` gets its own pane below the chart. */
  pane: "price" | "separate";
  params: readonly IndicatorParamSpec[];
  defaults: IndicatorParams;
  allowMultiple: boolean;
  outputs: readonly IndicatorOutput[];
  /** Horizontal reference lines in the indicator's pane, e.g. RSI 30/70. */
  levels?: readonly number[];
  /** Extra rule across parameters; per-parameter ranges are checked from `params`. */
  check?: (params: IndicatorParams) => string | null;
  /** One aligned value per candle (null where there isn't enough history). */
  calculate(candles: readonly Candle[], params: IndicatorParams): Record<string, Series>;
}

const closes = (candles: readonly Candle[]) => candles.map((candle) => candle.close);
const period = (max: number): IndicatorParamSpec => ({ key: "period", label: "Period", min: 1, max, step: 1, integer: true });

export const indicatorCategories: ReadonlyArray<{ id: IndicatorCategory; label: string }> = [
  { id: "trend", label: "Trend" },
  { id: "momentum", label: "Momentum" },
  { id: "volatility", label: "Volatility" },
  { id: "volume", label: "Volume" },
];

/** Every available indicator. Adding one here is all the terminal needs. */
export const indicatorRegistry: readonly IndicatorDefinition[] = [
  {
    id: "sma",
    name: "Simple moving average",
    shortName: "SMA",
    category: "trend",
    description: "Average closing price over the last N candles.",
    pane: "price",
    params: [period(500)],
    defaults: { period: 20 },
    allowMultiple: true,
    outputs: [{ key: "value", label: "SMA", style: "line", color: "accent" }],
    calculate: (candles, { period }) => ({ value: sma(closes(candles), period!) }),
  },
  {
    id: "ema",
    name: "Exponential moving average",
    shortName: "EMA",
    category: "trend",
    description: "Moving average that reacts faster to recent prices.",
    pane: "price",
    params: [period(500)],
    defaults: { period: 20 },
    allowMultiple: true,
    outputs: [{ key: "value", label: "EMA", style: "line", color: "accent" }],
    calculate: (candles, { period }) => ({ value: ema(closes(candles), period!) }),
  },
  {
    id: "bollinger",
    name: "Bollinger Bands",
    shortName: "BB",
    category: "volatility",
    description: "A moving average with bands that widen when prices swing more.",
    pane: "price",
    params: [period(500), { key: "deviations", label: "Band width (std. dev.)", min: 0.5, max: 5, step: 0.5, integer: false }],
    defaults: { period: 20, deviations: 2 },
    allowMultiple: true,
    outputs: [
      { key: "upper", label: "Upper", style: "line", color: "accent" },
      { key: "middle", label: "Middle", style: "line", color: "muted" },
      { key: "lower", label: "Lower", style: "line", color: "accent" },
    ],
    calculate: (candles, { period, deviations }) => bollinger(closes(candles), period!, deviations!),
  },
  {
    id: "rsi",
    name: "Relative Strength Index",
    shortName: "RSI",
    category: "momentum",
    description: "How strong recent gains are compared with losses, from 0 to 100.",
    pane: "separate",
    params: [{ ...period(100), min: 2 }],
    defaults: { period: 14 },
    allowMultiple: true,
    outputs: [{ key: "value", label: "RSI", style: "line", color: "accent" }],
    levels: [30, 70],
    calculate: (candles, { period }) => ({ value: rsi(closes(candles), period!) }),
  },
  {
    id: "macd",
    name: "MACD",
    shortName: "MACD",
    category: "momentum",
    description: "The gap between a fast and a slow moving average, with a signal line.",
    pane: "separate",
    params: [
      { key: "fast", label: "Fast period", min: 1, max: 200, step: 1, integer: true },
      { key: "slow", label: "Slow period", min: 2, max: 400, step: 1, integer: true },
      { key: "signal", label: "Signal period", min: 1, max: 200, step: 1, integer: true },
    ],
    defaults: { fast: 12, slow: 26, signal: 9 },
    allowMultiple: true,
    outputs: [
      { key: "histogram", label: "Histogram", style: "histogram", color: "direction" },
      { key: "macd", label: "MACD", style: "line", color: "accent" },
      { key: "signal", label: "Signal", style: "line", color: "accent2" },
    ],
    check: ({ fast, slow }) => (fast! >= slow! ? "Fast period must be shorter than slow period" : null),
    calculate: (candles, { fast, slow, signal }) => macd(closes(candles), fast!, slow!, signal!),
  },
  {
    id: "volume",
    name: "Volume",
    shortName: "Vol",
    category: "volume",
    description: "How much was traded in each candle.",
    pane: "separate",
    params: [],
    defaults: {},
    allowMultiple: false,
    outputs: [{ key: "value", label: "Volume", style: "histogram", color: "direction" }],
    // Missing volume stays null; it is never shown as zero.
    calculate: (candles) => ({ value: candles.map((candle) => candle.volume) }),
  },
];

export function findIndicator(id: string): IndicatorDefinition | undefined {
  return indicatorRegistry.find((definition) => definition.id === id);
}

/** Returns a message per invalid parameter key (plus `_` for cross-parameter rules); empty when valid. */
export function validateIndicatorParams(definition: IndicatorDefinition, params: IndicatorParams): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const spec of definition.params) {
    const value = params[spec.key];
    if (value === undefined || !Number.isFinite(value)) errors[spec.key] = "Enter a number";
    else if (spec.integer && !Number.isInteger(value)) errors[spec.key] = "Use a whole number";
    else if (value < spec.min || value > spec.max) errors[spec.key] = `Use ${spec.min} to ${spec.max}`;
  }
  const unknown = Object.keys(params).filter((key) => !definition.params.some((spec) => spec.key === key));
  if (unknown.length) errors._ = `Unknown setting: ${unknown.join(", ")}`;
  if (Object.keys(errors).length === 0) {
    const message = definition.check?.(params);
    if (message) errors._ = message;
  }
  return errors;
}

/** A configured indicator on a chart. */
export interface IndicatorInstance {
  /** Stable id, unique within a chart layout. */
  id: string;
  indicatorId: string;
  params: IndicatorParams;
  visible: boolean;
  /** Palette position, so each instance keeps its color as others come and go. */
  colorSlot: number;
}

export const maxIndicatorsPerChart = 8;

/** "EMA 20", "MACD 12 26 9", "Vol". */
export function indicatorLabel(instance: IndicatorInstance): string {
  const definition = findIndicator(instance.indicatorId);
  if (!definition) return instance.indicatorId;
  const values = definition.params.map((spec) => instance.params[spec.key]);
  return [definition.shortName, ...values].join(" ");
}

/** Why an indicator can't be added right now, or null if it can. */
export function cannotAddIndicator(instances: readonly IndicatorInstance[], definition: IndicatorDefinition): string | null {
  if (instances.length >= maxIndicatorsPerChart) return `Up to ${maxIndicatorsPerChart} indicators per chart`;
  if (!definition.allowMultiple && instances.some((instance) => instance.indicatorId === definition.id)) return "Already on the chart";
  return null;
}

export function createIndicatorInstance(
  instances: readonly IndicatorInstance[],
  definition: IndicatorDefinition,
  id: string,
): IndicatorInstance {
  const used = new Set(instances.map((instance) => instance.colorSlot));
  let colorSlot = 0;
  while (used.has(colorSlot)) colorSlot++;
  return { id, indicatorId: definition.id, params: { ...definition.defaults }, visible: true, colorSlot };
}

/** Case-insensitive search over name, short name and category. */
export function searchIndicators(query: string): IndicatorDefinition[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...indicatorRegistry];
  return indicatorRegistry.filter((definition) =>
    [definition.name, definition.shortName, definition.category].some((field) => field.toLowerCase().includes(needle)),
  );
}
