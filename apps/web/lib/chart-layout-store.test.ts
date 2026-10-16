import { describe, expect, it, vi } from "vitest";
import { chartLayoutKey, emptyChartLayout, loadChartLayout, saveChartLayout, type LayoutStorage } from "./chart-layout-store";

function memory(): LayoutStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const ema = { id: "e1", indicatorId: "ema", params: { period: 20 }, visible: true, colorSlot: 0 };
const line = { id: "d1", tool: "trend-line" as const, anchors: [{ time: 60_000, price: 100 }, { time: 120_000, price: 101.5 }] };

describe("chart layout store", () => {
  it("saves and restores per asset and interval without leaking between them", () => {
    const storage = memory();
    saveChartLayout("btc-usdt", "5m", { indicators: [ema], drawings: [line] }, storage);
    saveChartLayout("eth-usdt", "1m", { indicators: [{ ...ema, params: { period: 50 } }], drawings: [] }, storage);

    expect(loadChartLayout("btc-usdt", "5m", storage)).toEqual({ version: 1, indicators: [ema], drawings: [line] });
    expect(loadChartLayout("eth-usdt", "1m", storage).indicators[0]!.params).toEqual({ period: 50 });
    expect(loadChartLayout("btc-usdt", "1m", storage)).toEqual(emptyChartLayout);
    expect(loadChartLayout("eth-usdt", "5m", storage)).toEqual(emptyChartLayout);
  });

  it("stores drawings in market coordinates and removes empty layouts", () => {
    const storage = memory();
    saveChartLayout("btc-usdt", "1m", { indicators: [], drawings: [line] }, storage);
    expect(JSON.parse(storage.data.get(chartLayoutKey("btc-usdt", "1m"))!).drawings[0].anchors).toEqual(line.anchors);
    saveChartLayout("btc-usdt", "1m", { indicators: [], drawings: [] }, storage);
    expect(storage.data.size).toBe(0);
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["another version", JSON.stringify({ version: 2, indicators: [], drawings: [] })],
    ["unexpected keys", JSON.stringify({ version: 1, indicators: [], drawings: [], token: "x" })],
    ["bad anchors", JSON.stringify({ version: 1, indicators: [], drawings: [{ ...line, anchors: [{ time: -1, price: 1 }] }] })],
    ["non-finite params", JSON.stringify({ version: 1, indicators: [{ ...ema, params: { period: null } }], drawings: [] })],
  ])("ignores %s", (_, raw) => {
    const storage = memory();
    storage.data.set(chartLayoutKey("btc-usdt", "1m"), raw);
    expect(loadChartLayout("btc-usdt", "1m", storage)).toEqual(emptyChartLayout);
  });

  it("survives unavailable or full storage", () => {
    const broken: LayoutStorage = {
      getItem: vi.fn(() => {
        throw new Error("SecurityError");
      }),
      setItem: vi.fn(() => {
        throw new DOMException("full", "QuotaExceededError");
      }),
      removeItem: vi.fn(),
    };
    expect(loadChartLayout("btc-usdt", "1m", broken)).toEqual(emptyChartLayout);
    expect(saveChartLayout("btc-usdt", "1m", { indicators: [ema], drawings: [] }, broken)).toBe(false);
    expect(loadChartLayout("btc-usdt", "1m", null)).toEqual(emptyChartLayout);
    expect(saveChartLayout("btc-usdt", "1m", { indicators: [ema], drawings: [] }, null)).toBe(false);
  });
});
