"use client";

import {
  defaultTimeframeId,
  defaultTradeDurationId,
  findAsset,
  findTimeframe,
  tradeDurations,
  type Asset,
  type MarketDataAdapter,
} from "@repo/trading";
import { Button, ErrorState } from "@repo/ui";
import { useState } from "react";
import { AssetSelector } from "./asset-selector";
import { ChartPanel } from "./chart-panel";
import { MarketDataProvider, useMarketData } from "./market-data";
import { MarketHeader } from "./market-header";
import { TradePanel } from "./trade-panel";
import { useTerminalState } from "./use-terminal-state";

/**
 * Trading terminal: market view (header + chart) beside the trade panel. View state lives here; market
 * data lives in the chart and price components; trading state will live in the trade panel.
 */
export function TradingTerminal({ adapter, assets }: { adapter?: MarketDataAdapter; assets?: readonly Asset[] }) {
  return (
    <MarketDataProvider adapter={adapter} assets={assets}>
      <Terminal />
    </MarketDataProvider>
  );
}

function Terminal() {
  const { adapter, assets } = useMarketData();
  const defaultAsset = assets.find((asset) => asset.status === "open") ?? assets[0];
  const [view, setView] = useTerminalState(defaultAsset?.id ?? "");
  const [selectorOpen, setSelectorOpen] = useState(false);
  // Trade duration ("How long?"). Independent of the chart interval: neither ever changes the other.
  const [durationId, setDurationId] = useState(defaultTradeDurationId);
  const durationSeconds = tradeDurations.find((duration) => duration.id === durationId)?.seconds ?? null;
  const asset = findAsset(assets, view.assetId);

  if (!asset || !defaultAsset) {
    return (
      <div className="rounded-lg border border-border bg-surface">
        <ErrorState
          title="We couldn't find that market"
          description="It may have been renamed or is no longer listed."
          action={
            defaultAsset && (
              <Button variant="secondary" onClick={() => setView({ assetId: defaultAsset.id })}>
                Show {defaultAsset.symbol}
              </Button>
            )
          }
        />
      </div>
    );
  }

  return (
    <div className="grid gap-4 lg:h-[calc(100dvh-12rem)] lg:min-h-[36rem] lg:grid-cols-[minmax(0,1fr)_21rem] xl:grid-cols-[minmax(0,1fr)_23rem]">
      <div className="flex min-w-0 flex-col gap-3 lg:min-h-0">
        <MarketHeader
          asset={asset}
          priceTimeframeId={findTimeframe(view.timeframeId)?.id ?? defaultTimeframeId}
          sourceKind={adapter.source.kind}
          mode={view.mode}
          onOpenAssets={() => setSelectorOpen(true)}
          onModeChange={(mode) => setView({ mode })}
        />
        <ChartPanel
          asset={asset}
          timeframeId={view.timeframeId}
          chartType={view.chartType}
          mode={view.mode}
          onTimeframeChange={(timeframeId) => setView({ timeframeId })}
          onChartTypeChange={(chartType) => setView({ chartType })}
          expirySeconds={durationSeconds}
        />
      </div>

      <div className="lg:overflow-y-auto">
        <TradePanel
          asset={asset}
          demoPrices={adapter.source.kind === "demo"}
          durationId={durationId}
          onDurationChange={setDurationId}
        />
      </div>

      <AssetSelector
        open={selectorOpen}
        onClose={() => setSelectorOpen(false)}
        assets={assets}
        selectedId={asset.id}
        onSelect={(next) => setView({ assetId: next.id })}
      />
    </div>
  );
}
