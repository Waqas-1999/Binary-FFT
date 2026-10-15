import { assetConfigSchema, timeframeConfigSchema, tradeDurationConfigSchema } from "@repo/validation";
import { describe, expect, it } from "vitest";
import { developmentAssets, findAsset, searchAssets } from "./assets.ts";
import { chartTypes, defaultChartType, isChartType, isTerminalMode } from "./chart-options.ts";
import { bucketStart, defaultTimeframeId, findTimeframe, timeframes } from "./timeframes.ts";
import {
  calculatePayout,
  developmentPayoutQuote,
  formatPercentBps,
  parseAmountToMinor,
  tradeDurations,
} from "./trade-options.ts";

describe("timeframes", () => {
  it("are valid, unique and ordered shortest first", () => {
    timeframes.forEach((timeframe) => timeframeConfigSchema.parse(timeframe));
    expect(timeframes.map((timeframe) => timeframe.id)).toEqual(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]);
    const durations = timeframes.map((timeframe) => timeframe.durationMs);
    expect([...durations].sort((a, b) => a - b)).toEqual(durations);
  });

  it("resolves only known ids", () => {
    expect(findTimeframe(defaultTimeframeId)?.durationMs).toBe(60_000);
    expect(findTimeframe("2h")).toBeUndefined();
    expect(findTimeframe(null)).toBeUndefined();
  });

  it("aligns intervals to UTC boundaries, with weeks starting on Monday", () => {
    const time = Date.UTC(2026, 9, 15, 13, 47, 12); // Thursday
    expect(bucketStart(time, findTimeframe("15m")!)).toBe(Date.UTC(2026, 9, 15, 13, 45));
    expect(bucketStart(time, findTimeframe("4h")!)).toBe(Date.UTC(2026, 9, 15, 12));
    expect(bucketStart(time, findTimeframe("1d")!)).toBe(Date.UTC(2026, 9, 15));
    expect(bucketStart(time, findTimeframe("1w")!)).toBe(Date.UTC(2026, 9, 12));
  });
});

describe("assets", () => {
  it("development fixtures are valid and unique", () => {
    developmentAssets.forEach((asset) => assetConfigSchema.parse(asset));
    expect(new Set(developmentAssets.map((asset) => asset.id)).size).toBe(developmentAssets.length);
  });

  it("cannot be traded yet", () => {
    expect(developmentAssets.every((asset) => !asset.tradingEnabled)).toBe(true);
  });

  it("are searchable by symbol, name and loose spelling", () => {
    expect(searchAssets(developmentAssets, "eth").map((asset) => asset.id)).toEqual(["eth-usdt"]);
    expect(searchAssets(developmentAssets, "Sol usdt").map((asset) => asset.id)).toEqual(["sol-usdt"]);
    expect(searchAssets(developmentAssets, "bitcoin").map((asset) => asset.id)).toEqual(["btc-usdt"]);
    expect(searchAssets(developmentAssets, "  ")).toHaveLength(developmentAssets.length);
    expect(searchAssets(developmentAssets, "doge")).toEqual([]);
    expect(findAsset(developmentAssets, "nope")).toBeUndefined();
  });
});

describe("chart options", () => {
  it("default to candles and validate ids", () => {
    expect(defaultChartType).toBe("candles");
    expect(chartTypes.map((type) => type.label)).toEqual(["Candles", "Line", "Bars"]);
    expect(isChartType("area")).toBe(false);
    expect(isTerminalMode("advanced")).toBe(true);
    expect(isTerminalMode("pro")).toBe(false);
  });
});

describe("trade options", () => {
  it("durations are valid and independent of chart timeframes", () => {
    tradeDurations.forEach((duration) => tradeDurationConfigSchema.parse(duration));
    expect(tradeDurations.map((duration) => duration.id)).toContain("30s");
  });

  it("calculate payout exactly in cents", () => {
    expect(calculatePayout(1_000, 8_300)).toEqual({ stakeMinor: 1_000, profitMinor: 830, returnMinor: 1_830 });
    // 0.83 * 333 = 276.39 cents, rounded down.
    expect(calculatePayout(333, 8_300)).toEqual({ stakeMinor: 333, profitMinor: 276, returnMinor: 609 });
    expect(() => calculatePayout(10.5, 8_300)).toThrow(RangeError);
  });

  it("parse typed amounts without floating point", () => {
    expect(parseAmountToMinor("10")).toBe(1_000);
    expect(parseAmountToMinor("0.1")).toBe(10);
    expect(parseAmountToMinor("19.99")).toBe(1_999);
    expect(parseAmountToMinor("1.234")).toBeNull();
    expect(parseAmountToMinor("abc")).toBeNull();
    expect(parseAmountToMinor("")).toBeNull();
  });

  it("mark the development payout as such", () => {
    expect(developmentPayoutQuote("btc-usdt", "1m")).toMatchObject({ payoutBps: 8_300, source: "development" });
    expect(formatPercentBps(8_300)).toBe("83%");
    expect(formatPercentBps(8_350)).toBe("83.50%");
  });
});
