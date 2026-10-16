import type { Drawing, DrawingTool } from "./drawings/drawings.ts";
import { maxDrawingsPerChart } from "./drawings/drawings.ts";
import type { IndicatorInstance } from "./indicators/registry.ts";
import { maxIndicatorsPerChart } from "./indicators/registry.ts";

/**
 * A saved chart layout: indicators and drawings for one asset and interval. Validated by hand rather than
 * with zod so the trading terminal doesn't ship the schema library (about 90 kB) for one small check.
 */
export const chartLayoutVersion = 1;

export interface ChartLayoutData {
  version: typeof chartLayoutVersion;
  indicators: IndicatorInstance[];
  drawings: Drawing[];
}

const tools: readonly DrawingTool[] = ["trend-line", "horizontal-line", "vertical-line", "ray", "rectangle"];

type Plain = Record<string, unknown>;
const isPlain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Plain, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const isFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 40;

function isIndicator(value: unknown): value is IndicatorInstance {
  if (!isPlain(value) || !hasOnly(value, ["id", "indicatorId", "params", "visible", "colorSlot"])) return false;
  const { id, indicatorId, params, visible, colorSlot } = value;
  return (
    isId(id) &&
    isId(indicatorId) &&
    isPlain(params) &&
    Object.entries(params).every(([key, param]) => key.length <= 40 && isFinite(param)) &&
    typeof visible === "boolean" &&
    Number.isInteger(colorSlot) &&
    (colorSlot as number) >= 0 &&
    (colorSlot as number) <= 64
  );
}

function isDrawing(value: unknown): value is Drawing {
  if (!isPlain(value) || !hasOnly(value, ["id", "tool", "anchors"])) return false;
  const { id, tool, anchors } = value;
  return (
    isId(id) &&
    tools.includes(tool as DrawingTool) &&
    Array.isArray(anchors) &&
    anchors.length >= 1 &&
    anchors.length <= 2 &&
    anchors.every(
      (anchor) =>
        isPlain(anchor) &&
        hasOnly(anchor, ["time", "price"]) &&
        Number.isSafeInteger(anchor.time) &&
        (anchor.time as number) >= 0 &&
        isFinite(anchor.price),
    )
  );
}

/** The layout if `value` is a valid current-version layout, otherwise null. Unknown keys are rejected. */
export function parseChartLayout(value: unknown): ChartLayoutData | null {
  if (!isPlain(value) || !hasOnly(value, ["version", "indicators", "drawings"])) return null;
  const { version, indicators, drawings } = value;
  if (version !== chartLayoutVersion) return null;
  if (!Array.isArray(indicators) || indicators.length > maxIndicatorsPerChart || !indicators.every(isIndicator)) return null;
  if (!Array.isArray(drawings) || drawings.length > maxDrawingsPerChart || !drawings.every(isDrawing)) return null;
  return { version, indicators, drawings };
}
