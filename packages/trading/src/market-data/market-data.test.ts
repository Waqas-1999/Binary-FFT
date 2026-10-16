import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { developmentAssets } from "../assets.ts";
import { bucketStart, findTimeframe, timeframes } from "../timeframes.ts";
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
    expect(candle).toEqual({ timestamp: 0, open: 10.13, high: 10.2, low: 10.1, close: 10.2, volume: null, status: "historical" });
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

  describe("candle consistency", () => {
    const valid = (candle: Candle) => {
      expect(candle.high).toBeGreaterThanOrEqual(Math.max(candle.open, candle.close));
      expect(candle.low).toBeLessThanOrEqual(Math.min(candle.open, candle.close));
      expect(candle.high).toBeGreaterThanOrEqual(candle.low);
      expect(candle.volume).not.toBeNull();
      expect(candle.volume!).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(candle.volume)).toBe(true);
    };

    it.each(timeframes.map((timeframe) => [timeframe.id, timeframe.durationMs] as const))(
      "%s candles are valid and aligned to interval boundaries",
      async (timeframeId, durationMs) => {
        for (const assetId of ["btc-usdt", "sol-usdt"]) {
          const candles = await adapter().getHistory({ assetId, timeframeId, limit: 120 });
          candles.forEach((candle, index) => {
            valid(candle);
            expect(bucketStart(candle.timestamp, findTimeframe(timeframeId)!)).toBe(candle.timestamp);
            if (index > 0) expect(candle.timestamp - candles[index - 1]!.timestamp).toBe(durationMs);
          });
        }
      },
    );

    it.each([
      ["1m", "5m", 5],
      ["5m", "15m", 3],
      ["15m", "30m", 2],
      ["30m", "1h", 2],
      ["1h", "4h", 4],
      ["4h", "1d", 6],
      ["1d", "1w", 7],
    ] as const)("%s candles aggregate exactly into %s candles", async (small, large, ratio) => {
      // Two complete large candles, compared with their small constituents.
      const big = (await adapter().getHistory({ assetId: "eth-usdt", timeframeId: large, limit: 3 })).slice(0, 2);
      now = big[1]!.timestamp + findTimeframe(large)!.durationMs;
      const parts = await adapter().getHistory({ assetId: "eth-usdt", timeframeId: small, limit: 2 * ratio + 1 });
      big.forEach((candle, index) => {
        const children = parts.slice(index * ratio, (index + 1) * ratio);
        expect(children[0]!.timestamp).toBe(candle.timestamp);
        expect(children[0]!.open).toBe(candle.open);
        expect(children.at(-1)!.close).toBe(candle.close);
        expect(Math.max(...children.map((child) => child.high))).toBe(candle.high);
        expect(Math.min(...children.map((child) => child.low))).toBe(candle.low);
        expect(children.reduce((sum, child) => sum + child.volume!, 0)).toBe(candle.volume);
      });
    });

    it.each(["1m", "1h", "1w"] as const)(
      "a %s candle only widens while forming and closes exactly as later history shows it",
      async (timeframeId) => {
        const timeframe = findTimeframe(timeframeId)!;
        const end = bucketStart(start, timeframe) + timeframe.durationMs;
        const observations: Candle[] = [];
        // Look at the forming candle at many moments, including off-second times.
        for (let index = 1; index <= 40; index++) {
          now = end - timeframe.durationMs + Math.floor((timeframe.durationMs * index) / 41) + 437;
          observations.push((await adapter().getHistory({ assetId: "btc-usdt", timeframeId, limit: 1 }))[0]!);
        }
        now = end + timeframe.durationMs * 3;
        const history = await adapter().getHistory({ assetId: "btc-usdt", timeframeId, limit: 5 });
        const closed = history.find((candle) => candle.timestamp === end - timeframe.durationMs)!;

        observations.forEach((seen, index) => {
          expect(seen.status).toBe("forming");
          expect(seen.open).toBe(closed.open);
          expect(closed.high).toBeGreaterThanOrEqual(seen.high);
          expect(closed.low).toBeLessThanOrEqual(seen.low);
          if (index > 0) {
            expect(seen.high).toBeGreaterThanOrEqual(observations[index - 1]!.high);
            expect(seen.low).toBeLessThanOrEqual(observations[index - 1]!.low);
            expect(seen.volume!).toBeGreaterThanOrEqual(observations[index - 1]!.volume!);
          }
        });
      },
    );

    it("emits closed candles identical to history, and never changes earlier candles", async () => {
      const source = adapter();
      const before = await source.getHistory({ assetId: "sol-usdt", timeframeId: "1m", limit: 10 });
      const events: MarketDataEvent[] = [];
      const unsubscribe = source.subscribe({ assetId: "sol-usdt", timeframeId: "1m" }, (event) => events.push(event));
      for (let index = 0; index < 90; index++) {
        now += 1_000;
        vi.advanceTimersByTime(1_000);
      }
      unsubscribe();

      const closed = events.filter((event) => event.candle.status === "closed").map((event) => event.candle);
      expect(closed.length).toBeGreaterThan(0);
      const after = await source.getHistory({ assetId: "sol-usdt", timeframeId: "1m", limit: 12 });
      for (const candle of closed) {
        expect(after.find((item) => item.timestamp === candle.timestamp)).toEqual({ ...candle, status: "historical" });
      }
      // Candles that were already history are untouched by the live feed.
      before.slice(0, -1).forEach((candle) => {
        expect(after.find((item) => item.timestamp === candle.timestamp)).toEqual(candle);
      });
    });

    it("moves the price once a second, the same on every interval", async () => {
      const closes = await Promise.all(
        timeframes.map(async ({ id }) => (await adapter().getHistory({ assetId: "btc-usdt", timeframeId: id, limit: 1 }))[0]!.close),
      );
      expect(new Set(closes).size).toBe(1);
      const first = closes[0];
      now += 400; // same second
      expect((await adapter().getHistory({ assetId: "btc-usdt", timeframeId: "1m", limit: 1 }))[0]!.close).toBe(first);
    });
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
