"use client";

import { assetCategories, searchAssets, type Asset, type AssetStatus } from "@repo/trading";
import { Badge, BottomSheet, EmptyState, SearchInput, SegmentedControl } from "@repo/ui";
import { cx } from "@repo/utils";
import { Check, SearchX } from "lucide-react";
import { useState } from "react";

const statusLabels: Record<Exclude<AssetStatus, "open">, string> = { closed: "Closed", maintenance: "Maintenance" };

/** Chooses the market. A bottom sheet on phones, a centered panel on larger screens (BottomSheet does both). */
export function AssetSelector({
  open,
  onClose,
  assets,
  selectedId,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  assets: readonly Asset[];
  selectedId: string;
  onSelect: (asset: Asset) => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");

  // Only categories that have assets are offered; with one category there's nothing to filter.
  const categories = assetCategories.filter((option) => assets.some((asset) => asset.category === option.id));
  const results = searchAssets(assets, query).filter((asset) => category === "all" || asset.category === category);

  const close = () => {
    setQuery("");
    onClose();
  };

  return (
    <BottomSheet open={open} onClose={close} title="Choose a market">
      <div className="flex flex-col gap-4">
        <SearchInput label="Search markets" hideLabel placeholder="Search, e.g. BTC" value={query} onValueChange={setQuery} />
        {categories.length > 1 && (
          <SegmentedControl
            label="Category"
            hideLabel
            options={[{ value: "all", label: "All" }, ...categories.map(({ id, label }) => ({ value: id, label }))]}
            value={category}
            onValueChange={setCategory}
          />
        )}

        {results.length === 0 ? (
          <EmptyState
            icon={<SearchX />}
            title="No markets found"
            description="Try a different name or symbol."
            className="py-8"
          />
        ) : (
          <ul aria-label="Markets" className="-mx-2 flex flex-col">
            {results.map((asset) => {
              const selected = asset.id === selectedId;
              return (
                <li key={asset.id}>
                  <button
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      onSelect(asset);
                      close();
                    }}
                    className={cx(
                      "transition-control focus-ring flex min-h-14 w-full items-center gap-3 rounded-md px-2 text-left hover:bg-surface-muted",
                      selected && "bg-surface-muted",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="flex size-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-caption font-semibold text-brand-soft-text"
                    >
                      {asset.symbol.split("/")[0]?.slice(0, 4)}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-body font-semibold">{asset.symbol}</span>
                      <span className="truncate text-caption text-text-secondary">{asset.displayName}</span>
                    </span>
                    {asset.status !== "open" && <Badge tone="warning">{statusLabels[asset.status]}</Badge>}
                    {selected && <Check aria-label="Selected" className="size-5 shrink-0 text-brand" />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </BottomSheet>
  );
}
