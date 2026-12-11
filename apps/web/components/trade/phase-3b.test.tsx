import { developmentAssets, findIndicator, type Candle, type MarketDataAdapter } from "@repo/trading";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chartLayoutKey } from "../../lib/chart-layout-store";
import { clockSource, isClockRunning, subscribeClock } from "./clock";
import { ExpiryCountdown } from "./expiry-countdown";
import { TradingTerminal } from "./trading-terminal";
import { useChartLayout } from "./use-chart-layout";

const chartProps = vi.hoisted(() => ({ last: {} as Record<string, unknown> }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock("next/dynamic", () => ({
  default: () =>
    function ChartStub(props: Record<string, unknown> & { timeframe: { id: string } }) {
      chartProps.last = props;
      return <div data-testid="chart" data-timeframe={props.timeframe.id} data-expiry={String(props.expirySeconds)} data-overlays={String(props.overlaysVisible)} />;
    },
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});

const candle: Candle = { timestamp: 0, open: 100, high: 110, low: 90, close: 105.5, volume: 1, status: "forming" };
const adapter: MarketDataAdapter = {
  source: { id: "test", kind: "demo", label: "Demo data" },
  getHistory: async () => [candle],
  subscribe: () => () => {},
};

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/trade?view=advanced");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useChartLayout", () => {
  it("keeps indicators and drawings per asset and interval, and restores them", () => {
    const { result, rerender } = renderHook(({ asset, interval }) => useChartLayout(asset, interval), {
      initialProps: { asset: "btc-usdt", interval: "5m" },
    });
    act(() => void result.current.addIndicator(findIndicator("ema")!));
    act(() => void result.current.addIndicator(findIndicator("rsi")!));
    act(() => result.current.addDrawing({ id: "t", tool: "trend-line", anchors: [{ time: 0, price: 1 }, { time: 60_000, price: 2 }] }));
    expect(result.current.selectedId).toBe("t");

    rerender({ asset: "eth-usdt", interval: "1m" });
    expect(result.current.indicators).toEqual([]);
    expect(result.current.drawings).toEqual([]);
    act(() => void result.current.addIndicator(findIndicator("ema")!));
    act(() => result.current.updateIndicator(result.current.indicators[0]!.id, { period: 50 }));

    rerender({ asset: "btc-usdt", interval: "5m" });
    expect(result.current.indicators.map((instance) => instance.indicatorId)).toEqual(["ema", "rsi"]);
    expect(result.current.drawings).toHaveLength(1);
    // Restored drawings start a fresh undo history and no selection.
    expect(result.current.canUndo).toBe(false);
    expect(result.current.selectedId).toBeNull();
    expect(JSON.parse(localStorage.getItem(chartLayoutKey("eth-usdt", "1m"))!).indicators[0].params).toEqual({ period: 50 });
  });

  it("supports edit, hide, remove, delete, undo, redo and clear", () => {
    const { result } = renderHook(() => useChartLayout("btc-usdt", "1m"));
    act(() => void result.current.addIndicator(findIndicator("sma")!));
    const id = result.current.indicators[0]!.id;
    act(() => result.current.toggleIndicator(id));
    expect(result.current.indicators[0]!.visible).toBe(false);
    act(() => result.current.removeIndicator(id));
    expect(result.current.indicators).toEqual([]);

    act(() => result.current.addDrawing({ id: "a", tool: "horizontal-line", anchors: [{ time: 0, price: 1 }] }));
    act(() => result.current.changeDrawing("a", [{ time: 0, price: 2 }]));
    act(() => result.current.deleteSelected());
    expect(result.current.drawings).toEqual([]);
    act(() => result.current.undo());
    expect(result.current.drawings[0]!.anchors[0]!.price).toBe(2);
    act(() => result.current.undo());
    expect(result.current.drawings[0]!.anchors[0]!.price).toBe(1);
    act(() => result.current.redo());
    act(() => result.current.clearDrawings());
    expect(result.current.drawings).toEqual([]);
    act(() => result.current.undo());
    expect(result.current.drawings).toHaveLength(1);
  });

  it("drops saved indicators that no longer exist", () => {
    localStorage.setItem(
      chartLayoutKey("btc-usdt", "1m"),
      JSON.stringify({ version: 1, indicators: [{ id: "x", indicatorId: "gone", params: {}, visible: true, colorSlot: 0 }], drawings: [] }),
    );
    const { result } = renderHook(() => useChartLayout("btc-usdt", "1m"));
    expect(result.current.indicators).toEqual([]);
  });
});

describe("clock and expiry countdown", () => {
  it("runs one shared timer while subscribed and stops it afterwards", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 9, 16, 12, 0, 0, 400));
    const a = vi.fn();
    const b = vi.fn();
    const stopA = subscribeClock(a);
    const stopB = subscribeClock(b);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(700);
    expect(a).toHaveBeenCalledWith(Date.UTC(2026, 9, 16, 12, 0, 1));
    stopA();
    stopB();
    expect(isClockRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts down to the preview expiry, then rolls to the next one, never negative", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 9, 16, 12, 0, 1));
    const { unmount } = render(<ExpiryCountdown seconds={60} />);
    const text = () => screen.getByTestId("expiry-countdown").textContent;
    expect(text()).toBe("00:59");
    act(() => vi.advanceTimersByTime(29_000));
    expect(text()).toBe("00:31");
    // Under half the duration left: the preview moves to the next minute.
    act(() => vi.advanceTimersByTime(1_000));
    expect(text()).toBe("01:30");
    expect(screen.getByTestId("expiry-preview").textContent).toContain("Expiry preview");
    unmount();
    expect(isClockRunning()).toBe(false);
  });

  it("shows placeholders for an invalid duration", () => {
    render(<ExpiryCountdown seconds={null} />);
    expect(screen.getByTestId("expiry-countdown").textContent).toBe("--:--");
  });

  it("discloses that the preview uses the device clock, with or without a duration", () => {
    const { rerender } = render(<ExpiryCountdown seconds={60} />);
    expect(screen.getByTestId("expiry-disclosure").textContent).toBe("Preview only · Based on your device clock");
    rerender(<ExpiryCountdown seconds={null} />);
    expect(screen.getByTestId("expiry-disclosure").textContent).toBe("Preview only · Based on your device clock");
  });

  it("uses the injectable clock source", () => {
    expect(typeof clockSource.now()).toBe("number");
  });
});

describe("terminal integration", () => {
  const renderTerminal = () => render(<TradingTerminal adapter={adapter} assets={developmentAssets} />);

  it("passes the trade duration to the chart without touching the chart interval, and vice versa", async () => {
    const user = userEvent.setup();
    renderTerminal();
    const chart = () => screen.getByTestId("chart");
    expect(chart().dataset).toMatchObject({ timeframe: "1m", expiry: "60" });

    const howLong = screen.getByRole("group", { name: "How long?" });
    await user.click(within(howLong).getByRole("radio", { name: "5 minutes" }));
    expect(chart().dataset).toMatchObject({ timeframe: "1m", expiry: "300" });

    await user.click(within(screen.getByRole("group", { name: "Chart interval" })).getByRole("radio", { name: "15 minutes" }));
    expect(chart().dataset).toMatchObject({ timeframe: "15m", expiry: "300" });
    expect((within(howLong).getByRole("radio", { name: "5 minutes" }) as HTMLInputElement).checked).toBe(true);
  });

  it("keeps the trade duration when switching assets, without leaking chart layouts", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("button", { name: "Indicators" }));
    await user.click(screen.getByRole("button", { name: "Add Exponential moving average" }));
    expect((chartProps.last.layout as { indicators: unknown[] }).indicators).toHaveLength(1);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: /Market: BTC\/USDT/ }));
    await user.click(within(screen.getByRole("dialog", { name: "Choose a market" })).getByText("ETH/USDT"));
    expect((chartProps.last.layout as { indicators: unknown[] }).indicators).toHaveLength(0);
  });

  it("indicator library: search, add, edit with validation, restore defaults, hide and remove", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("button", { name: "Indicators" }));
    const sheet = () => screen.getByRole("dialog", { name: /Indicators|Edit/ });
    expect(within(sheet()).getByText("Indicators only help you read the chart. They don't affect trades.")).toBeTruthy();
    for (const heading of ["Trend", "Momentum", "Volatility", "Volume"]) expect(within(sheet()).getByRole("heading", { name: heading })).toBeTruthy();

    await user.type(within(sheet()).getByLabelText("Search indicators"), "macd");
    expect(within(sheet()).queryByRole("button", { name: "Add Relative Strength Index" })).toBeNull();
    await user.click(within(sheet()).getByRole("button", { name: "Add MACD" }));
    await user.click(within(sheet()).getByRole("button", { name: "Edit MACD 12 26 9" }));

    const fast = within(sheet()).getByLabelText("Fast period");
    await user.clear(fast);
    await user.type(fast, "30");
    expect(within(sheet()).getByRole("alert").textContent).toBe("Fast period must be shorter than slow period");
    expect((within(sheet()).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(sheet()).getByRole("button", { name: "Restore defaults" }));
    await user.clear(within(sheet()).getByLabelText("Signal period"));
    await user.type(within(sheet()).getByLabelText("Signal period"), "5");
    await user.click(within(sheet()).getByRole("button", { name: "Save" }));

    await user.click(within(sheet()).getByRole("button", { name: "Hide MACD 12 26 5" }));
    expect(within(sheet()).getByText(/hidden/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Indicators.*0 shown/ })).toBeTruthy();
    await user.click(within(sheet()).getByRole("button", { name: "Remove MACD 12 26 5" }));
    expect(within(sheet()).queryByText(/On this chart/)).toBeNull();
  });

  it("drawing tools: pick a tool, show the drawing bar, cancel, and clear with confirmation", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      chartLayoutKey("btc-usdt", "1m"),
      JSON.stringify({ version: 1, indicators: [], drawings: [{ id: "h", tool: "horizontal-line", anchors: [{ time: 0, price: 1 }] }] }),
    );
    renderTerminal();
    await user.click(screen.getByRole("button", { name: "Drawing tools" }));
    await user.click(screen.getByRole("button", { name: "Rectangle" }));
    expect(chartProps.last.drawingTool).toBe("rectangle");
    expect(screen.getByRole("toolbar", { name: "Drawing" }).textContent).toContain("Rectangle: Tap one corner");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chartProps.last.drawingTool).toBeNull();

    await user.click(screen.getByRole("button", { name: "Drawing tools" }));
    await user.click(screen.getByRole("button", { name: "Clear all drawings" }));
    const confirm = screen.getByRole("dialog", { name: "Clear all drawings?" });
    await user.click(within(confirm).getByRole("button", { name: "Clear drawings" }));
    expect((chartProps.last.layout as { drawings: unknown[] }).drawings).toEqual([]);
  });

  it("Simple mode hides saved indicators and drawings and offers no drawing tools; the expiry preview stays", async () => {
    window.history.replaceState(null, "", "/trade");
    renderTerminal();
    expect(screen.getByTestId("chart").dataset).toMatchObject({ overlays: "false", expiry: "60" });
    expect(screen.queryByRole("button", { name: "Indicators" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Drawing tools" })).toBeNull();
    expect(screen.getByTestId("expiry-preview").textContent).toContain("Expiry preview");
    // Still no way to trade.
    const buttons = within(screen.getByRole("group", { name: "Direction" })).getAllByRole("button");
    expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });
});
