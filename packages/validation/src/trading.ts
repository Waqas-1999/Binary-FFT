import { z } from "zod";

// Schemas for trading configuration. Today they check the development fixtures; later they validate the
// admin-managed configuration the server sends, before the terminal trusts it.

const configIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, digits and dashes");

export const assetConfigSchema = z.strictObject({
  id: configIdSchema,
  symbol: z.string().regex(/^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}$/, "Use BASE/QUOTE"),
  displayName: z.string().trim().min(1).max(40),
  category: z.enum(["crypto", "forex", "stocks", "commodities", "indices"]),
  quoteCurrency: z.string().regex(/^[A-Z0-9]{2,12}$/),
  status: z.enum(["open", "closed", "maintenance"]),
  tradingEnabled: z.boolean(),
  pricePrecision: z.int().min(0).max(8),
});

export const timeframeConfigSchema = z.strictObject({
  id: z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]),
  label: z.string().min(1).max(4),
  description: z.string().min(1),
  durationMs: z.int().positive(),
  enabled: z.boolean(),
});

export const tradeDurationConfigSchema = z.strictObject({
  id: z.string().regex(/^\d+[smh]$/),
  label: z.string().min(1).max(4),
  description: z.string().min(1),
  seconds: z.int().positive(),
  enabled: z.boolean(),
});

/** Payout as whole basis points (8300 = 83%). Above 100% would pay more than the stake as profit. */
export const payoutBpsSchema = z.int().min(0).max(10_000);

export const chartTypeSchema = z.enum(["candles", "line", "bars"]);
export const terminalModeSchema = z.enum(["simple", "advanced"]);

