import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { developmentAssets } from "../assets.ts";
import type { Candle } from "../types.ts";
import { MarketDataError, type MarketDataEvent } from "./adapter.ts";
import { normalizeCandle, roundPrice } from "./candles.ts";
import { DemoMarketDataAdapter } from "./demo-adapter.ts";

const start = Date.UTC(2026, 9, 15, 12, 0, 30);

describe("normalizeCandle", () => {
  it("rounds to the asset precision and repairs an inverted or too-narrow range", () => {
    const candle = normalizeCandle(
      { timestamp: 0, open: 10.126, high: 10.1, low: 10.2, close: 10.204, volume: -5 },
      2,
      "historical",
    );
    expect(candle).toEqual({ timestamp: 0, open: 10.13, high: 10.2, low: 10.1, close: 10.2, volume: 0, status: "historical" });
  });

  it("rejects prices and timestamps that cannot be repaired", () => {
    expect(() => normalizeCandle({ timestamp: 0, open: Number.NaN, high: 1, low: 1, close: 1 }, 2, "closed")).toThrow();
    expect(() => normalizeCandle({ timestamp: 0, open: 0, high: 1, low: 1, close: 1 }, 2, "closed")).toThrow();
    expect(() => normalizeCandle({ timestamp: 1.5, open: 1, high: 1, low: 1, close: 1 }, 2, "closed")).toThrow();
  });

  it("avoids binary floating point tails", () => {
    expect(roundPrice(0.1 + 0.2, 2)).toBe(0.3);
  });
});

describe("DemoMarketDataAdapter", () => {
  let now = start;
  const adapter = () => new DemoMarketDataAdapter({ assets: developmentAssets, now: () => now });

  beforeEach(() => {
    now = start;
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("is labelled as demo data", () => {
    expect(adapter().source).toMatchObject({ kind: "demo", label: "Demo data" });
  });

  it("returns deterministic, continuous, valid history ending in a forming candle", async () => {
    const first = await adapter().getHistory({ assetId: "btc-usdt", timeframeId: "5m", limit: 50 });
    const second = await adapter().getHistory({ assetId: "btc-usdt", timeframeId: "5m", limit: 50 });
    expect(first).toEqual(second);
    expect(first).toHaveLength(50);
    expect(first.at(-1)?.status).toBe("forming");
    expect(first.slice(0, -1).every((candle) => candle.status === "historical")).toBe(true);

    first.forEach((candle, index) => {
      expect(candle.high).toBeGreaterThanOrEqual(Math.max(candle.open, candle.close));
      expect(candle.low).toBeLessThanOrEqual(Math.min(candle.open, candle.close));
      if (index > 0) {
        expect(candle.timestamp - first[index - 1]!.timestamp).toBe(300_000);
        // Each interval opens where the previous one closed.
        expect(candle.open).toBe(first[index - 1]!.close);
      }
    });
  });

  it("agrees across timeframes, since prices depend only on asset and time", async () => {
    const minutes = await adapter().getHistory({ assetId: "eth-usdt", timeframeId: "1m", limit: 5 });
    const hours = await adapter().getHistory({ assetId: "eth-usdt", timeframeId: "1h", limit: 2 });
    expect(minutes.at(-1)?.close).toBe(hours.at(-1)?.close);
  });

  it("gives each asset its own price level and precision", async () => {
    const [btc] = (await adapter().getHistory({ assetId: "btc-usdt", timeframeId: "1d", limit: 1 })) as [Candle];
    const [sol] = (await adapter().getHistory({ assetId: "sol-usdt", timeframeId: "1d", limit: 1 })) as [Candle];
    expect(btc.close).toBeGreaterThan(10_000);
    expect(sol.close).toBeLessThan(1_000);
    expect(Number.isInteger(Math.round(sol.close * 1000))).toBe(true);
  });

  it("updates the forming candle every tick and closes it when the interval ends", () => {
    const events: MarketDataEvent[] = [];
    const unsubscribe = adapter().subscribe({ assetId: "btc-usdt", timeframeId: "1m" }, (event) => events.push(event));

    now += 1_000;
    vi.advanceTimersByTime(1_000);
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(events.map((event) => event.candle.status)).toEqual(["forming", "forming"]);
    const formingStart = events[0]!.candle.timestamp;
    expect(events[1]!.candle.timestamp).toBe(formingStart);
    expect(events[1]!.candle.high).toBeGreaterThanOrEqual(events[0]!.candle.high);

    now = formingStart + 60_000 + 500;
    vi.advanceTimersByTime(1_000);
    const [closed, next] = events.slice(2);
    expect(closed?.candle).toMatchObject({ timestamp: formingStart, status: "closed" });
    expect(next?.candle).toMatchObject({ timestamp: formingStart + 60_000, status: "forming" });

    unsubscribe();
    vi.advanceTimersByTime(5_000);
    expect(events).toHaveLength(4);
  });

  it("shares one timer per feed and stops it when the last listener leaves", () => {
    const source = adapter();
    const a = source.subscribe({ assetId: "btc-usdt", timeframeId: "1m" }, () => {});
    const b = source.subscribe({ assetId: "btc-usdt", timeframeId: "1m" }, () => {});
    expect(vi.getTimerCount()).toBe(1);
    a();
    expect(vi.getTimerCount()).toBe(1);
    b();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports unknown assets, unsupported timeframes and missing demo data", async () => {
    const codeOf = (promise: Promise<unknown>) => promise.catch((error: MarketDataError) => error.code);
    await expect(codeOf(adapter().getHistory({ assetId: "doge-usdt", timeframeId: "1m" }))).resolves.toBe("UNKNOWN_ASSET");
    // @ts-expect-error: simulating an id that arrived from a URL
    await expect(codeOf(adapter().getHistory({ assetId: "btc-usdt", timeframeId: "2h" }))).resolves.toBe("UNSUPPORTED_TIMEFRAME");
    const empty = new DemoMarketDataAdapter({ assets: developmentAssets, markets: {} });
    await expect(codeOf(empty.getHistory({ assetId: "btc-usdt", timeframeId: "1m" }))).resolves.toBe("UNAVAILABLE");
    expect(() => adapter().subscribe({ assetId: "doge-usdt", timeframeId: "1m" }, () => {})).toThrow(MarketDataError);
  });
});
