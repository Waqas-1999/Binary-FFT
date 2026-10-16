import { chartLayoutVersion, parseChartLayout, type ChartLayoutData } from "@repo/trading";

/**
 * Saved chart layouts (indicators and drawings), one per asset and chart interval, in localStorage.
 * Holds chart settings only, never account data or credentials. Everything is validated on read, so
 * corrupt, foreign or old-version data is ignored rather than trusted.
 */

export const emptyChartLayout: ChartLayoutData = { version: chartLayoutVersion, indicators: [], drawings: [] };

export function chartLayoutKey(assetId: string, timeframeId: string): string {
  return `chart-layout:v${chartLayoutVersion}:${assetId}:${timeframeId}`;
}

/** Minimal storage surface, so tests can pass a failing or fake store. */
export type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): LayoutStorage | null {
  try {
    // Throws in some privacy modes; undefined during server rendering.
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function loadChartLayout(assetId: string, timeframeId: string, storage = defaultStorage()): ChartLayoutData {
  if (!storage) return emptyChartLayout;
  let raw: string | null;
  try {
    raw = storage.getItem(chartLayoutKey(assetId, timeframeId));
  } catch {
    return emptyChartLayout;
  }
  if (raw === null) return emptyChartLayout;
  try {
    return parseChartLayout(JSON.parse(raw)) ?? emptyChartLayout;
  } catch {
    return emptyChartLayout;
  }
}

/** Saves a layout; an empty one removes the entry. Returns false when storage is unavailable or full. */
export function saveChartLayout(
  assetId: string,
  timeframeId: string,
  layout: Omit<ChartLayoutData, "version">,
  storage = defaultStorage(),
): boolean {
  if (!storage) return false;
  const key = chartLayoutKey(assetId, timeframeId);
  try {
    if (layout.indicators.length === 0 && layout.drawings.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ version: chartLayoutVersion, ...layout }));
    return true;
  } catch {
    // QuotaExceededError or blocked storage: the layout still works for this visit.
    return false;
  }
}
