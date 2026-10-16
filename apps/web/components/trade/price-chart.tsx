"use client";

import { createTradingChart, readChartTheme, type TradingChart } from "@repo/trading/chart";
import {
  MarketDataError,
  previewExpiry,
  type Asset,
  type Candle,
  type ChartType,
  type DrawingTool,
  type Timeframe,
} from "@repo/trading";
import { Button, EmptyState, ErrorState, Skeleton } from "@repo/ui";
import { CandlestickChart, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type RefObject } from "react";
import { clockNow, subscribeClock } from "./clock";
import { useMarketData } from "./market-data";
import type { ChartLayout } from "./use-chart-layout";

/** Actions the toolbar can run on the chart without re-rendering it. */
export interface ChartControls {
  resetView(): void;
  fitContent(): void;
}

// Literal classes so Tailwind can see them.
const skeletonBars = ["h-2/5", "h-1/2", "h-2/5", "h-3/5", "h-1/2", "h-2/3", "h-3/5", "h-1/2", "h-3/5", "h-3/4", "h-2/3", "h-4/5"];

type LoadState = { status: "loading" } | { status: "ready" } | { status: "empty" } | { status: "error"; kind: "network" | "generic" };

/** A tiny observable value, so the legend can follow the crosshair while the chart component stays still. */
function createLegendStore() {
  let hovered: Candle | null = null;
  let latest: Candle | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => hovered ?? latest,
    isHovering: () => hovered !== null,
    setHovered(candle: Candle | null) {
      hovered = candle;
      notify();
    },
    setLatest(candle: Candle | null) {
      latest = candle;
      notify();
    },
  };
}
type LegendStore = ReturnType<typeof createLegendStore>;

/**
 * The chart canvas: loads history, follows the live feed and draws it. All updates go straight to the
 * chart engine; React state changes only for loading/error states, so ticks never re-render this tree.
 */
export default function PriceChart({
  asset,
  timeframe,
  chartType,
  controlsRef,
  layout,
  overlaysVisible = true,
  drawingTool = null,
  onDrawingToolDone,
  expirySeconds = null,
}: {
  asset: Asset;
  timeframe: Timeframe;
  chartType: ChartType;
  controlsRef?: RefObject<ChartControls | null>;
  /** Indicators and drawings for this asset and interval. */
  layout?: ChartLayout;
  /** False in Simple mode: indicators and drawings stay saved but aren't drawn. */
  overlaysVisible?: boolean;
  drawingTool?: DrawingTool | null;
  /** Called when a drawing has been placed or drawing mode should end (Escape). */
  onDrawingToolDone?: () => void;
  /** Selected trade duration; shows the expiry preview marker. Unrelated to the chart interval. */
  expirySeconds?: number | null;
}) {
  const { adapter } = useMarketData();
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<TradingChart | null>(null);
  const [legend] = useState(createLegendStore);
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${asset.id}:${timeframe.id}:${attempt}`;
  // Results are tagged with their request; anything else means the current request is still loading.
  const [result, setResult] = useState<{ key: string; state: LoadState }>();
  const state: LoadState = result?.key === requestKey ? result.state : { status: "loading" };
  // Created with the first values; later changes are applied by the effects below.
  const initial = useRef({ chartType, precision: asset.pricePrecision, volumeLabel: adapter.source.kind === "demo" ? "Volume (demo)" : "Volume" });
  // Latest callbacks for chart events, without re-subscribing on every render.
  const events = useRef({ layout, onDrawingToolDone });
  useEffect(() => {
    events.current = { layout, onDrawingToolDone };
  });

  // One chart instance for the component's lifetime.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const chart = createTradingChart(container, {
      type: initial.current.chartType,
      precision: initial.current.precision,
      theme: readChartTheme(document.documentElement),
      volumeLabel: initial.current.volumeLabel,
    });
    chartRef.current = chart;
    chart.setDrawingCallbacks({
      onCreate: (drawing) => {
        events.current.layout?.addDrawing(drawing);
        events.current.onDrawingToolDone?.();
      },
      onChange: (id, anchors) => events.current.layout?.changeDrawing(id, anchors),
      onSelect: (id) => events.current.layout?.selectDrawing(id),
    });
    const stopCrosshair = chart.onCrosshairMove((candle) => legend.setHovered(candle));

    const themeObserver = new MutationObserver(() => chart.setTheme(readChartTheme(document.documentElement)));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    if (controlsRef) controlsRef.current = { resetView: () => chart.resetView(), fitContent: () => chart.fitContent() };
    return () => {
      if (controlsRef) controlsRef.current = null;
      themeObserver.disconnect();
      stopCrosshair();
      chart.destroy();
      chartRef.current = null;
    };
  }, [controlsRef, legend]);

  useEffect(() => {
    chartRef.current?.setType(chartType);
  }, [chartType]);

  useEffect(() => {
    chartRef.current?.setPrecision(asset.pricePrecision);
  }, [asset.pricePrecision]);

  const indicators = layout?.indicators;
  const drawings = layout?.drawings;
  const selectedId = layout?.selectedId ?? null;
  useEffect(() => {
    chartRef.current?.setIndicators(indicators ?? []);
  }, [indicators]);
  useEffect(() => {
    chartRef.current?.setDrawings(drawings ?? [], selectedId);
  }, [drawings, selectedId]);
  useEffect(() => {
    chartRef.current?.setOverlaysVisible(overlaysVisible);
  }, [overlaysVisible]);
  useEffect(() => {
    chartRef.current?.setDrawingTool(drawingTool);
  }, [drawingTool]);

  // Expiry preview follows the shared clock; only the marker moves, React doesn't re-render.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (!expirySeconds) return chart.setExpiry(null);
    const place = (now: number) => chart.setExpiry(previewExpiry(now, expirySeconds));
    place(clockNow());
    return subscribeClock(place);
  }, [expirySeconds]);

  // History, then the live feed, for the current asset and timeframe.
  useEffect(() => {
    let active = true;
    let unsubscribe = () => {};
    const setState = (next: LoadState) => setResult({ key: requestKey, state: next });
    legend.setLatest(null);

    adapter
      .getHistory({ assetId: asset.id, timeframeId: timeframe.id })
      .then((history) => {
        if (!active) return;
        const chart = chartRef.current;
        if (!chart) return;
        if (history.length === 0) return setState({ status: "empty" });
        chart.setData(history);
        legend.setLatest(history.at(-1) ?? null);
        setState({ status: "ready" });
        unsubscribe = adapter.subscribe({ assetId: asset.id, timeframeId: timeframe.id }, ({ candle }) => {
          chart.update(candle);
          legend.setLatest(candle);
        });
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error("Market data failed", error);
        setState({ status: "error", kind: error instanceof MarketDataError ? "generic" : "network" });
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [adapter, asset.id, timeframe.id, legend, requestKey]);

  const onKeyDown = (event: KeyboardEvent) => {
    const chart = chartRef.current;
    if (!chart) return;
    const actions: Record<string, () => void> = {
      ArrowLeft: () => chart.pan(-5),
      ArrowRight: () => chart.pan(5),
      "+": () => chart.zoom(1.25),
      "=": () => chart.zoom(1.25),
      "-": () => chart.zoom(0.8),
      "0": () => chart.resetView(),
    };
    const current = events.current.layout;
    const modifier = event.ctrlKey || event.metaKey;
    if (modifier && event.key.toLowerCase() === "z") actions.z = event.shiftKey ? () => current?.redo() : () => current?.undo();
    if (modifier && event.key.toLowerCase() === "y") actions.y = () => current?.redo();
    if (event.key === "Escape" && (drawingTool || current?.selectedId)) {
      actions.Escape = () => (drawingTool ? events.current.onDrawingToolDone?.() : current?.selectDrawing(null));
    }
    if ((event.key === "Delete" || event.key === "Backspace") && current?.selectedId) {
      actions[event.key] = () => current.deleteSelected();
    }
    const action = actions[modifier ? event.key.toLowerCase() : event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  return (
    <div className="relative h-full min-h-0 w-full">
      <div
        ref={containerRef}
        tabIndex={0}
        role="group"
        aria-roledescription="chart"
        aria-label={`${asset.symbol} price chart, ${timeframe.description} intervals`}
        aria-describedby="chart-keyboard-help"
        onKeyDown={onKeyDown}
        // The chart cancels the default pointer-down, which would otherwise focus it for the arrow keys.
        onPointerDown={() => containerRef.current?.focus({ preventScroll: true })}
        className="focus-ring h-full w-full touch-pan-y rounded-sm"
      />
      <p id="chart-keyboard-help" className="sr-only">
        Use left and right arrows to move through time, plus and minus to zoom, and 0 to reset the view. With a
        drawing selected, Delete removes it and Escape deselects it. Control Z undoes and Control Shift Z redoes.
      </p>
      {state.status === "ready" && <Legend store={legend} asset={asset} chartType={chartType} />}

      {state.status !== "ready" && (
        <div className="absolute inset-0 flex items-center justify-center bg-surface">
          {state.status === "loading" && (
            <div role="status" aria-label="Loading chart" className="flex h-full w-full items-end gap-1.5 p-4">
              {skeletonBars.map((height, index) => (
                <Skeleton key={index} className={`flex-1 ${height}`} />
              ))}
            </div>
          )}
          {state.status === "empty" && (
            <EmptyState
              icon={<CandlestickChart />}
              title="No prices yet"
              description={`There's no price history for ${asset.symbol} at this interval.`}
            />
          )}
          {state.status === "error" && (
            <ErrorState
              kind={state.kind}
              title={state.kind === "generic" ? "Prices aren't available" : undefined}
              description={state.kind === "generic" ? `We couldn't load ${asset.symbol} prices right now.` : undefined}
              action={
                <Button variant="secondary" icon={<RotateCcw />} onClick={() => setAttempt((count) => count + 1)}>
                  Try again
                </Button>
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

/** Values under the crosshair, or the latest candle when the pointer is elsewhere. */
function Legend({ store, asset, chartType }: { store: LegendStore; asset: Asset; chartType: ChartType }) {
  const candle = useSyncExternalStore(store.subscribe, store.get, store.get);
  const hovering = useSyncExternalStore(store.subscribe, store.isHovering, store.isHovering);
  if (!candle) return null;

  const price = new Intl.NumberFormat(undefined, {
    minimumFractionDigits: asset.pricePrecision,
    maximumFractionDigits: asset.pricePrecision,
  });
  const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const rising = candle.close >= candle.open;
  const values =
    chartType === "line"
      ? [["Price", candle.close] as const]
      : ([
          ["O", candle.open],
          ["H", candle.high],
          ["L", candle.low],
          ["C", candle.close],
        ] as const);

  return (
    <div
      data-testid="chart-legend"
      className="pointer-events-none absolute top-2 left-2 z-10 flex max-w-[calc(100%-5rem)] flex-wrap items-center gap-x-3 gap-y-0.5 rounded-sm bg-surface/85 px-2 py-1 text-caption tabular-nums"
    >
      <span className="text-text-secondary">
        {time.format(candle.timestamp)}
        {!hovering && candle.status === "forming" && " · live"}
      </span>
      {values.map(([label, value]) => (
        <span key={label} className="whitespace-nowrap">
          <span className="text-text-secondary">{label} </span>
          <span className={rising ? "text-up-text" : "text-down-text"}>{price.format(value)}</span>
        </span>
      ))}
    </div>
  );
}
