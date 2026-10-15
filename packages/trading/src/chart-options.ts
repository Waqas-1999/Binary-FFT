import type { ChartType, ChartTypeOption, TerminalMode } from "./types.ts";

export const chartTypes: readonly ChartTypeOption[] = [
  { id: "candles", label: "Candles" },
  { id: "line", label: "Line" },
  { id: "bars", label: "Bars" },
];

export const defaultChartType: ChartType = "candles";
export const defaultTerminalMode: TerminalMode = "simple";

export function isChartType(value: string | null | undefined): value is ChartType {
  return chartTypes.some((type) => type.id === value);
}

export function isTerminalMode(value: string | null | undefined): value is TerminalMode {
  return value === "simple" || value === "advanced";
}
