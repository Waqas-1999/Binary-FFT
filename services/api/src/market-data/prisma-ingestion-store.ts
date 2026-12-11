import {
  StaleIngestionStateError,
  type IngestionCommit,
  type IngestionSnapshot,
  type IngestionStore,
  type InstrumentKey,
  type TradeFingerprint,
} from "@repo/trading";
import { Prisma, type PrismaClient } from "../generated/prisma/client.js";

const asJson = (value: unknown) => value as Prisma.InputJsonValue;
const date = (ms: number) => new Date(ms);
const upper = <T extends string>(value: T) => value.toUpperCase() as Uppercase<T>;

/**
 * `IngestionStore` on PostgreSQL. One commit is one transaction:
 * 1. Bump the state row's version, conditional on the version the commit was computed from. That takes
 *    the row lock, so concurrent commits for one instrument serialize, and a stale one is refused before
 *    anything else is written.
 * 2. Insert trades, final candle revisions, attempts and proposals (idempotent: duplicates skipped by key);
 *    upsert violation and task rows (their current lifecycle); append operator decisions.
 * Either all of it is stored or none of it.
 */
export class PrismaIngestionStore implements IngestionStore {
  constructor(private readonly prisma: PrismaClient) {}

  async load(key: InstrumentKey): Promise<{ snapshot: IngestionSnapshot; version: number } | null> {
    const row = await this.prisma.marketIngestionState.findUnique({ where: { providerId_providerSymbol: { providerId: key.providerId, providerSymbol: key.providerSymbol } } });
    return row ? { snapshot: row.snapshot as unknown as IngestionSnapshot, version: row.version } : null;
  }

  async findTrades(key: InstrumentKey, tradeIds: readonly string[]): Promise<Map<string, TradeFingerprint>> {
    if (tradeIds.length === 0) return new Map();
    const rows = await this.prisma.marketTrade.findMany({
      where: { providerId: key.providerId, providerSymbol: key.providerSymbol, tradeId: { in: tradeIds.map((id) => BigInt(id)) } },
      select: { tradeId: true, price: true, quantity: true, exchangeTime: true },
    });
    return new Map(rows.map((row) => [row.tradeId.toString(), { price: row.price, quantity: row.quantity, exchangeTime: row.exchangeTime.getTime() }]));
  }

  async commit(key: InstrumentKey, commit: IngestionCommit, expectedVersion: number | null): Promise<number> {
    const { providerId, providerSymbol } = key;
    const instrument = { providerId, providerSymbol };
    const { aggregator } = commit.snapshot;
    const stateFields = {
      snapshot: asJson(commit.snapshot),
      contiguousThroughId: aggregator.contiguousThroughId === null ? null : BigInt(aggregator.contiguousThroughId),
      finalizedThrough: aggregator.finalizedThrough === null ? null : date(aggregator.finalizedThrough),
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        let version: number;
        if (expectedVersion === null) {
          // A concurrent first commit collides on the primary key (P2002), which is the stale case.
          await tx.marketIngestionState.create({ data: { ...instrument, assetId: key.assetId, version: 1, ...stateFields } });
          version = 1;
        } else {
          const updated = await tx.marketIngestionState.updateMany({ where: { ...instrument, version: expectedVersion }, data: { ...stateFields, version: { increment: 1 } } });
          if (updated.count !== 1) throw new StaleIngestionStateError();
          version = expectedVersion + 1;
        }

        if (commit.trades.length > 0) {
          await tx.marketTrade.createMany({
            skipDuplicates: true,
            data: commit.trades.map(({ trade, source }) => ({
              ...instrument,
              tradeId: BigInt(trade.tradeId),
              assetId: trade.assetId,
              price: trade.price,
              quantity: trade.quantity,
              exchangeTime: date(trade.exchangeTime),
              eventTime: trade.eventTime === null ? null : date(trade.eventTime),
              receivedAt: date(trade.receivedAt),
              processedAt: date(trade.processedAt),
              clockOffsetMs: trade.clockOffsetMs,
              source: upper(source),
            })),
          });
        }

        if (commit.finalized.length > 0) {
          await tx.marketCandleRevision.createMany({
            skipDuplicates: true,
            data: commit.finalized.map(({ candle, record }) => ({
              providerId: candle.providerId,
              assetId: candle.assetId,
              intervalId: candle.intervalId,
              openTime: date(candle.openTime),
              closeTime: date(candle.closeTime),
              revision: candle.revision,
              open: candle.open,
              high: candle.high,
              low: candle.low,
              close: candle.close,
              volume: candle.volume,
              tradeCount: candle.tradeCount,
              firstTradeId: BigInt(candle.firstTradeId),
              lastTradeId: BigInt(candle.lastTradeId),
              methodology: candle.methodology,
              quality: upper(candle.quality),
              evidence: asJson(record.evidence),
            })),
          });
        }

        for (const record of commit.violations) {
          const fields = {
            kind: record.violation.kind,
            critical: record.violation.kind === "conflicting-observation",
            status: upper(record.status),
            scopeFromMs: BigInt(record.scope.fromTime),
            scopeToMs: BigInt(record.scope.toTime),
            record: asJson(record),
            resolvedAt: record.resolution ? date(record.resolution.resolvedAt) : null,
          };
          await tx.marketIntegrityViolation.upsert({
            where: { providerId_providerSymbol_id: { ...instrument, id: record.id } },
            create: { ...instrument, id: record.id, detectedAt: date(record.violation.detectedAt), ...fields },
            update: fields,
          });
        }

        for (const task of commit.tasks) {
          const fields = {
            status: upper(task.status),
            round: task.round,
            attempts: task.attempts,
            nextAttemptAt: date(task.nextAttemptAt),
            lastError: task.lastError?.slice(0, 500) ?? null,
            startedAt: date(task.startedAt),
            finishedAt: task.finishedAt === null ? null : date(task.finishedAt),
          };
          await tx.marketRecoveryTask.upsert({
            where: { providerId_providerSymbol_id: { ...instrument, id: task.id } },
            create: {
              ...instrument,
              id: task.id,
              kind: task.target.kind,
              fromId: task.target.kind === "gap" ? BigInt(task.target.fromId) : null,
              toId: task.target.kind === "gap" ? BigInt(task.target.toId) : null,
              closeTime: task.target.kind === "quiet" ? date(task.target.closeTime) : null,
              ...fields,
            },
            update: fields,
          });
        }

        if (commit.attempts.length > 0) {
          await tx.marketRecoveryAttempt.createMany({
            skipDuplicates: true,
            data: commit.attempts.map((attempt) => ({
              ...instrument,
              taskId: attempt.taskId,
              round: attempt.round,
              attempt: attempt.attempt,
              at: date(attempt.at),
              outcome: attempt.outcome,
              error: attempt.error?.slice(0, 500) ?? null,
              pages: attempt.pages,
              httpStatus: attempt.httpStatus,
            })),
          });
        }

        if (commit.proposals.length > 0) {
          await tx.marketCorrectionProposal.createMany({
            skipDuplicates: true,
            data: commit.proposals.map((proposal) => ({
              ...instrument,
              id: proposal.id,
              assetId: proposal.assetId,
              openTime: date(proposal.openTime),
              tradeId: BigInt(proposal.tradeId),
              source: upper(proposal.source),
              detectedAt: date(proposal.detectedAt),
            })),
          });
        }

        for (const { action, targetId, decision } of commit.decisions) {
          // Evidence: the target as it stood after the decision (violation record or task), including trade ids.
          const evidence =
            commit.snapshot.aggregator.violations.find((record) => record.id === targetId) ??
            commit.snapshot.tasks.find((task) => task.id === targetId) ??
            commit.tasks.find((task) => task.id === targetId) ??
            commit.snapshot.aggregator.abandoned.filter((range) => range.decidedBy === decision);
          await tx.marketOperatorDecision.create({
            data: { ...instrument, action, targetId, operatorUserId: decision.operatorUserId, reason: decision.reason, evidence: asJson(evidence ?? null), decidedAt: date(decision.decidedAt) },
          });
        }

        return version;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && expectedVersion === null) throw new StaleIngestionStateError();
      throw error;
    }
  }
}
