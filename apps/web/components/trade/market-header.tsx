"use client";

import type { Asset, TerminalMode, TimeframeId } from "@repo/trading";
import { Badge, SegmentedControl } from "@repo/ui";
import { ChevronDown, FlaskConical } from "lucide-react";
import { useLatestCandle } from "./market-data";

/** Asset, its latest price, the data-source label and the Simple/Advanced switch. */
export function MarketHeader({
  asset,
  priceTimeframeId,
  sourceKind,
  mode,
  onOpenAssets,
  onModeChange,
}: {
  asset: Asset;
  /** Any valid feed works for the price; the chart's own interval is reused so only one feed runs. */
  priceTimeframeId: TimeframeId;
  sourceKind: "demo" | "live";
  mode: TerminalMode;
  onOpenAssets: () => void;
  onModeChange: (mode: TerminalMode) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <button
        type="button"
        onClick={onOpenAssets}
        aria-haspopup="dialog"
        aria-label={`Market: ${asset.symbol}, ${asset.displayName}. Change market`}
        className="transition-control pressable focus-ring -ml-2 flex min-h-12 items-center gap-2 rounded-md px-2 hover:bg-surface-muted"
      >
        <span className="text-h2">{asset.symbol}</span>
        <ChevronDown aria-hidden="true" className="size-5 text-text-secondary" />
      </button>
      <LivePrice asset={asset} timeframeId={priceTimeframeId} />

      <div className="ml-auto flex items-center gap-3">
        {sourceKind === "demo" && (
          <Badge tone="warning" icon={<FlaskConical />}>
            Demo data
          </Badge>
        )}
        <SegmentedControl
          label="Terminal view"
          hideLabel
          options={[
            { value: "simple", label: "Simple" },
            { value: "advanced", label: "Advanced" },
          ]}
          value={mode}
          onValueChange={onModeChange}
        />
      </div>
    </div>
  );
}

/** The only part of the header that re-renders on each tick. Not a live region: announcing every tick would be noise. */
function LivePrice({ asset, timeframeId }: { asset: Asset; timeframeId: TimeframeId }) {
  const candle = useLatestCandle(asset.id, timeframeId);
  const formatted = candle?.close.toLocaleString(undefined, {
    minimumFractionDigits: asset.pricePrecision,
    maximumFractionDigits: asset.pricePrecision,
  });

  return (
    <p className="flex items-baseline gap-1.5 tabular-nums">
      <span className="sr-only">Last price </span>
      <span data-testid="last-price" className="text-h2 font-semibold">
        {formatted ?? "—"}
      </span>
      <span className="text-caption text-text-secondary">{asset.quoteCurrency}</span>
    </p>
  );
}
