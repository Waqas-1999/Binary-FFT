import type { ServerEnv } from "./env.ts";

export interface MarketDataConfig {
  /**
   * Runs the Binance development ingestor inside the API process. Internal development and testing only:
   * refused in production, and nothing it stores is shown to customers.
   */
  devIngestion: boolean;
}

export function marketDataConfig(env: ServerEnv): MarketDataConfig {
  return { devIngestion: env.MARKET_DATA_DEV_INGESTION };
}
