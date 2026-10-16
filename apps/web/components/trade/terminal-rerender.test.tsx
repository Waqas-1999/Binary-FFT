import { developmentAssets, type Candle, type MarketDataAdapter, type MarketDataEvent } from "@repo/trading";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TradingTerminal } from "./trading-terminal";

const renders = vi.hoisted(() => ({ tradePanel: 0, chartPanel: 0 }));

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("./trade-panel", () => ({
  TradePanel: () => {
    renders.tradePanel++;
    return null;
  },
}));
vi.mock("./chart-panel", () => ({
  ChartPanel: () => {
    renders.chartPanel++;
    return null;
  },
}));

afterEach(cleanup);

const candle = (close: number): Candle => ({ timestamp: 0, open: 100, high: 120, low: 90, close, volume: 1, status: "forming" });

describe("TradingTerminal rendering", () => {
  it("re-renders only the price on each tick, not the trade panel or chart panel", async () => {
    const listeners = new Set<(event: MarketDataEvent) => void>();
    const adapter: MarketDataAdapter = {
      source: { id: "test", kind: "demo", label: "Demo data" },
      getHistory: async () => [candle(100)],
      subscribe: (_, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    render(<TradingTerminal adapter={adapter} assets={developmentAssets} />);
    await screen.findByText("100.00");
    const before = { ...renders };

    for (const close of [101, 102, 103.5]) {
      act(() => listeners.forEach((listener) => listener({ type: "candle", candle: candle(close) })));
    }

    expect(screen.getByTestId("last-price").textContent).toBe("103.50");
    expect(renders).toEqual(before);
  });
});
