import type { MarketDataThresholds } from "./contracts.ts";

/**
 * Bounded recovery with backoff, as a pure state machine. One task per trade-id gap or per quiet-market
 * reconciliation. The clock is injected (`now`), and delays are deterministic; jitter, if wanted, is the
 * scheduler's business.
 *
 *   due ──attempt fails──► waiting ──nextAttemptAt──► due ...   after recoveryMaxAttempts: exhausted
 *    └──attempt succeeds──► succeeded
 *
 * Exhausted is never silent:
 * - gap: the caller must call `abandonGap` with the task, which marks the affected candles `gap` and
 *   records a `GapAbandonment` with the attempts and last error.
 * - quiet: the candle stays forming (provisional). It finalizes only when a boundary trade arrives; it is
 *   never finalized on the timer or on empty REST pages.
 *
 * Request budget: `historicalTrades` costs 25 weight per page regardless of `limit` (measured), against
 * 6 000 per minute per IP. One task costs at most recoveryMaxAttempts × restMaxPages pages (defaults:
 * 50 pages, 1 250 weight); the scheduler must keep concurrent tasks within the IP budget.
 */

export type RecoveryTarget =
  | { kind: "gap"; fromId: string; toId: string }
  | { kind: "quiet"; closeTime: number };

export interface RecoveryTask {
  /** Deterministic per instrument and target, so a restart or a repeated detection finds the same task. */
  id: string;
  target: RecoveryTarget;
  status: "due" | "waiting" | "succeeded" | "exhausted";
  /** Failed attempts in this round. */
  attempts: number;
  /** Starts at 1; an operator retry of an exhausted task starts the next round. */
  round: number;
  nextAttemptAt: number;
  lastError: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export function recoveryTaskId(target: RecoveryTarget): string {
  return target.kind === "gap" ? `gap:${target.fromId}-${target.toId}` : `quiet:${target.closeTime}`;
}

export function startRecovery(target: RecoveryTarget, now: number): RecoveryTask {
  return { id: recoveryTaskId(target), target, status: "due", attempts: 0, round: 1, nextAttemptAt: now, lastError: null, startedAt: now, finishedAt: null };
}

/** A new round for an exhausted task, started by an authorized operator. Earlier rounds stay in the attempt log. */
export function restartRecovery(task: RecoveryTask, now: number): RecoveryTask {
  if (task.status !== "exhausted") throw new RangeError("Only an exhausted recovery task can be restarted");
  return { ...task, status: "due", attempts: 0, round: task.round + 1, nextAttemptAt: now, lastError: null, startedAt: now, finishedAt: null };
}

/** A budget denial: not a failed attempt (nothing was sent), just a later start. */
export function deferRecovery(task: RecoveryTask, until: number): RecoveryTask {
  assertOpen(task);
  return { ...task, status: "waiting", nextAttemptAt: Math.max(task.nextAttemptAt, until) };
}

/** Delay before retry number `attempt` (1-based): base, doubling, capped. */
export function retryDelayMs(attempt: number, thresholds: MarketDataThresholds): number {
  return Math.min(thresholds.recoveryMaxDelayMs, thresholds.recoveryBaseDelayMs * 2 ** Math.max(0, attempt - 1));
}

export function recoveryDue(task: RecoveryTask, now: number): boolean {
  return task.status === "due" || (task.status === "waiting" && now >= task.nextAttemptAt);
}

const assertOpen = (task: RecoveryTask) => {
  if (task.status === "succeeded" || task.status === "exhausted") throw new RangeError(`Recovery task already ${task.status}`);
};

/** How one REST request failed, as the adapter saw it. */
export type RestFailure =
  | { kind: "timeout" }
  | { kind: "network" }
  /** A 200 whose body failed validation: provider-side and possibly transient, so retried with backoff. */
  | { kind: "invalid-response" }
  | { kind: "http"; status: number; retryAfterSeconds: number | null; code: number | null };

export interface FailureClass {
  /** `false`: retrying can't help or would make things worse; the task exhausts immediately. */
  retryable: boolean;
  /** The next attempt waits at least this long, whatever the backoff says. */
  minDelayMs: number;
  /** For the task's `lastError` and alerts. */
  error: string;
  /** 418/403: the provider is refusing this IP. Open the feed circuit (`circuit-open`) for every asset. */
  providerBlocked: boolean;
}

/**
 * Binance HTTP semantics (general API information, verified Checkpoint 2.1):
 * - 429: rate limited. Honour `Retry-After` (seconds); without it, wait the maximum delay. Continuing
 *   after 429s earns an IP ban (418), escalating from 2 minutes to 3 days.
 * - 418: IP banned; `Retry-After` is the time until the ban ends. Never retried by a recovery task.
 * - 403: WAF block. Never retried.
 * - 5xx: provider-side error with unknown execution status. For a read-only GET, retry with backoff.
 * - Other 4xx (bad parameter, unknown symbol): the request is wrong. Retrying only spends weight.
 * - Timeout or network error: retry with backoff.
 */
export function classifyRestFailure(failure: RestFailure, thresholds: MarketDataThresholds): FailureClass {
  if (failure.kind !== "http") return { retryable: true, minDelayMs: 0, error: failure.kind, providerBlocked: false };
  const { status, retryAfterSeconds, code } = failure;
  const label = `HTTP ${status}${code === null ? "" : ` (${code})`}`;
  const retryAfterMs = retryAfterSeconds === null ? null : Math.max(0, retryAfterSeconds) * 1_000;
  if (status === 429) return { retryable: true, minDelayMs: retryAfterMs ?? thresholds.recoveryMaxDelayMs, error: label, providerBlocked: false };
  if (status === 418 || status === 403) return { retryable: false, minDelayMs: retryAfterMs ?? 0, error: label, providerBlocked: true };
  if (status >= 500) return { retryable: true, minDelayMs: 0, error: label, providerBlocked: false };
  return { retryable: false, minDelayMs: 0, error: label, providerBlocked: false };
}

/**
 * A failed attempt: request failure, inconsistent or incomplete history, or history without a boundary
 * trade. `failure` (from `classifyRestFailure`) can force a longer wait or immediate exhaustion.
 */
export function recordRecoveryFailure(
  task: RecoveryTask,
  now: number,
  error: string,
  thresholds: MarketDataThresholds,
  failure: Pick<FailureClass, "retryable" | "minDelayMs"> = { retryable: true, minDelayMs: 0 },
): RecoveryTask {
  assertOpen(task);
  const attempts = task.attempts + 1;
  if (!failure.retryable || attempts >= thresholds.recoveryMaxAttempts) return { ...task, attempts, lastError: error, status: "exhausted", finishedAt: now };
  const delay = Math.max(retryDelayMs(attempts, thresholds), failure.minDelayMs);
  return { ...task, attempts, lastError: error, status: "waiting", nextAttemptAt: now + delay };
}

export function recordRecoverySuccess(task: RecoveryTask, now: number): RecoveryTask {
  assertOpen(task);
  return { ...task, status: "succeeded", finishedAt: now };
}
