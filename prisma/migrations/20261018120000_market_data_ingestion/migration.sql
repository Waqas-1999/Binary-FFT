-- CreateEnum
CREATE TYPE "MarketTradeSource" AS ENUM ('STREAM', 'REST');

-- CreateEnum
CREATE TYPE "MarketCandleQuality" AS ENUM ('COMPLETE', 'PARTIAL', 'GAP');

-- CreateEnum
CREATE TYPE "MarketViolationStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "MarketRecoveryStatus" AS ENUM ('DUE', 'WAITING', 'SUCCEEDED', 'EXHAUSTED');

-- CreateEnum
CREATE TYPE "MarketProposalStatus" AS ENUM ('OPEN', 'APPLIED', 'DISMISSED');

-- CreateTable
CREATE TABLE "market_ingestion_states" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "asset_id" VARCHAR(32) NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "contiguous_through_id" BIGINT,
    "finalized_through" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "market_ingestion_states_pkey" PRIMARY KEY ("provider_id","provider_symbol")
);

-- CreateTable
CREATE TABLE "market_trades" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "trade_id" BIGINT NOT NULL,
    "asset_id" VARCHAR(32) NOT NULL,
    "price" VARCHAR(64) NOT NULL,
    "quantity" VARCHAR(64),
    "exchange_time" TIMESTAMPTZ(3) NOT NULL,
    "event_time" TIMESTAMPTZ(3),
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL,
    "clock_offset_ms" INTEGER,
    "source" "MarketTradeSource" NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_trades_pkey" PRIMARY KEY ("provider_id","provider_symbol","trade_id")
);

-- CreateTable
CREATE TABLE "market_candle_revisions" (
    "id" UUID NOT NULL,
    "provider_id" VARCHAR(32) NOT NULL,
    "asset_id" VARCHAR(32) NOT NULL,
    "interval_id" VARCHAR(4) NOT NULL,
    "open_time" TIMESTAMPTZ(3) NOT NULL,
    "close_time" TIMESTAMPTZ(3) NOT NULL,
    "revision" INTEGER NOT NULL,
    "open" VARCHAR(64) NOT NULL,
    "high" VARCHAR(64) NOT NULL,
    "low" VARCHAR(64) NOT NULL,
    "close" VARCHAR(64) NOT NULL,
    "volume" VARCHAR(64),
    "trade_count" INTEGER NOT NULL,
    "first_trade_id" BIGINT NOT NULL,
    "last_trade_id" BIGINT NOT NULL,
    "methodology" VARCHAR(32) NOT NULL,
    "quality" "MarketCandleQuality" NOT NULL,
    "evidence" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_candle_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_candle_corrections" (
    "id" UUID NOT NULL,
    "provider_id" VARCHAR(32) NOT NULL,
    "asset_id" VARCHAR(32) NOT NULL,
    "interval_id" VARCHAR(4) NOT NULL,
    "open_time" TIMESTAMPTZ(3) NOT NULL,
    "from_revision" INTEGER NOT NULL,
    "to_revision" INTEGER NOT NULL,
    "reason" VARCHAR(32) NOT NULL,
    "operator_user_id" UUID NOT NULL,
    "operator_reason" VARCHAR(500) NOT NULL,
    "trade_ids" JSONB NOT NULL,
    "proposal_id" VARCHAR(200),
    "corrected_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "market_candle_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_correction_proposals" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "id" VARCHAR(200) NOT NULL,
    "asset_id" VARCHAR(32) NOT NULL,
    "open_time" TIMESTAMPTZ(3) NOT NULL,
    "trade_id" BIGINT NOT NULL,
    "source" "MarketTradeSource" NOT NULL,
    "status" "MarketProposalStatus" NOT NULL DEFAULT 'OPEN',
    "detected_at" TIMESTAMPTZ(3) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),
    "correction_id" UUID,

    CONSTRAINT "market_correction_proposals_pkey" PRIMARY KEY ("provider_id","provider_symbol","id")
);

-- CreateTable
CREATE TABLE "market_integrity_violations" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "id" VARCHAR(200) NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "critical" BOOLEAN NOT NULL,
    "status" "MarketViolationStatus" NOT NULL,
    "scope_from_ms" BIGINT NOT NULL,
    "scope_to_ms" BIGINT NOT NULL,
    "record" JSONB NOT NULL,
    "detected_at" TIMESTAMPTZ(3) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "market_integrity_violations_pkey" PRIMARY KEY ("provider_id","provider_symbol","id")
);

-- CreateTable
CREATE TABLE "market_operator_decisions" (
    "id" UUID NOT NULL,
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "target_id" VARCHAR(200) NOT NULL,
    "operator_user_id" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "evidence" JSONB NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "market_operator_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_recovery_tasks" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "id" VARCHAR(200) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "from_id" BIGINT,
    "to_id" BIGINT,
    "close_time" TIMESTAMPTZ(3),
    "status" "MarketRecoveryStatus" NOT NULL,
    "round" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL,
    "last_error" VARCHAR(500),
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "market_recovery_tasks_pkey" PRIMARY KEY ("provider_id","provider_symbol","id")
);

-- CreateTable
CREATE TABLE "market_recovery_attempts" (
    "provider_id" VARCHAR(32) NOT NULL,
    "provider_symbol" VARCHAR(32) NOT NULL,
    "task_id" VARCHAR(200) NOT NULL,
    "round" INTEGER NOT NULL,
    "attempt" INTEGER NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "error" VARCHAR(500),
    "pages" INTEGER NOT NULL,
    "http_status" INTEGER,

    CONSTRAINT "market_recovery_attempts_pkey" PRIMARY KEY ("provider_id","provider_symbol","task_id","round","attempt")
);

-- CreateTable
CREATE TABLE "market_data_operator_grants" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "granted_by_user_id" UUID,
    "note" VARCHAR(200) NOT NULL,
    "granted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "market_data_operator_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "market_trades_asset_id_exchange_time_idx" ON "market_trades"("asset_id", "exchange_time");

-- CreateIndex
CREATE UNIQUE INDEX "market_candle_revisions_provider_id_asset_id_interval_id_op_key" ON "market_candle_revisions"("provider_id", "asset_id", "interval_id", "open_time", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "market_candle_corrections_provider_id_asset_id_interval_id__key" ON "market_candle_corrections"("provider_id", "asset_id", "interval_id", "open_time", "to_revision");

-- CreateIndex
CREATE INDEX "market_integrity_violations_status_idx" ON "market_integrity_violations"("status");

-- CreateIndex
CREATE INDEX "market_operator_decisions_provider_id_provider_symbol_targe_idx" ON "market_operator_decisions"("provider_id", "provider_symbol", "target_id");

-- CreateIndex
CREATE INDEX "market_recovery_tasks_status_idx" ON "market_recovery_tasks"("status");

-- CreateIndex
CREATE INDEX "market_data_operator_grants_user_id_idx" ON "market_data_operator_grants"("user_id");

-- AddForeignKey
ALTER TABLE "market_candle_corrections" ADD CONSTRAINT "market_candle_corrections_operator_user_id_fkey" FOREIGN KEY ("operator_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_operator_decisions" ADD CONSTRAINT "market_operator_decisions_operator_user_id_fkey" FOREIGN KEY ("operator_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_data_operator_grants" ADD CONSTRAINT "market_data_operator_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_data_operator_grants" ADD CONSTRAINT "market_data_operator_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Guards (hand-written). Decimal strings stay canonical, exactly as normalized.
ALTER TABLE "market_trades"
  ADD CONSTRAINT "market_trades_price_canonical" CHECK ("price" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND "price" <> '0'),
  ADD CONSTRAINT "market_trades_quantity_canonical" CHECK ("quantity" IS NULL OR "quantity" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'),
  ADD CONSTRAINT "market_trades_trade_id_non_negative" CHECK ("trade_id" >= 0);

ALTER TABLE "market_candle_revisions"
  ADD CONSTRAINT "market_candle_revisions_revision_positive" CHECK ("revision" >= 1),
  ADD CONSTRAINT "market_candle_revisions_ohlc_canonical" CHECK (
    "open" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND "high" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND
    "low" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND "close" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND
    ("volume" IS NULL OR "volume" ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'));

ALTER TABLE "market_candle_corrections"
  ADD CONSTRAINT "market_candle_corrections_next_revision" CHECK ("to_revision" = "from_revision" + 1);

-- Append-only audit and history: observed trades, final candle revisions, corrections and operator
-- decisions are never updated or deleted by the application. A correction is a new revision row.
CREATE FUNCTION "market_reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "market_trades_append_only" BEFORE UPDATE OR DELETE ON "market_trades"
  FOR EACH ROW EXECUTE FUNCTION "market_reject_change"();
CREATE TRIGGER "market_candle_revisions_append_only" BEFORE UPDATE OR DELETE ON "market_candle_revisions"
  FOR EACH ROW EXECUTE FUNCTION "market_reject_change"();
CREATE TRIGGER "market_candle_corrections_append_only" BEFORE UPDATE OR DELETE ON "market_candle_corrections"
  FOR EACH ROW EXECUTE FUNCTION "market_reject_change"();
CREATE TRIGGER "market_operator_decisions_append_only" BEFORE UPDATE OR DELETE ON "market_operator_decisions"
  FOR EACH ROW EXECUTE FUNCTION "market_reject_change"();
CREATE TRIGGER "market_recovery_attempts_append_only" BEFORE UPDATE OR DELETE ON "market_recovery_attempts"
  FOR EACH ROW EXECUTE FUNCTION "market_reject_change"();
