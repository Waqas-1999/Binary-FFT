import { describe, expect, it } from "vitest";
import { formatCountdown, previewExpiry, secondsUntil } from "./expiry.ts";

const at = (h: number, m: number, s: number, ms = 0) => Date.UTC(2026, 9, 16, h, m, s, ms);

describe("previewExpiry", () => {
  it("lands on the duration grid with at least half the duration left", () => {
    expect(previewExpiry(at(12, 0, 0), 60)).toBe(at(12, 1, 0));
    expect(previewExpiry(at(12, 0, 29, 999), 60)).toBe(at(12, 1, 0));
    expect(previewExpiry(at(12, 0, 30), 60)).toBe(at(12, 2, 0));
    expect(previewExpiry(at(12, 3, 10), 300)).toBe(at(12, 10, 0));
    expect(previewExpiry(at(12, 0, 14), 30)).toBe(at(12, 0, 30));
    expect(previewExpiry(at(12, 0, 15), 30)).toBe(at(12, 1, 0));
  });

  it("keeps the countdown within (half, one and a half] durations", () => {
    for (const seconds of [30, 60, 120, 300, 900]) {
      for (let offset = 0; offset < seconds * 2000; offset += 997) {
        const now = at(9, 0, 0) + offset;
        const left = (previewExpiry(now, seconds)! - now) / 1000;
        expect(left).toBeGreaterThan(seconds / 2);
        expect(left).toBeLessThanOrEqual(seconds * 1.5);
      }
    }
  });

  it("changes with the duration only", () => {
    const now = at(12, 0, 10);
    expect(previewExpiry(now, 60)).not.toBe(previewExpiry(now, 300));
    expect(previewExpiry(now, 60)).toBe(previewExpiry(now, 60));
  });

  it("returns null for invalid input", () => {
    expect(previewExpiry(Number.NaN, 60)).toBeNull();
    expect(previewExpiry(-1, 60)).toBeNull();
    expect(previewExpiry(at(12, 0, 0), 0)).toBeNull();
    expect(previewExpiry(at(12, 0, 0), 1.5)).toBeNull();
  });
});

describe("countdown", () => {
  it("counts whole seconds down to zero, never below", () => {
    const expiry = at(12, 1, 0);
    expect(secondsUntil(expiry, at(12, 0, 31))).toBe(29);
    expect(secondsUntil(expiry, at(12, 0, 30, 500))).toBe(30);
    expect(secondsUntil(expiry, expiry)).toBe(0);
    expect(secondsUntil(expiry, expiry + 5_000)).toBe(0);
    expect(secondsUntil(null, expiry)).toBeNull();
    expect(secondsUntil(Number.NaN, expiry)).toBeNull();
  });

  it("formats mm:ss and h:mm:ss", () => {
    expect(formatCountdown(29)).toBe("00:29");
    expect(formatCountdown(0)).toBe("00:00");
    expect(formatCountdown(899)).toBe("14:59");
    expect(formatCountdown(3_900)).toBe("1:05:00");
    expect(formatCountdown(null)).toBe("--:--");
    expect(formatCountdown(-3)).toBe("--:--");
    expect(formatCountdown(Number.POSITIVE_INFINITY)).toBe("--:--");
  });
});
