"use client";

import {
  DemoMarketDataAdapter,
  developmentAssets,
  type Asset,
  type Candle,
  type MarketDataAdapter,
  type TimeframeId,
} from "@repo/trading";
import { createContext, use, useEffect, useState, type ReactNode } from "react";

interface MarketDataContextValue {
  adapter: MarketDataAdapter;
  assets: readonly Asset[];
}

const MarketDataContext = createContext<MarketDataContextValue | null>(null);

/**
 * Supplies the market data source and asset list to the terminal. Phase 3A uses the demo adapter and the
 * development fixtures; a later phase passes a server-backed adapter and server-provided assets instead.
 */
export function MarketDataProvider({
  adapter,
  assets = developmentAssets,
  children,
}: {
  adapter?: MarketDataAdapter;
  assets?: readonly Asset[];
  children: ReactNode;
}) {
  const [value] = useState<MarketDataContextValue>(() => ({
    adapter: adapter ?? new DemoMarketDataAdapter({ assets }),
    assets,
  }));
  return <MarketDataContext value={value}>{children}</MarketDataContext>;
}

export function useMarketData(): MarketDataContextValue {
  const value = use(MarketDataContext);
  if (!value) throw new Error("useMarketData must be used inside MarketDataProvider");
  return value;
}

/**
 * Latest candle of a live feed. Only the component that calls this re-renders on each tick, so price
 * updates never re-render the whole terminal.
 */
export function useLatestCandle(assetId: string, timeframeId: TimeframeId): Candle | undefined {
  const { adapter } = useMarketData();
  const key = `${assetId}:${timeframeId}`;
  // Tagged with its feed, so a previous asset's price is never shown while the new one loads.
  const [latest, setLatest] = useState<{ key: string; candle: Candle }>();

  useEffect(() => {
    let active = true;
    adapter
      .getHistory({ assetId, timeframeId, limit: 1 })
      .then(([candle]) => {
        if (active && candle) setLatest((current) => (current?.key === key ? current : { key, candle }));
      })
      .catch(() => {
        // The chart reports market data errors; the price simply stays empty.
      });
    let unsubscribe = () => {};
    try {
      unsubscribe = adapter.subscribe({ assetId, timeframeId }, (event) => {
        if (event.candle.status === "forming") setLatest({ key, candle: event.candle });
      });
    } catch {
      // Same as above: invalid requests are surfaced by the chart.
    }
    return () => {
      active = false;
      unsubscribe();
    };
  }, [adapter, assetId, timeframeId, key]);

  return latest?.key === key ? latest.candle : undefined;
}
