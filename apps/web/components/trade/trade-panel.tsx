"use client";

import {
  calculatePayout,
  developmentPayoutQuote,
  formatPercentBps,
  parseAmountToMinor,
  stakeLimits,
  tradeDurations,
  type Asset,
  type PayoutQuote,
} from "@repo/trading";
import { NumberInput, SegmentedControl } from "@repo/ui";
import { cx } from "@repo/utils";
import { ArrowDown, ArrowUp, DollarSign, Info } from "lucide-react";
import { useId, useState } from "react";
import { ExpiryCountdown } from "./expiry-countdown";

// Placeholder until accounts have a currency.
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const formatMinor = (minor: number) => money.format(minor / 100);

const directionClasses =
  "flex min-h-14 flex-1 cursor-not-allowed items-center justify-center gap-2 rounded-md border text-body font-semibold opacity-60";

/**
 * "How long? How much? UP or DOWN?" Visual foundation only: nothing here places a trade, and the
 * direction buttons stay disabled until the trading engine exists.
 */
export function TradePanel({
  asset,
  demoPrices,
  durationId,
  onDurationChange,
  getQuote = developmentPayoutQuote,
}: {
  asset: Asset;
  demoPrices: boolean;
  /** Payout source. The development value today; the payout engine's server quote later. */
  /** "How long?" is owned by the terminal so the chart's expiry preview can follow it. */
  durationId: string;
  onDurationChange: (id: string) => void;
  getQuote?: (assetId: string, durationId: string) => PayoutQuote;
}) {
  const noticeId = useId();
  const [amount, setAmount] = useState(String(stakeLimits.defaultMinor / 100));

  const stakeMinor = parseAmountToMinor(amount);
  const amountError =
    amount.trim() === "" ? "Enter an amount"
    : stakeMinor === null ? "Use a number like 10 or 10.50"
    : stakeMinor < stakeLimits.minMinor ? `The minimum is ${formatMinor(stakeLimits.minMinor)}`
    : stakeMinor > stakeLimits.maxMinor ? `The maximum is ${formatMinor(stakeLimits.maxMinor)}`
    : undefined;

  const quote = getQuote(asset.id, durationId);
  const payout = !amountError && stakeMinor !== null ? calculatePayout(stakeMinor, quote.payoutBps) : null;

  return (
    <section aria-labelledby="trade-panel-title" className="flex flex-col gap-5 rounded-lg border border-border bg-surface p-4 lg:p-5">
      <h2 id="trade-panel-title" className="sr-only">
        Trade {asset.symbol}
      </h2>

      <SegmentedControl
        label="How long?"
        fullWidth
        options={tradeDurations
          .filter((duration) => duration.enabled)
          .map((duration) => ({ value: duration.id, label: duration.label, ariaLabel: duration.description }))}
        value={durationId}
        onValueChange={onDurationChange}
      />
      <ExpiryCountdown seconds={tradeDurations.find((duration) => duration.id === durationId)?.seconds ?? null} />

      <NumberInput
        label="How much?"
        value={amount}
        onValueChange={setAmount}
        min={stakeLimits.minMinor / 100}
        max={stakeLimits.maxMinor / 100}
        step={stakeLimits.stepMinor / 100}
        stepper
        // Whole-dollar steps, but cents are allowed, so the keyboard needs a decimal point.
        inputMode="decimal"
        leading={<DollarSign />}
        error={amountError}
      />

      <dl className="flex flex-col gap-2 rounded-md bg-surface-muted p-3 text-body-small">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-text-secondary">Payout</dt>
          <dd className="font-semibold tabular-nums">{formatPercentBps(quote.payoutBps)}</dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-text-secondary">Possible return</dt>
          <dd data-testid="possible-return" className="text-h2 tabular-nums">
            {payout ? formatMinor(payout.returnMinor) : "—"}
          </dd>
        </div>
        {payout && (
          <p className="text-caption text-text-secondary tabular-nums">
            {formatMinor(payout.stakeMinor)} back plus {formatMinor(payout.profitMinor)} profit if your prediction is right.
          </p>
        )}
      </dl>

      <div className="flex flex-col gap-3">
        <div role="group" aria-label="Direction" aria-describedby={noticeId} className="flex gap-3">
          <button type="button" disabled className={cx(directionClasses, "border-down/30 bg-down/12 text-down-text")}>
            <ArrowDown aria-hidden="true" className="size-5" />
            DOWN
          </button>
          <button type="button" disabled className={cx(directionClasses, "border-up/30 bg-up/12 text-up-text")}>
            <ArrowUp aria-hidden="true" className="size-5" />
            UP
          </button>
        </div>
        <p id={noticeId} className="flex items-start gap-2 text-caption text-text-secondary">
          <Info aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          {[
            "Trading isn't open yet.",
            demoPrices && "Prices are demo data.",
            quote.source === "development" && "The payout is an example.",
          ]
            .filter(Boolean)
            .join(" ")}
        </p>
      </div>
    </section>
  );
}
