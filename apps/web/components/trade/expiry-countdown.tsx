"use client";

import { formatCountdown, previewExpiry, secondsUntil } from "@repo/trading";
import { Timer } from "lucide-react";
import { useNow } from "./clock";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * When a trade of the selected duration would expire if placed now, and how long until then. A preview
 * from the device clock, not a trade: nothing is placed, and reaching zero settles nothing. It is the only
 * part of the panel that re-renders every second.
 */
export function ExpiryCountdown({ seconds }: { seconds: number | null }) {
  const now = useNow();
  const expiry = seconds === null || now === 0 ? null : previewExpiry(now, seconds);
  const left = secondsUntil(expiry, now);

  return (
    <div data-testid="expiry-preview" className="-mt-2 flex items-start gap-2 text-caption text-text-secondary">
      <Timer aria-hidden="true" className="mt-px size-4 shrink-0" />
      <div className="flex min-w-0 flex-col">
        <p className="flex flex-wrap items-baseline gap-x-1.5">
          <span>Expiry preview</span>
          <time dateTime={expiry === null ? undefined : new Date(expiry).toISOString()} className="font-medium text-text-primary tabular-nums">
            {expiry === null ? "--:--:--" : timeFormat.format(expiry)}
          </time>
          <span aria-hidden="true">·</span>
          {/* Not a live region: announcing every second would drown out everything else. */}
          <span>
            in <span data-testid="expiry-countdown" className="font-semibold text-text-primary tabular-nums">{formatCountdown(left)}</span>
          </span>
        </p>
        {/* The device clock can be wrong; real trades will use server time. */}
        <p data-testid="expiry-disclosure">Preview only · Based on your device clock</p>
      </div>
    </div>
  );
}
