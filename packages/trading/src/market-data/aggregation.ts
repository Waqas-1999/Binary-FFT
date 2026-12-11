import { timeframes } from "../timeframes.ts";
import type { Candle, TimeframeId } from "../types.ts";
import { roundPrice } from "./candles.ts";
import {
  candleMethodology,
  type CandleCorrection,
  type CandleQuality,
  type FinalizationEvidence,
  type FinalizationRecord,
  type GapAbandonment,
  type MarketAssetId,
  type MarketCandle,
  type MarketDataThresholds,
  type NormalizedTrade,
  type OperatorDecision,
  type ProviderId,
  type ProviderViolation,
  type RestTradePage,
} from "./contracts.ts";
import { addDecimal, maxDecimal, minDecimal, toDisplayNumber } from "./decimal.ts";
import type { RecoveryTask } from "./recovery.ts";

/**
 * Candle methodology `trade-agg-v1`, as pure functions over immutable state.
 *
 * - A trade belongs to the 1-minute candle containing its exchange time; intervals are UTC,
 *   [openTime, closeTime). Longer intervals are rolled up from 1-minute candles only.
 * - Open/close are the earliest/latest trades by (exchange time, trade id), so arrival order never matters.
 * - Volume is the exact decimal sum of quantities, or unknown (`null`) if any quantity is unknown.
 * - Duplicates (same trade id) are ignored.
 *
 * Completeness. Two provider behaviours were observed in recordings and are treated as hypotheses, checked
 * on every trade: ids increase by one per instrument (a jump is a gap), and exchange time never decreases
 * as ids increase (a violation is recorded and blocks finalization until acknowledged).
 *
 * The completeness watermark is the highest id below which every id was received or explicitly abandoned
 * (`contiguousThroughId`). Given both hypotheses, once the watermark trade's exchange time is at or past a
 * candle's `closeTime`, no unseen trade can belong to that candle: that is the only way a candle becomes
 * final from the stream (`boundary-trade`). No timer finalizes anything, so a delayed burst can't cause an
 * incomplete candle to be labelled complete; an open gap holds the watermark below it and blocks every
 * later candle.
 *
 * In a quiet market no boundary trade arrives. After `quietReconcileAfterMs` (provisional, not proof),
 * `quietReconcileDue` asks for REST history, and `assessRestHistory` checks the paginated pages. REST
 * can supply a boundary trade, but an empty or short page proves nothing (no snapshot time, documented
 * database delay), so without a boundary trade the candle stays forming (provisional).
 *
 * Trades for an already-final candle are `late`: their id is accounted for, but the candle is not
 * changed. Changing a final candle is only possible through `correctCandle`, which produces a new revision
 * and an audit record.
 */

const minute = 60_000;
/** 1970-01-01 was a Thursday; Monday 1970-01-05 00:00 UTC is 4 days later. */
const weekOffset = 4 * 24 * 60 * minute;

function intervalMs(intervalId: TimeframeId): number {
  const timeframe = timeframes.find((entry) => entry.id === intervalId);
  if (!timeframe) throw new RangeError(`Unknown interval ${intervalId}`);
  return timeframe.durationMs;
}

/** UTC bounds of the interval containing `time`. Weeks start Monday 00:00 UTC; days at 00:00 UTC. */
export function intervalBounds(time: number, intervalId: TimeframeId): { openTime: number; closeTime: number } {
  if (!Number.isSafeInteger(time)) throw new RangeError("Invalid time");
  const length = intervalMs(intervalId);
  const offset = intervalId === "1w" ? weekOffset : 0;
  const openTime = Math.floor((time - offset) / length) * length + offset;
  return { openTime, closeTime: openTime + length };
}

const qualityRank: Record<CandleQuality, number> = { complete: 0, partial: 1, gap: 2 };
const worse = (a: CandleQuality, b: CandleQuality): CandleQuality => (qualityRank[a] >= qualityRank[b] ? a : b);

const compareIds = (a: string, b: string) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};
/** Earlier trade by exchange time, then id. */
const tradeOrder = (a: { time: number; id: string }, b: { time: number; id: string }) => a.time - b.time || compareIds(a.id, b.id);

interface FormingEntry {
  candle: MarketCandle;
  /** Keys of the trades currently supplying open and close. */
  openKey: { time: number; id: string };
  closeKey: { time: number; id: string };
}

export interface AggregatorState {
  assetId: MarketAssetId;
  providerId: ProviderId;
  /** First trade id seen since start; lower ids predate ingestion. */
  firstSeenId: string | null;
  /** Completeness watermark: every id up to here was seen or abandoned. `null` before the first trade. */
  contiguousThroughId: string | null;
  contiguousThroughTime: number | null;
  /** Trades received above a gap, ascending by id. */
  ahead: ReadonlyArray<{ id: string; time: number }>;
  /** Id ranges given up as unrecoverable, with their audit details. */
  abandoned: ReadonlyArray<GapAbandonment>;
  /** Non-final 1-minute candles by open time. */
  forming: Readonly<Record<number, FormingEntry>>;
  /** Close time of the latest final candle; candles ending at or before it are final. */
  finalizedThrough: number | null;
  /** Every violation recorded, with its lifecycle. Unresolved ones block the candles they could affect. */
  violations: ReadonlyArray<ViolationRecord>;
}

export function createAggregator(assetId: MarketAssetId, providerId: ProviderId): AggregatorState {
  return {
    assetId,
    providerId,
    firstSeenId: null,
    contiguousThroughId: null,
    contiguousThroughTime: null,
    ahead: [],
    abandoned: [],
    forming: {},
    finalizedThrough: null,
    violations: [],
  };
}

export type IngestOutcome =
  | "accepted"
  | "duplicate"
  /**
   * For a final candle, or for an id inside an abandoned gap. The candle is not changed; keep the trade
   * for an audited correction (`correctCandle`).
   */
  | "late"
  /** Id below the first trade seen since start: belongs before ingestion began. */
  | "before-start"
  /** Different asset or provider than this aggregator's. */
  | "foreign";

export interface TradeGap {
  /** First missing id, inclusive. */
  fromId: string;
  /** Last missing id, inclusive. */
  toId: string;
  /** Exchange time of the trade before the gap; missing trades are at or after it. */
  afterTime: number;
  /** Exchange time of the trade after the gap; missing trades are at or before it. */
  beforeTime: number;
}

function inAbandoned(state: AggregatorState, id: bigint): boolean {
  return state.abandoned.some((range) => id >= BigInt(range.fromId) && id <= BigInt(range.toId));
}

function applyToCandle(entry: FormingEntry | undefined, trade: NormalizedTrade, partial: boolean): FormingEntry {
  const key = { time: trade.exchangeTime, id: trade.tradeId };
  if (!entry) {
    const { openTime, closeTime } = intervalBounds(trade.exchangeTime, "1m");
    return {
      openKey: key,
      closeKey: key,
      candle: {
        assetId: trade.assetId,
        intervalId: "1m",
        openTime,
        closeTime,
        open: trade.price,
        high: trade.price,
        low: trade.price,
        close: trade.price,
        volume: trade.quantity,
        tradeCount: 1,
        firstTradeId: trade.tradeId,
        lastTradeId: trade.tradeId,
        providerId: trade.providerId,
        methodology: candleMethodology,
        quality: partial ? "partial" : "complete",
        status: "forming",
        revision: 1,
      },
    };
  }
  const { candle } = entry;
  const opens = tradeOrder(key, entry.openKey) < 0;
  const closes = tradeOrder(key, entry.closeKey) > 0;
  return {
    openKey: opens ? key : entry.openKey,
    closeKey: closes ? key : entry.closeKey,
    candle: {
      ...candle,
      open: opens ? trade.price : candle.open,
      close: closes ? trade.price : candle.close,
      high: maxDecimal(candle.high, trade.price),
      low: minDecimal(candle.low, trade.price),
      volume: candle.volume === null || trade.quantity === null ? null : addDecimal(candle.volume, trade.quantity),
      tradeCount: candle.tradeCount + 1,
      firstTradeId: compareIds(trade.tradeId, candle.firstTradeId) < 0 ? trade.tradeId : candle.firstTradeId,
      lastTradeId: compareIds(trade.tradeId, candle.lastTradeId) > 0 ? trade.tradeId : candle.lastTradeId,
    },
  };
}

/** Moves the contiguous mark up through any trades waiting directly above it. */
function absorbAhead(state: AggregatorState): AggregatorState {
  let { contiguousThroughId, contiguousThroughTime } = state;
  const ahead = [...state.ahead];
  while (ahead.length > 0 && contiguousThroughId !== null && BigInt(ahead[0]!.id) === BigInt(contiguousThroughId) + 1n) {
    const next = ahead.shift()!;
    contiguousThroughId = next.id;
    contiguousThroughTime = Math.max(contiguousThroughTime ?? next.time, next.time);
  }
  return { ...state, contiguousThroughId, contiguousThroughTime, ahead };
}

/**
 * A recorded violation and its lifecycle. It blocks finalization of every candle overlapping `scope`
 * until `resolved`. Acknowledgement alone never resolves it:
 * - `time-order`, `rest-inconsistent`: resolved once acknowledged by an operator AND every id through
 *   `requiresThroughId` is accounted for by the watermark (`settleViolations`).
 * - `conflicting-observation`: resolved only by an explicit operator decision (`resolveConflict`).
 */
export interface ViolationRecord {
  /** Deterministic, so the same observation recorded twice (or after a restart) is one record. */
  id: string;
  violation: ProviderViolation;
  /** Exchange-time range of the candles it blocks, inclusive. */
  scope: { fromTime: number; toTime: number };
  requiresThroughId: string | null;
  status: "open" | "acknowledged" | "resolved";
  acknowledgements: OperatorDecision[];
  resolution: { by: OperatorDecision | null; resolvedAt: number; basis: "acknowledged-and-accounted" | "operator-accepted-recorded" } | null;
}

function violationId(violation: ProviderViolation): string {
  switch (violation.kind) {
    case "time-order":
      return `time-order:${violation.tradeId}:${violation.neighbourId}`;
    case "rest-inconsistent":
      return `rest-inconsistent:${violation.fromId}:${violation.detectedAt}`;
    case "conflicting-observation": {
      const { price, quantity, exchangeTime } = violation.observed;
      return `conflict:${violation.tradeId}:${price}:${quantity ?? "-"}:${exchangeTime}`;
    }
  }
}

function violationRecord(state: AggregatorState, violation: ProviderViolation): ViolationRecord {
  const base = { id: violationId(violation), violation, status: "open" as const, acknowledgements: [], resolution: null };
  switch (violation.kind) {
    case "time-order": {
      const higher = compareIds(violation.tradeId, violation.neighbourId) > 0 ? violation.tradeId : violation.neighbourId;
      return { ...base, scope: { fromTime: Math.min(violation.exchangeTime, violation.neighbourTime), toTime: Math.max(violation.exchangeTime, violation.neighbourTime) }, requiresThroughId: higher };
    }
    case "rest-inconsistent":
      // Nothing is known about where the bad history lies: block everything from the watermark on.
      return { ...base, scope: { fromTime: state.contiguousThroughTime ?? Number.MIN_SAFE_INTEGER, toTime: Number.MAX_SAFE_INTEGER }, requiresThroughId: violation.fromId };
    case "conflicting-observation": {
      const times = [violation.recorded.exchangeTime, violation.observed.exchangeTime];
      return { ...base, scope: { fromTime: Math.min(...times), toTime: Math.max(...times) }, requiresThroughId: null };
    }
  }
}

/** Records a violation (idempotent by id). Used for detections inside and outside the aggregator. */
export function recordViolation(state: AggregatorState, violation: ProviderViolation): AggregatorState {
  const record = violationRecord(state, violation);
  if (state.violations.some((entry) => entry.id === record.id)) return state;
  return { ...state, violations: [...state.violations, record] };
}

export function unresolvedViolations(state: AggregatorState): ViolationRecord[] {
  return state.violations.filter((entry) => entry.status !== "resolved");
}

function updateViolation(state: AggregatorState, id: string, update: (record: ViolationRecord) => ViolationRecord): AggregatorState {
  const index = state.violations.findIndex((entry) => entry.id === id);
  if (index < 0) throw new RangeError(`Unknown violation ${id}`);
  const violations = [...state.violations];
  violations[index] = update(violations[index]!);
  return settleViolations({ ...state, violations });
}

/**
 * An authorized operator has reviewed the violation. Recorded with identity, reason and time. Does not
 * by itself unblock anything: `settleViolations` still requires the underlying condition to be met.
 */
export function acknowledgeViolation(state: AggregatorState, id: string, decision: OperatorDecision): AggregatorState {
  return updateViolation(state, id, (record) => {
    if (record.status === "resolved") throw new RangeError(`Violation ${id} is already resolved`);
    return { ...record, status: "acknowledged", acknowledgements: [...record.acknowledgements, decision] };
  });
}

/**
 * Resolves a conflicting observation by keeping the recorded observation (the one already aggregated
 * and stored). Replacing it with the other observation is a correction, not a resolution.
 */
export function resolveConflict(state: AggregatorState, id: string, decision: OperatorDecision): AggregatorState {
  return updateViolation(state, id, (record) => {
    if (record.violation.kind !== "conflicting-observation") throw new RangeError(`Violation ${id} is not a conflicting observation`);
    if (record.status === "resolved") throw new RangeError(`Violation ${id} is already resolved`);
    return { ...record, status: "resolved", acknowledgements: [...record.acknowledgements, decision], resolution: { by: decision, resolvedAt: decision.decidedAt, basis: "operator-accepted-recorded" } };
  });
}

/** Resolves acknowledged violations whose required ids are now accounted for. Idempotent. */
export function settleViolations(state: AggregatorState): AggregatorState {
  if (state.contiguousThroughId === null) return state;
  const through = BigInt(state.contiguousThroughId);
  let changed = false;
  const violations = state.violations.map((record) => {
    if (record.status !== "acknowledged" || record.requiresThroughId === null || BigInt(record.requiresThroughId) > through) return record;
    changed = true;
    const last = record.acknowledgements.at(-1)!;
    return { ...record, status: "resolved" as const, resolution: { by: null, resolvedAt: last.decidedAt, basis: "acknowledged-and-accounted" as const } };
  });
  return changed ? { ...state, violations } : state;
}

/** Whether an unresolved violation could affect the candle [openTime, closeTime). */
function blockedByViolation(state: AggregatorState, openTime: number, closeTime: number): boolean {
  return state.violations.some((record) => record.status !== "resolved" && record.scope.fromTime < closeTime && record.scope.toTime >= openTime);
}

/** Checks the observed-behaviour hypotheses against the nearest known ids either side of `trade`. */
function detectViolations(state: AggregatorState, trade: NormalizedTrade, id: bigint): ProviderViolation[] {
  const found: ProviderViolation[] = [];
  const detectedAt = trade.processedAt;
  if (state.contiguousThroughId !== null) {
    const lower = [...state.ahead].reverse().find((entry) => BigInt(entry.id) < id) ?? { id: state.contiguousThroughId, time: state.contiguousThroughTime! };
    const higher = state.ahead.find((entry) => BigInt(entry.id) > id);
    for (const neighbour of [lower, higher]) {
      if (!neighbour) continue;
      const below = BigInt(neighbour.id) < id;
      if (below ? neighbour.time > trade.exchangeTime : neighbour.time < trade.exchangeTime) {
        found.push({ kind: "time-order", tradeId: trade.tradeId, exchangeTime: trade.exchangeTime, neighbourId: neighbour.id, neighbourTime: neighbour.time, detectedAt });
      }
    }
  }
  return found;
}

export function ingestTrade(state: AggregatorState, trade: NormalizedTrade): { state: AggregatorState; outcome: IngestOutcome } {
  if (trade.assetId !== state.assetId || trade.providerId !== state.providerId) return { state, outcome: "foreign" };
  const id = BigInt(trade.tradeId);

  if (state.contiguousThroughId !== null) {
    const through = BigInt(state.contiguousThroughId);
    if (id < BigInt(state.firstSeenId!)) return { state, outcome: "before-start" };
    if (inAbandoned(state, id)) return { state, outcome: "late" };
    if (id <= through) return { state, outcome: "duplicate" };
    if (state.ahead.some((entry) => BigInt(entry.id) === id)) return { state, outcome: "duplicate" };
  }

  const withViolations = detectViolations(state, trade, id).reduce(recordViolation, state);

  // The id is accounted for even when the trade is late, so the watermark never stalls on it.
  let next: AggregatorState;
  if (state.contiguousThroughId === null) {
    next = { ...withViolations, firstSeenId: trade.tradeId, contiguousThroughId: trade.tradeId, contiguousThroughTime: trade.exchangeTime };
  } else if (id === BigInt(state.contiguousThroughId) + 1n) {
    next = absorbAhead({
      ...withViolations,
      contiguousThroughId: trade.tradeId,
      contiguousThroughTime: Math.max(state.contiguousThroughTime ?? trade.exchangeTime, trade.exchangeTime),
    });
  } else {
    const ahead = [...state.ahead, { id: trade.tradeId, time: trade.exchangeTime }].sort((a, b) => compareIds(a.id, b.id));
    next = { ...withViolations, ahead };
  }

  const { openTime, closeTime } = intervalBounds(trade.exchangeTime, "1m");
  if (state.finalizedThrough !== null && closeTime <= state.finalizedThrough) return { state: next, outcome: "late" };
  const seeding = state.contiguousThroughId === null;
  next = { ...next, forming: { ...next.forming, [openTime]: applyToCandle(state.forming[openTime], trade, seeding) } };
  return { state: next, outcome: "accepted" };
}

/** Unresolved trade-id gaps, ascending. */
export function openGaps(state: AggregatorState): TradeGap[] {
  const gaps: TradeGap[] = [];
  if (state.contiguousThroughId === null) return gaps;
  let previousId = BigInt(state.contiguousThroughId);
  let previousTime = state.contiguousThroughTime!;
  for (const entry of state.ahead) {
    const id = BigInt(entry.id);
    if (id > previousId + 1n) {
      gaps.push({ fromId: String(previousId + 1n), toId: String(id - 1n), afterTime: previousTime, beforeTime: entry.time });
    }
    previousId = id;
    previousTime = Math.max(previousTime, entry.time);
  }
  return gaps;
}

/** The evidence that closes a candle ending at `closeTime`, or `null` if its end isn't established. */
function boundaryEvidence(state: AggregatorState, closeTime: number): FinalizationEvidence | null {
  if (state.contiguousThroughId === null || state.contiguousThroughTime! < closeTime) return null;
  return { method: "boundary-trade", throughTradeId: state.contiguousThroughId, boundaryTime: state.contiguousThroughTime! };
}

/**
 * Finalizes, in time order, every forming candle whose end is established by the completeness watermark.
 * Stops at the first candle that can't be finalized, so final candles
 * never have a non-final candle before them. A candle an unresolved violation could affect is not
 * finalized, and neither is anything after it. Independent of wall-clock time by design.
 */
export function finalizeDue(state: AggregatorState): { state: AggregatorState; finalized: MarketCandle[]; records: FinalizationRecord[] } {
  state = settleViolations(state);
  const forming = { ...state.forming };
  const finalized: MarketCandle[] = [];
  const records: FinalizationRecord[] = [];
  let finalizedThrough = state.finalizedThrough;
  for (const openTime of Object.keys(forming).map(Number).sort((a, b) => a - b)) {
    const entry = forming[openTime]!;
    const evidence = boundaryEvidence(state, entry.candle.closeTime);
    if (!evidence || blockedByViolation(state, openTime, entry.candle.closeTime)) break;
    finalized.push({ ...entry.candle, status: "final" });
    records.push({ assetId: state.assetId, openTime, closeTime: entry.candle.closeTime, evidence });
    finalizedThrough = entry.candle.closeTime;
    delete forming[openTime];
  }
  return { state: { ...state, forming, finalizedThrough }, finalized, records };
}

/** What to reconcile over REST for a quiet market: history from `fromId`, to settle the candle ending `closeTime`. */
export interface QuietReconcileRequest {
  openTime: number;
  closeTime: number;
  fromId: string;
}

/**
 * The oldest forming candle whose end has no evidence `quietReconcileAfterMs` after it closed, by the
 * provider's clock. `providerNow` comes from `estimateProviderNow` and is `null` unless our clock is
 * synced; then nothing is due. Open gaps go to gap recovery first, and violations block everything.
 */
export function quietReconcileDue(state: AggregatorState, providerNow: number | null, thresholds: MarketDataThresholds): QuietReconcileRequest | null {
  if (providerNow === null || state.contiguousThroughId === null) return null;
  if (unresolvedViolations(state).length > 0 || state.ahead.length > 0) return null;
  const oldest = formingCandles(state).find((candle) => boundaryEvidence(state, candle.closeTime) === null);
  if (!oldest || providerNow < oldest.closeTime + thresholds.quietReconcileAfterMs) return null;
  return { openTime: oldest.openTime, closeTime: oldest.closeTime, fromId: String(BigInt(state.contiguousThroughId) + 1n) };
}

export type RestAssessment =
  /** The pages so far end on a full page: fetch the next one from `fromId`. */
  | { kind: "continue"; fromId: string }
  /** A contiguous trade at or past `closeTime` was found. Ingest `trades`; `finalizeDue` then has its boundary trade. */
  | { kind: "boundary"; trades: NormalizedTrade[] }
  /**
   * History ended (short page) before `closeTime`. Ingest `trades`; the candle stays provisional. This is
   * not evidence of completeness, however often it repeats: count it as a failed attempt.
   */
  | { kind: "no-boundary"; trades: NormalizedTrade[] }
  /** `restMaxPages` full pages and still no boundary: a failed attempt. Ingest `trades`. */
  | { kind: "incomplete"; trades: NormalizedTrade[] }
  /** The pages contradict pagination or ordering assumptions: a failed attempt and a violation. */
  | { kind: "inconsistent"; violation: ProviderViolation };

/**
 * Checks paginated REST history read from `fromId` (page n+1 requested from page n's last id plus one)
 * for a candle ending `closeTime`. Behaviour verified for Binance `historicalTrades` (Checkpoint 2.1),
 * and still checked on every page: the first page starts at `fromId` (inclusive), ids are ascending and
 * contiguous within and across pages, times never decrease, no page exceeds its limit, no page follows a
 * short page, and no page asked for more than `restPageLimit` (the provider clamps silently, so a larger
 * limit would make a full page look short).
 */
export function assessRestHistory(
  fromId: string,
  closeTime: number,
  pages: readonly RestTradePage[],
  thresholds: MarketDataThresholds,
  detectedAt: number,
): RestAssessment {
  const inconsistent = (detail: string): RestAssessment => ({ kind: "inconsistent", violation: { kind: "rest-inconsistent", detail, detectedAt, fromId } });
  if (pages.length === 0) return { kind: "continue", fromId };
  const trades: NormalizedTrade[] = [];
  let expected = BigInt(fromId);
  let lastTime = Number.NEGATIVE_INFINITY;
  for (const [index, page] of pages.entries()) {
    if (BigInt(page.requestedFromId) !== expected) return inconsistent(`page ${index} requested from ${page.requestedFromId}, expected ${expected}`);
    if (page.limit > thresholds.restPageLimit) return inconsistent(`page ${index} asked for ${page.limit}, above the page limit ${thresholds.restPageLimit}`);
    if (page.trades.length > page.limit) return inconsistent(`page ${index} exceeds its limit`);
    for (const trade of page.trades) {
      if (BigInt(trade.tradeId) !== expected) return inconsistent(`page ${index} has id ${trade.tradeId}, expected ${expected}`);
      if (trade.exchangeTime < lastTime) return inconsistent(`page ${index} id ${trade.tradeId} goes back in time`);
      trades.push(trade);
      expected += 1n;
      lastTime = trade.exchangeTime;
      if (trade.exchangeTime >= closeTime) return { kind: "boundary", trades };
    }
    const short = page.trades.length < page.limit;
    const last = index === pages.length - 1;
    if (short && !last) return inconsistent(`page ${index} is short but more pages followed`);
    if (short) return { kind: "no-boundary", trades };
  }
  if (pages.length >= thresholds.restMaxPages) return { kind: "incomplete", trades };
  return { kind: "continue", fromId: String(expected) };
}

/**
 * Gives up on the missing ids of an exhausted gap-recovery task. Throws unless the task is exhausted, so
 * a gap is never skipped without its bounded retries. Forming candles whose interval could hold the
 * missing trades are marked `gap`. The ids are remembered, so if they arrive later they are `late`
 * instead of silently changing a candle. Never automatic: an authorized operator decides it, and the
 * decision is recorded with the attempts and last error.
 */
export function abandonGap(state: AggregatorState, task: RecoveryTask, decision: OperatorDecision): AggregatorState {
  const abandonedAt = decision.decidedAt;
  if (task.target.kind !== "gap" || task.status !== "exhausted") throw new RangeError("Only an exhausted gap-recovery task can abandon a gap");
  const low = BigInt(task.target.fromId);
  const high = BigInt(task.target.toId);
  const affected = openGaps(state).filter((gap) => BigInt(gap.fromId) <= high && BigInt(gap.toId) >= low);
  if (affected.length === 0) return state;
  const forming = { ...state.forming };
  const abandoned = [...state.abandoned];
  for (const gap of affected) {
    const fromId = BigInt(gap.fromId) > low ? gap.fromId : String(low);
    const toId = BigInt(gap.toId) < high ? gap.toId : String(high);
    abandoned.push({ fromId, toId, afterTime: gap.afterTime, beforeTime: gap.beforeTime, attempts: task.attempts, lastError: task.lastError, abandonedAt, decidedBy: decision });
    for (const [openTime, entry] of Object.entries(forming)) {
      if (entry.candle.closeTime > gap.afterTime && entry.candle.openTime <= gap.beforeTime) {
        forming[Number(openTime)] = { ...entry, candle: { ...entry.candle, quality: worse(entry.candle.quality, "gap") } };
      }
    }
  }
  // Abandoned ids directly above the watermark count as resolved for it.
  let next: AggregatorState = { ...state, forming, abandoned };
  let through = BigInt(next.contiguousThroughId!);
  let throughTime = next.contiguousThroughTime!;
  const ahead = [...next.ahead];
  for (;;) {
    const range = abandoned.find((entry) => BigInt(entry.fromId) === through + 1n);
    if (range) {
      through = BigInt(range.toId);
      continue;
    }
    if (ahead.length > 0 && BigInt(ahead[0]!.id) === through + 1n) {
      const entry = ahead.shift()!;
      through = BigInt(entry.id);
      throughTime = Math.max(throughTime, entry.time);
      continue;
    }
    break;
  }
  next = { ...next, ahead, contiguousThroughId: String(through), contiguousThroughTime: throughTime };
  return settleViolations(next);
}

/** Forming (non-final) 1-minute candles, oldest first. */
export function formingCandles(state: AggregatorState): MarketCandle[] {
  return Object.values(state.forming)
    .map((entry) => entry.candle)
    .sort((a, b) => a.openTime - b.openTime);
}

/** Builds one 1-minute candle from a complete set of trades (duplicates by id ignored). Used for corrections. */
export function buildCandle(trades: readonly NormalizedTrade[], quality: CandleQuality = "complete"): MarketCandle {
  const unique = [...new Map(trades.map((trade) => [trade.tradeId, trade])).values()];
  if (unique.length === 0) throw new RangeError("A candle needs at least one trade");
  const { openTime } = intervalBounds(unique[0]!.exchangeTime, "1m");
  let entry: FormingEntry | undefined;
  for (const trade of unique) {
    if (intervalBounds(trade.exchangeTime, "1m").openTime !== openTime) throw new RangeError("Trades span more than one interval");
    entry = applyToCandle(entry, trade, false);
  }
  return { ...entry!.candle, quality };
}

/**
 * Audited correction of a final 1-minute candle from its full trade set. Returns the new revision and the
 * record to store beside it; the previous revision is part of the record, never discarded.
 */
export function correctCandle(
  previous: MarketCandle,
  trades: readonly NormalizedTrade[],
  reason: CandleCorrection["reason"],
  authorizedBy: OperatorDecision,
): CandleCorrection {
  const correctedAt = authorizedBy.decidedAt;
  if (previous.status !== "final") throw new RangeError("Only final candles are corrected; forming candles just update");
  const rebuilt = buildCandle(trades, previous.quality === "gap" && reason !== "gap-recovered" ? "gap" : "complete");
  if (rebuilt.openTime !== previous.openTime || rebuilt.assetId !== previous.assetId) throw new RangeError("Trades are for a different candle");
  const next: MarketCandle = { ...rebuilt, status: "final", revision: previous.revision + 1 };
  return {
    assetId: previous.assetId,
    intervalId: previous.intervalId,
    openTime: previous.openTime,
    fromRevision: previous.revision,
    toRevision: next.revision,
    reason,
    correctedAt,
    previous,
    next,
    authorizedBy,
    tradeIds: [...new Set(trades.map((trade) => trade.tradeId))].sort(compareIds),
  };
}

/**
 * Rolls 1-minute candles up to `intervalId`. A rolled candle is final only when all its minutes are final
 * and its whole interval ends at or before `finalizedThrough`. Minutes without trades simply contribute
 * nothing; no candle is created for an interval that had no trades.
 */
export function rollUp(minutes: readonly MarketCandle[], intervalId: TimeframeId, finalizedThrough: number | null): MarketCandle[] {
  if (intervalId === "1m") return [...minutes].sort((a, b) => a.openTime - b.openTime);
  const buckets = new Map<number, MarketCandle[]>();
  for (const candle of minutes) {
    if (candle.intervalId !== "1m") throw new RangeError("Roll up from 1-minute candles only");
    const { openTime } = intervalBounds(candle.openTime, intervalId);
    buckets.set(openTime, [...(buckets.get(openTime) ?? []), candle]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([openTime, children]) => {
      const sorted = [...children].sort((a, b) => a.openTime - b.openTime);
      const first = sorted[0]!;
      const last = sorted.at(-1)!;
      const { closeTime } = intervalBounds(openTime, intervalId);
      const final = sorted.every((child) => child.status === "final") && finalizedThrough !== null && closeTime <= finalizedThrough;
      return {
        ...first,
        intervalId,
        openTime,
        closeTime,
        close: last.close,
        high: sorted.map((child) => child.high).reduce(maxDecimal),
        low: sorted.map((child) => child.low).reduce(minDecimal),
        volume: sorted.some((child) => child.volume === null)
          ? null
          : sorted.map((child) => child.volume!).reduce(addDecimal),
        tradeCount: sorted.reduce((sum, child) => sum + child.tradeCount, 0),
        lastTradeId: last.lastTradeId,
        quality: sorted.map((child) => child.quality).reduce(worse),
        status: final ? "final" : "forming",
        revision: 1,
      } satisfies MarketCandle;
    });
}

/** The chart's display model. Numbers are for rendering only; the decimal candle stays authoritative. */
export function toChartCandle(candle: MarketCandle, precision: number): Candle {
  return {
    timestamp: candle.openTime,
    open: roundPrice(toDisplayNumber(candle.open), precision),
    high: roundPrice(toDisplayNumber(candle.high), precision),
    low: roundPrice(toDisplayNumber(candle.low), precision),
    close: roundPrice(toDisplayNumber(candle.close), precision),
    volume: candle.volume === null ? null : toDisplayNumber(candle.volume),
    status: candle.status === "final" ? "closed" : "forming",
  };
}
