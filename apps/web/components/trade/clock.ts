"use client";

import { useSyncExternalStore } from "react";

/**
 * The terminal's one clock: the device time, ticking on whole seconds. A single timer serves every
 * subscriber and stops when the last one leaves. Components that show time subscribe directly, so a
 * tick re-renders only them, never the whole terminal.
 *
 * Preview only: the device clock can be wrong. Real trades will use server timestamps.
 */

type Listener = (now: number) => void;

const listeners = new Set<Listener>();
let timer: ReturnType<typeof setTimeout> | null = null;
let current = 0;

/** Overridable for tests. */
export const clockSource = { now: () => Date.now() };

const wholeSecond = () => Math.floor(clockSource.now() / 1000) * 1000;

function schedule() {
  // Wake just after the next whole second, so displays never lag behind by most of a second.
  const delay = 1000 - (clockSource.now() % 1000) + 5;
  timer = setTimeout(() => {
    current = wholeSecond();
    listeners.forEach((listener) => listener(current));
    schedule();
  }, delay);
}

export function subscribeClock(listener: Listener): () => void {
  listeners.add(listener);
  if (timer === null) {
    current = wholeSecond();
    schedule();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/** Current time, floored to the second. */
export function clockNow(): number {
  return timer === null ? wholeSecond() : current;
}

/** True while the shared timer runs (for tests and diagnostics). */
export function isClockRunning(): boolean {
  return timer !== null;
}

/** The current second, re-rendering the caller once a second. */
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, clockNow, () => 0);
}
