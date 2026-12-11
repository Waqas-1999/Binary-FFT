import { binanceTradeMessageSchema, marketDataThresholdsSchema, normalizedTradeSchema } from "@repo/validation";
import { describe, expect, it } from "vitest";
import {
  abandonGap,
  acknowledgeViolation,
  assessRestHistory,
  buildCandle,
  correctCandle,
  createAggregator,
  finalizeDue,
  formingCandles,
  ingestTrade,
  intervalBounds,
  openGaps,
  quietReconcileDue,
  rollUp,
  toChartCandle,
  type AggregatorState,
} from "./aggregation.ts";
import { normalizeBinanceTrade, type BinanceTradeMessage } from "./binance.ts";
import { estimateClock, estimateProviderNow } from "./clock.ts";
import { defaultMarketDataThresholds, findProviderInstrument, type NormalizedTrade, type RestTradePage } from "./contracts.ts";
import { addDecimal, canonicalDecimal, compareDecimal, medianDecimal, outsideBand } from "./decimal.ts";
import { assessOutlier, emptyOutlierWindow, initialFeedStatus, isFeedCurrent, symbolActivity, transitionFeed, type FeedEvent } from "./feed-health.ts";
import { classifyRestFailure, recordRecoveryFailure, recordRecoverySuccess, recoveryDue, retryDelayMs, startRecovery, type RecoveryTask } from "./recovery.ts";

const T0 = Date.UTC(2026, 9, 19, 12, 0, 0); // a Monday, 12:00:00.000 UTC
const minute = 60_000;
const thresholds = defaultMarketDataThresholds;

function trade(id: number, time: number, price: string, quantity: string | null = "1"): NormalizedTrade {
  return {
    assetId: "btc-usdt",
    providerId: "binance-spot",
    providerSymbol: "BTCUSDT",
    tradeId: String(id),
    // Normalized trades are canonical decimals by contract (the provider normalizer guarantees it).
    price: canonicalDecimal(price),
    quantity: quantity === null ? null : canonicalDecimal(quantity),
    exchangeTime: time,
    eventTime: time + 1,
    receivedAt: time + 20,
    processedAt: time + 21,
    clockOffsetMs: -5,
  };
}

function feed(trades: NormalizedTrade[], state: AggregatorState = createAggregator("btc-usdt", "binance-spot")) {
  const outcomes: string[] = [];
  for (const entry of trades) {
    const result = ingestTrade(state, entry);
    state = result.state;
    outcomes.push(result.outcome);
  }
  return { state, outcomes };
}

/** Fails a fresh task until it is exhausted. */
function exhaust(task: RecoveryTask, now: number): RecoveryTask {
  while (task.status !== "exhausted") task = recordRecoveryFailure(task, now, "HTTP 503", thresholds);
  return task;
}

/** An operator decision, as the API builds one after authorizing the operator. */
const operator = (decidedAt: number) => ({ operatorUserId: "0190a000-0000-7000-8000-000000000001", reason: "Reviewed against provider history", decidedAt });

const page = (fromId: number, trades: NormalizedTrade[], limit = thresholds.restPageLimit): RestTradePage => ({ requestedFromId: String(fromId), limit, trades });

describe("decimal arithmetic", () => {
  it("is exact where binary floating point is not", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(addDecimal("0.1", "0.2")).toBe("0.3");
    expect(addDecimal("50123.45000000", "0.00000001")).toBe("50123.45000001");
    expect(addDecimal("99999999999999999999.9", "0.1")).toBe("100000000000000000000");
  });

  it("canonicalizes and compares without precision loss", () => {
    expect(canonicalDecimal("00.5".replace(/^0/, ""))).toBe("0.5");
    expect(canonicalDecimal("50123.4500")).toBe("50123.45");
    expect(canonicalDecimal("0.00000000")).toBe("0");
    expect(compareDecimal("9007199254740993.1", "9007199254740993.01")).toBe(1);
    expect(() => canonicalDecimal("-1")).toThrow();
    expect(() => canonicalDecimal("1e5")).toThrow();
    expect(() => canonicalDecimal("NaN")).toThrow();
  });

  it("checks outlier bands and medians exactly", () => {
    expect(outsideBand("105", "100", 500)).toBe(false); // exactly 5%
    expect(outsideBand("105.00000001", "100", 500)).toBe(true);
    expect(outsideBand("94.9", "100", 500)).toBe(true);
    expect(medianDecimal(["3", "1", "2", "10"])).toBe("2");
    expect(medianDecimal([])).toBeNull();
  });
});

describe("interval boundaries (UTC)", () => {
  it("puts the boundary millisecond in the next interval", () => {
    expect(intervalBounds(T0 - 1, "1m")).toEqual({ openTime: T0 - minute, closeTime: T0 });
    expect(intervalBounds(T0, "1m")).toEqual({ openTime: T0, closeTime: T0 + minute });
    expect(intervalBounds(T0 + 1, "1m").openTime).toBe(T0);
    expect(intervalBounds(T0 + 7 * minute, "5m").openTime).toBe(T0 + 5 * minute);
    expect(intervalBounds(T0 + 59 * minute, "4h").openTime).toBe(Date.UTC(2026, 9, 19, 12));
  });

  it("starts days at 00:00 UTC and weeks on Monday 00:00 UTC", () => {
    expect(intervalBounds(T0, "1d").openTime).toBe(Date.UTC(2026, 9, 19));
    const sunday = Date.UTC(2026, 9, 25, 23, 59, 59, 999);
    expect(new Date(intervalBounds(sunday, "1w").openTime).toISOString()).toBe("2026-10-19T00:00:00.000Z");
    expect(new Date(intervalBounds(Date.UTC(2026, 9, 26), "1w").openTime).toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(new Date(intervalBounds(0, "1w").openTime).getUTCDay()).toBe(1);
  });
});

describe("trade-agg-v1 candle building", () => {
  it("builds OHLCV from trades with exact decimals, marking the first (seed) candle partial", () => {
    const { state } = feed([
      trade(1, T0 + 1_000, "100.10", "0.1"),
      trade(2, T0 + 2_000, "101.20", "0.2"),
      trade(3, T0 + 3_000, "99.90", "0.3"),
      trade(4, T0 + 4_000, "100.50", "0.4"),
      trade(5, T0 + minute, "100.60", "1"),
    ]);
    const [first, second] = formingCandles(state);
    expect(first).toMatchObject({
      open: "100.1",
      high: "101.2",
      low: "99.9",
      close: "100.5",
      volume: "1",
      tradeCount: 4,
      firstTradeId: "1",
      lastTradeId: "4",
      quality: "partial",
      methodology: "trade-agg-v1",
      providerId: "binance-spot",
      status: "forming",
    });
    expect(second).toMatchObject({ openTime: T0 + minute, open: "100.6", quality: "complete" });
  });

  it("orders open and close by exchange time then id, whatever the arrival order", () => {
    const inOrder = [trade(1, T0 + 1_000, "10"), trade(2, T0 + 2_000, "11"), trade(3, T0 + 2_000, "12"), trade(4, T0 + 3_000, "13")];
    const shuffled = [inOrder[0]!, inOrder[3]!, inOrder[2]!, inOrder[1]!];
    const a = formingCandles(feed(inOrder).state)[0]!;
    const b = formingCandles(feed(shuffled).state)[0]!;
    expect(b).toEqual(a);
    expect(a).toMatchObject({ open: "10", close: "13", tradeCount: 4 });
  });

  it("ignores duplicate trade ids", () => {
    const { state, outcomes } = feed([trade(1, T0 + 1, "10"), trade(2, T0 + 2, "11"), trade(2, T0 + 2, "11"), trade(1, T0 + 1, "10")]);
    expect(outcomes).toEqual(["accepted", "accepted", "duplicate", "duplicate"]);
    expect(formingCandles(state)[0]!.tradeCount).toBe(2);
  });

  it("keeps volume unknown when any quantity is unknown, never zero", () => {
    const { state } = feed([trade(1, T0 + 1, "10", "2"), trade(2, T0 + 2, "11", null), trade(3, T0 + 3, "12", "3")]);
    expect(formingCandles(state)[0]!.volume).toBeNull();
    expect(toChartCandle(formingCandles(state)[0]!, 2).volume).toBeNull();
  });

  it("creates no candle for a minute without trades", () => {
    const { state } = feed([trade(1, T0 + 1, "10"), trade(2, T0 + 3 * minute + 1, "11")]);
    expect(formingCandles(state).map((candle) => candle.openTime)).toEqual([T0, T0 + 3 * minute]);
  });

  it("rejects trades for another asset and ids from before ingestion started", () => {
    const { outcomes } = feed([trade(10, T0 + 1, "10"), { ...trade(11, T0 + 2, "10"), assetId: "eth-usdt" }, trade(9, T0 + 3, "10")]);
    expect(outcomes).toEqual(["accepted", "foreign", "before-start"]);
  });
});

describe("finalization by completeness watermark", () => {
  it("finalizes only once a contiguous trade reaches the boundary, with evidence", () => {
    let { state } = feed([trade(1, T0 + 1, "10"), trade(2, T0 + minute - 1, "11")]);
    expect(finalizeDue(state).finalized).toEqual([]);
    state = feed([trade(3, T0 + minute, "12")], state).state; // exactly on the boundary: next candle
    const result = finalizeDue(state);
    expect(result.finalized.map((candle) => [candle.openTime, candle.status, candle.tradeCount])).toEqual([[T0, "final", 2]]);
    expect(result.records).toEqual([
      { assetId: "btc-usdt", openTime: T0, closeTime: T0 + minute, evidence: { method: "boundary-trade", throughTradeId: "3", boundaryTime: T0 + minute } },
    ]);
    expect(result.state.finalizedThrough).toBe(T0 + minute);
  });

  it("delayed bursts: no amount of waiting finalizes, and a burst arriving out of order still completes correctly", () => {
    const { state } = feed([trade(1, T0 + 1_000, "10")]);
    // Wall-clock time has no input: finalizeDue is the same an hour later.
    expect(finalizeDue(state).finalized).toEqual([]);
    // The delayed burst arrives newest first, including the boundary trade.
    const burst = [trade(5, T0 + minute + 2, "14"), trade(4, T0 + 50_000, "9"), trade(3, T0 + 40_000, "13"), trade(2, T0 + 30_000, "12")];
    let partial = feed(burst.slice(0, 2), state).state;
    expect(finalizeDue(partial).finalized).toEqual([]); // ids 2-3 still missing
    partial = feed(burst.slice(2), partial).state;
    const { finalized } = finalizeDue(partial);
    expect(finalized[0]).toMatchObject({ tradeCount: 4, open: "10", close: "9", high: "13", low: "9" });
  });

  it("an unresolved gap blocks finalization of every candle it could touch, then recovery unblocks it", () => {
    const { state } = feed([trade(1, T0 + 1_000, "10"), trade(2, T0 + 10_000, "10"), trade(5, T0 + 2 * minute + 10_000, "12")]);
    expect(openGaps(state)).toEqual([{ fromId: "3", toId: "4", afterTime: T0 + 10_000, beforeTime: T0 + 2 * minute + 10_000 }]);
    expect(finalizeDue(state).finalized).toEqual([]);

    const recovered = feed([trade(4, T0 + minute + 50_000, "9"), trade(3, T0 + 20_000, "11")], state).state;
    expect(openGaps(recovered)).toEqual([]);
    const done = finalizeDue(recovered);
    expect(done.finalized.map((candle) => [candle.openTime, candle.quality])).toEqual([[T0, "partial"], [T0 + minute, "complete"]]);
  });

  it("finalizes candles the watermark has passed even with a gap above it", () => {
    const { state } = feed([trade(1, T0 + 1, "10"), trade(2, T0 + 2 * minute + 1, "10"), trade(9, T0 + 3 * minute + 1, "10")]);
    expect(finalizeDue(state).finalized.map((candle) => candle.openTime)).toEqual([T0]);
  });

  it("detects a time-order violation, blocks the candles it could affect, and needs an operator acknowledgement", () => {
    const { state } = feed([trade(1, T0 + 1_000, "10"), trade(2, T0 + minute + 5_000, "10"), trade(3, T0 + 30_000, "11")]);
    expect(state.violations).toEqual([
      {
        id: "time-order:3:2",
        violation: { kind: "time-order", tradeId: "3", exchangeTime: T0 + 30_000, neighbourId: "2", neighbourTime: T0 + minute + 5_000, detectedAt: T0 + 30_021 },
        scope: { fromTime: T0 + 30_000, toTime: T0 + minute + 5_000 },
        requiresThroughId: "3",
        status: "open",
        acknowledgements: [],
        resolution: null,
      },
    ]);
    expect(finalizeDue(state).finalized).toEqual([]);
    const acknowledged = acknowledgeViolation(state, "time-order:3:2", operator(T0 + 2 * minute));
    // Ids 1-3 are all accounted for, so the acknowledgement resolves it.
    expect(acknowledged.violations[0]).toMatchObject({ status: "resolved", resolution: { basis: "acknowledged-and-accounted" } });
    expect(finalizeDue(acknowledged).finalized.map((candle) => candle.tradeCount)).toEqual([2]);
  });

  it("detects time-order violations against higher ids received ahead of a gap", () => {
    const { state } = feed([trade(1, T0 + 1_000, "10"), trade(4, T0 + 5_000, "10"), trade(3, T0 + 9_000, "10")]);
    expect(state.violations.map((entry) => [entry.violation.kind, entry.violation.kind === "time-order" && entry.violation.neighbourId])).toEqual([["time-order", "4"]]);
  });
});

describe("gap recovery: bounded retries, then explicit abandonment", () => {
  it("backs off exponentially with a cap, and exhausts after the configured attempts", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((attempt) => retryDelayMs(attempt, thresholds))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    let task = startRecovery({ kind: "gap", fromId: "3", toId: "4" }, 0);
    expect(recoveryDue(task, 0)).toBe(true);
    task = recordRecoveryFailure(task, 0, "timeout", thresholds);
    expect(task).toMatchObject({ status: "waiting", attempts: 1, nextAttemptAt: 1_000 });
    expect(recoveryDue(task, 999)).toBe(false);
    expect(recoveryDue(task, 1_000)).toBe(true);
    task = exhaust(task, 2_000);
    expect(task).toMatchObject({ status: "exhausted", attempts: thresholds.recoveryMaxAttempts, lastError: "HTTP 503", finishedAt: 2_000 });
    expect(recoveryDue(task, 1e12)).toBe(false);
    expect(() => recordRecoveryFailure(task, 3_000, "again", thresholds)).toThrow();
    expect(recordRecoverySuccess(startRecovery({ kind: "gap", fromId: "1", toId: "1" }, 0), 5).status).toBe("succeeded");
  });

  it("refuses to abandon a gap whose recovery isn't exhausted", () => {
    const { state } = feed([trade(1, T0 + 1, "10"), trade(5, T0 + 2, "10")]);
    const task = recordRecoveryFailure(startRecovery({ kind: "gap", fromId: "2", toId: "4" }, 0), 0, "timeout", thresholds);
    expect(() => abandonGap(state, task, operator(10))).toThrow();
    expect(() => abandonGap(state, exhaust(startRecovery({ kind: "quiet", closeTime: T0 + minute }, 0), 0), operator(10))).toThrow();
  });

  it("after exhausted retries, an operator abandons explicitly: candles marked gap, decision kept, later arrivals late", () => {
    const { state } = feed([trade(1, T0 + 1_000, "10"), trade(2, T0 + minute + 5_000, "10"), trade(6, T0 + minute + 30_000, "11"), trade(7, T0 + 2 * minute, "11")]);
    expect(finalizeDue(state).finalized.map((candle) => candle.openTime)).toEqual([T0]);
    const task = exhaust(startRecovery({ kind: "gap", fromId: "3", toId: "5" }, T0 + 3 * minute), T0 + 4 * minute);
    const abandoned = abandonGap(finalizeDue(state).state, task, operator(T0 + 4 * minute));
    expect(abandoned.abandoned).toEqual([
      { fromId: "3", toId: "5", afterTime: T0 + minute + 5_000, beforeTime: T0 + minute + 30_000, attempts: 5, lastError: "HTTP 503", abandonedAt: T0 + 4 * minute, decidedBy: operator(T0 + 4 * minute) },
    ]);
    expect(openGaps(abandoned)).toEqual([]);
    const { finalized, records, state: after } = finalizeDue(abandoned);
    expect(finalized.map((candle) => [candle.openTime, candle.quality])).toEqual([[T0 + minute, "gap"]]);
    expect(records[0]!.evidence).toMatchObject({ method: "boundary-trade", throughTradeId: "7" });
    expect(ingestTrade(after, trade(4, T0 + minute + 10_000, "10")).outcome).toBe("late");
  });
});

describe("quiet market: provisional timeout, then REST history", () => {
  const quietState = () => feed([trade(1, T0 + 1_000, "10"), trade(2, T0 + 20_000, "11")]).state;
  const closeTime = T0 + minute;

  it("treats the timeout as provisional: nothing is finalized, it only requests history", () => {
    const state = quietState();
    expect(quietReconcileDue(state, closeTime + thresholds.quietReconcileAfterMs - 1, thresholds)).toBeNull();
    expect(quietReconcileDue(state, closeTime + thresholds.quietReconcileAfterMs, thresholds)).toEqual({ openTime: T0, closeTime, fromId: "3" });
    expect(finalizeDue(state).finalized).toEqual([]);
    // Unsynced clock (null provider time) or an open gap: no request.
    expect(quietReconcileDue(state, null, thresholds)).toBeNull();
    expect(quietReconcileDue(feed([trade(9, T0 + 30_000, "1")], state).state, closeTime + 1e6, thresholds)).toBeNull();
  });

  it("finalizes from REST only via a boundary trade found in contiguous history", () => {
    const state = quietState();
    const restTrades = [trade(3, T0 + 50_000, "12"), trade(4, closeTime + 3_000, "13")];
    const assessed = assessRestHistory("3", closeTime, [page(3, restTrades)], thresholds, 0);
    expect(assessed).toEqual({ kind: "boundary", trades: restTrades });
    const after = feed(assessed.kind === "boundary" ? assessed.trades : [], state).state;
    const { finalized, records } = finalizeDue(after);
    expect(finalized[0]).toMatchObject({ tradeCount: 3, close: "12" });
    expect(records[0]!.evidence.method).toBe("boundary-trade");
  });

  it("never finalizes on empty or short pages, however many agree", () => {
    let state = quietState();
    let task = startRecovery({ kind: "quiet", closeTime }, closeTime + 35_000);
    for (let read = 0; read < 10 && task.status !== "exhausted"; read++) {
      const assessed = assessRestHistory("3", closeTime, [page(3, [])], thresholds, 0);
      expect(assessed).toEqual({ kind: "no-boundary", trades: [] });
      task = recordRecoveryFailure(task, closeTime + 40_000 + read * 30_000, "no boundary trade", thresholds);
    }
    // A short page with trades: ingest them, still provisional.
    const partial = assessRestHistory("3", closeTime, [page(3, [trade(3, T0 + 40_000, "12")])], thresholds, 0);
    expect(partial.kind).toBe("no-boundary");
    state = feed(partial.kind === "no-boundary" ? partial.trades : [], state).state;
    expect(task.status).toBe("exhausted");
    expect(finalizeDue(state).finalized).toEqual([]);
    expect(formingCandles(state)[0]).toMatchObject({ status: "forming", tradeCount: 3 });
    // A boundary trade arriving later still finalizes it normally.
    expect(finalizeDue(feed([trade(4, closeTime + 200_000, "1")], state).state).finalized).toHaveLength(1);
  });

  it("paginates: verified Binance shape (inclusive fromId, ascending, joined pages, empty page past the tip)", () => {
    const small = { ...thresholds, restPageLimit: 2, restMaxPages: 3 };
    const first = page(3, [trade(3, T0 + 30_000, "1"), trade(4, T0 + 31_000, "1")], 2);
    expect(assessRestHistory("3", closeTime, [first], small, 0)).toEqual({ kind: "continue", fromId: "5" });
    // Exact page boundary: the full page ended at the tip, the next page is empty.
    expect(assessRestHistory("3", closeTime, [first, page(5, [], 2)], small, 0)).toMatchObject({ kind: "no-boundary" });
    const second = page(5, [trade(5, T0 + 32_000, "1"), trade(6, T0 + 33_000, "1")], 2);
    const third = page(7, [trade(7, T0 + 34_000, "1"), trade(8, T0 + 35_000, "1")], 2);
    expect(assessRestHistory("3", closeTime, [first, second, third], small, 0)).toMatchObject({ kind: "incomplete" });
  });

  it("rejects inconsistent history: wrong start, skipped ids, time reversal, over-limit, pages after a short page, clamped limits", () => {
    const cases: RestTradePage[][] = [
      [page(4, [])],
      [page(3, [trade(3, T0 + 30_000, "1"), trade(5, T0 + 31_000, "1")])],
      [page(3, [trade(3, T0 + 31_000, "1"), trade(4, T0 + 30_000, "1")])],
      [page(3, [trade(3, T0 + 30_000, "1"), trade(4, T0 + 31_000, "1")], 1)],
      [page(3, [trade(3, T0 + 30_000, "1")]), page(4, [])],
      // Binance returns 1 000 trades for limit=1001 with status 200: that page would look short.
      [page(3, [trade(3, T0 + 30_000, "1")], 1_001)],
    ];
    for (const pages of cases) {
      expect(assessRestHistory("3", closeTime, pages, thresholds, 7), JSON.stringify(pages)).toMatchObject({ kind: "inconsistent", violation: { kind: "rest-inconsistent", detectedAt: 7 } });
    }
  });
});

describe("REST failure handling", () => {
  const http = (status: number, retryAfterSeconds: number | null = null, code: number | null = null) => ({ kind: "http" as const, status, retryAfterSeconds, code });

  it("classifies failures by the provider's documented HTTP semantics", () => {
    expect(classifyRestFailure({ kind: "timeout" }, thresholds)).toEqual({ retryable: true, minDelayMs: 0, error: "timeout", providerBlocked: false });
    expect(classifyRestFailure({ kind: "network" }, thresholds).retryable).toBe(true);
    expect(classifyRestFailure(http(429, 7), thresholds)).toMatchObject({ retryable: true, minDelayMs: 7_000, providerBlocked: false });
    expect(classifyRestFailure(http(429), thresholds).minDelayMs).toBe(thresholds.recoveryMaxDelayMs);
    expect(classifyRestFailure(http(418, 120), thresholds)).toMatchObject({ retryable: false, minDelayMs: 120_000, providerBlocked: true });
    expect(classifyRestFailure(http(403), thresholds)).toMatchObject({ retryable: false, providerBlocked: true });
    expect(classifyRestFailure(http(503), thresholds)).toMatchObject({ retryable: true, error: "HTTP 503" });
    expect(classifyRestFailure(http(400, null, -1100), thresholds)).toMatchObject({ retryable: false, error: "HTTP 400 (-1100)" });
  });

  it("honours Retry-After over a shorter backoff", () => {
    const task = startRecovery({ kind: "gap", fromId: "3", toId: "4" }, 0);
    const failed = recordRecoveryFailure(task, 0, "HTTP 429", thresholds, classifyRestFailure(http(429, 12), thresholds));
    expect(failed).toMatchObject({ status: "waiting", nextAttemptAt: 12_000 });
    expect(recordRecoveryFailure(task, 0, "HTTP 429", thresholds, classifyRestFailure(http(429, 0), thresholds)).nextAttemptAt).toBe(1_000);
  });

  it("exhausts at once on non-retryable failures, so a ban or a bad request is never hammered", () => {
    const task = startRecovery({ kind: "gap", fromId: "3", toId: "4" }, 0);
    for (const failure of [http(418, 120), http(403), http(400, null, -1121)]) {
      expect(recordRecoveryFailure(task, 5, "x", thresholds, classifyRestFailure(failure, thresholds))).toMatchObject({ status: "exhausted", attempts: 1 });
    }
  });

  it("bounds the requests of a recovery that keeps failing", () => {
    // Simulated provider: every request times out or returns 5xx/429. Count what a driver loop would send.
    const responses = [{ kind: "timeout" as const }, http(503), http(429, 2), { kind: "network" as const }];
    let task = startRecovery({ kind: "gap", fromId: "3", toId: "4" }, 0);
    let now = 0;
    let requests = 0;
    const waits: number[] = [];
    while (task.status !== "exhausted" && requests < 1_000) {
      if (!recoveryDue(task, now)) {
        now = task.nextAttemptAt;
        continue;
      }
      requests++;
      const failure = classifyRestFailure(responses[requests % responses.length]!, thresholds);
      const before = now;
      task = recordRecoveryFailure(task, now, failure.error, thresholds, failure);
      if (task.status === "waiting") waits.push(task.nextAttemptAt - before);
    }
    expect(requests).toBe(thresholds.recoveryMaxAttempts);
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]); // the 429 (Retry-After 2 s) coincides with its 2 s backoff
    expect(task).toMatchObject({ status: "exhausted", attempts: 5 });
  });
});

describe("late trades and corrections", () => {
  it("reports trades for final candles as late without changing them; corrections are new audited revisions", () => {
    const base = [trade(1, T0 + 1, "10"), trade(2, T0 + 2, "11"), trade(3, T0 + minute + 1, "12")];
    const { finalized, state: after } = finalizeDue(feed(base).state);
    const finalCandle = finalized[0]!;
    // A new id whose exchange time falls in the final minute: the provider broke time order.
    const lateTrade = trade(4, T0 + 30_000, "8");
    const late = ingestTrade(after, lateTrade);
    expect(late.outcome).toBe("late");
    expect(late.state.violations.map((entry) => entry.violation.kind)).toEqual(["time-order"]);
    expect(late.state.forming).toEqual(after.forming);

    const correction = correctCandle(finalCandle, [base[0]!, base[1]!, lateTrade], "late-trades", operator(T0 + 5 * minute));
    expect(correction).toMatchObject({ fromRevision: 1, toRevision: 2, reason: "late-trades", previous: finalCandle, authorizedBy: operator(T0 + 5 * minute), tradeIds: ["1", "2", "4"], correctedAt: T0 + 5 * minute });
    expect(correction.next).toMatchObject({ low: "8", tradeCount: 3, revision: 2, status: "final" });
    expect(() => correctCandle({ ...finalCandle, status: "forming" }, base.slice(0, 2), "late-trades", operator(0))).toThrow();
  });

  it("buildCandle matches incremental aggregation and refuses mixed intervals", () => {
    const trades = [trade(1, T0 + 3, "10", "0.5"), trade(2, T0 + 4, "12", "0.25"), trade(3, T0 + 5, "9", "0.25")];
    const incremental = formingCandles(feed(trades).state)[0]!;
    expect({ ...buildCandle(trades), quality: "partial" }).toEqual(incremental);
    expect(() => buildCandle([trade(1, T0, "1"), trade(2, T0 + minute, "1")])).toThrow();
  });
});

describe("roll-up to longer intervals", () => {
  const minutes = () => {
    // Trades in minutes 0-6; the minute-6 trade is the boundary for minutes 0-5.
    const trades = [0, 1, 2, 3, 4, 5, 6].map((index) => trade(index + 1, T0 + index * minute + 1, String(100 + index), "1"));
    const result = finalizeDue(feed(trades).state);
    return { ...result, finalized: result.finalized };
  };

  it("aggregates 1-minute candles deterministically", () => {
    const { finalized, state } = minutes();
    expect(state.finalizedThrough).toBe(T0 + 6 * minute);
    const fives = rollUp(finalized, "5m", state.finalizedThrough);
    expect(fives).toHaveLength(2);
    expect(fives[0]).toMatchObject({ intervalId: "5m", openTime: T0, open: "100", close: "104", high: "104", low: "100", volume: "5", tradeCount: 5, quality: "partial", status: "final" });
    // The second 5m interval hasn't ended (finalized through T0+6m), so it is still forming.
    expect(fives[1]).toMatchObject({ openTime: T0 + 5 * minute, status: "forming", tradeCount: 1 });
    expect(rollUp([...finalized].reverse(), "5m", state.finalizedThrough)).toEqual(fives);
  });

  it("keeps a rolled candle forming until its whole interval is final, and unknown volume unknown", () => {
    const { finalized } = minutes();
    const partial = rollUp(finalized, "5m", T0 + 6 * minute);
    expect(partial[1]!.status).toBe("forming");
    const withUnknown = rollUp([{ ...finalized[0]!, volume: null }, ...finalized.slice(1)], "5m", T0 + 10 * minute);
    expect(withUnknown[0]!.volume).toBeNull();
  });
});

describe("feed health state machine", () => {
  const run = (events: FeedEvent[]) => events.reduce((status, event) => transitionFeed(status, event, thresholds), initialFeedStatus("btc-usdt", "binance-spot", 0));

  it("goes connecting → live → stale (5s) → unavailable (30s) on connection silence, and back on the next trade", () => {
    expect(run([]).state).toBe("connecting");
    const live = run([{ type: "connected", at: 10 }, { type: "trade", receivedAt: 100, tradeTime: 90 }]);
    expect(live).toMatchObject({ state: "live", lastReceivedAt: 100, lastTradeTime: 90, lastConnectionActivityAt: 100 });
    expect(isFeedCurrent(live)).toBe(true);
    expect(transitionFeed(live, { type: "tick", now: 100 + 4_999 }, thresholds).state).toBe("live");
    const stale = transitionFeed(live, { type: "tick", now: 100 + 5_000 }, thresholds);
    expect(stale).toMatchObject({ state: "stale", reason: "no-updates", since: 5_100 });
    expect(isFeedCurrent(stale)).toBe(false);
    const unavailable = transitionFeed(stale, { type: "tick", now: 100 + 30_000 }, thresholds);
    expect(unavailable).toMatchObject({ state: "unavailable", reason: "no-updates" });
    expect(transitionFeed(unavailable, { type: "trade", receivedAt: 40_000, tradeTime: 39_990 }, thresholds).state).toBe("live");
  });

  it("separates connection health from symbol inactivity: a quiet symbol on a busy connection stays live", () => {
    let status = run([{ type: "trade", receivedAt: 0, tradeTime: 0 }]);
    for (let at = 1_000; at <= 60_000; at += 1_000) {
      status = transitionFeed(status, { type: "activity", at }, thresholds);
      status = transitionFeed(status, { type: "tick", now: at }, thresholds);
    }
    expect(status.state).toBe("live");
    expect(symbolActivity(status, 60_000, thresholds)).toEqual({ lastTradeAgeMs: 60_000, inactive: true });
    expect(symbolActivity(status, 14_999, thresholds)).toEqual({ lastTradeAgeMs: 14_999, inactive: false });
    expect(symbolActivity(run([]), 1_000, thresholds)).toEqual({ lastTradeAgeMs: null, inactive: false });
  });

  it("connection activity revives a stale feed only if the asset has a price; it never makes connecting live", () => {
    const stale = transitionFeed(run([{ type: "trade", receivedAt: 0, tradeTime: 0 }]), { type: "tick", now: 6_000 }, thresholds);
    expect(transitionFeed(stale, { type: "activity", at: 6_500 }, thresholds).state).toBe("live");
    expect(run([{ type: "connected", at: 1 }, { type: "activity", at: 2 }]).state).toBe("connecting");
  });

  it("uses configurable thresholds", () => {
    const custom = { ...thresholds, staleAfterMs: 1_000, unavailableAfterMs: 2_000 };
    const live = transitionFeed(initialFeedStatus("btc-usdt", "binance-spot", 0), { type: "trade", receivedAt: 0, tradeTime: 0 }, custom);
    expect(transitionFeed(live, { type: "tick", now: 1_000 }, custom).state).toBe("stale");
    expect(transitionFeed(live, { type: "tick", now: 2_000 }, custom).state).toBe("unavailable");
  });

  it("disconnect → reconnect goes through recovering, and trades during recovery don't claim live", () => {
    const status = run([
      { type: "trade", receivedAt: 100, tradeTime: 100 },
      { type: "disconnected", at: 200 },
      { type: "connecting", at: 1_200 },
      { type: "connected", at: 1_500 },
      { type: "trade", receivedAt: 1_600, tradeTime: 1_590 },
      { type: "activity", at: 1_700 },
    ]);
    expect(status).toMatchObject({ state: "recovering", lastReceivedAt: 1_600, lastConnectionActivityAt: 1_700 });
    expect(transitionFeed(status, { type: "recovered", at: 2_000 }, thresholds).state).toBe("live");
  });

  it("says unavailable when disconnected or connecting for longer than the unavailable threshold", () => {
    const disconnected = run([{ type: "trade", receivedAt: 0, tradeTime: 0 }, { type: "disconnected", at: 10 }]);
    expect(transitionFeed(disconnected, { type: "tick", now: 30_010 }, thresholds)).toMatchObject({ state: "unavailable", reason: "provider-disconnect" });
    expect(run([{ type: "tick", now: 30_000 }]).state).toBe("unavailable");
  });

  it("keeps anomaly, circuit-open and disabled sticky until their own clearing event", () => {
    const anomalous = run([{ type: "trade", receivedAt: 0, tradeTime: 0 }, { type: "anomaly", at: 5 }]);
    expect(transitionFeed(anomalous, { type: "trade", receivedAt: 10, tradeTime: 10 }, thresholds)).toMatchObject({ state: "unavailable", reason: "anomaly" });
    expect(transitionFeed(anomalous, { type: "activity", at: 10 }, thresholds)).toMatchObject({ state: "unavailable", reason: "anomaly" });
    expect(transitionFeed(anomalous, { type: "anomaly-cleared", at: 20 }, thresholds).state).toBe("stale");

    const circuit = run([{ type: "circuit-open", at: 5 }]);
    expect(transitionFeed(circuit, { type: "trade", receivedAt: 6, tradeTime: 6 }, thresholds).state).toBe("unavailable");
    expect(transitionFeed(circuit, { type: "connected", at: 7 }, thresholds).state).toBe("connecting");

    const disabled = run([{ type: "disabled", at: 1 }, { type: "connected", at: 2 }, { type: "trade", receivedAt: 3, tradeTime: 3 }]);
    expect(disabled).toMatchObject({ state: "unavailable", reason: "disabled" });
  });

  it("flags outliers against the recent median and raises an anomaly after a run", () => {
    const settings = { ...thresholds, outlierRunToUnavailable: 3 };
    let window = emptyOutlierWindow;
    for (const [index, price] of ["100", "100.5", "99.8"].entries()) window = assessOutlier(window, { time: index, price }, settings).window;
    const normal = assessOutlier(window, { time: 10, price: "104" }, settings);
    expect(normal.outlier).toBe(false);
    let result = assessOutlier(normal.window, { time: 11, price: "200" }, settings);
    expect(result).toMatchObject({ outlier: true, anomaly: false });
    result = assessOutlier(result.window, { time: 12, price: "201" }, settings);
    result = assessOutlier(result.window, { time: 13, price: "202" }, settings);
    expect(result.anomaly).toBe(true);
    expect(assessOutlier(result.window, { time: 14, price: "100.2" }, settings).window.run).toBe(0);
  });
});

describe("clock monitoring", () => {
  it("estimates the offset from the shortest round trip and grades it", () => {
    const samples = [
      { sentAt: 1_000, receivedAt: 1_400, serverTime: 1_500 }, // rtt 400
      { sentAt: 2_000, receivedAt: 2_040, serverTime: 2_120 }, // rtt 40: offset +100, ±20
    ];
    expect(estimateClock(samples, 3_000, thresholds)).toEqual({ state: "synced", offsetMs: 100, uncertaintyMs: 20, sampledAt: 2_040 });
    expect(estimateClock([{ sentAt: 0, receivedAt: 20, serverTime: 510 }], 100, thresholds).state).toBe("drifting");
    expect(estimateClock([{ sentAt: 0, receivedAt: 20, serverTime: 5_000 }], 100, thresholds).state).toBe("unsynced");
    // Measured on the development machine (Checkpoint 2.1): rtt 404 ms, provider ~530 ms ahead.
    expect(estimateClock([{ sentAt: 10_000, receivedAt: 10_404, serverTime: 10_732 }], 10_500, thresholds)).toEqual({ state: "drifting", offsetMs: 530, uncertaintyMs: 202, sampledAt: 10_404 });
    expect(estimateClock(samples, 2_040 + thresholds.clockSampleMaxAgeMs + 1, thresholds).state).toBe("unknown");
  });

  it("gives a provider time only when synced", () => {
    const synced = estimateClock([{ sentAt: 0, receivedAt: 20, serverTime: 60 }], 100, thresholds);
    expect(estimateProviderNow(1_000, synced)).toBe(1_050);
    expect(estimateProviderNow(1_000, estimateClock([], 100, thresholds))).toBeNull();
    expect(estimateProviderNow(1_000, estimateClock([{ sentAt: 0, receivedAt: 20, serverTime: 5_000 }], 100, thresholds))).toBeNull();
  });
});

describe("Binance boundary: validation then normalization", () => {
  const message: BinanceTradeMessage = { e: "trade", E: T0 + 5, s: "BTCUSDT", t: 12345, p: "50123.45000000", q: "0.00100000", T: T0 + 3, m: true };

  it("validates and normalizes a documented trade message, keeping every time and the clock offset separate", () => {
    const parsed = binanceTradeMessageSchema.parse({ ...message, M: true, extra: "ignored" });
    const result = normalizeBinanceTrade(parsed, T0 + 40, T0 + 41, -7);
    expect(result).toEqual({
      ok: true,
      trade: {
        assetId: "btc-usdt",
        providerId: "binance-spot",
        providerSymbol: "BTCUSDT",
        tradeId: "12345",
        price: "50123.45",
        quantity: "0.001",
        exchangeTime: T0 + 3,
        eventTime: T0 + 5,
        receivedAt: T0 + 40,
        processedAt: T0 + 41,
        clockOffsetMs: -7,
      },
    });
    expect(normalizedTradeSchema.safeParse(result.ok && result.trade).success).toBe(true);
  });

  it("rejects malformed messages at the schema", () => {
    for (const bad of [
      { ...message, p: 50123.45 },
      { ...message, p: "-1" },
      { ...message, p: "1e3" },
      { ...message, q: "" },
      { ...message, T: -1 },
      { ...message, T: 1.5 },
      { ...message, e: "aggTrade" },
      { ...message, t: "12a" },
      { ...message, s: "btcusdt" },
      { e: "trade" },
      null,
      "not an object",
    ]) {
      expect(binanceTradeMessageSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses unknown symbols and zero prices instead of substituting", () => {
    expect(normalizeBinanceTrade({ ...message, s: "BTCUSD" }, 0, 0, null)).toEqual({ ok: false, reason: "unknown-symbol" });
    expect(normalizeBinanceTrade({ ...message, p: "0.000" }, 0, 0, null)).toEqual({ ok: false, reason: "invalid-price" });
    expect(findProviderInstrument("binance-spot", "BTCUSDC")).toBeUndefined();
  });

  it("keeps big trade ids exact", () => {
    const result = normalizeBinanceTrade({ ...message, t: "90071992547409931" }, 0, 0, null);
    expect(result.ok && result.trade.tradeId).toBe("90071992547409931");
  });

  it("validates thresholds: defaults pass, cross-field rules hold, removed keys and clamped page limits are refused", () => {
    expect(marketDataThresholdsSchema.safeParse(defaultMarketDataThresholds).success).toBe(true);
    for (const bad of [
      { staleAfterMs: 30_000, unavailableAfterMs: 5_000 },
      { restPageLimit: 1_001 },
      { restQuietConfirmations: 2 },
      { recoveryBaseDelayMs: 60_000, recoveryMaxDelayMs: 30_000 },
      { clockOffsetWarnMs: 2_000, clockOffsetMaxMs: 1_000 },
      { finalizeGraceMs: 2_000 },
    ]) {
      expect(marketDataThresholdsSchema.safeParse({ ...defaultMarketDataThresholds, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
