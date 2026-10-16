import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Drawing } from "../drawings/drawings.ts";
import type { IndicatorInstance } from "../indicators/registry.ts";
import type { Candle } from "../types.ts";

// A small stand-in for lightweight-charts that records what the engine asks for. Bar spacing is 10px per
// candle starting at x = 0, and price maps to y = 1000 - price.
const lib = vi.hoisted(() => {
  const state = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test double
    series: [] as Array<Record<string, any>>,
    panes: 1,
    options: [] as unknown[],
    removed: 0,
  };
  const makeSeries = (kind: string, options: Record<string, unknown>, pane: number) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test double
    const series: Record<string, any> = {
      kind,
      options,
      pane,
      data: [] as unknown[],
      updates: [] as unknown[],
      primitives: [] as unknown[],
      priceLines: [] as unknown[],
      setData: vi.fn((data: unknown[]) => (series.data = data)),
      update: vi.fn((point: unknown, historical?: boolean) => series.updates.push({ point, historical })),
      applyOptions: vi.fn((next: Record<string, unknown>) => Object.assign(series.options, next)),
      attachPrimitive: vi.fn((primitive: { attached?: (p: unknown) => void }) => {
        series.primitives.push(primitive);
        primitive.attached?.({ requestUpdate: () => {} });
      }),
      detachPrimitive: vi.fn((primitive: { detached?: () => void }) => {
        series.primitives = series.primitives.filter((item: unknown) => item !== primitive);
        primitive.detached?.();
      }),
      createPriceLine: vi.fn((line: unknown) => series.priceLines.push(line)),
      priceToCoordinate: (price: number) => 1000 - price,
      coordinateToPrice: (y: number) => 1000 - y,
    };
    state.series.push(series);
    if (pane >= state.panes) state.panes = pane + 1;
    return series;
  };
  const chart = {
    addSeries: vi.fn((definition: { kind: string }, options: Record<string, unknown>, pane = 0) => makeSeries(definition.kind, { ...options }, pane)),
    removeSeries: vi.fn((series: Record<string, unknown>) => {
      state.series = state.series.filter((item) => item !== series);
      state.removed++;
    }),
    panes: vi.fn(() => Array.from({ length: state.panes }, () => ({ setStretchFactor: vi.fn() }))),
    removePane: vi.fn(() => state.panes--),
    applyOptions: vi.fn((options: unknown) => state.options.push(options)),
    priceScale: () => ({ applyOptions: vi.fn() }),
    timeScale: () => ({
      logicalToCoordinate: (logical: number) => logical * 10,
      coordinateToLogical: (x: number) => x / 10,
      resetTimeScale: vi.fn(),
      fitContent: vi.fn(),
      getVisibleLogicalRange: () => ({ from: 0, to: 10 }),
      setVisibleLogicalRange: vi.fn(),
      scrollPosition: () => 0,
      scrollToPosition: vi.fn(),
    }),
    subscribeCrosshairMove: vi.fn(),
    unsubscribeCrosshairMove: vi.fn(),
    remove: vi.fn(),
  };
  return { state, chart };
});

vi.mock("lightweight-charts", () => ({
  createChart: () => lib.chart,
  CandlestickSeries: { kind: "candles" },
  BarSeries: { kind: "bars" },
  LineSeries: { kind: "line" },
  HistogramSeries: { kind: "histogram" },
  ColorType: { Solid: "solid" },
  CrosshairMode: { Normal: 0 },
  LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
}));

const { createTradingChart, withAlpha } = await import("./index.ts");

const theme = {
  background: "#111820",
  text: "#94a3b8",
  textStrong: "#f8fafc",
  grid: "#263340",
  crosshair: "#6b7a8f",
  up: "#22c55e",
  down: "#ef4444",
  line: "#14b8a6",
  palette: ["#38bdf8", "#f59e0b", "#14b8a6", "#94a3b8"],
  muted: "#94a3b8",
  drawing: "#14b8a6",
  fontFamily: "system-ui",
};

const minute = 60_000;
const candle = (index: number, close = 100 + index, status: Candle["status"] = "historical"): Candle => ({
  timestamp: index * minute,
  open: close - 1,
  high: close + 1,
  low: close - 2,
  close,
  volume: index % 2 === 0 ? 10 : null,
  status,
});
const history = (count: number) => Array.from({ length: count }, (_, index) => candle(index));

type Listener = (event: Record<string, unknown>) => void;
function fakeContainer() {
  const listeners = new Map<string, Listener[]>();
  return {
    style: { touchAction: "" },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    removeEventListener: (type: string, listener: Listener) => listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener)),
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    fire(type: string, event: Record<string, unknown> = {}) {
      const full = { button: 0, pointerType: "mouse", preventDefault: vi.fn(), stopPropagation: vi.fn(), ...event };
      (listeners.get(type) ?? []).forEach((listener) => listener(full));
      return full;
    },
    count: () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0),
  };
}

const ema = (id: string, period = 3, colorSlot = 0): IndicatorInstance => ({ id, indicatorId: "ema", params: { period }, visible: true, colorSlot });
const rsi = (id: string): IndicatorInstance => ({ id, indicatorId: "rsi", params: { period: 2 }, visible: true, colorSlot: 1 });
const volume: IndicatorInstance = { id: "v", indicatorId: "volume", params: {}, visible: true, colorSlot: 2 };

let container: ReturnType<typeof fakeContainer>;
const make = (extra = {}) => {
  container = fakeContainer();
  let id = 0;
  return createTradingChart(container as unknown as HTMLElement, { type: "candles", precision: 2, theme, createId: () => `d${++id}`, ...extra });
};
const price = () => lib.state.series[0]!;
const byTitle = (title: string) => lib.state.series.find((series) => series.options.title === title)!;

beforeEach(() => {
  lib.state.series = [];
  lib.state.panes = 1;
  lib.state.options = [];
  lib.state.removed = 0;
});

describe("current price line", () => {
  it("is shown on the price series with its axis label, for every chart type", () => {
    const chart = make();
    expect(price().options).toMatchObject({ priceLineVisible: true, lastValueVisible: true });
    chart.setType("line");
    expect(price().options).toMatchObject({ priceLineVisible: true, lastValueVisible: true });
    chart.setType("bars");
    expect(price().options).toMatchObject({ priceLineVisible: true, lastValueVisible: true });
  });

  it("follows ticks through series.update without recreating the series", () => {
    const chart = make();
    chart.setData(history(5));
    const series = price();
    chart.update(candle(4, 120, "forming"));
    expect(series.updates.at(-1)).toMatchObject({ point: { close: 120 }, historical: false });
    expect(lib.state.series).toEqual([series]);
  });

  it("is never confused with the expiry marker or drawings, which are separate overlays", () => {
    make();
    expect(price().primitives).toHaveLength(2);
    expect(lib.state.series.filter((series) => series.options.priceLineVisible)).toHaveLength(1);
  });
});

describe("indicators", () => {
  it("overlays price indicators and gives each separate indicator its own pane", () => {
    const chart = make();
    chart.setData(history(10));
    chart.setIndicators([ema("a"), rsi("b"), volume]);
    expect(byTitle("EMA 3").pane).toBe(0);
    expect(byTitle("RSI 2").pane).toBe(1);
    expect(byTitle("Volume").pane).toBe(2);
    expect(lib.state.panes).toBe(3);
    expect(byTitle("RSI 2").priceLines.map((line: { price: number }) => line.price)).toEqual([30, 70]);
  });

  it("aligns values to candles, using whitespace where there isn't enough history", () => {
    const chart = make();
    chart.setData(history(5));
    chart.setIndicators([ema("a")]);
    const data = byTitle("EMA 3").data as Array<{ time: number; value?: number }>;
    expect(data.map((point) => point.time)).toEqual([0, 60, 120, 180, 240]);
    expect(data.slice(0, 2).every((point) => point.value === undefined)).toBe(true);
    expect(data[2]!.value).toBeCloseTo(101);
  });

  it("never shows missing volume as zero, and labels demo volume", () => {
    const chart = make({ volumeLabel: "Volume (demo)" });
    chart.setData(history(4));
    chart.setIndicators([volume]);
    const data = byTitle("Volume (demo)").data as Array<{ value?: number }>;
    expect(data.map((point) => point.value)).toEqual([10, undefined, 10, undefined]);
  });

  it("gives instances distinct palette colors", () => {
    const chart = make();
    chart.setIndicators([ema("a", 3, 0), ema("b", 5, 1)]);
    expect(byTitle("EMA 3").options.color).toBe(theme.palette[0]);
    expect(byTitle("EMA 5").options.color).toBe(theme.palette[1]);
  });

  it("sends only the changed points to the chart on a tick", () => {
    const chart = make();
    chart.setData(history(30));
    chart.setIndicators([ema("a")]);
    const series = byTitle("EMA 3");
    chart.update(candle(29, 140, "forming"));
    expect(series.updates).toHaveLength(1);
    chart.update(candle(30, 141, "forming"));
    // The previous candle (historical update) and the new one.
    expect(series.updates.slice(1).map((entry: { historical: boolean }) => entry.historical)).toEqual([true, false]);
  });

  it("rebuilds cleanly: hidden instances, removal and Simple mode leave no series or panes behind", () => {
    const chart = make();
    chart.setIndicators([ema("a"), rsi("b")]);
    chart.setIndicators([ema("a"), { ...rsi("b"), visible: false }]);
    expect(lib.state.panes).toBe(1);
    expect(lib.state.series.map((series) => series.options.title)).toEqual([undefined, "EMA 3"]);
    chart.setOverlaysVisible(false);
    expect(lib.state.series).toHaveLength(1);
    chart.setOverlaysVisible(true);
    expect(lib.state.series).toHaveLength(2);
    chart.setIndicators([]);
    expect(lib.state.series).toHaveLength(1);
  });

  it("ignores unknown indicator ids", () => {
    const chart = make();
    chart.setIndicators([{ ...ema("a"), indicatorId: "nope" }]);
    expect(lib.state.series).toHaveLength(1);
  });
});

describe("overlays", () => {
  it("re-attaches drawings and expiry to the new series when the chart type changes, and cleans up on destroy", () => {
    const chart = make();
    const first = price();
    chart.setType("line");
    expect(first.detachPrimitive).toHaveBeenCalledTimes(2);
    expect(price().primitives).toHaveLength(2);
    expect(container.count()).toBeGreaterThan(0);
    chart.destroy();
    expect(container.count()).toBe(0);
    expect(lib.chart.remove).toHaveBeenCalled();
  });
});

describe("drawing interaction", () => {
  const setup = () => {
    const chart = make();
    chart.setData(history(50));
    const created: Drawing[] = [];
    const changes: Array<[string, unknown]> = [];
    const selected: Array<string | null> = [];
    chart.setDrawingCallbacks({
      onCreate: (drawing) => created.push(drawing),
      onChange: (id, anchors) => changes.push([id, anchors]),
      onSelect: (id) => selected.push(id),
    });
    return { chart, created, changes, selected };
  };
  const at = (x: number, y: number, extra = {}) => ({ clientX: x, clientY: y, ...extra });

  it("creates a two-point drawing with two taps, in market coordinates", () => {
    const { chart, created } = setup();
    chart.setDrawingTool("trend-line");
    // Drawing mode turns the chart's own pan/zoom off.
    expect(lib.state.options.at(-1)).toEqual({ handleScroll: false, handleScale: false });
    expect(container.style.touchAction).toBe("none");
    container.fire("pointerdown", at(100, 800));
    container.fire("pointerup", at(100, 800));
    expect(created).toHaveLength(0);
    container.fire("pointerdown", at(205, 750));
    // x 100 = candle 10 (10 minutes), y 800 = price 200; x 205 is half way into candle 20.
    expect(created).toEqual([
      { id: "d1", tool: "trend-line", anchors: [{ time: 10 * minute, price: 200 }, { time: 20.5 * minute, price: 250 }] },
    ]);
  });

  it("creates with press-drag-release, and one-anchor tools with one tap", () => {
    const { chart, created } = setup();
    chart.setDrawingTool("rectangle");
    container.fire("pointerdown", at(100, 800));
    container.fire("pointermove", at(150, 760));
    container.fire("pointerup", at(200, 700));
    expect(created[0]!.anchors).toEqual([{ time: 10 * minute, price: 200 }, { time: 20 * minute, price: 300 }]);
    chart.setDrawingTool("horizontal-line");
    container.fire("pointerdown", at(300, 900));
    expect(created[1]).toMatchObject({ tool: "horizontal-line", anchors: [{ price: 100 }] });
  });

  it("anchors stay in market coordinates, so they work beyond the last candle", () => {
    const { chart, created } = setup();
    chart.setDrawingTool("vertical-line");
    container.fire("pointerdown", at(600, 900));
    expect(created[0]!.anchors[0]!.time).toBe(60 * minute);
  });

  it("selects by tapping a drawing, moves it by dragging, and leaves the chart alone otherwise", () => {
    const { chart, changes, selected } = setup();
    const line: Drawing = { id: "h", tool: "horizontal-line", anchors: [{ time: 10 * minute, price: 200 }] };
    chart.setDrawings([line], null);

    const miss = container.fire("pointerdown", at(100, 500));
    expect(miss.stopPropagation).not.toHaveBeenCalled();
    expect(selected).toEqual([]);

    const down = container.fire("pointerdown", at(250, 803));
    expect(down.stopPropagation).toHaveBeenCalled();
    expect(selected).toEqual(["h"]);
    // The chart's own mouse handling is held off during the drag.
    expect(container.fire("mousedown").stopPropagation).toHaveBeenCalled();
    container.fire("pointermove", at(250, 790));
    container.fire("pointerup", at(250, 750));
    expect(changes).toEqual([["h", [{ time: 10 * minute, price: 253 }]]]);
    expect(lib.state.options.at(-1)).not.toEqual({ handleScroll: false, handleScale: false });
  });

  it("edits one end by dragging its handle", () => {
    const { chart, changes } = setup();
    const trend: Drawing = { id: "t", tool: "trend-line", anchors: [{ time: 10 * minute, price: 200 }, { time: 20 * minute, price: 300 }] };
    chart.setDrawings([trend], "t");
    container.fire("pointerdown", at(200, 700));
    container.fire("pointermove", at(300, 650));
    container.fire("pointerup", at(300, 650));
    expect(changes).toEqual([["t", [{ time: 10 * minute, price: 200 }, { time: 30 * minute, price: 350 }]]]);
  });

  it("deselects when tapping empty chart, and a tap without movement changes nothing", () => {
    const { chart, changes, selected } = setup();
    chart.setDrawings([{ id: "h", tool: "horizontal-line", anchors: [{ time: 0, price: 200 }] }], "h");
    container.fire("pointerdown", at(100, 802));
    container.fire("pointerup", at(100, 802));
    expect(changes).toEqual([]);
    container.fire("pointerdown", at(100, 400));
    expect(selected).toEqual([null]);
  });

  it("ignores drawings while overlays are hidden (Simple mode)", () => {
    const { chart, selected } = setup();
    chart.setDrawings([{ id: "h", tool: "horizontal-line", anchors: [{ time: 0, price: 200 }] }], null);
    chart.setOverlaysVisible(false);
    expect(container.fire("pointerdown", at(100, 800)).stopPropagation).not.toHaveBeenCalled();
    expect(selected).toEqual([]);
  });

  it("leaving drawing mode restores the chart's gestures and page scrolling", () => {
    const { chart } = setup();
    chart.setDrawingTool("ray");
    chart.setDrawingTool(null);
    expect(lib.state.options.at(-1)).toMatchObject({ handleScroll: { horzTouchDrag: true, vertTouchDrag: false } });
    expect(container.style.touchAction).toBe("");
  });
});

describe("withAlpha", () => {
  it("converts hex colors and leaves others alone", () => {
    expect(withAlpha("#22c55e", 0.5)).toBe("rgba(34, 197, 94, 0.5)");
    expect(withAlpha("#fff", 1)).toBe("rgba(255, 255, 255, 1)");
    expect(withAlpha("rgb(1 2 3)", 0.5)).toBe("rgb(1 2 3)");
  });
});
