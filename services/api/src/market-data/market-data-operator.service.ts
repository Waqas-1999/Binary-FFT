import { HttpStatus, Injectable } from "@nestjs/common";
import { correctCandle, providerInstruments, type MarketCandle, type NormalizedTrade, type OperatorDecision } from "@repo/trading";
import { ApiError } from "../common/api-error.ts";
import { PrismaService } from "../database/prisma.service.ts";
import { Prisma } from "../generated/prisma/client.js";
import { MarketDataIngestionService } from "./market-data-ingestion.service.ts";

/** Proof that `authorize` checked this user. Only this service creates one. */
export interface AuthorizedOperator {
  readonly userId: string;
  readonly grantId: string;
  readonly authorizedAt: number;
}

const authorizedOperators = new WeakSet<AuthorizedOperator>();

/**
 * Human operator actions on market-data integrity. Backend contract only: there is no HTTP endpoint and
 * no admin UI yet. A future endpoint must authenticate the session (AuthGuard, recent re-authentication)
 * and pass the session's user id; this service then checks the operator grant on every action.
 *
 * Every action records operator identity, reason, target, evidence and time. None of them by itself
 * establishes completeness: acknowledging a violation never clears a gap or unblocks finalization.
 */
@Injectable()
export class MarketDataOperatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ingestion: MarketDataIngestionService,
  ) {}

  /** An active user with an unrevoked market-data operator grant, or 403. */
  async authorize(userId: string, now: number = Date.now()): Promise<AuthorizedOperator> {
    const grant = await this.prisma.marketDataOperatorGrant.findFirst({
      where: { userId, revokedAt: null, user: { status: "ACTIVE" } },
      orderBy: { grantedAt: "desc" },
    });
    if (!grant) throw new ApiError(HttpStatus.FORBIDDEN, "FORBIDDEN", "Not a market-data operator");
    const operator: AuthorizedOperator = Object.freeze({ userId, grantId: grant.id, authorizedAt: now });
    authorizedOperators.add(operator);
    return operator;
  }

  private decision(operator: AuthorizedOperator, reason: string, now: number): OperatorDecision {
    if (!authorizedOperators.has(operator)) throw new ApiError(HttpStatus.FORBIDDEN, "FORBIDDEN", "Operator not authorized");
    const trimmed = reason.trim();
    if (trimmed.length < 10 || trimmed.length > 500) throw new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "Give a reason of 10 to 500 characters");
    return { operatorUserId: operator.userId, reason: trimmed, decidedAt: now };
  }

  /** Records review of a violation. It stays blocking until its condition is met (see `settleViolations`). */
  async acknowledgeViolation(operator: AuthorizedOperator, providerSymbol: string, violationId: string, reason: string, now: number = Date.now()): Promise<void> {
    const decision = this.decision(operator, reason, now);
    await this.ingestion.withInstrument(providerSymbol, (ingestor) => ingestor.acknowledge(violationId, decision));
  }

  /** Keeps the recorded observation of a conflicting trade. Replacing it is a correction instead. */
  async resolveConflict(operator: AuthorizedOperator, providerSymbol: string, violationId: string, reason: string, now: number = Date.now()): Promise<void> {
    const decision = this.decision(operator, reason, now);
    await this.ingestion.withInstrument(providerSymbol, (ingestor) => ingestor.resolveConflict(violationId, decision));
  }

  /** Gives up on an exhausted gap: affected candles are marked `gap`, and the decision is kept. */
  async abandonGap(operator: AuthorizedOperator, providerSymbol: string, taskId: string, reason: string, now: number = Date.now()): Promise<void> {
    const decision = this.decision(operator, reason, now);
    await this.ingestion.withInstrument(providerSymbol, (ingestor) => ingestor.abandonGap(taskId, decision));
  }

  /** Starts a new round of an exhausted recovery task. */
  async restartRecovery(operator: AuthorizedOperator, providerSymbol: string, taskId: string, reason: string, now: number = Date.now()): Promise<void> {
    const decision = this.decision(operator, reason, now);
    await this.ingestion.withInstrument(providerSymbol, (ingestor) => ingestor.restartRecovery(taskId, decision));
  }

  /**
   * Applies a correction proposal: rebuilds the final 1m candle from every stored trade in its interval
   * as revision n+1. The previous revision stays; the correction row and a decision row record who and
   * why. Idempotent: a second apply of the same proposal is refused.
   */
  async applyCorrection(operator: AuthorizedOperator, providerSymbol: string, proposalId: string, reason: string, now: number = Date.now()): Promise<{ correctionId: string; revision: number }> {
    const decision = this.decision(operator, reason, now);
    const instrument = providerInstruments.find((entry) => entry.providerSymbol === providerSymbol);
    if (!instrument) throw new ApiError(HttpStatus.NOT_FOUND, "NOT_FOUND", "Unknown instrument");
    const key = { providerId: instrument.providerId, providerSymbol };

    try {
      return await this.prisma.$transaction(async (tx) => {
        const proposal = await tx.marketCorrectionProposal.findUnique({ where: { providerId_providerSymbol_id: { ...key, id: proposalId } } });
        if (!proposal || proposal.status !== "OPEN") throw new ApiError(HttpStatus.CONFLICT, "VALIDATION_FAILED", "No open correction proposal");
        const latest = await tx.marketCandleRevision.findFirst({
          where: { providerId: instrument.providerId, assetId: proposal.assetId, intervalId: "1m", openTime: proposal.openTime },
          orderBy: { revision: "desc" },
        });
        if (!latest) throw new ApiError(HttpStatus.CONFLICT, "VALIDATION_FAILED", "The candle is not final; forming candles are never corrected");
        const rows = await tx.marketTrade.findMany({ where: { ...key, exchangeTime: { gte: latest.openTime, lt: latest.closeTime } }, orderBy: { tradeId: "asc" } });
        const trades: NormalizedTrade[] = rows.map((row) => ({
          assetId: instrument.assetId,
          providerId: instrument.providerId,
          providerSymbol,
          tradeId: row.tradeId.toString(),
          price: row.price,
          quantity: row.quantity,
          exchangeTime: row.exchangeTime.getTime(),
          eventTime: row.eventTime?.getTime() ?? null,
          receivedAt: row.receivedAt.getTime(),
          processedAt: row.processedAt.getTime(),
          clockOffsetMs: row.clockOffsetMs,
        }));
        const previous: MarketCandle = {
          assetId: instrument.assetId,
          intervalId: "1m",
          openTime: latest.openTime.getTime(),
          closeTime: latest.closeTime.getTime(),
          open: latest.open,
          high: latest.high,
          low: latest.low,
          close: latest.close,
          volume: latest.volume,
          tradeCount: latest.tradeCount,
          firstTradeId: latest.firstTradeId.toString(),
          lastTradeId: latest.lastTradeId.toString(),
          providerId: instrument.providerId,
          methodology: "trade-agg-v1",
          quality: latest.quality.toLowerCase() as MarketCandle["quality"],
          status: "final",
          revision: latest.revision,
        };
        const correction = correctCandle(previous, trades, "late-trades", decision);
        const record = await tx.marketCandleCorrection.create({
          data: {
            providerId: instrument.providerId,
            assetId: instrument.assetId,
            intervalId: "1m",
            openTime: latest.openTime,
            fromRevision: correction.fromRevision,
            toRevision: correction.toRevision,
            reason: correction.reason,
            operatorUserId: decision.operatorUserId,
            operatorReason: decision.reason,
            tradeIds: correction.tradeIds,
            proposalId,
            correctedAt: new Date(correction.correctedAt),
          },
        });
        const next = correction.next;
        await tx.marketCandleRevision.create({
          data: {
            providerId: next.providerId,
            assetId: next.assetId,
            intervalId: next.intervalId,
            openTime: new Date(next.openTime),
            closeTime: new Date(next.closeTime),
            revision: next.revision,
            open: next.open,
            high: next.high,
            low: next.low,
            close: next.close,
            volume: next.volume,
            tradeCount: next.tradeCount,
            firstTradeId: BigInt(next.firstTradeId),
            lastTradeId: BigInt(next.lastTradeId),
            methodology: next.methodology,
            quality: next.quality.toUpperCase() as "COMPLETE" | "PARTIAL" | "GAP",
            evidence: { correctionId: record.id, proposalId },
          },
        });
        const updated = await tx.marketCorrectionProposal.updateMany({ where: { ...key, id: proposalId, status: "OPEN" }, data: { status: "APPLIED", resolvedAt: new Date(now), correctionId: record.id } });
        if (updated.count !== 1) throw new ApiError(HttpStatus.CONFLICT, "VALIDATION_FAILED", "Correction proposal changed concurrently");
        await tx.marketOperatorDecision.create({
          data: { ...key, action: "apply-correction", targetId: proposalId, operatorUserId: decision.operatorUserId, reason: decision.reason, evidence: { correctionId: record.id, fromRevision: correction.fromRevision, toRevision: correction.toRevision, tradeIds: correction.tradeIds }, decidedAt: new Date(now) },
        });
        return { correctionId: record.id, revision: next.revision };
      });
    } catch (error) {
      // Two operators applying corrections to one candle at once: the revision key refuses the second.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ApiError(HttpStatus.CONFLICT, "VALIDATION_FAILED", "The candle was corrected concurrently");
      throw error;
    }
  }
}
