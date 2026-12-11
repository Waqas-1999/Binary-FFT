import {
  binanceSpotCapabilities,
  defaultMarketDataThresholds,
  InstrumentIngestor,
  ProviderIngestion,
  providerInstruments,
  StaleIngestionStateError,
  type ClockEstimate,
  type MarketDataProvider,
  type NormalizedTrade,
  type ProviderInstrument,
  type RateBudgetConfig,
  type RestResult,
  type RestTradePage,
} from "@repo/trading";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "../test/test-app.ts";
import { MarketDataIngestionService } from "./market-data-ingestion.service.ts";
import { MarketDataOperatorService } from "./market-data-operator.service.ts";
import { PrismaIngestionStore } from "./prisma-ingestion-store.ts";
import { RedisRateBudget } from "./redis-rate-budget.ts";

const T0 = Date.UTC(2026, 9, 19, 12, 0, 0);
const minute = 60_000;
const btc = providerInstruments.find((entry) => entry.providerSymbol === "BTCUSDT")!;
const key = { providerId: "binance-spot" as const, providerSymbol: "BTCUSDT", assetId: "btc-usdt" as const };
const synced: ClockEstimate = { state: "synced", offsetMs: 0, uncertaintyMs: 10, sampledAt: T0 };
const budgetConfig: RateBudgetConfig = { limitPerWindow: 6_000, windowMs: minute, recoveryShare: 0.25, operationalShare: 0.15 };

function trade(id: number | string, time: number, price = "100", quantity: string | null = "1"): NormalizedTrade {
  return { assetId: "btc-usdt", providerId: "binance-spot", providerSymbol: "BTCUSDT", tradeId: String(id), price, quantity, exchangeTime: time, eventTime: time + 1, receivedAt: time + 20, processedAt: time + 21, clockOffsetMs: -530 };
}

class HistoryProvider implements MarketDataProvider {
  readonly id = "binance-spot" as const;
  readonly capabilities = binanceSpotCapabilities;
  readonly tradePageWeight = 25;
  readonly history: NormalizedTrade[] = [];
  calls = 0;
  start(): void {}
  async stop(): Promise<void> {}
  async fetchTradePage(_: ProviderInstrument, fromId: string, limit: number): Promise<RestResult<RestTradePage>> {
    this.calls++;
    const trades = this.history.filter((entry) => BigInt(entry.tradeId) >= BigInt(fromId)).slice(0, limit).map((entry) => ({ ...entry, eventTime: null }));
    return { ok: true, value: { requestedFromId: fromId, limit, trades }, usedWeight: null };
  }
  async sampleClock(): Promise<RestResult<{ sentAt: number; receivedAt: number; serverTime: number }>> {
    return { ok: true, value: { sentAt: 0, receivedAt: 10, serverTime: 5 }, usedWeight: null };
  }
}

let t: TestApp;
let store: PrismaIngestionStore;

beforeAll(async () => {
  t = await createTestApp();
  store = new PrismaIngestionStore(t.prisma);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

async function open(provider = new HistoryProvider(), budget = new RedisRateBudget(t.redis.client, "binance-spot", budgetConfig)) {
  const ingestion = await ProviderIngestion.open({ provider, instruments: [btc], store, budget, thresholds: defaultMarketDataThresholds, clock: () => synced }, T0);
  const stream = (...trades: NormalizedTrade[]) => trades.forEach((entry) => ingestion.handle({ type: "trade", trade: entry }));
  return { ingestion, provider, stream };
}

async function createUser(): Promise<string> {
  const user = await t.prisma.user.create({ data: {} });
  return user.id;
}

describe("PostgreSQL ingestion store", () => {
  it("round-trips state with lossless ids, exact decimals and millisecond times", async () => {
    const ingestor = await InstrumentIngestor.open(key, store);
    const big = "9223372036854775806";
    ingestor.submit(trade(big, T0 + 1_234, "0.00000001", "123456789.123456789"), "stream");
    await ingestor.flush(T0 + 2_000);
    const row = await t.prisma.marketTrade.findFirstOrThrow();
    expect(row).toMatchObject({ tradeId: BigInt(big), price: "0.00000001", quantity: "123456789.123456789", source: "STREAM", clockOffsetMs: -530 });
    expect(row.exchangeTime.getTime()).toBe(T0 + 1_234);
    const reloaded = await InstrumentIngestor.open(key, store);
    expect(reloaded.state.aggregator.contiguousThroughId).toBe(big);
    expect(await store.findTrades(key, [big])).toEqual(new Map([[big, { price: "0.00000001", quantity: "123456789.123456789", exchangeTime: T0 + 1_234 }]]));
  });

  it("refuses a stale commit and writes nothing from it", async () => {
    const a = await InstrumentIngestor.open(key, store);
    a.submit(trade(1, T0 + 1_000), "stream");
    await a.flush(T0 + 1_100);
    const b = await InstrumentIngestor.open(key, store);
    b.submit(trade(2, T0 + 2_000), "stream");
    await b.flush(T0 + 2_100);
    const snapshot = { ...a.state, aggregator: { ...a.state.aggregator, contiguousThroughId: "999" } };
    await expect(store.commit(key, { snapshot, trades: [{ trade: trade(500, T0), source: "stream" }], finalized: [], violations: [], tasks: [], attempts: [], proposals: [], decisions: [] }, 1)).rejects.toThrow(StaleIngestionStateError);
    expect(await t.prisma.marketTrade.count()).toBe(2);
    expect((await t.prisma.marketIngestionState.findFirstOrThrow()).contiguousThroughId).toBe(2n);
    // Two first commits racing: one wins, the other is stale.
    await t.reset();
    const [x, y] = await Promise.all([InstrumentIngestor.open(key, store), InstrumentIngestor.open(key, store)]);
    x.submit(trade(1, T0), "stream");
    const results = await Promise.allSettled([
      store.commit(key, { snapshot: x.state, trades: [], finalized: [], violations: [], tasks: [], attempts: [], proposals: [], decisions: [] }, null),
      store.commit(key, { snapshot: y.state, trades: [], finalized: [], violations: [], tasks: [], attempts: [], proposals: [], decisions: [] }, null),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(StaleIngestionStateError);
  });

  it("enforces append-only history and canonical decimals in the database itself", async () => {
    const ingestor = await InstrumentIngestor.open(key, store);
    ingestor.submit(trade(1, T0 + 1_000), "stream");
    ingestor.submit(trade(2, T0 + minute + 1), "stream");
    await ingestor.flush(T0 + minute + 100);
    await expect(t.prisma.marketTrade.updateMany({ data: { price: "1" } })).rejects.toThrow(/append-only/);
    await expect(t.prisma.marketCandleRevision.deleteMany()).rejects.toThrow(/append-only/);
    await expect(t.prisma.$executeRaw`UPDATE "market_candle_revisions" SET "close" = '1'`).rejects.toThrow(/append-only/);
    await expect(
      t.prisma.marketTrade.create({ data: { ...key, tradeId: 9n, price: "1.50", exchangeTime: new Date(T0), receivedAt: new Date(T0), processedAt: new Date(T0), source: "STREAM" } }),
    ).rejects.toThrow(/price_canonical/);
  });
});

describe("restart and crash recovery on PostgreSQL", () => {
  it("resumes from the committed checkpoint, recovers missed ids once, and finalizes exactly once", async () => {
    const provider = new HistoryProvider();
    const all = Array.from({ length: 12 }, (_, index) => trade(index + 1, T0 + index * 10_000));
    provider.history.push(...all);

    const first = await open(provider);
    first.stream(...all.slice(0, 3));
    await first.ingestion.tick(T0 + 30_000);
    // Received but never committed: the process dies before the next tick.
    first.stream(...all.slice(3, 5));

    const second = await open(provider);
    expect(second.ingestion.instrument("BTCUSDT").state.aggregator.contiguousThroughId).toBe("3");
    second.stream(...all.slice(8));
    await second.ingestion.tick(T0 + 120_000);
    await second.ingestion.tick(T0 + 121_000);
    // Replays of the same stream are harmless.
    second.stream(...all.slice(8));
    await second.ingestion.tick(T0 + 122_000);

    expect(await t.prisma.marketTrade.count()).toBe(12);
    expect(await t.prisma.marketTrade.count({ where: { source: "REST" } })).toBe(5);
    const candles = await t.prisma.marketCandleRevision.findMany({ orderBy: { openTime: "asc" } });
    expect(candles.map((row) => [row.openTime.getTime(), row.revision, row.tradeCount, row.quality])).toEqual([[T0, 1, 6, "PARTIAL"]]);
    // The second minute has no boundary trade yet: it stays provisional.
    expect((await t.prisma.marketIngestionState.findFirstOrThrow()).finalizedThrough?.getTime()).toBe(T0 + minute);
    expect(candles[0]!.evidence).toMatchObject({ method: "boundary-trade", throughTradeId: "12" });
    const tasks = await t.prisma.marketRecoveryTask.findMany();
    expect(tasks.map((task) => [task.id, task.status, task.fromId, task.toId])).toEqual([["gap:4-8", "SUCCEEDED", 4n, 8n]]);
    expect(await t.prisma.marketRecoveryAttempt.count({ where: { outcome: "succeeded" } })).toBe(1);
  });

  it("keeps exhausted recovery and unresolved gaps across a restart", async () => {
    const provider = new HistoryProvider();
    const first = await open(provider);
    first.stream(trade(1, T0 + 1_000), trade(7, T0 + minute + 1));
    let now = T0 + minute + 100;
    for (let tick = 0; tick < 12; tick++, now += 31_000) await first.ingestion.tick(now);
    const second = await open(provider);
    const state = second.ingestion.instrument("BTCUSDT").state;
    expect(state.tasks[0]).toMatchObject({ id: "gap:2-6", status: "exhausted", attempts: 5 });
    expect(state.aggregator.ahead).toEqual([{ id: "7", time: T0 + minute + 1 }]);
    const callsBefore = provider.calls;
    await second.ingestion.tick(now);
    expect(provider.calls).toBe(callsBefore);
    expect(await t.prisma.marketCandleRevision.count()).toBe(0);
    expect((await t.prisma.marketRecoveryTask.findFirstOrThrow()).status).toBe("EXHAUSTED");
  });
});

describe("shared Redis rate budget", () => {
  it("never overshoots under concurrent acquisition from several instances", async () => {
    const tiny: RateBudgetConfig = { limitPerWindow: 1_000, windowMs: minute, recoveryShare: 0.25, operationalShare: 0.15 };
    const instances = [0, 1, 2].map(() => new RedisRateBudget(t.redis.client, "binance-spot", tiny));
    const grants = await Promise.all(Array.from({ length: 60 }, (_, index) => instances[index % 3]!.acquire(25, "recovery", T0)));
    expect(grants.filter((grant) => grant.granted)).toHaveLength(10);
    expect(grants.find((grant) => !grant.granted)).toEqual({ granted: false, retryAt: T0 + minute, reason: "window-full" });
    expect((await instances[1]!.status(T0)).used).toBe(250);
    expect((await instances[0]!.acquire(25, "operational", T0)).granted).toBe(true);
    expect((await instances[0]!.acquire(25, "recovery", T0 + minute)).granted).toBe(true);
  });

  it("shares 429 pauses and 418/403 blocks across instances; blocks need an explicit clear", async () => {
    const a = new RedisRateBudget(t.redis.client, "binance-spot", budgetConfig);
    const b = new RedisRateBudget(t.redis.client, "binance-spot", budgetConfig);
    await a.pause(T0 + 5_000, T0);
    expect(await b.acquire(25, "recovery", T0 + 1)).toMatchObject({ granted: false, reason: "rate-limited" });
    await a.block("ip-banned", T0, 120_000);
    expect(await b.acquire(25, "operational", T0 + 10 * minute)).toEqual({ granted: false, retryAt: null, reason: "ip-banned" });
    expect(await b.status(T0)).toMatchObject({ blockReason: "ip-banned", blockedUntil: T0 + 120_000 });
    await b.clearBlock();
    await t.redis.client.del("mdrb:binance-spot:pause");
    expect((await a.acquire(25, "recovery", T0 + 10 * minute)).granted).toBe(true);
  });

  it("trusts the provider's used-weight header when it is higher", async () => {
    const tiny: RateBudgetConfig = { limitPerWindow: 400, windowMs: minute, recoveryShare: 0.25, operationalShare: 0.15 };
    const budget = new RedisRateBudget(t.redis.client, "binance-spot", tiny);
    await budget.observeUsedWeight(90, T0);
    expect((await budget.acquire(25, "recovery", T0)).granted).toBe(false);
  });
});

describe("operator authorization and audited decisions", () => {
  let operators: MarketDataOperatorService;
  beforeAll(() => {
    operators = t.app.get(MarketDataOperatorService);
  });

  it("refuses users without an active grant, revoked grants and disabled users", async () => {
    const userId = await createUser();
    await expect(operators.authorize(userId)).rejects.toMatchObject({ status: 403 });
    const grant = await t.prisma.marketDataOperatorGrant.create({ data: { userId, note: "test" } });
    await expect(operators.authorize(userId)).resolves.toMatchObject({ userId, grantId: grant.id });
    await t.prisma.marketDataOperatorGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
    await expect(operators.authorize(userId)).rejects.toMatchObject({ status: 403 });
    await t.prisma.marketDataOperatorGrant.create({ data: { userId, note: "again" } });
    await t.prisma.user.update({ where: { id: userId }, data: { status: "DISABLED" } });
    await expect(operators.authorize(userId)).rejects.toMatchObject({ status: 403 });
    // A forged operator object is refused.
    await expect(operators.acknowledgeViolation({ userId, grantId: grant.id, authorizedAt: 0 }, "BTCUSDT", "x", "a sufficiently long reason")).rejects.toMatchObject({ status: 403 });
  });

  it("records acknowledgements with identity and evidence, without unblocking an unresolved conflict", async () => {
    const userId = await createUser();
    await t.prisma.marketDataOperatorGrant.create({ data: { userId, note: "test" } });
    const operator = await operators.authorize(userId);
    const ingestor = await InstrumentIngestor.open(key, store);
    ingestor.submit(trade(1, T0 + 1_000), "stream");
    ingestor.submit(trade(2, T0 + 2_000, "100"), "stream");
    await ingestor.flush(T0 + 3_000);
    ingestor.submit(trade(2, T0 + 2_000, "100.5"), "rest");
    ingestor.submit(trade(3, T0 + minute + 1), "stream");
    await ingestor.flush(T0 + minute + 100);
    const violation = await t.prisma.marketIntegrityViolation.findFirstOrThrow();
    expect(violation).toMatchObject({ kind: "conflicting-observation", critical: true, status: "OPEN" });

    await expect(operators.acknowledgeViolation(operator, "BTCUSDT", violation.id, "short")).rejects.toMatchObject({ status: 400 });
    await operators.acknowledgeViolation(operator, "BTCUSDT", violation.id, "Compared stream and REST payloads", T0 + 2 * minute);
    expect((await t.prisma.marketIntegrityViolation.findFirstOrThrow()).status).toBe("ACKNOWLEDGED");
    expect(await t.prisma.marketCandleRevision.count()).toBe(0);
    const decision = await t.prisma.marketOperatorDecision.findFirstOrThrow();
    expect(decision).toMatchObject({ action: "acknowledge-violation", targetId: violation.id, operatorUserId: userId, reason: "Compared stream and REST payloads" });
    expect(decision.evidence).toMatchObject({ violation: { tradeId: "2", recorded: { price: "100" }, observed: { price: "100.5" } } });

    await operators.resolveConflict(operator, "BTCUSDT", violation.id, "Recorded stream observation kept", T0 + 3 * minute);
    expect((await t.prisma.marketIntegrityViolation.findFirstOrThrow()).status).toBe("RESOLVED");
    expect(await t.prisma.marketCandleRevision.count()).toBe(1);
    await expect(t.prisma.marketOperatorDecision.deleteMany()).rejects.toThrow(/append-only/);
  });

  it("applies a correction proposal as a new audited revision, keeping revision 1, exactly once", async () => {
    const userId = await createUser();
    await t.prisma.marketDataOperatorGrant.create({ data: { userId, note: "test" } });
    const operator = await operators.authorize(userId);
    const ingestor = await InstrumentIngestor.open(key, store);
    ingestor.submit(trade(1, T0 + 1_000, "100"), "stream");
    ingestor.submit(trade(2, T0 + minute + 1, "101"), "stream");
    await ingestor.flush(T0 + minute + 100);
    ingestor.submit(trade(3, T0 + 30_000, "90"), "rest");
    await ingestor.flush(T0 + minute + 200);
    const proposal = await t.prisma.marketCorrectionProposal.findFirstOrThrow();
    expect(proposal).toMatchObject({ id: "late:3", status: "OPEN", tradeId: 3n });
    // Detection alone changed nothing.
    expect(await t.prisma.marketCandleRevision.count()).toBe(1);

    const result = await operators.applyCorrection(operator, "BTCUSDT", "late:3", "Late trade confirmed in provider history", T0 + 5 * minute);
    expect(result.revision).toBe(2);
    const revisions = await t.prisma.marketCandleRevision.findMany({ where: { openTime: new Date(T0) }, orderBy: { revision: "asc" } });
    expect(revisions.map((row) => [row.revision, row.low, row.tradeCount])).toEqual([[1, "100", 1], [2, "90", 2]]);
    const correction = await t.prisma.marketCandleCorrection.findFirstOrThrow();
    expect(correction).toMatchObject({ fromRevision: 1, toRevision: 2, operatorUserId: userId, reason: "late-trades", tradeIds: ["1", "3"], proposalId: "late:3" });
    expect(await t.prisma.marketCorrectionProposal.findFirstOrThrow()).toMatchObject({ status: "APPLIED", correctionId: correction.id });
    await expect(operators.applyCorrection(operator, "BTCUSDT", "late:3", "Late trade confirmed in provider history")).rejects.toMatchObject({ status: 409 });
    expect(await t.prisma.marketCandleRevision.count()).toBe(2);
  });

  it("does not run development ingestion in tests (flag off) and works on stored state", () => {
    expect(t.app.get(MarketDataIngestionService).running).toBe(false);
  });
});
