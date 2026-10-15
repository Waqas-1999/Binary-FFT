import { Skeleton } from "@repo/ui";
import type { Metadata } from "next";
import { Suspense } from "react";
import { TradingTerminal } from "../../../components/trade/trading-terminal";

export const metadata: Metadata = { title: "Trade" };

/**
 * Trading terminal. The page shell is static; the terminal reads its view from the URL, so it renders in
 * the browser behind a skeleton of the same layout.
 */
export default function TradePage() {
  return (
    <div className="mx-auto w-full max-w-[120rem] px-4 lg:px-6">
      <h1 className="sr-only">Trade</h1>
      <Suspense fallback={<TerminalSkeleton />}>
        <TradingTerminal />
      </Suspense>
    </div>
  );
}

function TerminalSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading trading terminal"
      className="grid gap-4 lg:h-[calc(100dvh-12rem)] lg:min-h-[36rem] lg:grid-cols-[minmax(0,1fr)_21rem] xl:grid-cols-[minmax(0,1fr)_23rem]"
    >
      <div className="flex flex-col gap-3">
        <Skeleton className="h-12 w-56" />
        <Skeleton className="h-[clamp(17rem,48dvh,30rem)] w-full rounded-lg lg:h-auto lg:flex-1" />
      </div>
      <Skeleton className="h-96 w-full rounded-lg" />
    </div>
  );
}
