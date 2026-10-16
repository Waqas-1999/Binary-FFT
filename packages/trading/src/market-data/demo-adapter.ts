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
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
// The Unix epoch was a Thursday; weeks start on Monday 00:00 UTC, as in `bucketStart`.
const weekOffset = 4 * day;

/**
 * The price path is one tree of nested intervals: a week splits into 7 days, a day into 6 four-hour
 * blocks, and so on down to 1-second ticks. Every chart interval is a level of this tree, so a 5m candle
 * is exactly the aggregate of its five 1m candles, at every level, for every reload.
 */
const levels = [
  { durationMs: week, children: 7 },
  { durationMs: day, children: 6 },
  { durationMs: 4 * hour, children: 4 },
  { durationMs: hour, children: 2 },
  { durationMs: 30 * minute, children: 2 },
  { durationMs: 15 * minute, children: 3 },
  { durationMs: 5 * minute, children: 5 },
  { durationMs: minute, children: 60 },
  { durationMs: second, children: 0 },
] as const;

interface DemoNode {
  level: number;
  start: number;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

/** Deterministic hash of the inputs to [0, 1). */
function random(seed: number, ...values: number[]): number {
  let h = seed >>> 0;
  for (const value of values) {
    // Mix both 32-bit halves so large timestamps hash well.
    for (const part of [value % 0x100000000, Math.floor(value / 0x100000000)]) {
      h = Math.imul(h ^ part, 0x9e3779b1);
      h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
      h ^= h >>> 13;
    }
  }
  h = Math.imul(h ^ (h >>> 16), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x100000000;
}

function stringSeed(value: string): number {
  let h = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) h = Math.imul(h ^ value.charCodeAt(index), 0x01000193);
  return h >>> 0;
}

/** Smooth value noise in [-1, 1]. Used only for prices at week boundaries. */
function noise(seed: number, x: number): number {
  const cell = Math.floor(x);
  const t = x - cell;
  const eased = t * t * (3 - 2 * t);
  const a = random(seed, cell) * 2 - 1;
  return a + (random(seed, cell + 1) * 2 - 1 - a) * eased;
}

/** Splits `total` into integer parts proportional to `weights` that add up exactly. */
function splitInteger(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const parts = weights.map((weight) => Math.floor((total * weight) / sum));
  let remainder = total - parts.reduce((a, b) => a + b, 0);
  for (let index = 0; remainder > 0; index = (index + 1) % parts.length, remainder--) parts[index]!++;
  return parts;
}

/** Generates and caches the tree for one asset. Pure: the same asset and time always give the same candle. */
class DemoPricePath {
  private readonly seed: number;
  private readonly market: DemoMarket;
  private readonly cache = new Map<string, DemoNode[]>();

  constructor(assetId: string, market: DemoMarket) {
    this.seed = stringSeed(assetId);
    this.market = market;
  }

  /** The complete candle at `level` that contains `time`. */
  node(level: number, time: number): DemoNode {
    let node = this.week(Math.floor((time - weekOffset) / week));
    while (node.level < level) {
      const childDuration = levels[node.level + 1]!.durationMs;
      node = this.children(node)[Math.floor((time - node.start) / childDuration)]!;
    }
    return node;
  }

  /** The candle containing `until` as it looked at `until`: completed children plus the partial one. */
  partial(level: number, until: number): DemoNode {
    return this.aggregate(this.node(level, until), until);
  }

  private aggregate(node: DemoNode, until: number): DemoNode {
    if (until >= node.start + levels[node.level]!.durationMs) return node;
    let { open: close, open: high, open: low } = node;
    let volume = 0;
    for (const child of this.children(node)) {
      if (child.start >= until) break;
      const part = this.aggregate(child, until);
      high = Math.max(high, part.high);
      low = Math.min(low, part.low);
      volume += part.volume;
      close = part.close;
    }
    return { ...node, close, high, low, volume };
  }

  private sigma(price: number, durationMs: number): number {
    return price * this.market.hourlyVolatility * Math.sqrt(durationMs / hour);
  }

  private anchorPrice(weekIndex: number): number {
    const { basePrice, hourlyVolatility } = this.market;
    // Slow drift over months and years from a few octaves of smooth noise.
    const move = [4, 16, 64].reduce(
      (sum, period, index) => sum + hourlyVolatility * Math.sqrt((period * week) / hour) * noise(this.seed + index, weekIndex / period),
      0,
    );
    return basePrice * Math.exp(move * 0.5);
  }

  private week(weekIndex: number): DemoNode {
    const open = this.anchorPrice(weekIndex);
    const close = this.anchorPrice(weekIndex + 1);
    const wick = (salt: number) => this.sigma(open, week) * 0.4 * (0.2 + 0.8 * random(this.seed, -1, weekIndex, salt));
    return {
      level: 0,
      start: weekIndex * week + weekOffset,
      open,
      close,
      high: Math.max(open, close) + wick(1),
      low: Math.max(open * 0.5, Math.min(open, close) - wick(2)),
      volume: Math.round(2_000_000 * (0.6 + 0.8 * random(this.seed, -2, weekIndex))),
    };
  }

  /**
   * Children stay inside the parent's range and reach its high and low exactly, and the boundary prices
   * are shared (each child opens at the previous child's close), so parents are exact aggregates.
   */
  private children(node: DemoNode): DemoNode[] {
    const key = `${node.level}:${node.start}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const count = levels[node.level]!.children;
    const childLevel = node.level + 1;
    const duration = levels[childLevel]!.durationMs;
    const leaves = levels[childLevel]!.children === 0;
    const r = (...values: number[]) => random(this.seed, childLevel, node.start, ...values);
    const step = this.sigma(node.open, duration);
    // Boundary prices: a random walk bridged from open to close...
    const bounds = [node.open];
    for (let index = 1; index < count; index++) {
      const previous = bounds[index - 1]!;
      const drift = (node.close - previous) / (count - index + 1);
      const shock = (r(index, 1) + r(index, 2) + r(index, 3) - 1.5) * 2 * step;
      bounds.push(previous + drift + shock);
    }
    bounds.push(node.close);
    // ...then stretched or squeezed (never clipped, which pins prices to the edges) so its peak and trough
    // land exactly on the parent's high and low. The price travels to the extremes over several children
    // instead of one child inheriting the whole range as a single spike.
    const top = Math.max(node.open, node.close);
    const bottom = Math.min(node.open, node.close);
    // With no room on one side (the candle opens or closes at its extreme), moves that way are mirrored;
    // squeezing them into zero room would put every one of them on the same price.
    for (let index = 1; index < count; index++) {
      const price = bounds[index]!;
      if (price > top && node.high <= top) bounds[index] = top - (price - top);
      else if (price < bottom && node.low >= bottom) bounds[index] = bottom + (bottom - price);
    }
    const peak = Math.max(...bounds);
    const trough = Math.min(...bounds);
    const peakAt = bounds.indexOf(peak);
    const troughAt = bounds.indexOf(trough);
    for (let index = 1; index < count; index++) {
      const price = bounds[index]!;
      if (price > top) bounds[index] = index === peakAt ? node.high : top + ((price - top) * (node.high - top)) / (peak - top);
      if (price < bottom) bounds[index] = index === troughAt ? node.low : bottom - ((bottom - price) * (bottom - node.low)) / (bottom - trough);
    }

    // When the walk never left the body, an extreme goes on a free interior boundary or, failing that
    // (two children, both extremes needed), on one child's wick, which its own children then travel to.
    const interior = Array.from({ length: count - 1 }, (_, index) => index + 1);
    const free = interior.filter((index) => index !== peakAt && index !== troughAt);
    const take = (salt: number) => free.splice(Math.floor(r(0, salt) * free.length), 1)[0];
    let highChild = -1;
    let lowChild = -1;
    if (node.high > top && peak <= top) {
      const at = take(4);
      if (at === undefined) highChild = Math.floor(r(0, 4) * count);
      else bounds[at] = node.high;
    }
    if (node.low < bottom && trough >= bottom) {
      const at = take(5);
      if (at === undefined) lowChild = Math.floor(r(0, 5) * count);
      else bounds[at] = node.low;
    }

    const volumes = splitInteger(
      node.volume,
      Array.from({ length: count }, (_, index) => 0.3 + r(index, 7)),
    );
    const children = Array.from({ length: count }, (_, index): DemoNode => {
      const open = bounds[index]!;
      const close = bounds[index + 1]!;
      const top = Math.max(open, close);
      const bottom = Math.min(open, close);
      // Always some wick, so ranges never collapse into flat runs. Ordinary wicks use at most half the room
      // to the parent's extreme; clipping them at it would line many candles up against one price.
      const wick = (salt: number) => step * (0.08 + 0.4 * r(index, salt) ** 2);
      return {
        level: childLevel,
        start: node.start + index * duration,
        open,
        close,
        high: leaves ? top : index === highChild ? node.high : top + Math.min(wick(8), (node.high - top) / 2),
        low: leaves ? bottom : index === lowChild ? node.low : bottom - Math.min(wick(9), (bottom - node.low) / 2),
        volume: volumes[index]!,
      };
    });

    if (this.cache.size > 20_000) this.cache.clear();
    this.cache.set(key, children);
    return children;
  }
}

interface Feed {
  listeners: Set<(event: MarketDataEvent) => void>;
  timer: ReturnType<typeof setInterval>;
  current: Candle | undefined;
}

/**
 * Generated development data. Never real market prices: `source.kind` is `demo` and the UI labels it.
 * Deterministic for a given asset and time, with no network access and no API keys. Prices move in
 * whole-second ticks; every interval is an exact aggregate of the same ticks.
 */
export class DemoMarketDataAdapter implements MarketDataAdapter {
  readonly source: MarketDataSource = { id: "demo", kind: "demo", label: "Demo data" };

  private readonly assets: readonly Asset[];
  private readonly markets: Readonly<Record<string, DemoMarket>>;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly feeds = new Map<string, Feed>();
  private readonly paths = new Map<string, DemoPricePath>();

  constructor({ assets, markets = developmentDemoMarkets, now = Date.now, tickIntervalMs = 1_000 }: DemoMarketDataOptions) {
    this.assets = assets;
    this.markets = markets;
    this.now = now;
    this.tickIntervalMs = tickIntervalMs;
  }

  async getHistory({ assetId, timeframeId, limit = 300 }: HistoryRequest): Promise<Candle[]> {
    const { asset, path, level, timeframe } = this.resolve({ assetId, timeframeId });
    const now = this.tickTime();
    const lastStart = bucketStart(now, timeframe);
    const candles: Candle[] = [];
    for (let index = limit - 1; index > 0; index--) {
      const node = path.node(level, lastStart - index * timeframe.durationMs);
      candles.push(this.toCandle(asset, node, "historical"));
    }
    candles.push(this.toCandle(asset, path.partial(level, now), "forming"));
    return candles;
  }

  subscribe(request: FeedRequest, listener: (event: MarketDataEvent) => void): () => void {
    const { asset, path, level, timeframe } = this.resolve(request);
    const key = `${asset.id}:${timeframe.id}`;
    let feed = this.feeds.get(key);
    if (!feed) {
      const created: Feed = {
        listeners: new Set(),
        current: undefined,
        timer: setInterval(() => this.tick(created, asset, path, level, timeframe), this.tickIntervalMs),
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

  /** Prices change once a second, so "now" is the start of the current second. */
  private tickTime(): number {
    return Math.floor(this.now() / second) * second;
  }

  private tick(feed: Feed, asset: Asset, path: DemoPricePath, level: number, timeframe: Timeframe) {
    const now = this.tickTime();
    const start = bucketStart(now, timeframe);
    const emit = (candle: Candle) => feed.listeners.forEach((listener) => listener({ type: "candle", candle }));

    if (feed.current && feed.current.timestamp !== start) {
      emit(this.toCandle(asset, path.node(level, feed.current.timestamp), "closed"));
    }
    feed.current = this.toCandle(asset, path.partial(level, now), "forming");
    emit(feed.current);
  }

  private toCandle(asset: Asset, node: DemoNode, status: Candle["status"]): Candle {
    return normalizeCandle(
      { timestamp: node.start, open: node.open, high: node.high, low: node.low, close: node.close, volume: node.volume },
      asset.pricePrecision,
      status,
    );
  }

  private resolve({ assetId, timeframeId }: FeedRequest): {
    asset: Asset;
    path: DemoPricePath;
    level: number;
    timeframe: Timeframe;
  } {
    const asset = findAsset(this.assets, assetId);
    if (!asset) throw new MarketDataError("UNKNOWN_ASSET", `Unknown asset: ${assetId}`);
    const timeframe = findTimeframe(timeframeId);
    const level = levels.findIndex((candidate) => candidate.durationMs === timeframe?.durationMs);
    if (!timeframe || level < 0) throw new MarketDataError("UNSUPPORTED_TIMEFRAME", `Unsupported timeframe: ${timeframeId}`);
    const market = this.markets[asset.id];
    if (!market) throw new MarketDataError("UNAVAILABLE", `No demo data for ${asset.id}`);

    let path = this.paths.get(asset.id);
    if (!path) {
      path = new DemoPricePath(asset.id, market);
      this.paths.set(asset.id, path);
    }
    return { asset, path, level, timeframe };
  }
}
