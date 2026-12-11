import { describe, expect, it } from "vitest";
import {
  binanceHistoricalTradesSchema,
  binanceServerTimeSchema,
  binanceStreamEnvelopeSchema,
  marketCandlesQuerySchema,
  marketStreamClientMessageSchema,
  normalizedTradeSchema,
} from "./market-data.ts";

const trade = {
  assetId: "btc-usdt",
  providerId: "binance-spot",
  providerSymbol: "BTCUSDT",
  tradeId: "12345",
  price: "50123.45",
  quantity: "0.001",
  exchangeTime: 1,
  eventTime: 2,
  receivedAt: 3,
  processedAt: 4,
  clockOffsetMs: -12,
};

describe("market-data schemas", () => {
  it("accepts a canonical normalized trade, with unknown quantity allowed", () => {
    expect(normalizedTradeSchema.safeParse(trade).success).toBe(true);
    expect(normalizedTradeSchema.safeParse({ ...trade, quantity: null }).success).toBe(true);
    expect(normalizedTradeSchema.safeParse({ ...trade, clockOffsetMs: null }).success).toBe(true);
    expect(normalizedTradeSchema.safeParse({ ...trade, clockOffsetMs: 1.5 }).success).toBe(false);
    expect(normalizedTradeSchema.safeParse({ ...trade, clockOffsetMs: undefined }).success).toBe(false);
  });

  it("rejects non-canonical, zero or float prices, unknown assets and extra fields", () => {
    for (const bad of [
      { ...trade, price: "50123.450" },
      { ...trade, price: "0" },
      { ...trade, price: 50123.45 },
      { ...trade, quantity: "1.0" },
      { ...trade, assetId: "xrp-usdt" },
      { ...trade, tradeId: "01" },
      { ...trade, extra: true },
    ]) {
      expect(normalizedTradeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("validates browser stream messages strictly", () => {
    expect(marketStreamClientMessageSchema.safeParse({ op: "subscribe", assetId: "eth-usdt", intervalId: "5m" }).success).toBe(true);
    expect(marketStreamClientMessageSchema.safeParse({ op: "ping" }).success).toBe(true);
    expect(marketStreamClientMessageSchema.safeParse({ op: "subscribe", assetId: "eth-usdt", intervalId: "2m" }).success).toBe(false);
    expect(marketStreamClientMessageSchema.safeParse({ op: "subscribe", assetId: "eth-usdt", intervalId: "5m", all: true }).success).toBe(false);
    expect(marketStreamClientMessageSchema.safeParse({ op: "drop-table" }).success).toBe(false);
  });

  it("bounds the candle history query", () => {
    expect(marketCandlesQuerySchema.parse({ interval: "1m" })).toEqual({ interval: "1m", limit: 500 });
    expect(marketCandlesQuerySchema.parse({ interval: "1h", limit: "1000", before: "5" })).toEqual({ interval: "1h", limit: 1000, before: 5 });
    expect(marketCandlesQuerySchema.safeParse({ interval: "1m", limit: "1001" }).success).toBe(false);
  });

  it("parses the combined-stream envelope without trusting its payload", () => {
    expect(binanceStreamEnvelopeSchema.safeParse({ stream: "btcusdt@trade", data: { anything: 1 } }).success).toBe(true);
    expect(binanceStreamEnvelopeSchema.safeParse({ data: {} }).success).toBe(false);
  });

  it("accepts trades without a provider event time (REST history), never a missing one", () => {
    expect(normalizedTradeSchema.safeParse({ ...trade, eventTime: null }).success).toBe(true);
    expect(normalizedTradeSchema.safeParse({ ...trade, eventTime: undefined }).success).toBe(false);
  });

  it("requires lossless (string) ids in REST history and exact decimal strings", () => {
    const row = { id: "9007199254740993", price: "81709.98000000", qty: "0.01378000", quoteQty: "1125.96352440", time: 1792306477232, isBuyerMaker: false, isBestMatch: true };
    expect(binanceHistoricalTradesSchema.safeParse([row]).success).toBe(true);
    expect(binanceHistoricalTradesSchema.safeParse([]).success).toBe(true);
    for (const bad of [{ ...row, id: 9007199254740992 }, { ...row, id: "01" }, { ...row, price: 81709.98 }, { ...row, qty: "1e-8" }, { ...row, time: -1 }]) {
      expect(binanceHistoricalTradesSchema.safeParse([bad]).success, JSON.stringify(bad)).toBe(false);
    }
    expect(binanceServerTimeSchema.safeParse({ serverTime: 1792306477232 }).success).toBe(true);
    expect(binanceServerTimeSchema.safeParse({ serverTime: "1" }).success).toBe(false);
  });
});
