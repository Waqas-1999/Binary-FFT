"use client";

import {
  chartTypes,
  enabledTimeframes,
  findIndicator,
  findTimeframe,
  type Asset,
  type ChartType,
  type DrawingTool,
  type TerminalMode,
  type TimeframeId,
} from "@repo/trading";
import { BottomSheet, Button, ErrorState, IconButton, SegmentedControl, Skeleton } from "@repo/ui";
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
import { useRef, useState, type CSSProperties } from "react";
import { DrawingBar, DrawingToolsSheet } from "./drawing-controls";
import { IndicatorsSheet } from "./indicators-sheet";
import type { ChartControls } from "./price-chart";
import { useChartLayout } from "./use-chart-layout";
import { useFullscreen } from "./use-fullscreen";

// The chart library is loaded only in the browser, after the page shell; it never blocks first paint.
const PriceChart = dynamic(() => import("./price-chart"), {
  ssr: false,
  loading: () => <Skeleton className="h-full w-full" />,
});

const chartTypeIcons: Record<ChartType, LucideIcon> = { candles: ChartCandlestick, line: ChartLine, bars: ChartColumn };

/**
 * Market view: chart plus its controls. Simple mode shows the price chart with only reset and full
 * screen (saved indicators and drawings stay hidden); Advanced adds interval, chart type, indicators and
 * drawing tools. The expiry preview marker shows in both.
 */
export function ChartPanel({
  asset,
  timeframeId,
  chartType,
  mode,
  onTimeframeChange,
  onChartTypeChange,
  expirySeconds,
}: {
  asset: Asset;
  timeframeId: string;
  chartType: ChartType;
  mode: TerminalMode;
  onTimeframeChange: (id: TimeframeId) => void;
  onChartTypeChange: (type: ChartType) => void;
  /** Selected trade duration, for the expiry preview marker. */
  expirySeconds: number | null;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<ChartControls | null>(null);
  const { isFullscreen, overlay, toggle } = useFullscreen(panelRef);
  const [sheet, setSheet] = useState<"chart" | "indicators" | "tools" | null>(null);
  // A sheet that closes because another one opened mustn't close the new one too.
  const closeSheet = (name: "chart" | "indicators" | "tools") => () => setSheet((current) => (current === name ? null : current));
  const [tool, setTool] = useState<DrawingTool | null>(null);
  const layout = useChartLayout(asset.id, timeframeId);
  const timeframe = findTimeframe(timeframeId);
  const advanced = mode === "advanced";
  // Drawing mode only exists in Advanced.
  const activeTool = advanced ? tool : null;
  const visibleIndicators = layout.indicators.filter((instance) => instance.visible).length;
  // Indicator panes (RSI, MACD, volume) add height on stacked layouts so the price pane keeps its room.
  const extraPanes = advanced
    ? layout.indicators.filter((instance) => instance.visible && findIndicator(instance.indicatorId)?.pane === "separate").length
    : 0;
  const analysisButtons = (
    <>
      <Button variant="ghost" onClick={() => setSheet("indicators")} aria-haspopup="dialog" className="px-3">
        <Sigma aria-hidden="true" className="size-4.5" />
        <span className="sr-only 2xl:not-sr-only">Indicators</span>
        {layout.indicators.length > 0 && (
          <span className="tabular-nums" aria-label={`, ${visibleIndicators} shown`}>
            {visibleIndicators}
          </span>
        )}
      </Button>
      <Button
        variant="ghost"
        onClick={() => setSheet("tools")}
        aria-haspopup="dialog"
        aria-label="Drawing tools"
        className={cx("px-3", activeTool && "bg-brand-soft text-brand-soft-text")}
      >
        <PenLine aria-hidden="true" className="size-4.5" />
        <span aria-hidden="true" className="hidden 2xl:inline">
          Tools
        </span>
      </Button>
    </>
  );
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
        isFullscreen ? "h-dvh" : "h-[calc(clamp(17rem,48dvh,30rem)+var(--extra-panes)*6rem)] lg:h-auto lg:min-h-0 lg:flex-1",
      )}
      style={{ "--extra-panes": extraPanes } as CSSProperties}
    >
      <div className="flex min-h-13 items-center gap-1 border-b border-border px-2 py-1">
        {advanced ? (
          <>
            <SegmentedControl
              label="Chart interval"
              hideLabel
              className="min-w-0 flex-initial"
              options={enabledTimeframes().map((option) => ({
                value: option.id,
                label: option.label,
                ariaLabel: option.description,
              }))}
              value={(timeframe?.id ?? "") as TimeframeId}
              onValueChange={onTimeframeChange}
            />
            <Button variant="ghost" onClick={() => setSheet("chart")} aria-haspopup="dialog" className="px-3">
              <ChartTypeIcon aria-hidden="true" className="size-4.5" />
              <span className="sr-only sm:not-sr-only">{chartTypeLabel}</span>
              <span className="sr-only">, change chart type</span>
              <ChevronDown aria-hidden="true" className="hidden size-4 sm:block" />
            </Button>
            {/* On phones these live in the chart sheet, keeping the toolbar to touch-sized controls. */}
            <div className="hidden shrink-0 items-center sm:flex">{analysisButtons}</div>
          </>
        ) : (
          <p className="px-2 text-caption text-text-secondary">
            {timeframe ? `${timeframe.description} ${chartTypeLabel.toLowerCase()}` : chartTypeLabel}
          </p>
        )}
        <div className="ml-auto flex shrink-0 items-center">
          <IconButton label="Reset chart view" icon={<RotateCcw />} onClick={() => controlsRef.current?.resetView()} />
          {advanced && (
            // Wrapped: IconButton's own display class would override `hidden` on the button itself.
            <span className="hidden sm:contents">
              <IconButton label="Fit all prices" icon={<ScanLine />} onClick={() => controlsRef.current?.fitContent()} />
            </span>
          )}
          <IconButton
            label={isFullscreen ? "Exit full screen" : "Full screen chart"}
            icon={isFullscreen ? <Minimize2 /> : <Maximize2 />}
            onClick={() => void toggle()}
          />
        </div>
      </div>

      {advanced && <DrawingBar tool={activeTool} layout={layout} onExit={() => (activeTool ? setTool(null) : layout.selectDrawing(null))} />}

      <div className="relative min-h-0 flex-1 p-1">
        {timeframe ? (
          <PriceChart
            asset={asset}
            timeframe={timeframe}
            chartType={chartType}
            controlsRef={controlsRef}
            layout={layout}
            overlaysVisible={advanced}
            drawingTool={activeTool}
            onDrawingToolDone={() => setTool(null)}
            expirySeconds={expirySeconds}
          />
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
        open={sheet === "chart"}
        onClose={closeSheet("chart")}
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
              setSheet(null);
            }}
          />
          <div className="flex flex-col gap-2 sm:hidden">
            <p className="text-body-small font-medium text-text-secondary">Analysis</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" icon={<Sigma />} onClick={() => setSheet("indicators")}>
                Indicators{layout.indicators.length > 0 ? ` (${visibleIndicators})` : ""}
              </Button>
              <Button variant="secondary" icon={<PenLine />} onClick={() => setSheet("tools")}>
                Drawing tools
              </Button>
            </div>
          </div>
        </div>
      </BottomSheet>
      <IndicatorsSheet open={sheet === "indicators"} onClose={closeSheet("indicators")} layout={layout} />
      <DrawingToolsSheet open={sheet === "tools"} onClose={closeSheet("tools")} layout={layout} onPick={setTool} />
    </section>
  );
}
