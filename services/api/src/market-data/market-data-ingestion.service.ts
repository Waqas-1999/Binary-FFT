import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { ServerConfig } from "@repo/config/server";
import {
  binanceRateBudgetConfig,
  capabilityProblems,
  defaultMarketDataThresholds,
  estimateClock,
  InstrumentIngestor,
  ProviderIngestion,
  providerInstruments,
  type ClockEstimate,
  type ClockSample,
  type ProviderHealth,
} from "@repo/trading";
import { toErrorMessage } from "@repo/utils";
import { SERVER_CONFIG } from "../config/config.module.ts";
import { PrismaService } from "../database/prisma.service.ts";
import { RedisService } from "../redis/redis.service.ts";
import { BinanceSpotProvider } from "./binance-provider.ts";
import { PrismaIngestionStore } from "./prisma-ingestion-store.ts";
import { RedisRateBudget } from "./redis-rate-budget.ts";

const tickMs = 250;
const clockSampleEveryMs = 60_000;

/**
 * Development market-data ingestion (Binance, internal only). Off unless `MARKET_DATA_DEV_INGESTION=true`,
 * which config refuses in production. Nothing here serves browsers.
 *
 * Restart behaviour: on start every instrument reloads its committed snapshot (watermark, gaps,
 * provisional candles, violations, recovery tasks). The first live trade after the restart reveals the
 * ids missed while down as a gap, which is recovered from history like any other gap.
 */
@Injectable()
export class MarketDataIngestionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MarketDataIngestionService.name);
  readonly store: PrismaIngestionStore;
  readonly budget: RedisRateBudget;
  private ingestion: ProviderIngestion | null = null;
  private provider: BinanceSpotProvider | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private clockSamples: ClockSample[] = [];
  private lastClockSampleAt = 0;
  private lastClockState: ClockEstimate["state"] = "unknown";

  constructor(
    @Inject(SERVER_CONFIG) private readonly config: ServerConfig,
    prisma: PrismaService,
    redis: RedisService,
  ) {
    this.store = new PrismaIngestionStore(prisma);
    this.budget = new RedisRateBudget(redis.client, "binance-spot", binanceRateBudgetConfig);
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.marketData.devIngestion) return;
    if (this.config.app.isProduction) throw new Error("Development market-data ingestion is refused in production");
    await this.start(Date.now());
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  get running(): boolean {
    return this.ingestion !== null;
  }

  clock(now: number = Date.now()): ClockEstimate {
    return estimateClock(this.clockSamples, now, defaultMarketDataThresholds);
  }

  async start(now: number): Promise<void> {
    const provider = new BinanceSpotProvider({ clockOffset: () => this.clock().offsetMs });
    const problems = capabilityProblems(provider.capabilities);
    if (problems.length > 0) throw new Error(`Invalid capabilities for ${provider.id}: ${problems.join("; ")}`);
    this.ingestion = await ProviderIngestion.open(
      { provider, instruments: providerInstruments, store: this.store, budget: this.budget, thresholds: defaultMarketDataThresholds, clock: () => this.clock() },
      now,
    );
    this.provider = provider;
    provider.start(providerInstruments, (event) => this.ingestion?.handle(event));
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.logger.warn("Development market-data ingestion started (Binance, internal only)");
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.provider?.stop();
    // Commit whatever was received before stopping.
    await this.ingestion?.tick(Date.now()).catch(() => undefined);
    this.ingestion = null;
    this.provider = null;
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    try {
      if (now - this.lastClockSampleAt >= clockSampleEveryMs) await this.sampleClock(now);
      await this.ingestion?.tick(now);
    } catch (error) {
      this.logger.error(`Market-data tick failed: ${toErrorMessage(error)}`);
    }
  }

  private async sampleClock(now: number): Promise<void> {
    if (!this.provider) return;
    this.lastClockSampleAt = now;
    const grant = await this.budget.acquire(this.provider.serverTimeWeight, "operational", now);
    if (!grant.granted) return;
    const sample = await this.provider.sampleClock();
    if (!sample.ok) return;
    this.clockSamples = [...this.clockSamples, sample.value].slice(-20);
    const estimate = this.clock(now);
    // Drift is reported, never hidden: exchange timestamps are not adjusted.
    if (estimate.state !== this.lastClockState) this.logger.warn(`Clock ${estimate.state}: provider offset ${estimate.offsetMs} ms ±${estimate.uncertaintyMs} ms`);
    this.lastClockState = estimate.state;
  }

  async health(now: number = Date.now()): Promise<ProviderHealth | null> {
    return this.ingestion ? this.ingestion.health(now) : null;
  }

  /**
   * Runs `work` on one instrument's ingestor. With ingestion running, inside its serial chain; otherwise
   * on a freshly loaded ingestor. Either way the commit is version-checked against the stored state.
   */
  async withInstrument<T>(providerSymbol: string, work: (ingestor: InstrumentIngestor) => Promise<T>): Promise<T> {
    const instrument = providerInstruments.find((entry) => entry.providerSymbol === providerSymbol);
    if (!instrument) throw new RangeError(`Unknown instrument ${providerSymbol}`);
    if (this.ingestion) {
      const ingestion = this.ingestion;
      return ingestion.run(() => work(ingestion.instrument(providerSymbol)));
    }
    return work(await InstrumentIngestor.open({ providerId: instrument.providerId, providerSymbol, assetId: instrument.assetId }, this.store));
  }
}
