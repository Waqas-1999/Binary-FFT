import type { FeedReason, FeedState, FeedStatus, MarketAssetId, MarketDataThresholds, ProviderId } from "./contracts.ts";
import { medianDecimal, outsideBand, type DecimalString } from "./decimal.ts";

/**
 * Per-asset feed health as a pure state machine. Time comes only from event timestamps and `tick(now)`,
 * so the clock is injected by whoever drives it (a real clock in the worker, a fake one in tests).
 *
 *   connecting ──first trade──► live ──no trade staleAfterMs──► stale ──unavailableAfterMs──► unavailable
 *        ▲                       ▲  ◄──────────── trade ────────────┘                          │
 *        │                       └──────────────── trade (only for reason no-updates) ◄─────────┘
 *   disconnected ◄── any state on provider disconnect ── reconnect: connecting, then recovering
 *   recovering ──recovered──► live
 *   unavailable(anomaly | circuit-open | disabled) is sticky: only its own clearing event leaves it.
 *
 * Only `live` means the price is current. Every other state must stop the UI implying it is.
 *
 * Stale and unavailable are connection-level: they measure silence on the whole provider connection
 * (any symbol's trades, pings, control frames), not one symbol's trading. A quiet symbol on a healthy
 * connection stays live; its last-trade age is reported separately by `symbolActivity`, which is
 * informational and never changes the feed state.
 */

export type FeedEvent =
  | { type: "connecting"; at: number }
  /** Socket open. If data was received before, history must be backfilled first: `recovering`. */
  | { type: "connected"; at: number }
  /** A trade for this asset. Also counts as connection activity. */
  | { type: "trade"; receivedAt: number; tradeTime: number }
  /** Any other message on the connection: other symbols' trades, pings, control frames. */
  | { type: "activity"; at: number }
  | { type: "disconnected"; at: number }
  /** Backfill after a reconnect finished (gaps filled or explicitly abandoned). */
  | { type: "recovered"; at: number }
  | { type: "anomaly"; at: number }
  | { type: "anomaly-cleared"; at: number }
  /** Too many failed connects: stop implying data will come soon. Cleared by the next `connected`. */
  | { type: "circuit-open"; at: number }
  | { type: "disabled"; at: number }
  | { type: "tick"; now: number };

export function initialFeedStatus(assetId: MarketAssetId, providerId: ProviderId, now: number): FeedStatus {
  return { assetId, providerId, state: "connecting", since: now, reason: null, lastTradeTime: null, lastReceivedAt: null, lastConnectionActivityAt: null };
}

const latest = (previous: number | null, next: number) => Math.max(previous ?? next, next);

const stickyReasons: ReadonlySet<FeedReason> = new Set(["anomaly", "circuit-open", "disabled"]);
const isSticky = (status: FeedStatus) => status.state === "unavailable" && status.reason !== null && stickyReasons.has(status.reason);

function enter(status: FeedStatus, state: FeedState, at: number, reason: FeedReason | null): FeedStatus {
  if (status.state === state && status.reason === reason) return status;
  return { ...status, state, since: at, reason };
}

export function transitionFeed(status: FeedStatus, event: FeedEvent, thresholds: MarketDataThresholds): FeedStatus {
  if (status.reason === "disabled") return status;
  switch (event.type) {
    case "disabled":
      return enter(status, "unavailable", event.at, "disabled");
    case "anomaly":
      return enter(status, "unavailable", event.at, "anomaly");
    case "anomaly-cleared":
      return status.reason === "anomaly" ? enter(status, "stale", event.at, "no-updates") : status;
    case "circuit-open":
      return status.reason === "anomaly" ? status : enter(status, "unavailable", event.at, "circuit-open");
    case "disconnected":
      return isSticky(status) ? status : enter(status, "disconnected", event.at, "provider-disconnect");
    case "connecting":
      return isSticky(status) ? status : enter(status, "connecting", event.at, null);
    case "connected": {
      if (status.reason === "anomaly") return status;
      // After a break, data already shown may have a hole: backfill before calling it live.
      return enter(status, status.lastReceivedAt === null ? "connecting" : "recovering", event.at, null);
    }
    case "recovered":
      return status.state === "recovering" ? enter(status, "live", event.at, null) : status;
    case "trade": {
      const next = {
        ...status,
        lastReceivedAt: latest(status.lastReceivedAt, event.receivedAt),
        lastTradeTime: latest(status.lastTradeTime, event.tradeTime),
        lastConnectionActivityAt: latest(status.lastConnectionActivityAt, event.receivedAt),
      };
      if (isSticky(status) || status.state === "recovering" || status.state === "disconnected") return next;
      return enter(next, "live", event.receivedAt, null);
    }
    case "activity": {
      const next = { ...status, lastConnectionActivityAt: latest(status.lastConnectionActivityAt, event.at) };
      // The connection is alive again; the asset's last price is current only if it has one.
      if ((status.state === "stale" || (status.state === "unavailable" && status.reason === "no-updates")) && status.lastTradeTime !== null) {
        return enter(next, "live", event.at, null);
      }
      return next;
    }
    case "tick": {
      const { now } = event;
      if (status.state === "live" || status.state === "stale") {
        const age = now - (status.lastConnectionActivityAt ?? status.since);
        if (age >= thresholds.unavailableAfterMs) return enter(status, "unavailable", now, "no-updates");
        if (age >= thresholds.staleAfterMs) return enter(status, "stale", now, "no-updates");
        return status;
      }
      // Connecting, disconnected or recovering for too long: say so plainly.
      if ((status.state === "connecting" || status.state === "disconnected" || status.state === "recovering") && now - status.since >= thresholds.unavailableAfterMs) {
        return enter(status, "unavailable", now, status.state === "disconnected" ? "provider-disconnect" : "no-updates");
      }
      return status;
    }
  }
}

/** Only `live` data may be presented as current. */
export function isFeedCurrent(status: FeedStatus): boolean {
  return status.state === "live";
}

/**
 * Per-symbol trade inactivity, for display ("last trade 18 s ago"). Informational only: it never changes
 * the feed state and never marks the feed unavailable.
 */
export function symbolActivity(status: FeedStatus, now: number, thresholds: MarketDataThresholds): { lastTradeAgeMs: number | null; inactive: boolean } {
  if (status.lastReceivedAt === null) return { lastTradeAgeMs: null, inactive: false };
  const lastTradeAgeMs = Math.max(0, now - status.lastReceivedAt);
  return { lastTradeAgeMs, inactive: lastTradeAgeMs >= thresholds.symbolInactivityMs };
}

/** Recent accepted prices, for outlier detection. */
export interface OutlierWindow {
  prices: ReadonlyArray<{ time: number; price: DecimalString }>;
  /** Consecutive outliers so far. */
  run: number;
}

export const emptyOutlierWindow: OutlierWindow = { prices: [], run: 0 };

/**
 * Flags a trade far from the recent median. Outliers are real trades, so they are still aggregated; they
 * are just kept out of the reference window. `anomaly` turns true once `outlierRunToUnavailable`
 * consecutive outliers arrive (drive a feed `anomaly` event); one normal trade resets the run.
 */
export function assessOutlier(
  window: OutlierWindow,
  trade: { time: number; price: DecimalString },
  thresholds: MarketDataThresholds,
): { window: OutlierWindow; outlier: boolean; anomaly: boolean } {
  const recent = window.prices.filter((entry) => trade.time - entry.time <= thresholds.outlierWindowMs);
  const median = medianDecimal(recent.map((entry) => entry.price));
  const outlier = median !== null && outsideBand(trade.price, median, thresholds.outlierBandBps);
  if (outlier) {
    const run = window.run + 1;
    return { window: { prices: recent, run }, outlier, anomaly: run >= thresholds.outlierRunToUnavailable };
  }
  return { window: { prices: [...recent, trade], run: 0 }, outlier, anomaly: false };
}
