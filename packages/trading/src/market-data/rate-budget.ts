/**
 * One REST rate budget per provider and outbound IP, shared by every recovery task. Tasks never hold
 * budgets of their own, so together they can't exceed the provider limit.
 *
 * - Requests are counted in fixed one-minute windows (Binance counts REQUEST_WEIGHT per IP per minute).
 * - `recovery` may use at most `recoveryShare` of the limit; `operational` (clock samples, operator-run
 *   recovery) may use up to `recoveryShare + operationalShare`. The rest is never used, as headroom for
 *   anything else sharing the IP.
 * - The provider's own count (`X-MBX-USED-WEIGHT-1M`) is trusted when it is higher than ours.
 * - 429 pauses every task until `Retry-After`. 418 and 403 block the provider until an operator clears it
 *   (or, for 418, `Retry-After` passes and an operator clears it): nothing retries into a ban.
 *
 * `RateBudget` is the port; `InMemoryRateBudget` serves one process and tests, and the API implements it
 * on Redis so several processes share one count.
 */

export type BudgetPurpose = "recovery" | "operational";

export type BlockReason = "rate-limited" | "ip-banned" | "waf-blocked";

export interface RateBudgetConfig {
  /** Provider limit per window, e.g. 6 000 weight per minute. */
  limitPerWindow: number;
  windowMs: number;
  recoveryShare: number;
  operationalShare: number;
}

export const binanceRateBudgetConfig: RateBudgetConfig = { limitPerWindow: 6_000, windowMs: 60_000, recoveryShare: 0.25, operationalShare: 0.15 };

/** `budget-unavailable`: the shared budget could not be consulted (e.g. Redis down). Fails closed: nothing is sent. */
export type BudgetGrant = { granted: true } | { granted: false; retryAt: number | null; reason: "window-full" | "budget-unavailable" | BlockReason };

export interface BudgetStatus {
  used: number;
  windowStart: number;
  blockedUntil: number | null;
  /** `null` with `blockedUntil` set means a 429 pause; otherwise the provider block reason. */
  blockReason: BlockReason | null;
}

export interface RateBudget {
  acquire(weight: number, purpose: BudgetPurpose, now: number): Promise<BudgetGrant>;
  /** The provider reported this much weight used in the current window. */
  observeUsedWeight(used: number, now: number): Promise<void>;
  /** 429: pause everything until `untilMs`. Never shortens an existing pause. */
  pause(untilMs: number, now: number): Promise<void>;
  /** 418/403: block until an operator clears it. */
  block(reason: Exclude<BlockReason, "rate-limited">, now: number, retryAfterMs: number | null): Promise<void>;
  clearBlock(): Promise<void>;
  status(now: number): Promise<BudgetStatus>;
}

export function budgetCap(config: RateBudgetConfig, purpose: BudgetPurpose): number {
  const share = purpose === "recovery" ? config.recoveryShare : config.recoveryShare + config.operationalShare;
  return Math.floor(config.limitPerWindow * share);
}

export const windowStartOf = (now: number, windowMs: number) => Math.floor(now / windowMs) * windowMs;

export class InMemoryRateBudget implements RateBudget {
  private used = 0;
  private windowStart = 0;
  private pausedUntil: number | null = null;
  private blocked: { reason: Exclude<BlockReason, "rate-limited">; until: number | null } | null = null;

  constructor(private readonly config: RateBudgetConfig) {}

  private roll(now: number): void {
    const start = windowStartOf(now, this.config.windowMs);
    if (start !== this.windowStart) {
      this.windowStart = start;
      this.used = 0;
    }
  }

  async acquire(weight: number, purpose: BudgetPurpose, now: number): Promise<BudgetGrant> {
    if (this.blocked) return { granted: false, retryAt: null, reason: this.blocked.reason };
    if (this.pausedUntil !== null && now < this.pausedUntil) return { granted: false, retryAt: this.pausedUntil, reason: "rate-limited" };
    this.roll(now);
    if (this.used + weight > budgetCap(this.config, purpose)) return { granted: false, retryAt: this.windowStart + this.config.windowMs, reason: "window-full" };
    this.used += weight;
    return { granted: true };
  }

  async observeUsedWeight(used: number, now: number): Promise<void> {
    this.roll(now);
    this.used = Math.max(this.used, used);
  }

  async pause(untilMs: number): Promise<void> {
    this.pausedUntil = Math.max(this.pausedUntil ?? 0, untilMs);
  }

  async block(reason: Exclude<BlockReason, "rate-limited">, now: number, retryAfterMs: number | null): Promise<void> {
    this.blocked = { reason, until: retryAfterMs === null ? null : now + retryAfterMs };
  }

  async clearBlock(): Promise<void> {
    this.blocked = null;
  }

  async status(now: number): Promise<BudgetStatus> {
    this.roll(now);
    if (this.blocked) return { used: this.used, windowStart: this.windowStart, blockedUntil: this.blocked.until, blockReason: this.blocked.reason };
    const paused = this.pausedUntil !== null && now < this.pausedUntil;
    return { used: this.used, windowStart: this.windowStart, blockedUntil: paused ? this.pausedUntil : null, blockReason: paused ? "rate-limited" : null };
  }
}
