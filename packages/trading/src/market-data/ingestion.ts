import {
  abandonGap,
  acknowledgeViolation,
  assessRestHistory,
  createAggregator,
  finalizeDue,
  ingestTrade,
  intervalBounds,
  openGaps,
  quietReconcileDue,
  recordViolation,
  resolveConflict,
  unresolvedViolations,
  type AggregatorState,
  type ViolationRecord,
} from "./aggregation.ts";
import { requireCapability } from "./capabilities.ts";
import type {
  FeedStatus,
  FinalizationRecord,
  MarketAssetId,
  MarketCandle,
  MarketDataProvider,
  MarketDataThresholds,
  NormalizedTrade,
  OperatorDecision,
  ProviderEvent,
  ProviderInstrument,
  RestTradePage,
  TradeFingerprint,
  TradeSource,
} from "./contracts.ts";
import { initialFeedStatus, symbolActivity, transitionFeed, type FeedEvent } from "./feed-health.ts";
import type { BudgetStatus, RateBudget } from "./rate-budget.ts";
import {
  classifyRestFailure,
  deferRecovery,
  recordRecoveryFailure,
  recordRecoverySuccess,
  recoveryDue,
  restartRecovery,
  startRecovery,
  type RecoveryTask,
} from "./recovery.ts";
import type { ClockEstimate } from "./clock.ts";

/**
 * Trade-feed ingestion, provider-independent. Stream and REST trades take the same path:
 *
 *   submit(trade, source) ─► flush: dedupe in batch ─► compare with stored observations ─► ingestTrade
 *        ─► finalizeDue ─► new gaps become recovery tasks ─► one atomic commit (version-checked)
 *
 * Durability: everything that matters after a restart (watermark, gaps, forming candles, violations,
 * recovery tasks) is in the snapshot, committed atomically with the trades, finalized candles and audit
 * rows that produced it. Trades not yet flushed are lost on a crash, which is safe: their ids show up as a
 * gap after the restart and are recovered from history.
 *
 * Coordination: the commit names the snapshot version it was computed from. If anything else committed
 * in between (an operator action, another process), the commit is refused, the ingestor reloads and the
 * batch is recomputed: nothing is written from stale state.
 *
 * Quote feeds are not ingested here; see `quotes.ts`.
 */

export interface InstrumentKey {
  providerId: ProviderInstrument["providerId"];
  providerSymbol: string;
  assetId: MarketAssetId;
}

export interface IngestionSnapshot {
  aggregator: AggregatorState;
  tasks: RecoveryTask[];
}

export interface CorrectionProposal {
  /** Deterministic: one proposal per late trade. */
  id: string;
  assetId: MarketAssetId;
  openTime: number;
  tradeId: string;
  source: TradeSource;
  detectedAt: number;
  reason: "late-trade";
}

export interface RecoveryAttempt {
  taskId: string;
  round: number;
  /** 1-based within the round. */
  attempt: number;
  at: number;
  outcome: "succeeded" | "failed" | "exhausted";
  error: string | null;
  pages: number;
  httpStatus: number | null;
}

export interface IngestionCommit {
  snapshot: IngestionSnapshot;
  trades: Array<{ trade: NormalizedTrade; source: TradeSource }>;
  finalized: Array<{ candle: MarketCandle; record: FinalizationRecord }>;
  /** Violation records created or changed. */
  violations: ViolationRecord[];
  /** Tasks created or changed. */
  tasks: RecoveryTask[];
  attempts: RecoveryAttempt[];
  proposals: CorrectionProposal[];
  /** Audited operator decisions applied in this commit, if any. */
  decisions: Array<{ action: OperatorAction; targetId: string; decision: OperatorDecision }>;
}

export type OperatorAction = "acknowledge-violation" | "resolve-conflict" | "abandon-gap" | "restart-recovery";

export class StaleIngestionStateError extends Error {
  constructor() {
    super("Ingestion state changed since it was loaded");
    this.name = "StaleIngestionStateError";
  }
}

/** Durable storage port. Implemented on PostgreSQL by the API; in memory for tests. */
export interface IngestionStore {
  load(key: InstrumentKey): Promise<{ snapshot: IngestionSnapshot; version: number } | null>;
  /** Stored observations for these trade ids. */
  findTrades(key: InstrumentKey, tradeIds: readonly string[]): Promise<Map<string, TradeFingerprint>>;
  /**
   * Writes the commit atomically and returns the new version. Throws `StaleIngestionStateError` unless the
   * stored version is `expectedVersion` (`null`: no state stored yet). Rows are idempotent by key.
   */
  commit(key: InstrumentKey, commit: IngestionCommit, expectedVersion: number | null): Promise<number>;
}

export const fingerprintOf = (trade: NormalizedTrade): TradeFingerprint => ({ price: trade.price, quantity: trade.quantity, exchangeTime: trade.exchangeTime });

export function sameObservation(a: TradeFingerprint, b: TradeFingerprint): boolean {
  return a.price === b.price && a.quantity === b.quantity && a.exchangeTime === b.exchangeTime;
}

const emptyCommit = (snapshot: IngestionSnapshot): IngestionCommit => ({ snapshot, trades: [], finalized: [], violations: [], tasks: [], attempts: [], proposals: [], decisions: [] });

function changedViolations(before: AggregatorState, after: AggregatorState): ViolationRecord[] {
  const previous = new Map(before.violations.map((record) => [record.id, record]));
  return after.violations.filter((record) => previous.get(record.id) !== record);
}

export interface FlushResult {
  accepted: number;
  duplicates: number;
  conflicts: number;
  late: number;
  ignored: number;
  finalized: MarketCandle[];
}

/** One instrument's ingestion state. Not concurrency-safe on its own: the provider ingestion serializes calls. */
export class InstrumentIngestor {
  private pending: Array<{ trade: NormalizedTrade; source: TradeSource }> = [];

  private constructor(
    readonly key: InstrumentKey,
    private readonly store: IngestionStore,
    private snapshot: IngestionSnapshot,
    private version: number | null,
  ) {}

  static async open(key: InstrumentKey, store: IngestionStore): Promise<InstrumentIngestor> {
    const loaded = await store.load(key);
    return loaded
      ? new InstrumentIngestor(key, store, loaded.snapshot, loaded.version)
      : new InstrumentIngestor(key, store, { aggregator: createAggregator(key.assetId, key.providerId), tasks: [] }, null);
  }

  get state(): Readonly<IngestionSnapshot> {
    return this.snapshot;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  submit(trade: NormalizedTrade, source: TradeSource): void {
    this.pending.push({ trade, source });
  }

  /** Processes everything submitted so far in one commit. Retries once from fresh state if it was stale. */
  async flush(now: number): Promise<FlushResult> {
    const batch = this.pending;
    this.pending = [];
    try {
      return await this.process(batch, now);
    } catch (error) {
      if (!(error instanceof StaleIngestionStateError)) {
        this.pending = [...batch, ...this.pending];
        throw error;
      }
      await this.reload();
      return this.process(batch, now);
    }
  }

  async reload(): Promise<void> {
    const loaded = await this.store.load(this.key);
    if (loaded) {
      this.snapshot = loaded.snapshot;
      this.version = loaded.version;
    }
  }

  private async process(batch: ReadonlyArray<{ trade: NormalizedTrade; source: TradeSource }>, now: number): Promise<FlushResult> {
    const result: FlushResult = { accepted: 0, duplicates: 0, conflicts: 0, late: 0, ignored: 0, finalized: [] };
    const before = this.snapshot.aggregator;
    let aggregator = before;
    const commit = emptyCommit(this.snapshot);

    // Observations already stored, then observations earlier in this batch: both are the "recorded" one.
    const stored = batch.length > 0 ? await this.store.findTrades(this.key, [...new Set(batch.map((entry) => entry.trade.tradeId))]) : new Map<string, TradeFingerprint>();
    const seen = new Map(stored);

    for (const { trade, source } of batch) {
      if (trade.providerId !== this.key.providerId || trade.providerSymbol !== this.key.providerSymbol || trade.assetId !== this.key.assetId) {
        result.ignored++;
        continue;
      }
      const observed = fingerprintOf(trade);
      const recorded = seen.get(trade.tradeId);
      if (recorded) {
        if (sameObservation(recorded, observed)) {
          result.duplicates++;
        } else {
          result.conflicts++;
          aggregator = recordViolation(aggregator, { kind: "conflicting-observation", tradeId: trade.tradeId, recorded, observed, observedSource: source, detectedAt: trade.processedAt });
        }
        continue;
      }
      const ingested = ingestTrade(aggregator, trade);
      aggregator = ingested.state;
      switch (ingested.outcome) {
        case "accepted":
          result.accepted++;
          break;
        case "late": {
          result.late++;
          const { openTime } = intervalBounds(trade.exchangeTime, "1m");
          commit.proposals.push({ id: `late:${trade.tradeId}`, assetId: trade.assetId, openTime, tradeId: trade.tradeId, source, detectedAt: trade.processedAt, reason: "late-trade" });
          break;
        }
        case "duplicate":
          result.duplicates++;
          continue;
        case "before-start":
        case "foreign":
          result.ignored++;
          continue;
      }
      // Accepted and late trades are both kept: late ones are the evidence for a correction.
      seen.set(trade.tradeId, observed);
      commit.trades.push({ trade, source });
    }

    const finalization = finalizeDue(aggregator);
    aggregator = finalization.state;
    commit.finalized = finalization.finalized.map((candle, index) => ({ candle, record: finalization.records[index]! }));
    result.finalized = finalization.finalized;

    // Every open gap has a recovery task. A task whose ids are all accounted for has succeeded.
    const tasks = new Map(this.snapshot.tasks.map((task) => [task.id, task]));
    for (const gap of openGaps(aggregator)) {
      const task = startRecovery({ kind: "gap", fromId: gap.fromId, toId: gap.toId }, now);
      if (!tasks.has(task.id)) {
        tasks.set(task.id, task);
        commit.tasks.push(task);
      }
    }
    const through = aggregator.contiguousThroughId === null ? null : BigInt(aggregator.contiguousThroughId);
    for (const task of tasks.values()) {
      if (task.target.kind === "gap" && through !== null && BigInt(task.target.toId) <= through && task.status !== "succeeded" && task.status !== "exhausted") {
        const done = recordRecoverySuccess(task, now);
        tasks.set(task.id, done);
        commit.tasks.push(done);
      }
    }

    commit.violations = changedViolations(before, aggregator);
    commit.snapshot = { aggregator, tasks: [...tasks.values()].filter((task) => task.status !== "succeeded") };
    await this.commit(commit);
    return result;
  }

  private async commit(commit: IngestionCommit): Promise<void> {
    this.version = await this.store.commit(this.key, commit, this.version);
    this.snapshot = commit.snapshot;
  }

  /** Commits a state change outside trade flow (recovery bookkeeping, operator decisions). */
  async apply(change: (snapshot: IngestionSnapshot) => Omit<IngestionCommit, "snapshot"> & { snapshot: IngestionSnapshot }): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.commit(change(this.snapshot));
        return;
      } catch (error) {
        if (!(error instanceof StaleIngestionStateError) || attempt > 0) throw error;
        await this.reload();
      }
    }
  }

  /** The quiet-market reconciliation task due now, created if needed. Exhausted ones are not recreated. */
  quietTaskDue(providerNow: number | null, thresholds: MarketDataThresholds, now: number): RecoveryTask | null {
    const request = quietReconcileDue(this.snapshot.aggregator, providerNow, thresholds);
    if (!request) return null;
    const existing = this.snapshot.tasks.find((task) => task.target.kind === "quiet" && task.target.closeTime === request.closeTime);
    return existing ?? startRecovery({ kind: "quiet", closeTime: request.closeTime }, now);
  }

  // Operator decisions. The caller has authorized the operator; each is committed with its decision record.

  async acknowledge(violationId: string, decision: OperatorDecision): Promise<void> {
    await this.decide("acknowledge-violation", violationId, decision, (aggregator) => acknowledgeViolation(aggregator, violationId, decision));
  }

  async resolveConflict(violationId: string, decision: OperatorDecision): Promise<void> {
    await this.decide("resolve-conflict", violationId, decision, (aggregator) => resolveConflict(aggregator, violationId, decision));
  }

  async abandonGap(taskId: string, decision: OperatorDecision): Promise<void> {
    await this.apply((snapshot) => {
      const task = snapshot.tasks.find((entry) => entry.id === taskId);
      if (!task) throw new RangeError(`Unknown recovery task ${taskId}`);
      const aggregator = finalizeDue(abandonGap(snapshot.aggregator, task, decision));
      return {
        ...emptyCommit({ aggregator: aggregator.state, tasks: snapshot.tasks.filter((entry) => entry.id !== taskId) }),
        finalized: aggregator.finalized.map((candle, index) => ({ candle, record: aggregator.records[index]! })),
        violations: changedViolations(snapshot.aggregator, aggregator.state),
        decisions: [{ action: "abandon-gap", targetId: taskId, decision }],
      };
    });
  }

  async restartRecovery(taskId: string, decision: OperatorDecision): Promise<void> {
    await this.apply((snapshot) => {
      const task = snapshot.tasks.find((entry) => entry.id === taskId);
      if (!task) throw new RangeError(`Unknown recovery task ${taskId}`);
      const restarted = restartRecovery(task, decision.decidedAt);
      return {
        ...emptyCommit({ ...snapshot, tasks: snapshot.tasks.map((entry) => (entry.id === taskId ? restarted : entry)) }),
        tasks: [restarted],
        decisions: [{ action: "restart-recovery", targetId: taskId, decision }],
      };
    });
  }

  private async decide(action: OperatorAction, targetId: string, decision: OperatorDecision, change: (aggregator: AggregatorState) => AggregatorState): Promise<void> {
    await this.apply((snapshot) => {
      const changed = finalizeDue(change(snapshot.aggregator));
      return {
        ...emptyCommit({ ...snapshot, aggregator: changed.state }),
        finalized: changed.finalized.map((candle, index) => ({ candle, record: changed.records[index]! })),
        violations: changedViolations(snapshot.aggregator, changed.state),
        decisions: [{ action, targetId, decision }],
      };
    });
  }
}

export interface ProviderIngestionOptions {
  provider: MarketDataProvider;
  instruments: readonly ProviderInstrument[];
  store: IngestionStore;
  /** Shared by every task of this provider (and by other processes, when the implementation is shared). */
  budget: RateBudget;
  thresholds: MarketDataThresholds;
  /** Current clock estimate; quiet-market reconciliation runs only when it is `synced`. */
  clock: () => ClockEstimate;
}

export interface InstrumentHealth {
  assetId: MarketAssetId;
  feed: FeedStatus;
  /** Informational; never changes the feed state. */
  lastTradeAgeMs: number | null;
  inactive: boolean;
  /** Trade feed: not applicable. */
  quoteFreshness: null;
  recoveryActive: number;
  recoveryExhausted: number;
  unresolvedGaps: number;
  unresolvedViolations: number;
  criticalViolations: number;
  formingCandles: number;
  finalizedThrough: number | null;
}

export interface ProviderHealth {
  providerId: MarketDataProvider["id"];
  clock: ClockEstimate;
  budget: BudgetStatus;
  instruments: InstrumentHealth[];
}

/**
 * One provider's ingestion: routes provider events to instrument ingestors, keeps feed health, and runs
 * recovery tasks through the shared budget. Everything runs through one promise chain, so instrument
 * state is never touched concurrently. Time is passed in (`now`), so tests drive it.
 */
export class ProviderIngestion {
  private feeds = new Map<string, FeedStatus>();
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly options: ProviderIngestionOptions,
    private readonly ingestors: Map<string, InstrumentIngestor>,
    now: number,
  ) {
    for (const ingestor of ingestors.values()) this.feeds.set(ingestor.key.providerSymbol, initialFeedStatus(ingestor.key.assetId, ingestor.key.providerId, now));
  }

  static async open(options: ProviderIngestionOptions, now: number): Promise<ProviderIngestion> {
    requireCapability(options.provider.id, options.provider.capabilities, "streamingTrades");
    const ingestors = new Map<string, InstrumentIngestor>();
    for (const instrument of options.instruments) {
      if (instrument.providerId !== options.provider.id || instrument.feedType !== "trade") throw new RangeError(`${instrument.providerSymbol} is not a ${options.provider.id} trade feed`);
      ingestors.set(instrument.providerSymbol, await InstrumentIngestor.open({ providerId: instrument.providerId, providerSymbol: instrument.providerSymbol, assetId: instrument.assetId }, options.store));
    }
    return new ProviderIngestion(options, ingestors, now);
  }

  instrument(providerSymbol: string): InstrumentIngestor {
    const ingestor = this.ingestors.get(providerSymbol);
    if (!ingestor) throw new RangeError(`Unknown instrument ${providerSymbol}`);
    return ingestor;
  }

  /** Runs `work` in the same serial chain as ingestion, e.g. an operator decision on a running instrument. */
  run<T>(work: () => Promise<T>): Promise<T> {
    return this.serial(work);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private feed(symbol: string, event: FeedEvent): void {
    const status = this.feeds.get(symbol);
    if (status) this.feeds.set(symbol, transitionFeed(status, event, this.options.thresholds));
  }

  private allFeeds(event: FeedEvent): void {
    for (const symbol of this.feeds.keys()) this.feed(symbol, event);
  }

  /** Provider events. Trades are buffered; `tick` flushes them. */
  handle(event: ProviderEvent): void {
    switch (event.type) {
      case "connecting":
      case "connected":
      case "disconnected":
        this.allFeeds({ type: event.type, at: event.at });
        return;
      case "activity":
        this.allFeeds({ type: "activity", at: event.at });
        return;
      case "rejected":
        this.allFeeds({ type: "activity", at: event.at });
        return;
      case "trade": {
        const ingestor = this.ingestors.get(event.trade.providerSymbol);
        // Connection activity for every feed; trade activity for this one.
        this.allFeeds({ type: "activity", at: event.trade.receivedAt });
        if (!ingestor) return;
        this.feed(event.trade.providerSymbol, { type: "trade", receivedAt: event.trade.receivedAt, tradeTime: event.trade.exchangeTime });
        ingestor.submit(event.trade, "stream");
      }
    }
  }

  /** Flush, feed-health tick, recovery. Call periodically (e.g. every 250 ms). */
  tick(now: number): Promise<void> {
    return this.serial(async () => {
      for (const ingestor of this.ingestors.values()) await ingestor.flush(now);
      this.allFeeds({ type: "tick", now });
      await this.runRecovery(now);
      for (const [symbol, ingestor] of this.ingestors) {
        const status = this.feeds.get(symbol)!;
        const { aggregator, tasks } = ingestor.state;
        const recovering = openGaps(aggregator).length > 0 || tasks.some((task) => task.target.kind === "gap" && task.status !== "exhausted");
        if (status.state === "recovering" && !recovering) this.feed(symbol, { type: "recovered", at: now });
      }
    });
  }

  private async runRecovery(now: number): Promise<void> {
    const { provider, thresholds, clock } = this.options;
    const estimate = clock();
    const providerNow = estimate.state === "synced" && estimate.offsetMs !== null ? now + estimate.offsetMs : null;
    for (const [symbol, ingestor] of this.ingestors) {
      const instrument = this.options.instruments.find((entry) => entry.providerSymbol === symbol)!;
      const quiet = ingestor.quietTaskDue(providerNow, thresholds, now);
      const tasks = [...ingestor.state.tasks.filter((task) => recoveryDue(task, now)), ...(quiet && !ingestor.state.tasks.some((task) => task.id === quiet.id) ? [quiet] : [])];
      for (const task of tasks) {
        if (!provider.capabilities.historicalTrades) {
          // Without history, a gap can only be reported, never recovered.
          await this.finishAttempt(ingestor, task, now, { ok: false, error: "provider has no trade history", retryable: false, pages: 0, httpStatus: null });
          continue;
        }
        const outcome = await this.attempt(ingestor, instrument, task, now);
        if (outcome === "stop") return;
      }
    }
  }

  /** One recovery attempt: paginated history through the shared budget. `stop` ends this tick's recovery. */
  private async attempt(ingestor: InstrumentIngestor, instrument: ProviderInstrument, task: RecoveryTask, now: number): Promise<"done" | "stop"> {
    const { provider, budget, thresholds } = this.options;
    const watermark = ingestor.state.aggregator.contiguousThroughId;
    if (watermark === null) return "done";
    const fromId = task.target.kind === "gap" ? String(BigInt(task.target.fromId) > BigInt(watermark) + 1n ? BigInt(task.target.fromId) : BigInt(watermark) + 1n) : String(BigInt(watermark) + 1n);
    const closeTime = task.target.kind === "quiet" ? task.target.closeTime : Number.MAX_SAFE_INTEGER;
    const pages: RestTradePage[] = [];
    let nextFrom = fromId;

    for (let page = 0; page < thresholds.restMaxPages; page++) {
      const grant = await budget.acquire(provider.tradePageWeight, "recovery", now);
      if (!grant.granted) {
        if (pages.length === 0) {
          // Nothing sent: not an attempt. Blocked providers wait for an operator.
          await ingestor.apply((snapshot) => {
            const deferred = deferRecovery(task, grant.retryAt ?? now + thresholds.recoveryMaxDelayMs);
            return { ...emptyCommit({ ...snapshot, tasks: upsert(snapshot.tasks, deferred) }), tasks: [deferred] };
          });
          return "stop";
        }
        break;
      }
      // A gap needs only its own ids: never page past them (same weight per page, far fewer pages).
      const limit = task.target.kind === "gap" ? Number(minBig(BigInt(thresholds.restPageLimit), BigInt(task.target.toId) - BigInt(nextFrom) + 1n)) : thresholds.restPageLimit;
      const response = await provider.fetchTradePage(instrument, nextFrom, limit);
      if (response.usedWeight !== null) await budget.observeUsedWeight(response.usedWeight, now);
      if (!response.ok) {
        const failure = classifyRestFailure(response.failure, thresholds);
        if (response.failure.kind === "http" && response.failure.status === 429) await budget.pause(now + failure.minDelayMs, now);
        if (failure.providerBlocked) await budget.block(response.failure.kind === "http" && response.failure.status === 418 ? "ip-banned" : "waf-blocked", now, failure.minDelayMs || null);
        await this.finishAttempt(ingestor, task, now, { ok: false, error: failure.error, retryable: failure.retryable, minDelayMs: failure.minDelayMs, pages: pages.length + 1, httpStatus: response.failure.kind === "http" ? response.failure.status : null });
        return failure.providerBlocked || (response.failure.kind === "http" && response.failure.status === 429) ? "stop" : "done";
      }
      pages.push(response.value);
      const assessment = assessRestHistory(fromId, closeTime, pages, thresholds, now);
      if (assessment.kind === "continue") {
        nextFrom = assessment.fromId;
        if (task.target.kind !== "gap" || BigInt(nextFrom) <= BigInt(task.target.toId)) continue;
        // The gap's ids are all in hand.
        for (const trade of pages.flatMap((entry) => entry.trades)) ingestor.submit(trade, "rest");
        await ingestor.flush(now);
        const covered = BigInt(ingestor.state.aggregator.contiguousThroughId!) >= BigInt(task.target.toId);
        await this.finishAttempt(ingestor, task, now, covered ? { ok: true, pages: pages.length } : { ok: false, error: "recovered ids did not close the gap", retryable: true, pages: pages.length, httpStatus: 200 });
        return "done";
      }
      if (assessment.kind === "inconsistent") {
        await ingestor.apply((snapshot) => {
          const aggregator = recordViolation(snapshot.aggregator, assessment.violation);
          return { ...emptyCommit({ ...snapshot, aggregator }), violations: changedViolations(snapshot.aggregator, aggregator) };
        });
        await this.finishAttempt(ingestor, task, now, { ok: false, error: `inconsistent history: ${assessment.violation.kind === "rest-inconsistent" ? assessment.violation.detail : ""}`, retryable: true, pages: pages.length, httpStatus: 200 });
        return "done";
      }
      // REST trades take exactly the stream path.
      for (const trade of assessment.trades) ingestor.submit(trade, "rest");
      await ingestor.flush(now);
      const satisfied =
        task.target.kind === "gap"
          ? BigInt(ingestor.state.aggregator.contiguousThroughId!) >= BigInt(task.target.toId)
          : assessment.kind === "boundary";
      const error = task.target.kind === "gap" ? "history does not yet contain the missing ids" : assessment.kind === "incomplete" ? "page budget used without a boundary trade" : "no boundary trade in history";
      await this.finishAttempt(ingestor, task, now, satisfied ? { ok: true, pages: pages.length } : { ok: false, error, retryable: true, pages: pages.length, httpStatus: 200 });
      return "done";
    }
    await this.finishAttempt(ingestor, task, now, { ok: false, error: "page budget used", retryable: true, pages: pages.length, httpStatus: 200 });
    return "done";
  }

  private async finishAttempt(
    ingestor: InstrumentIngestor,
    task: RecoveryTask,
    now: number,
    outcome: { ok: true; pages: number } | { ok: false; error: string; retryable: boolean; minDelayMs?: number; pages: number; httpStatus: number | null },
  ): Promise<void> {
    await ingestor.apply((snapshot) => {
      const current = snapshot.tasks.find((entry) => entry.id === task.id) ?? task;
      if (current.status === "succeeded" || current.status === "exhausted") return emptyCommit(snapshot);
      const next = outcome.ok
        ? recordRecoverySuccess(current, now)
        : recordRecoveryFailure(current, now, outcome.error, this.options.thresholds, { retryable: outcome.retryable, minDelayMs: outcome.minDelayMs ?? 0 });
      const attempt: RecoveryAttempt = {
        taskId: next.id,
        round: next.round,
        attempt: next.attempts + (outcome.ok ? 1 : 0),
        at: now,
        outcome: next.status === "succeeded" ? "succeeded" : next.status === "exhausted" ? "exhausted" : "failed",
        error: outcome.ok ? null : outcome.error,
        pages: outcome.pages,
        httpStatus: outcome.ok ? 200 : outcome.httpStatus,
      };
      // Succeeded tasks leave the snapshot; exhausted ones stay, visible, until an operator acts.
      const tasks = next.status === "succeeded" ? snapshot.tasks.filter((entry) => entry.id !== next.id) : upsert(snapshot.tasks, next);
      return { ...emptyCommit({ ...snapshot, tasks }), tasks: [next], attempts: [attempt] };
    });
  }

  async health(now: number): Promise<ProviderHealth> {
    const instruments: InstrumentHealth[] = [];
    for (const [symbol, ingestor] of this.ingestors) {
      const feed = this.feeds.get(symbol)!;
      const { aggregator, tasks } = ingestor.state;
      const activity = symbolActivity(feed, now, this.options.thresholds);
      const unresolved = unresolvedViolations(aggregator);
      instruments.push({
        assetId: ingestor.key.assetId,
        feed,
        lastTradeAgeMs: activity.lastTradeAgeMs,
        inactive: activity.inactive,
        quoteFreshness: null,
        recoveryActive: tasks.filter((task) => task.status === "due" || task.status === "waiting").length,
        recoveryExhausted: tasks.filter((task) => task.status === "exhausted").length,
        unresolvedGaps: openGaps(aggregator).length,
        unresolvedViolations: unresolved.length,
        criticalViolations: unresolved.filter((record) => record.violation.kind === "conflicting-observation").length,
        formingCandles: Object.keys(aggregator.forming).length,
        finalizedThrough: aggregator.finalizedThrough,
      });
    }
    return { providerId: this.options.provider.id, clock: this.options.clock(), budget: await this.options.budget.status(now), instruments };
  }
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

function upsert(tasks: readonly RecoveryTask[], task: RecoveryTask): RecoveryTask[] {
  return tasks.some((entry) => entry.id === task.id) ? tasks.map((entry) => (entry.id === task.id ? task : entry)) : [...tasks, task];
}

/** In-memory store for tests and tools. Same contract as the PostgreSQL store, including version checks. */
export class InMemoryIngestionStore implements IngestionStore {
  readonly states = new Map<string, { snapshot: IngestionSnapshot; version: number }>();
  readonly trades = new Map<string, { trade: NormalizedTrade; source: TradeSource }>();
  readonly candles = new Map<string, { candle: MarketCandle; record: FinalizationRecord }>();
  readonly violations = new Map<string, ViolationRecord>();
  readonly tasks = new Map<string, RecoveryTask>();
  readonly attempts = new Map<string, RecoveryAttempt>();
  readonly proposals = new Map<string, CorrectionProposal>();
  readonly decisions: IngestionCommit["decisions"] = [];
  commits = 0;
  /** Set to make the next commit fail before writing anything (crash or database error). */
  failNextCommit: Error | null = null;

  private static id(key: InstrumentKey): string {
    return `${key.providerId}|${key.providerSymbol}`;
  }

  async load(key: InstrumentKey) {
    const stored = this.states.get(InMemoryIngestionStore.id(key));
    // Stored as JSON, as the database does, so nothing survives a restart by reference.
    return stored ? (JSON.parse(JSON.stringify(stored)) as { snapshot: IngestionSnapshot; version: number }) : null;
  }

  async findTrades(key: InstrumentKey, tradeIds: readonly string[]) {
    const found = new Map<string, TradeFingerprint>();
    for (const id of tradeIds) {
      const row = this.trades.get(`${InMemoryIngestionStore.id(key)}|${id}`);
      if (row) found.set(id, fingerprintOf(row.trade));
    }
    return found;
  }

  async commit(key: InstrumentKey, commit: IngestionCommit, expectedVersion: number | null): Promise<number> {
    const id = InMemoryIngestionStore.id(key);
    const current = this.states.get(id)?.version ?? null;
    if (current !== expectedVersion) throw new StaleIngestionStateError();
    if (this.failNextCommit) {
      const error = this.failNextCommit;
      this.failNextCommit = null;
      throw error;
    }
    const version = (current ?? 0) + 1;
    this.states.set(id, JSON.parse(JSON.stringify({ snapshot: commit.snapshot, version })));
    for (const row of commit.trades) {
      const tradeKey = `${id}|${row.trade.tradeId}`;
      if (!this.trades.has(tradeKey)) this.trades.set(tradeKey, row);
    }
    for (const row of commit.finalized) {
      const candleKey = `${id}|${row.candle.openTime}|${row.candle.revision}`;
      if (!this.candles.has(candleKey)) this.candles.set(candleKey, row);
    }
    for (const record of commit.violations) this.violations.set(`${id}|${record.id}`, record);
    for (const task of commit.tasks) this.tasks.set(`${id}|${task.id}`, task);
    for (const attempt of commit.attempts) this.attempts.set(`${id}|${attempt.taskId}|${attempt.round}|${attempt.attempt}`, attempt);
    for (const proposal of commit.proposals) if (!this.proposals.has(`${id}|${proposal.id}`)) this.proposals.set(`${id}|${proposal.id}`, proposal);
    this.decisions.push(...commit.decisions);
    this.commits++;
    return version;
  }
}
