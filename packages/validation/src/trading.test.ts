import { describe, expect, it } from "vitest";
import { assetConfigSchema, chartTypeSchema, payoutBpsSchema, terminalModeSchema, timeframeConfigSchema } from "./trading.ts";

const asset = {
  id: "btc-usdt",
  symbol: "BTC/USDT",
  displayName: "Bitcoin",
  category: "crypto",
  quoteCurrency: "USDT",
  status: "open",
  tradingEnabled: false,
  pricePrecision: 2,
};

describe("assetConfigSchema", () => {
  it("accepts a complete asset", () => {
    expect(assetConfigSchema.parse(asset)).toEqual(asset);
  });

  it.each([
    ["id with spaces", { id: "btc usdt" }],
    ["symbol without a quote", { symbol: "BTC" }],
    ["unknown category", { category: "nft" }],
    ["fractional precision", { pricePrecision: 1.5 }],
    ["unknown key", { payout: 90 }],
  ])("rejects %s", (_, change) => {
    expect(assetConfigSchema.safeParse({ ...asset, ...change }).success).toBe(false);
  });
});

describe("timeframeConfigSchema", () => {
  it("accepts known ids and rejects others", () => {
    const timeframe = { id: "5m", label: "5m", description: "5 minutes", durationMs: 300_000, enabled: true };
    expect(timeframeConfigSchema.safeParse(timeframe).success).toBe(true);
    expect(timeframeConfigSchema.safeParse({ ...timeframe, id: "2h" }).success).toBe(false);
    expect(timeframeConfigSchema.safeParse({ ...timeframe, durationMs: 0 }).success).toBe(false);
  });
});

describe("chart configuration", () => {
  it("knows the three chart types and two modes", () => {
    expect(chartTypeSchema.options).toEqual(["candles", "line", "bars"]);
    expect(terminalModeSchema.safeParse("expert").success).toBe(false);
  });

  it("keeps payouts in whole basis points between 0 and 100%", () => {
    expect(payoutBpsSchema.safeParse(8300).success).toBe(true);
    expect(payoutBpsSchema.safeParse(83.5).success).toBe(false);
    expect(payoutBpsSchema.safeParse(10_001).success).toBe(false);
  });
});
