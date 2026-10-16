import {
  developmentAssets,
  findTimeframe,
  MarketDataError,
  type Candle,
  type MarketDataAdapter,
  type MarketDataEvent,
} from "@repo/trading";
import type { TradingChart } from "@repo/trading/chart";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketDataProvider } from "./market-data";
import PriceChart, { type ChartControls } from "./price-chart";

const engine = vi.hoisted(() => ({
  created: 0,
  chart: undefined as unknown as Record<keyof TradingChart, ReturnType<typeof vi.fn>>,
  crosshair: undefined as ((candle: unknown) => void) | undefined,
  callbacks: undefined as
    | { onCreate?: (drawing: unknown) => void; onChange?: (id: string, anchors: unknown) => void; onSelect?: (id: string | null) => void }
    | undefined,
}));

vi.mock("@repo/trading/chart", () => ({
  readChartTheme: () => ({}),
  createTradingChart: vi.fn(() => {
    engine.created++;
    engine.chart = {
      setData: vi.fn(),
      update: vi.fn(),
      setType: vi.fn(),
      setPrecision: vi.fn(),
      setTheme: vi.fn(),
      fitContent: vi.fn(),
      resetView: vi.fn(),
      pan: vi.fn(),
      zoom: vi.fn(),
      destroy: vi.fn(),
      setIndicators: vi.fn(),
      setDrawings: vi.fn(),
      setOverlaysVisible: vi.fn(),
      setDrawingTool: vi.fn(),
      setDrawingCallbacks: vi.fn((callbacks: unknown) => {
        engine.callbacks = callbacks as typeof engine.callbacks;
      }),
      setExpiry: vi.fn(),
      onCrosshairMove: vi.fn((listener: (candle: unknown) => void) => {
        engine.crosshair = listener;
        return () => {};
      }),
    };
    return engine.chart;
  }),
}));

const btc = developmentAssets[0]!;
const oneMinute = findTimeframe("1m")!;
const candle = (close: number, status: Candle["status"] = "forming"): Candle => ({
  timestamp: Date.UTC(2026, 9, 15, 12),
  open: 100,
  high: Math.max(100, close),
  low: Math.min(100, close),
  close,
  volume: 1,
  status,
});

let feed: ((event: MarketDataEvent) => void) | undefined;
let unsubscribe: ReturnType<typeof vi.fn<() => void>>;
const makeAdapter = (getHistory: MarketDataAdapter["getHistory"]): MarketDataAdapter => ({
  source: { id: "test", kind: "demo", label: "Demo data" },
  getHistory: vi.fn(getHistory),
  subscribe: vi.fn((_: unknown, listener: (event: MarketDataEvent) => void) => {
    feed = listener;
    return unsubscribe;
  }),
});

function renderChart(adapter: MarketDataAdapter, props: Partial<Parameters<typeof PriceChart>[0]> = {}) {
  const view = (extra: typeof props) => (
    <MarketDataProvider adapter={adapter} assets={developmentAssets}>
      <PriceChart asset={btc} timeframe={oneMinute} chartType="candles" {...props} {...extra} />
    </MarketDataProvider>
  );
  const result = render(view({}));
  return { ...result, rerender: (extra: typeof props) => result.rerender(view(extra)) };
}

beforeEach(() => {
  engine.created = 0;
  feed = undefined;
  unsubscribe = vi.fn<() => void>();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PriceChart", () => {
  it("shows a loading state, then draws history and follows the live feed", async () => {
    const history = [candle(100, "historical"), candle(101)];
    renderChart(makeAdapter(async () => history));
    expect(screen.getByRole("status", { name: "Loading chart" })).toBeTruthy();

    expect(await screen.findByTestId("chart-legend")).toBeTruthy();
    expect(engine.chart.setData).toHaveBeenCalledWith(history);
    expect(screen.queryByRole("status", { name: "Loading chart" })).toBeNull();

    act(() => feed?.({ type: "candle", candle: candle(102.25) }));
    expect(engine.chart.update).toHaveBeenCalledWith(expect.objectContaining({ close: 102.25 }));
    // The legend subscribes in a passive effect; it catches up on any value it missed.
    await waitFor(() => expect(screen.getByTestId("chart-legend").textContent).toContain("102.25"));
  });

  it("shows OHLC under the crosshair, and only the price for line charts", async () => {
    const { rerender } = renderChart(makeAdapter(async () => [candle(101)]));
    await screen.findByTestId("chart-legend");

    act(() => engine.crosshair?.({ ...candle(99, "historical"), high: 103, low: 98 }));
    await waitFor(() => expect(screen.getByTestId("chart-legend").textContent).toMatch(/C\s*99\.00/));
    const legend = screen.getByTestId("chart-legend").textContent;
    expect(legend).toMatch(/O\s*100\.00/);
    expect(legend).toMatch(/H\s*103\.00/);
    expect(legend).toMatch(/L\s*98\.00/);
    expect(legend).toMatch(/C\s*99\.00/);

    rerender({ chartType: "line" });
    expect(screen.getByTestId("chart-legend").textContent).toMatch(/Price\s*99\.00/);
  });

  it("keeps one chart instance while type, asset and interval change", async () => {
    const adapter = makeAdapter(async () => [candle(101)]);
    const { rerender } = renderChart(adapter);
    await screen.findByTestId("chart-legend");

    rerender({ chartType: "bars" });
    expect(engine.chart.setType).toHaveBeenLastCalledWith("bars");
    rerender({ chartType: "bars", timeframe: findTimeframe("5m")! });
    await screen.findByTestId("chart-legend");
    expect(adapter.getHistory).toHaveBeenLastCalledWith({ assetId: "btc-usdt", timeframeId: "5m" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(engine.created).toBe(1);
  });

  it("supports keyboard pan, zoom and reset, and exposes reset/fit to the toolbar", async () => {
    const user = userEvent.setup();
    const controlsRef = createRef<ChartControls | null>();
    renderChart(makeAdapter(async () => [candle(101)]), { controlsRef });
    await screen.findByTestId("chart-legend");

    const surface = screen.getByRole("group", { name: "BTC/USDT price chart, 1 minute intervals" });
    surface.focus();
    await user.keyboard("{ArrowLeft}+-0");
    expect(engine.chart.pan).toHaveBeenCalledWith(-5);
    expect(engine.chart.zoom).toHaveBeenCalledWith(1.25);
    expect(engine.chart.zoom).toHaveBeenCalledWith(0.8);
    expect(engine.chart.resetView).toHaveBeenCalledTimes(1);

    controlsRef.current?.fitContent();
    expect(engine.chart.fitContent).toHaveBeenCalled();
  });

  it("shows an empty state when there is no data", async () => {
    renderChart(makeAdapter(async () => []));
    expect(await screen.findByText("No prices yet")).toBeTruthy();
  });

  it("shows a friendly error with retry when market data fails", async () => {
    const user = userEvent.setup();
    let fail = true;
    const adapter = makeAdapter(async () => {
      if (fail) throw new MarketDataError("UNAVAILABLE", "demo data missing");
      return [candle(101)];
    });
    renderChart(adapter);
    expect(await screen.findByText("Prices aren't available")).toBeTruthy();
    expect(screen.queryByText(/demo data missing/)).toBeNull();

    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("chart-legend")).toBeTruthy();
  });

  it("destroys the chart and stops the feed on unmount", async () => {
    const { unmount } = renderChart(makeAdapter(async () => [candle(101)]));
    await screen.findByTestId("chart-legend");
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
    expect(engine.chart.destroy).toHaveBeenCalled();
  });
});
