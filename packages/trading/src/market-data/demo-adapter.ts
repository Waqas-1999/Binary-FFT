import { findAsset } from "../assets.ts";
import { bucketStart, findTimeframe } from "../timeframes.ts";
import type { Asset, Candle, Timeframe } from "../types.ts";
import {
  MarketDataError,
  type FeedRequest,
  type HistoryRequest,
  type MarketDataAdapter,
  type MarketDataEvent,
  type MarketDataSource,
} from "./adapter.ts";
import { normalizeCandle } from "./candles.ts";

/** Shape of the generated price path for one asset. */
export interface DemoMarket {
  basePrice: number;
  /** Typical relative move over one hour, e.g. 0.01 for about 1%. */
  hourlyVolatility: number;
}

export const developmentDemoMarkets: Readonly<Record<string, DemoMarket>> = {
  "btc-usdt": { basePrice: 64_000, hourlyVolatility: 0.008 },
  "eth-usdt": { basePrice: 3_200, hourlyVolatility: 0.01 },
  "sol-usdt": { basePrice: 150, hourlyVolatility: 0.014 },
};

export interface DemoMarketDataOptions {
  assets: readonly Asset[];
  markets?: Readonly<Record<string, DemoMarket>>;
  /** Injected for tests. */
  now?: () => number;
  tickIntervalMs?: number;
}

const second = 1_000;
const hour = 3_600_000;
const day = 24 * hour;
// Layers of smooth noise from seconds to months, so every timeframe has visible structure.
const octaves = [20 * second, 2 * 60_000, 10 * 60_000, hour, 6 * hour, day, 7 * day, 30 * day];
const maxSamplesPerCandle = 120;

/** Deterministic hash of (seed, n) to [-1, 1]. */
function lattice(seed: number, n: number): number {
  let h = Math.imul(seed ^ Math.floor(n), 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x7fffffff - 1;
}

/** Smoothly interpolated value noise. */
function noise(seed: number, x: number): number {
  const cell = Math.floor(x);
  const t = x - cell;
  const eased = t * t * (3 - 2 * t);
  const a = lattice(seed, cell);
  return a + (lattice(seed, cell + 1) - a) * eased;
}

function stringSeed(value: string): number {
  let h = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) h = Math.imul(h ^ value.charCodeAt(index), 0x01000193);
  return h >>> 0;
}

/** Price at `time`: a pure function of asset and time, so every timeframe and every reload agree. */
export function demoPriceAt(seed: number, market: DemoMarket, time: number): number {
  let logMove = 0;
  octaves.forEach((period, index) => {
    const amplitude = market.hourlyVolatility * Math.sqrt(period / hour);
    logMove += amplitude * noise(seed + index * 7919, time / period);
  });
  return market.basePrice * Math.exp(logMove);
}

interface Feed {
  listeners: Set<(event: MarketDataEvent) => void>;
  timer: ReturnType<typeof setInterval>;
  current: Candle | undefined;
}

/**
 * Generated development data. Never real market prices: `source.kind` is `demo` and the UI labels it.
 * Deterministic for a given asset and time, with no network access and no API keys.
 */
export class DemoMarketDataAdapter implements MarketDataAdapter {
  readonly source: MarketDataSource = { id: "demo", kind: "demo", label: "Demo data" };

  private readonly assets: readonly Asset[];
  private readonly markets: Readonly<Record<string, DemoMarket>>;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly feeds = new Map<string, Feed>();

  constructor({ assets, markets = developmentDemoMarkets, now = Date.now, tickIntervalMs = 1_000 }: DemoMarketDataOptions) {
    this.assets = assets;
    this.markets = markets;
    this.now = now;
    this.tickIntervalMs = tickIntervalMs;
  }

  async getHistory({ assetId, timeframeId, limit = 300 }: HistoryRequest): Promise<Candle[]> {
    const { asset, market, timeframe } = this.resolve({ assetId, timeframeId });
    const now = this.now();
    const lastStart = bucketStart(now, timeframe);
    const candles: Candle[] = [];
    for (let index = limit - 1; index >= 0; index--) {
      const start = lastStart - index * timeframe.durationMs;
      candles.push(this.candle(asset, market, timeframe, start, index === 0 ? now : undefined));
    }
    return candles;
  }

  subscribe(request: FeedRequest, listener: (event: MarketDataEvent) => void): () => void {
    const { asset, market, timeframe } = this.resolve(request);
    const key = `${asset.id}:${timeframe.id}`;
    let feed = this.feeds.get(key);
    if (!feed) {
      const created: Feed = {
        listeners: new Set(),
        current: undefined,
        timer: setInterval(() => this.tick(created, asset, market, timeframe), this.tickIntervalMs),
      };
      this.feeds.set(key, created);
      feed = created;
    }
    feed.listeners.add(listener);

    return () => {
      const active = this.feeds.get(key);
      if (!active) return;
      active.listeners.delete(listener);
      if (active.listeners.size === 0) {
        clearInterval(active.timer);
        this.feeds.delete(key);
      }
    };
  }

  private tick(feed: Feed, asset: Asset, market: DemoMarket, timeframe: Timeframe) {
    const now = this.now();
    const start = bucketStart(now, timeframe);
    const emit = (candle: Candle) => feed.listeners.forEach((listener) => listener({ type: "candle", candle }));

    if (feed.current && feed.current.timestamp !== start) {
      emit(this.candle(asset, market, timeframe, feed.current.timestamp, undefined, "closed"));
      feed.current = undefined;
    }

    const next = this.candle(asset, market, timeframe, start, now);
    // A forming candle's range only ever widens, even between sample points.
    if (feed.current) {
      next.high = Math.max(next.high, feed.current.high);
      next.low = Math.min(next.low, feed.current.low);
    }
    feed.current = next;
    emit(next);
  }

  /** Candle for the interval at `start`. With `until`, the interval is still forming and is cut off there. */
  private candle(
    asset: Asset,
    market: DemoMarket,
    timeframe: Timeframe,
    start: number,
    until?: number,
    status: Candle["status"] = until === undefined ? "historical" : "forming",
  ): Candle {
    const seed = stringSeed(asset.id);
    const end = until ?? start + timeframe.durationMs;
    const step = Math.max(second, timeframe.durationMs / maxSamplesPerCandle);
    const open = demoPriceAt(seed, market, start);
    let high = open;
    let low = open;
    for (let time = start + step; time < end; time += step) {
      const price = demoPriceAt(seed, market, time);
      high = Math.max(high, price);
      low = Math.min(low, price);
    }
    const close = demoPriceAt(seed, market, end);
    const activity = 0.6 + 0.4 * Math.abs(lattice(seed, start / timeframe.durationMs));
    const volume = Math.round(((high - low) / open) * 1e6 * activity * Math.sqrt(timeframe.durationMs / 60_000));

    return normalizeCandle(
      { timestamp: start, open, high: Math.max(high, close), low: Math.min(low, close), close, volume },
      asset.pricePrecision,
      status,
    );
  }

  private resolve({ assetId, timeframeId }: FeedRequest): { asset: Asset; market: DemoMarket; timeframe: Timeframe } {
    const asset = findAsset(this.assets, assetId);
    if (!asset) throw new MarketDataError("UNKNOWN_ASSET", `Unknown asset: ${assetId}`);
    const timeframe = findTimeframe(timeframeId);
    if (!timeframe) throw new MarketDataError("UNSUPPORTED_TIMEFRAME", `Unsupported timeframe: ${timeframeId}`);
    const market = this.markets[asset.id];
    if (!market) throw new MarketDataError("UNAVAILABLE", `No demo data for ${asset.id}`);
    return { asset, market, timeframe };
  }
}
