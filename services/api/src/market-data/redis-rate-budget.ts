import { budgetCap, windowStartOf, type BlockReason, type BudgetGrant, type BudgetPurpose, type BudgetStatus, type RateBudget, type RateBudgetConfig } from "@repo/trading";
import type { Redis } from "ioredis";

/**
 * `RateBudget` shared through Redis, so every recovery task in every API process draws on one count per
 * provider and IP. Check-and-count is one Lua script, so concurrent acquires can't overshoot. Fails
 * closed: if Redis can't be reached, nothing is granted.
 *
 * Keys (all under `mdrb:<provider>:`): `w:<windowStart>` weight used, `pause` (429, expires with
 * Retry-After), `block` (418/403, no expiry: cleared by an operator).
 */
const acquireScript = `
if redis.call('EXISTS', KEYS[1]) == 1 then return {-1, redis.call('GET', KEYS[1])} end
local paused = redis.call('PTTL', KEYS[2])
if paused > 0 then return {-2, paused} end
local used = tonumber(redis.call('GET', KEYS[3]) or '0')
if used + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return {-3, used} end
redis.call('INCRBY', KEYS[3], ARGV[1])
redis.call('PEXPIRE', KEYS[3], ARGV[3])
return {1, used + tonumber(ARGV[1])}
`;

const observeScript = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if tonumber(ARGV[1]) > used then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) end
return 1
`;

export class RedisRateBudget implements RateBudget {
  constructor(
    private readonly redis: Redis,
    private readonly providerId: string,
    private readonly config: RateBudgetConfig,
  ) {}

  private key(name: string): string {
    return `mdrb:${this.providerId}:${name}`;
  }

  private windowKey(now: number): string {
    return this.key(`w:${windowStartOf(now, this.config.windowMs)}`);
  }

  async acquire(weight: number, purpose: BudgetPurpose, now: number): Promise<BudgetGrant> {
    const windowStart = windowStartOf(now, this.config.windowMs);
    try {
      const [code, value] = (await this.redis.eval(acquireScript, 3, this.key("block"), this.key("pause"), this.windowKey(now), weight, budgetCap(this.config, purpose), this.config.windowMs * 2)) as [number, string | number];
      if (code === 1) return { granted: true };
      if (code === -1) return { granted: false, retryAt: null, reason: (JSON.parse(String(value)) as { reason: Exclude<BlockReason, "rate-limited"> }).reason };
      if (code === -2) return { granted: false, retryAt: now + Number(value), reason: "rate-limited" };
      return { granted: false, retryAt: windowStart + this.config.windowMs, reason: "window-full" };
    } catch {
      return { granted: false, retryAt: now + 5_000, reason: "budget-unavailable" };
    }
  }

  async observeUsedWeight(used: number, now: number): Promise<void> {
    await this.redis.eval(observeScript, 1, this.windowKey(now), Math.floor(used), this.config.windowMs * 2).catch(() => undefined);
  }

  async pause(untilMs: number, now: number): Promise<void> {
    const ttl = Math.max(1, Math.ceil(untilMs - now));
    // Never shortens an existing pause.
    const current = await this.redis.pttl(this.key("pause"));
    if (current < ttl) await this.redis.set(this.key("pause"), "429", "PX", ttl);
  }

  async block(reason: Exclude<BlockReason, "rate-limited">, now: number, retryAfterMs: number | null): Promise<void> {
    await this.redis.set(this.key("block"), JSON.stringify({ reason, at: now, until: retryAfterMs === null ? null : now + retryAfterMs }));
  }

  async clearBlock(): Promise<void> {
    await this.redis.del(this.key("block"));
  }

  async status(now: number): Promise<BudgetStatus> {
    const [used, pause, block] = await Promise.all([this.redis.get(this.windowKey(now)), this.redis.pttl(this.key("pause")), this.redis.get(this.key("block"))]);
    const windowStart = windowStartOf(now, this.config.windowMs);
    if (block) {
      const parsed = JSON.parse(block) as { reason: Exclude<BlockReason, "rate-limited">; until: number | null };
      return { used: Number(used ?? 0), windowStart, blockedUntil: parsed.until, blockReason: parsed.reason };
    }
    return { used: Number(used ?? 0), windowStart, blockedUntil: pause > 0 ? now + pause : null, blockReason: pause > 0 ? "rate-limited" : null };
  }
}
