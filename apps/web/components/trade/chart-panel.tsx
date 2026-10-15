"use client";

import {
  chartTypes,
  enabledTimeframes,
  findTimeframe,
  type Asset,
  type ChartType,
  type TerminalMode,
  type TimeframeId,
} from "@repo/trading";
import { Badge, BottomSheet, Button, ErrorState, IconButton, SegmentedControl, Skeleton } from "@repo/ui";
import { cx } from "@repo/utils";
import {
  ChartCandlestick,
  ChartColumn,
  ChartLine,
  ChevronDown,
  Maximize2,
  Minimize2,
  PenLine,
  RotateCcw,
  ScanLine,
  Sigma,
  type LucideIcon,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import type { ChartControls } from "./price-chart";
import { useFullscreen } from "./use-fullscreen";

// The chart library is loaded only in the browser, after the page shell; it never blocks first paint.
const PriceChart = dynamic(() => import("./price-chart"), {
  ssr: false,
  loading: () => <Skeleton className="h-full w-full" />,
});

const chartTypeIcons: Record<ChartType, LucideIcon> = { candles: ChartCandlestick, line: ChartLine, bars: ChartColumn };

/**
 * Market view: chart plus its controls. Simple mode shows the chart with only reset and full screen;
 * Advanced adds interval, chart type, and entry points for later analysis tools.
 */
export function ChartPanel({
  asset,
  timeframeId,
  chartType,
  mode,
  onTimeframeChange,
  onChartTypeChange,
}: {
  asset: Asset;
  timeframeId: string;
  chartType: ChartType;
  mode: TerminalMode;
  onTimeframeChange: (id: TimeframeId) => void;
  onChartTypeChange: (type: ChartType) => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<ChartControls | null>(null);
  const { isFullscreen, overlay, toggle } = useFullscreen(panelRef);
  const [chartSheetOpen, setChartSheetOpen] = useState(false);
  const timeframe = findTimeframe(timeframeId);
  const advanced = mode === "advanced";
  const ChartTypeIcon = chartTypeIcons[chartType];
  const chartTypeLabel = chartTypes.find((type) => type.id === chartType)?.label ?? "Chart";

  return (
    <section
      ref={panelRef}
      aria-label="Chart"
      className={cx(
        "flex min-w-0 flex-col bg-surface",
        overlay
          ? "fixed inset-0 z-50 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
          : "rounded-lg border border-border",
        isFullscreen ? "h-dvh" : "h-[clamp(17rem,48dvh,30rem)] lg:h-auto lg:min-h-0 lg:flex-1",
      )}
    >
      <div className="flex min-h-13 items-center gap-1 border-b border-border px-2 py-1">
        {advanced ? (
          <>
            <SegmentedControl
              label="Chart interval"
              hideLabel
              className="min-w-0 flex-1 sm:flex-none"
              options={enabledTimeframes().map((option) => ({
                value: option.id,
                label: option.label,
                ariaLabel: option.description,
              }))}
              value={(timeframe?.id ?? "") as TimeframeId}
              onValueChange={onTimeframeChange}
            />
            <Button variant="ghost" onClick={() => setChartSheetOpen(true)} aria-haspopup="dialog" className="px-3">
              <ChartTypeIcon aria-hidden="true" className="size-4.5" />
              <span className="sr-only sm:not-sr-only">{chartTypeLabel}</span>
              <span className="sr-only">, change chart type</span>
              <ChevronDown aria-hidden="true" className="hidden size-4 sm:block" />
            </Button>
            <div className="hidden items-center gap-1 xl:flex">
              <ComingLater icon={Sigma} label="Indicators" />
              <ComingLater icon={PenLine} label="Tools" />
            </div>
          </>
        ) : (
          <p className="px-2 text-caption text-text-secondary">
            {timeframe ? `${timeframe.description} ${chartTypeLabel.toLowerCase()}` : chartTypeLabel}
          </p>
        )}
        <div className="ml-auto flex shrink-0 items-center">
          <IconButton label="Reset chart view" icon={<RotateCcw />} onClick={() => controlsRef.current?.resetView()} />
          {advanced && (
            <IconButton
              label="Fit all prices"
              icon={<ScanLine />}
              onClick={() => controlsRef.current?.fitContent()}
              className="hidden sm:inline-flex"
            />
          )}
          <IconButton
            label={isFullscreen ? "Exit full screen" : "Full screen chart"}
            icon={isFullscreen ? <Minimize2 /> : <Maximize2 />}
            onClick={() => void toggle()}
          />
        </div>
      </div>

      <div className="relative min-h-0 flex-1 p-1">
        {timeframe ? (
          <PriceChart asset={asset} timeframe={timeframe} chartType={chartType} controlsRef={controlsRef} />
        ) : (
          <ErrorState
            title="This chart interval isn't available"
            description="Choose one of the supported intervals instead."
            action={
              <Button variant="secondary" onClick={() => onTimeframeChange(enabledTimeframes()[0]!.id)}>
                Show {enabledTimeframes()[0]!.description} chart
              </Button>
            }
          />
        )}
      </div>

      <BottomSheet
        open={chartSheetOpen}
        onClose={() => setChartSheetOpen(false)}
        title="Chart"
        description="How prices are drawn. This doesn't change the price."
      >
        <div className="flex flex-col gap-6">
          <SegmentedControl
            label="Chart type"
            fullWidth
            options={chartTypes.map((type) => {
              const Icon = chartTypeIcons[type.id];
              return { value: type.id, label: type.label, icon: <Icon /> };
            })}
            value={chartType}
            onValueChange={(type) => {
              onChartTypeChange(type);
              setChartSheetOpen(false);
            }}
          />
          <div className="flex flex-col gap-2 xl:hidden">
            <p className="text-body-small font-medium text-text-secondary">Analysis</p>
            <div className="flex flex-wrap gap-2">
              <ComingLater icon={Sigma} label="Indicators" />
              <ComingLater icon={PenLine} label="Tools" />
            </div>
          </div>
        </div>
      </BottomSheet>
    </section>
  );
}

/** Entry point for a feature that isn't built yet: visible, clearly marked, and not operable. */
function ComingLater({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span
      aria-disabled="true"
      className="inline-flex min-h-11 cursor-not-allowed items-center gap-2 rounded-md px-3 text-body-small font-medium text-text-muted"
    >
      <Icon aria-hidden="true" className="size-4.5" />
      {label}
      <Badge>Coming later</Badge>
    </span>
  );
}
