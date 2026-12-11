import { instrumentDefinitionSchema, normalizedQuoteSchema, providerCapabilitiesSchema } from "@repo/validation";
import { describe, expect, it } from "vitest";
import { acknowledgeViolation, finalizeDue, formingCandles, openGaps, recordViolation, resolveConflict, unresolvedViolations } from "./aggregation.ts";
import { normalizeBinanceTrade, quoteJsonIntegerField } from "./binance.ts";
import { binanceSpotCapabilities, capabilityProblems, requireCapability, UnsupportedCapabilityError, type ProviderCapabilities } from "./capabilities.ts";
import type { ClockEstimate } from "./clock.ts";
import { defaultMarketDataThresholds, providerInstruments, type MarketDataProvider, type NormalizedTrade, type ProviderInstrument, type RestResult, type RestTradePage } from "./contracts.ts";
import { addDecimal, midpointDecimal } from "./decimal.ts";
import { InMemoryIngestionStore, InstrumentIngestor, ProviderIngestion, StaleIngestionStateError, type InstrumentKey } from "./ingestion.ts";
import { findInstrument, instrumentDefinitions, instrumentProblems, isCustomerDisplayAllowed, resolveProviderSymbol } from "./instruments.ts";
import { assessQuoteSequence, quoteFreshness, quoteMidpoint, quoteProblem } from "./quotes.ts";
import { binanceRateBudgetConfig, budgetCap, InMemoryRateBudget, type RateBudgetConfig } from "./rate-budget.ts";
import type { RestFailure } from "./recovery.ts";

const T0 = Date.UTC(2026, 9, 19, 12, 0, 0);
const minute = 60_000;
const thresholds = defaultMarketDataThresholds;
const btc = providerInstruments.find((entry) => entry.providerSymbol === "BTCUSDT")!;
const eth = providerInstruments.find((entry) => entry.providerSymbol === "ETHUSDT")!;
const key: InstrumentKey = { providerId: "binance-spot", providerSymbol: "BTCUSDT", assetId: "btc-usdt" };
const operator = (decidedAt: number) => ({ operatorUserId: "0190a000-0000-7000-8000-000000000001", reason: "Reviewed against provider history", decidedAt });
const synced: ClockEstimate = { state: "synced", offsetMs: 0, uncertaintyMs: 20, sampledAt: T0 };
const drifting: ClockEstimate = { state: "drifting", offsetMs: 530, uncertaintyMs: 202, sampledAt: T0 };

function trade(id: number | string, time: number, price = "100", quantity: string | null = "1", symbol = "BTCUSDT"): NormalizedTrade {
  const instrument = providerInstruments.find((entry) => entry.providerSymbol === symbol)!;
  return { assetId: instrument.assetId, providerId: "binance-spot", providerSymbol: symbol, tradeId: String(id), price, quantity, exchangeTime: time, eventTime: time + 1, receivedAt: time + 20, processedAt: time + 21, clockOffsetMs: -5 };
}

/**
 * A scripted provider. History is the provider's truth; `failures` are returned (in order) before any
 * history is served. Pages follow the verified Binance contract: inclusive fromId, ascending, at most `limit`.
 */
class FakeProvider implements MarketDataProvider {
  readonly id = "binance-spot" as const;
  readonly tradePageWeight = 25;
  readonly history = new Map<string, NormalizedTrade[]>();
  readonly failures: RestFailure[] = [];
  readonly calls: Array<{ symbol: string; fromId: string; limit: number }> = [];
  usedWeightHeader: number | null = null;

  constructor(readonly capabilities: ProviderCapabilities = binanceSpotCapabilities) {}

  start(): void {}
  async stop(): Promise<void> {}

  addHistory(...trades: NormalizedTrade[]): void {
    for (const entry of trades) {
      const list = this.history.get(entry.providerSymbol) ?? [];
      list.push(entry);
      list.sort((a, b) => (BigInt(a.tradeId) < BigInt(b.tradeId) ? -1 : 1));
      this.history.set(entry.providerSymbol, list);
    }
  }

  async fetchTradePage(instrument: ProviderInstrument, fromId: string, limit: number): Promise<RestResult<RestTradePage>> {
    this.calls.push({ symbol: instrument.providerSymbol, fromId, limit });
    const failure = this.failures.shift();
    if (failure) return { ok: false, failure, usedWeight: this.usedWeightHeader };
    const trades = (this.history.get(instrument.providerSymbol) ?? []).filter((entry) => BigInt(entry.tradeId) >= BigInt(fromId)).slice(0, limit);
    return { ok: true, value: { requestedFromId: fromId, limit, trades: trades.map((entry) => ({ ...entry, eventTime: null })) }, usedWeight: this.usedWeightHeader };
  }

  async sampleClock(): Promise<RestResult<{ sentAt: number; receivedAt: number; serverTime: number }>> {
    return { ok: true, value: { sentAt: 0, receivedAt: 20, serverTime: 10 }, usedWeight: null };
  }
}

async function setup(options: { provider?: FakeProvider; store?: InMemoryIngestionStore; budget?: InMemoryRateBudget; clock?: ClockEstimate; instruments?: ProviderInstrument[] } = {}) {
  const provider = options.provider ?? new FakeProvider();
  const store = options.store ?? new InMemoryIngestionStore();
  const budget = options.budget ?? new InMemoryRateBudget(binanceRateBudgetConfig);
  const ingestion = await ProviderIngestion.open({ provider, instruments: options.instruments ?? [btc], store, budget, thresholds, clock: () => options.clock ?? synced }, T0);
  const stream = (...trades: NormalizedTrade[]) => {
    for (const entry of trades) ingestion.handle({ type: "trade", trade: entry });
  };
  return { provider, store, budget, ingestion, stream, btc: () => ingestion.instrument("BTCUSDT") };
}

const finals = (store: InMemoryIngestionStore) => [...store.candles.values()].map(({ candle }) => [candle.openTime, candle.tradeCount, candle.quality, candle.revision]);

describe("provider capabilities", () => {
  it("declares what Binance actually implements, validated and coherent", () => {
    expect(providerCapabilitiesSchema.safeParse(binanceSpotCapabilities).success).toBe(true);
    expect(capabilityProblems(binanceSpotCapabilities)).toEqual([]);
    expect(binanceSpotCapabilities).toMatchObject({ streamingTrades: true, historicalTrades: true, streamingQuotes: false, historicalQuotes: false, historicalCandles: false, marketSessions: false });
  });

  it("rejects contradictory declarations", () => {
    const quoteOnly: ProviderCapabilities = { ...binanceSpotCapabilities, streamingTrades: false, streamingQuotes: true, historicalTrades: false, sequenceIds: "monotonic", recoverableSequenceGaps: true, reconnectRecovery: false, volume: true };
    expect(capabilityProblems(quoteOnly)).toEqual(["gap recovery needs contiguous sequence ids", "gap recovery needs history", "volume needs trades; quotes have no volume"]);
    expect(capabilityProblems({ ...quoteOnly, streamingQuotes: false })).toContain("streams neither trades nor quotes");
    expect(providerCapabilitiesSchema.safeParse({ ...binanceSpotCapabilities, sequenceIds: "sometimes" }).success).toBe(false);
  });

  it("refuses unsupported operations instead of assuming them", () => {
    expect(() => requireCapability("binance-spot", binanceSpotCapabilities, "historicalCandles")).toThrow(UnsupportedCapabilityError);
    expect(() => requireCapability("binance-spot", binanceSpotCapabilities, "historicalTrades")).not.toThrow();
  });

  it("does not open a trade ingestion for a provider without streaming trades", async () => {
    await expect(setup({ provider: new FakeProvider({ ...binanceSpotCapabilities, streamingTrades: false, streamingQuotes: true }) })).rejects.toThrow(UnsupportedCapabilityError);
  });

  it("without trade history, gaps are reported and their tasks exhaust; nothing is fetched", async () => {
    const provider = new FakeProvider({ ...binanceSpotCapabilities, historicalTrades: false, recoverableSequenceGaps: false, reconnectRecovery: false });
    const { stream, ingestion, btc: get } = await setup({ provider });
    stream(trade(1, T0 + 1_000), trade(5, T0 + minute + 1));
    await ingestion.tick(T0 + 2 * minute);
    expect(provider.calls).toEqual([]);
    expect(get().state.tasks[0]).toMatchObject({ status: "exhausted", lastError: "provider has no trade history" });
    expect(openGaps(get().state.aggregator)).toHaveLength(1);
  });
});

describe("instrument metadata and provider-symbol mapping", () => {
  it("describes instruments without crypto assumptions, validated", () => {
    for (const instrument of instrumentDefinitions) {
      expect(instrumentDefinitionSchema.safeParse(instrument).success, instrument.id).toBe(true);
      expect(instrumentProblems(instrument)).toEqual([]);
      expect(isCustomerDisplayAllowed(instrument)).toBe(false);
    }
    // Any asset class fits the same model.
    const index = { id: "btc-usdt" as const, displaySymbol: "US500", assetClass: "index" as const, baseCurrency: null, quoteCurrency: null, pricePrecision: 1, quantityPrecision: null, tickSize: "0.1", session: { kind: "scheduled" as const, timezone: "America/New_York", calendarId: "us-equities" }, availability: "disabled" as const };
    expect(instrumentDefinitionSchema.safeParse(index).success).toBe(true);
    expect(instrumentProblems({ ...index, tickSize: "0.05" })).toEqual(["tick size is finer than the price precision"]);
    expect(instrumentProblems({ ...findInstrument("btc-usdt")!, tickSize: "0" })).toEqual(["tick size must be positive"]);
  });

  it("maps provider symbols exactly: no spelling-based matching, quote currency checked, no duplicates", () => {
    expect(resolveProviderSymbol("binance-spot", "BTCUSDT", "trade")?.instrument.displaySymbol).toBe("BTC/USDT");
    for (const symbol of ["btcusdt", "BTC/USDT", "BTCUSD", "XBTUSDT"]) expect(resolveProviderSymbol("binance-spot", symbol, "trade")).toBeUndefined();
    expect(resolveProviderSymbol("binance-spot", "BTCUSDT", "quote")).toBeUndefined();
    const usd = { ...btc, providerSymbol: "BTCUSD", quoteCurrency: "USD" };
    expect(instrumentProblems(findInstrument("btc-usdt")!, [...providerInstruments, usd])).toEqual(["BTCUSD quotes in USD, not USDT"]);
    expect(instrumentProblems(findInstrument("btc-usdt")!, [...providerInstruments, btc])).toEqual(["a provider symbol is mapped twice"]);
  });
});

describe("quote contract, kept separate from trades", () => {
  const quote = { assetId: "btc-usdt" as const, providerId: "binance-spot" as const, providerSymbol: "BTCUSDT", bid: "100.01", ask: "100.04", sequence: "7", providerTime: null, receivedAt: 1, processedAt: 2, clockOffsetMs: null };

  it("keeps bid, ask and an exact midpoint distinct; never a trade or volume", () => {
    expect(normalizedQuoteSchema.safeParse(quote).success).toBe(true);
    expect(quoteMidpoint(quote)).toBe("100.025");
    expect(midpointDecimal("0.1", "0.2")).toBe("0.15");
    expect(Object.keys(quote)).not.toContain("quantity");
    expect(Object.keys(quote)).not.toContain("tradeId");
    expect(normalizedQuoteSchema.safeParse({ ...quote, quantity: "1" }).success).toBe(false);
  });

  it("rejects crossed or non-positive quotes", () => {
    expect(quoteProblem(quote)).toBeNull();
    expect(quoteProblem({ bid: "100", ask: "100" })).toBeNull();
    expect(quoteProblem({ bid: "100.05", ask: "100.04" })).toBe("crossed");
    expect(quoteProblem({ bid: "0", ask: "1" })).toBe("non-positive");
  });

  it("assesses quote sequences without the trade-id recovery model", () => {
    expect(assessQuoteSequence(null, "5", "monotonic")).toBe("first");
    expect(assessQuoteSequence("5", "9", "monotonic")).toBe("next");
    expect(assessQuoteSequence("5", "9", "contiguous")).toBe("skipped");
    expect(assessQuoteSequence("5", "5", "monotonic")).toBe("duplicate");
    expect(assessQuoteSequence("5", "4", "monotonic")).toBe("regressed");
    expect(assessQuoteSequence("5", null, "monotonic")).toBe("unsequenced");
    expect(assessQuoteSequence("5", "6", "none")).toBe("unsequenced");
  });

  it("reports quote freshness separately", () => {
    expect(quoteFreshness(null, 10, thresholds)).toEqual({ ageMs: null, fresh: false });
    expect(quoteFreshness(1_000, 1_000 + thresholds.quoteStaleAfterMs - 1, thresholds).fresh).toBe(true);
    expect(quoteFreshness(1_000, 1_000 + thresholds.quoteStaleAfterMs, thresholds).fresh).toBe(false);
  });
});

describe("lossless ids and exact decimals", () => {
  it("keeps ids above 2^53 exact through raw JSON, where JSON.parse alone rounds them", () => {
    const raw = '{"stream":"btcusdt@trade","data":{"e":"trade","E":1,"s":"BTCUSDT","t":9007199254740993,"p":"0.10000000","q":"0.20000000","T":2,"m":true}}';
    expect(String((JSON.parse(raw) as { data: { t: number } }).data.t)).toBe("9007199254740992");
    const parsed = JSON.parse(quoteJsonIntegerField(raw, "t")) as { data: { t: string; T: number } };
    expect(parsed.data.t).toBe("9007199254740993");
    expect(parsed.data.T).toBe(2);
    expect(JSON.parse(quoteJsonIntegerField('[{"id":18446744073709551615,"time":5}]', "id"))).toEqual([{ id: "18446744073709551615", time: 5 }]);
  });

  it("refuses ids that already went through Number unsafely", () => {
    const message = { e: "trade" as const, E: 1, s: "BTCUSDT", t: 2 ** 53 + 2, p: "1", q: "1", T: 1, m: false };
    expect(normalizeBinanceTrade(message, 0, 0, null)).toEqual({ ok: false, reason: "unsafe-id" });
  });

  it("aggregates with exact decimals and lossless ids end to end", async () => {
    const { stream, ingestion, store } = await setup();
    const big = 9007199254740993n;
    stream(trade(String(big), T0 + 1_000, "0.1", "0.1"), trade(String(big + 1n), T0 + 2_000, "0.2", "0.2"), trade(String(big + 2n), T0 + minute, "0.3", "0.3"));
    await ingestion.tick(T0 + minute + 100);
    const [final] = [...store.candles.values()];
    expect(final!.candle).toMatchObject({ firstTradeId: "9007199254740993", lastTradeId: "9007199254740994", volume: addDecimal("0.1", "0.2"), high: "0.2" });
    expect(final!.candle.volume).toBe("0.3");
  });
});

describe("stream and REST observations take one path", () => {
  it("deduplicates identical stream/REST observations of a trade", async () => {
    const { provider, stream, ingestion, store, btc: get } = await setup();
    const trades = [1, 2, 3, 4, 5].map((id) => trade(id, T0 + id * 1_000));
    provider.addHistory(...trades);
    stream(trades[0]!, trades[4]!);
    await ingestion.tick(T0 + 10_000);
    // Recovery fetched 2-4; then the stream repeats 3 (e.g. after a reconnect).
    stream(trades[2]!);
    await ingestion.tick(T0 + 11_000);
    expect(store.trades.size).toBe(5);
    expect([...store.trades.values()].map((row) => row.source)).toEqual(["stream", "stream", "rest", "rest", "rest"]);
    expect(unresolvedViolations(get().state.aggregator)).toEqual([]);
    expect(formingCandles(get().state.aggregator)[0]!.tradeCount).toBe(5);
  });

  it("raises a critical violation for a conflicting observation and blocks the affected candle", async () => {
    const { provider, stream, ingestion, store, btc: get } = await setup();
    stream(trade(1, T0 + 1_000), trade(2, T0 + 30_000, "100"));
    await ingestion.tick(T0 + 31_000);
    // REST (or a replay) says trade 2 had another price.
    provider.addHistory(trade(2, T0 + 30_000, "101"));
    get().submit({ ...trade(2, T0 + 30_000, "101"), eventTime: null }, "rest");
    stream(trade(3, T0 + minute + 1));
    await ingestion.tick(T0 + minute + 100);
    const [violation] = unresolvedViolations(get().state.aggregator);
    expect(violation).toMatchObject({ id: "conflict:2:101:1:" + (T0 + 30_000), violation: { kind: "conflicting-observation", tradeId: "2", recorded: { price: "100" }, observed: { price: "101" }, observedSource: "rest" }, status: "open" });
    expect(finals(store)).toEqual([]);
    expect([...store.violations.values()].map((record) => record.violation.kind)).toEqual(["conflicting-observation"]);
    // The stored observation is never overwritten.
    expect(store.trades.get("binance-spot|BTCUSDT|2")!.trade.price).toBe("100");
  });

  it("detects conflicts within one batch too", async () => {
    const { stream, ingestion, btc: get } = await setup();
    stream(trade(1, T0 + 1_000), trade(2, T0 + 2_000, "100"), trade(2, T0 + 2_000, "100", "2"));
    await ingestion.tick(T0 + 3_000);
    expect(unresolvedViolations(get().state.aggregator).map((record) => record.violation.kind)).toEqual(["conflicting-observation"]);
  });
});

describe("integrity violations: acknowledgement never unblocks by itself", () => {
  it("a conflict stays blocking after acknowledgement; only an explicit operator resolution clears it", async () => {
    const { stream, ingestion, store, btc: get } = await setup();
    stream(trade(1, T0 + 1_000), trade(2, T0 + 2_000, "100"), trade(2, T0 + 2_000, "99"), trade(3, T0 + minute + 1));
    await ingestion.tick(T0 + minute + 100);
    const id = unresolvedViolations(get().state.aggregator)[0]!.id;
    await get().acknowledge(id, operator(T0 + 2 * minute));
    expect(get().state.aggregator.violations[0]).toMatchObject({ status: "acknowledged", acknowledgements: [operator(T0 + 2 * minute)] });
    expect(finals(store)).toEqual([]);
    await get().resolveConflict(id, operator(T0 + 3 * minute));
    expect(get().state.aggregator.violations[0]).toMatchObject({ status: "resolved", resolution: { basis: "operator-accepted-recorded" } });
    expect(finals(store)).toEqual([[T0, 2, "partial", 1]]);
    expect(store.decisions.map((entry) => entry.action)).toEqual(["acknowledge-violation", "resolve-conflict"]);
  });

  it("an acknowledged time-order violation stays blocking while the ids it needs are missing", () => {
    // Ids 1, 3 (earlier time than 1's), gap at 2.
    let state = finalizeDue(recordViolation(createState(), { kind: "time-order", tradeId: "5", exchangeTime: T0 + 1_000, neighbourId: "4", neighbourTime: T0 + 2_000, detectedAt: 0 })).state;
    state = acknowledgeViolation(state, "time-order:5:4", operator(1));
    expect(state.violations[0]!.status).toBe("acknowledged");
    expect(unresolvedViolations(state)).toHaveLength(1);
    expect(() => acknowledgeViolation(state, "nope", operator(1))).toThrow();
    expect(() => resolveConflict(state, "time-order:5:4", operator(1))).toThrow(/not a conflicting/);
  });

  it("acknowledging does not clear an unresolved gap", async () => {
    const { provider, stream, ingestion, btc: get } = await setup();
    provider.failures.push(...Array.from({ length: 10 }, () => ({ kind: "http" as const, status: 503, retryAfterSeconds: null, code: null })));
    stream(trade(1, T0 + 1_000), trade(2, T0 + 30_000), trade(1_000, T0 + 40_000), trade(999, T0 + 20_000));
    await ingestion.tick(T0 + 41_000);
    const violation = unresolvedViolations(get().state.aggregator)[0]!;
    await get().acknowledge(violation.id, operator(T0 + 42_000));
    expect(openGaps(get().state.aggregator)).toHaveLength(1);
    expect(unresolvedViolations(get().state.aggregator)).toHaveLength(1);
  });
});

function createState() {
  return finalizeDue({ assetId: "btc-usdt", providerId: "binance-spot", firstSeenId: "1", contiguousThroughId: "1", contiguousThroughTime: T0, ahead: [], abandoned: [], forming: {}, finalizedThrough: null, violations: [] }).state;
}

describe("sequence gaps, recovery, retries and exhaustion", () => {
  it("detects a gap, blocks every candle it could affect, recovers it through REST, then finalizes", async () => {
    const { provider, stream, ingestion, store, btc: get } = await setup();
    const all = [1, 2, 3, 4, 5, 6].map((id) => trade(id, T0 + (id - 1) * 20_000));
    provider.addHistory(...all);
    stream(all[0]!, all[1]!, all[5]!); // 3-5 missing; 6 is at T0+100s
    provider.failures.push({ kind: "timeout" });
    await ingestion.tick(T0 + 101_000);
    expect(openGaps(get().state.aggregator)).toHaveLength(1);
    expect(finals(store)).toEqual([]);
    expect(get().state.tasks[0]).toMatchObject({ id: "gap:3-5", status: "waiting", attempts: 1, lastError: "timeout" });
    await ingestion.tick(T0 + 101_500); // backoff not over
    expect(provider.calls).toHaveLength(1);
    await ingestion.tick(T0 + 102_000);
    expect(provider.calls.at(-1)).toEqual({ symbol: "BTCUSDT", fromId: "3", limit: 3 }); // only the missing ids
    expect(openGaps(get().state.aggregator)).toEqual([]);
    expect(get().state.tasks).toEqual([]);
    expect(finals(store)).toEqual([[T0, 3, "partial", 1]]);
    expect([...store.attempts.values()].map((attempt) => [attempt.attempt, attempt.outcome, attempt.error])).toEqual([[1, "failed", "timeout"], [2, "succeeded", null]]);
  });

  it("history not yet containing the ids is a failed attempt; exhaustion is visible and never abandons on its own", async () => {
    const { stream, ingestion, store, btc: get } = await setup();
    stream(trade(1, T0 + 1_000), trade(9, T0 + minute + 1));
    let now = T0 + minute + 100;
    for (let tick = 0; tick < 20; tick++, now += 31_000) await ingestion.tick(now);
    const [task] = get().state.tasks;
    expect(task).toMatchObject({ status: "exhausted", attempts: thresholds.recoveryMaxAttempts, lastError: "history does not yet contain the missing ids" });
    expect(openGaps(get().state.aggregator)).toHaveLength(1);
    expect(get().state.aggregator.abandoned).toEqual([]);
    expect(finals(store)).toEqual([]);
    const health = await ingestion.health(now);
    expect(health.instruments[0]).toMatchObject({ recoveryExhausted: 1, unresolvedGaps: 1 });
  });

  it("an operator can restart an exhausted task (new round) or abandon the gap (audited)", async () => {
    const { provider, stream, ingestion, store, btc: get } = await setup();
    provider.failures.push(...Array.from({ length: 5 }, () => ({ kind: "network" as const })));
    stream(trade(1, T0 + 1_000), trade(4, T0 + minute + 1));
    let now = T0 + minute + 100;
    for (let tick = 0; tick < 10; tick++, now += 31_000) await ingestion.tick(now);
    expect(get().state.tasks[0]!.status).toBe("exhausted");

    await get().restartRecovery("gap:2-3", operator(now));
    expect(get().state.tasks[0]).toMatchObject({ status: "due", round: 2, attempts: 0 });
    // Still unrecoverable (no history): exhausts again in round 2.
    for (let tick = 0; tick < 10; tick++, now += 31_000) await ingestion.tick(now);
    expect(get().state.tasks[0]).toMatchObject({ status: "exhausted", round: 2 });

    await get().abandonGap("gap:2-3", operator(now));
    expect(get().state.aggregator.abandoned[0]).toMatchObject({ fromId: "2", toId: "3", attempts: 5, decidedBy: operator(now) });
    // The missing ids lie between T0+1s and T0+60.001s, so the first candle is labelled gap, not complete.
    expect(finals(store)).toEqual([[T0, 1, "gap", 1]]);
    expect(store.decisions.map((entry) => entry.action)).toEqual(["restart-recovery", "abandon-gap"]);
  });

  it("classifies HTTP failures: 429 waits for Retry-After, 418/403 block the provider, 4xx stop, 5xx retry", async () => {
    const cases: Array<[RestFailure, Record<string, unknown>]> = [
      [{ kind: "http", status: 429, retryAfterSeconds: 20, code: null }, { status: "waiting", nextAttemptAt: T0 + minute + 100 + 20_000 }],
      [{ kind: "http", status: 418, retryAfterSeconds: 120, code: null }, { status: "exhausted", lastError: "HTTP 418" }],
      [{ kind: "http", status: 403, retryAfterSeconds: null, code: null }, { status: "exhausted", lastError: "HTTP 403" }],
      [{ kind: "http", status: 400, retryAfterSeconds: null, code: -1100 }, { status: "exhausted", lastError: "HTTP 400 (-1100)" }],
      [{ kind: "http", status: 502, retryAfterSeconds: null, code: null }, { status: "waiting", attempts: 1 }],
      [{ kind: "timeout" }, { status: "waiting", attempts: 1 }],
      [{ kind: "network" }, { status: "waiting", attempts: 1 }],
      [{ kind: "invalid-response" }, { status: "waiting", attempts: 1 }],
    ];
    for (const [failure, expected] of cases) {
      const provider = new FakeProvider();
      provider.failures.push(failure);
      const { stream, ingestion, budget, btc: get } = await setup({ provider });
      stream(trade(1, T0 + 1_000), trade(5, T0 + minute + 1));
      await ingestion.tick(T0 + minute + 100);
      expect(get().state.tasks[0], JSON.stringify(failure)).toMatchObject(expected);
      const status = await budget.status(T0 + minute + 100);
      if (failure.kind === "http" && failure.status === 418) expect(status).toMatchObject({ blockReason: "ip-banned", blockedUntil: T0 + minute + 100 + 120_000 });
      if (failure.kind === "http" && failure.status === 403) expect(status.blockReason).toBe("waf-blocked");
      if (failure.kind === "http" && failure.status === 429) expect(status.blockReason).toBe("rate-limited");
    }
  });

  it("once blocked (418/403), no task sends anything until an operator clears the block", async () => {
    const provider = new FakeProvider();
    provider.failures.push({ kind: "http", status: 418, retryAfterSeconds: 120, code: null });
    const { stream, ingestion, budget } = await setup({ provider, instruments: [btc, eth] });
    stream(trade(1, T0 + 1_000), trade(5, T0 + minute + 1), trade(1, T0 + 1_000, "10", "1", "ETHUSDT"), trade(5, T0 + minute + 1, "10", "1", "ETHUSDT"));
    for (let now = T0 + minute + 100; now < T0 + 30 * minute; now += 30_000) await ingestion.tick(now);
    expect(provider.calls).toHaveLength(1);
    await budget.clearBlock();
    await ingestion.tick(T0 + 31 * minute);
    expect(provider.calls.length).toBeGreaterThan(1);
  });
});

describe("shared rate budget", () => {
  const tiny: RateBudgetConfig = { limitPerWindow: 400, windowMs: minute, recoveryShare: 0.25, operationalShare: 0.15 };

  it("caps recovery below the provider limit and reserves operational headroom", async () => {
    const budget = new InMemoryRateBudget(tiny);
    expect(budgetCap(tiny, "recovery")).toBe(100);
    expect(budgetCap(tiny, "operational")).toBe(160);
    for (let index = 0; index < 4; index++) expect((await budget.acquire(25, "recovery", T0)).granted).toBe(true);
    expect(await budget.acquire(25, "recovery", T0)).toEqual({ granted: false, retryAt: T0 + minute, reason: "window-full" });
    expect((await budget.acquire(25, "operational", T0)).granted).toBe(true);
    expect((await budget.acquire(25, "recovery", T0 + minute)).granted).toBe(true);
  });

  it("trusts the provider's higher used-weight count", async () => {
    const budget = new InMemoryRateBudget(tiny);
    await budget.observeUsedWeight(90, T0);
    expect((await budget.acquire(25, "recovery", T0)).granted).toBe(false);
  });

  it("is shared: many gaps across instruments never exceed one budget per window, and denials are not attempts", async () => {
    const granted = new Map<number, number>();
    class CountingBudget extends InMemoryRateBudget {
      override async acquire(weight: number, purpose: "recovery" | "operational", now: number) {
        const grant = await super.acquire(weight, purpose, now);
        if (grant.granted) granted.set(Math.floor(now / minute), (granted.get(Math.floor(now / minute)) ?? 0) + weight);
        return grant;
      }
    }
    const provider = new FakeProvider();
    const { stream, ingestion, btc: get } = await setup({ provider, budget: new CountingBudget(tiny), instruments: [btc, eth] });
    // Six gaps on each of two instruments; history never has them, so every attempt fails and retries.
    for (const symbol of ["BTCUSDT", "ETHUSDT"]) for (let gap = 0; gap < 7; gap++) stream(trade(gap * 10 + 1, T0 + gap * 1_000, "1", "1", symbol));
    let now = T0 + 10_000;
    for (let tick = 0; tick < 300; tick++, now += 1_000) await ingestion.tick(now);
    expect(provider.calls.length).toBe([...granted.values()].reduce((sum, weight) => sum + weight, 0) / 25);
    expect(granted.size).toBeGreaterThan(1);
    for (const weight of granted.values()) expect(weight).toBeLessThanOrEqual(budgetCap(tiny, "recovery"));
    // Budget denials deferred tasks without spending their attempts.
    for (const task of get().state.tasks) expect(task.attempts).toBeLessThanOrEqual(thresholds.recoveryMaxAttempts);
    expect(provider.calls.length).toBeLessThan(12 * thresholds.recoveryMaxAttempts);
  });
});

describe("quiet market and boundary evidence", () => {
  it("empty REST pages never finalize a quiet candle; it stays provisional indefinitely", async () => {
    const { provider, stream, ingestion, store, btc: get } = await setup();
    stream(trade(1, T0 + 1_000), trade(2, T0 + 20_000));
    let now = T0 + minute;
    for (let tick = 0; tick < 60; tick++, now += 60_000) await ingestion.tick(now);
    expect(provider.calls.length).toBe(thresholds.recoveryMaxAttempts); // bounded: one exhausted quiet task
    expect(get().state.tasks[0]).toMatchObject({ id: `quiet:${T0 + minute}`, status: "exhausted", lastError: "no boundary trade in history" });
    expect(finals(store)).toEqual([]);
    expect(formingCandles(get().state.aggregator)[0]).toMatchObject({ status: "forming", tradeCount: 2 });
    // A real boundary trade, whenever it comes, finalizes normally.
    stream(trade(3, now));
    await ingestion.tick(now + 1);
    expect(finals(store)).toEqual([[T0, 2, "partial", 1]]);
  });

  it("finds a boundary trade over REST when the stream missed it", async () => {
    const { provider, stream, ingestion, store } = await setup();
    provider.addHistory(trade(3, T0 + minute + 5_000));
    stream(trade(1, T0 + 1_000), trade(2, T0 + 20_000));
    await ingestion.tick(T0 + minute + thresholds.quietReconcileAfterMs);
    expect(finals(store)).toEqual([[T0, 2, "partial", 1]]);
    expect(store.trades.get("binance-spot|BTCUSDT|3")!.source).toBe("rest");
  });

  it("does not reconcile quiet markets while the clock is not synced", async () => {
    const { provider, stream, ingestion } = await setup({ clock: drifting });
    stream(trade(1, T0 + 1_000));
    for (let now = T0 + minute; now < T0 + 10 * minute; now += 30_000) await ingestion.tick(now);
    expect(provider.calls).toEqual([]);
  });

  it("a delayed burst, newest first, can only delay finalization", async () => {
    const { stream, ingestion, store } = await setup();
    stream(trade(1, T0 + 1_000));
    await ingestion.tick(T0 + 10 * minute);
    stream(trade(5, T0 + minute + 2), trade(4, T0 + 50_000, "90"));
    await ingestion.tick(T0 + 10 * minute + 1);
    expect(finals(store)).toEqual([]);
    stream(trade(3, T0 + 40_000, "130"), trade(2, T0 + 30_000));
    await ingestion.tick(T0 + 10 * minute + 2);
    expect([...store.candles.values()][0]!.candle).toMatchObject({ tradeCount: 4, open: "100", close: "90", high: "130", low: "90" });
  });
});

describe("late trades and corrections", () => {
  it("a late trade never rewrites a final candle; it is stored and proposed for an audited correction", async () => {
    const { stream, ingestion, store } = await setup();
    stream(trade(1, T0 + 1_000), trade(2, T0 + minute + 1));
    await ingestion.tick(T0 + minute + 100);
    const before = [...store.candles.values()][0]!;
    stream(trade(3, T0 + 30_000, "50"));
    await ingestion.tick(T0 + minute + 200);
    expect([...store.candles.values()]).toEqual([before]);
    expect([...store.proposals.values()]).toEqual([{ id: "late:3", assetId: "btc-usdt", openTime: T0, tradeId: "3", source: "stream", detectedAt: T0 + 30_021, reason: "late-trade" }]);
    expect(store.trades.has("binance-spot|BTCUSDT|3")).toBe(true);
  });
});

describe("persistence, idempotency, restarts and crashes", () => {
  it("restarts from the committed snapshot and recovers what was missed while down", async () => {
    const store = new InMemoryIngestionStore();
    const provider = new FakeProvider();
    const all = Array.from({ length: 10 }, (_, index) => trade(index + 1, T0 + index * 10_000));
    provider.addHistory(...all);
    const first = await setup({ store, provider });
    first.stream(...all.slice(0, 4));
    await first.ingestion.tick(T0 + 40_000);
    // Process dies. Trades 5-7 arrive while it is down; the new process sees 8 onwards.
    const second = await setup({ store, provider });
    expect(second.btc().state.aggregator.contiguousThroughId).toBe("4");
    second.stream(...all.slice(7));
    await second.ingestion.tick(T0 + 100_000);
    await second.ingestion.tick(T0 + 101_000);
    expect(openGaps(second.btc().state.aggregator)).toEqual([]);
    expect(store.trades.size).toBe(10);
    expect(finals(store)).toEqual([[T0, 6, "partial", 1]]);
  });

  it("a failed commit writes nothing; the trades are recovered from history after restart", async () => {
    const store = new InMemoryIngestionStore();
    const provider = new FakeProvider();
    const all = Array.from({ length: 8 }, (_, index) => trade(index + 1, T0 + index * 10_000));
    provider.addHistory(...all);
    const first = await setup({ store, provider });
    first.stream(...all.slice(0, 2));
    await first.ingestion.tick(T0 + 20_000);
    first.stream(...all.slice(2, 5));
    store.failNextCommit = new Error("database went away");
    await expect(first.ingestion.tick(T0 + 50_000)).rejects.toThrow("database went away");
    expect(store.trades.size).toBe(2);
    // Crash; restart; stream continues at 7.
    const second = await setup({ store, provider });
    second.stream(...all.slice(6));
    await second.ingestion.tick(T0 + 80_000);
    await second.ingestion.tick(T0 + 81_000);
    expect(store.trades.size).toBe(8);
    expect(finals(store)).toEqual([[T0, 6, "partial", 1]]);
  });

  it("refuses commits computed from stale state, then recomputes from the stored version", async () => {
    const store = new InMemoryIngestionStore();
    const a = await InstrumentIngestor.open(key, store);
    a.submit(trade(1, T0 + 1_000), "stream");
    await a.flush(T0 + 2_000);
    const b = await InstrumentIngestor.open(key, store);
    b.submit(trade(2, T0 + 3_000), "stream");
    await b.flush(T0 + 4_000);
    await expect(store.commit(key, { snapshot: a.state, trades: [], finalized: [], violations: [], tasks: [], attempts: [], proposals: [], decisions: [] }, 1)).rejects.toThrow(StaleIngestionStateError);
    // `a` is behind; its flush is refused, reloaded and recomputed, so nothing is lost or doubled.
    a.submit(trade(3, T0 + 5_000), "stream");
    a.submit(trade(2, T0 + 3_000), "stream");
    await a.flush(T0 + 6_000);
    expect(a.state.aggregator.contiguousThroughId).toBe("3");
    expect(formingCandles(a.state.aggregator)[0]!.tradeCount).toBe(3);
    expect(store.trades.size).toBe(3);
  });

  it("replaying the same stream after a restart is idempotent", async () => {
    const store = new InMemoryIngestionStore();
    const all = Array.from({ length: 6 }, (_, index) => trade(index + 1, T0 + index * 15_000));
    for (let run = 0; run < 3; run++) {
      const { stream, ingestion } = await setup({ store });
      stream(...all);
      await ingestion.tick(T0 + 2 * minute);
    }
    expect(store.trades.size).toBe(6);
    expect(finals(store)).toEqual([[T0, 4, "partial", 1]]);
    expect(store.violations.size).toBe(0);
  });
});

describe("feed health signals", () => {
  it("keeps connection health, trade age, recovery, gaps, violations and clock separate", async () => {
    const { ingestion, stream } = await setup({ instruments: [btc, eth], clock: drifting });
    ingestion.handle({ type: "connected", at: T0 });
    stream(trade(1, T0 + 1_000), trade(1, T0 + 1_000, "10", "1", "ETHUSDT"));
    await ingestion.tick(T0 + 1_100);
    // ETH quiet, BTC trading: the connection is alive, so neither is marked unavailable.
    for (let now = T0 + 2_000; now <= T0 + 40_000; now += 1_000) {
      stream(trade(now - T0, now));
      await ingestion.tick(now);
    }
    const health = await ingestion.health(T0 + 40_000);
    const [btcHealth, ethHealth] = health.instruments;
    expect(health.clock).toEqual(drifting);
    expect(btcHealth).toMatchObject({ feed: { state: "live" }, inactive: false, quoteFreshness: null });
    // ETH traded once and then went quiet for 39 s: informational inactivity, still live.
    expect(ethHealth).toMatchObject({ feed: { state: "live" }, lastTradeAgeMs: 39_000 - 20, inactive: true });
    expect(btcHealth!.unresolvedGaps).toBeGreaterThan(0); // ids jump with time in this synthetic stream
    expect(btcHealth!.recoveryActive + btcHealth!.recoveryExhausted).toBeGreaterThan(0);
    // Connection silence is what makes the feed stale, then unavailable.
    await ingestion.tick(T0 + 45_100);
    expect((await ingestion.health(T0 + 45_100)).instruments[0]!.feed.state).toBe("stale");
    await ingestion.tick(T0 + 70_100);
    expect((await ingestion.health(T0 + 70_100)).instruments[0]!.feed.state).toBe("unavailable");
  });

  it("goes through recovering after a reconnect and is live only once gaps are recovered", async () => {
    const { ingestion, stream, provider } = await setup();
    const all = Array.from({ length: 6 }, (_, index) => trade(index + 1, T0 + index * 1_000));
    provider.addHistory(...all);
    ingestion.handle({ type: "connected", at: T0 });
    stream(all[0]!);
    await ingestion.tick(T0 + 1_000);
    ingestion.handle({ type: "disconnected", at: T0 + 1_500, reason: "close 1006" });
    ingestion.handle({ type: "connected", at: T0 + 3_000 });
    stream(all[5]!);
    expect((await ingestion.health(T0 + 3_100)).instruments[0]!.feed.state).toBe("recovering");
    await ingestion.tick(T0 + 6_000);
    await ingestion.tick(T0 + 6_100);
    expect((await ingestion.health(T0 + 6_100)).instruments[0]!.feed.state).toBe("live");
  });
});
