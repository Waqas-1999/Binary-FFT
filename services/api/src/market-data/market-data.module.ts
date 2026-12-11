import { Module } from "@nestjs/common";
import { MarketDataIngestionService } from "./market-data-ingestion.service.ts";
import { MarketDataOperatorService } from "./market-data-operator.service.ts";

/**
 * Phase 4 market data, server side: development ingestion and the operator backend contract. No
 * controller: nothing is served to browsers in this checkpoint.
 */
@Module({
  providers: [MarketDataIngestionService, MarketDataOperatorService],
  exports: [MarketDataIngestionService, MarketDataOperatorService],
})
export class MarketDataModule {}
