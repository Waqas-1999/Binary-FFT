"use client";

import {
  defaultChartType,
  defaultTerminalMode,
  defaultTimeframeId,
  isChartType,
  isTerminalMode,
  type ChartType,
  type TerminalMode,
} from "@repo/trading";
import { useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";

/** View choices that are worth sharing in a link. Unknown or invalid values are kept so the UI can explain them. */
export interface TerminalViewState {
  assetId: string;
  /** Raw, possibly unsupported, id; the chart validates it. */
  timeframeId: string;
  chartType: ChartType;
  mode: TerminalMode;
}

const paramNames = { assetId: "asset", timeframeId: "interval", chartType: "chart", mode: "view" } as const;

/**
 * Terminal view state, mirrored to the URL (`?asset=eth-usdt&interval=5m&chart=line&view=advanced`).
 * The URL is written with `history.replaceState`, so changes don't add history entries or refetch the page.
 */
export function useTerminalState(defaultAssetId: string) {
  const params = useSearchParams();
  const [state, setState] = useState<TerminalViewState>(() => {
    const chart = params.get(paramNames.chartType);
    const mode = params.get(paramNames.mode);
    return {
      assetId: params.get(paramNames.assetId) ?? defaultAssetId,
      timeframeId: params.get(paramNames.timeframeId) ?? defaultTimeframeId,
      chartType: isChartType(chart) ? chart : defaultChartType,
      mode: isTerminalMode(mode) ? mode : defaultTerminalMode,
    };
  });

  const update = useCallback(
    (change: Partial<TerminalViewState>) => {
      setState((current) => {
        const next = { ...current, ...change };
        const defaults: TerminalViewState = {
          assetId: defaultAssetId,
          timeframeId: defaultTimeframeId,
          chartType: defaultChartType,
          mode: defaultTerminalMode,
        };
        const url = new URL(window.location.href);
        (Object.keys(paramNames) as Array<keyof TerminalViewState>).forEach((key) => {
          if (next[key] === defaults[key]) url.searchParams.delete(paramNames[key]);
          else url.searchParams.set(paramNames[key], next[key]);
        });
        window.history.replaceState(window.history.state, "", url);
        return next;
      });
    },
    [defaultAssetId],
  );

  return [state, update] as const;
}
