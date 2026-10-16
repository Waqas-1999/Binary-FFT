import { describe, expect, it } from "vitest";
import type { Candle } from "../types.ts";
import { bollinger, ema, macd, rsi, sma } from "./calculations.ts";
import {
  cannotAddIndicator,
  createIndicatorInstance,
  findIndicator,
  indicatorLabel,
  indicatorRegistry,
  maxIndicatorsPerChart,
  searchIndicators,
  validateIndicatorParams,
  type IndicatorInstance,
} from "./registry.ts";

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
const close = (actual: Array<number | null>, expected: Array<number | null>) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => {
    const want = expected[index];
    if (want === null || want === undefined) expect(value).toBeNull();
    else expect(value).toBeCloseTo(want, 9);
  });
};

describe("sma", () => {
  it("averages the last N values and is null until enough history", () => {
    close(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
    close(sma([7, 7, 7], 1), [7, 7, 7]);
    close(sma([1, 2], 3), [null, null]);
    expect(sma([], 3)).toEqual([]);
  });

  it("rejects invalid periods", () => {
    expect(() => sma([1], 0)).toThrow(RangeError);
    expect(() => sma([1], 2.5)).toThrow(RangeError);
  });
});

describe("ema", () => {
  it("is seeded with the SMA of the first period, then smoothed with 2/(N+1)", () => {
    // alpha = 0.5; seed = (1+2+3)/3 = 2 at index 2.
    close(ema([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
    close(ema([10, 10, 10, 20], 3), [null, null, 10, 15]);
  });

  it("skips leading gaps from another series", () => {
    close(ema([null, null, 2, 4, 6], 2), [null, null, null, 3, 5]);
  });

  it("follows rising, falling and flat prices", () => {
    const rising = ema(range(1, 50), 10);
    const falling = ema(range(1, 50).reverse(), 10);
    expect(rising.at(-1)!).toBeLessThan(50);
    expect(rising.at(-1)!).toBeGreaterThan(rising.at(-2)!);
    expect(falling.at(-1)!).toBeLessThan(falling.at(-2)!);
    close(ema([5, 5, 5, 5, 5], 3), [null, null, 5, 5, 5]);
  });
});

describe("rsi", () => {
  it("uses Wilder smoothing after a simple-average start", () => {
    // Changes +1, -1, +1, -1 with period 2: 50, then 75, then 37.5 (worked by hand).
    close(rsi([1, 2, 1, 2, 1], 2), [null, null, 50, 75, 37.5]);
  });

  it("is 100 with only gains, 0 with only losses and 50 when flat (no division by zero)", () => {
    expect(rsi(range(1, 30), 14).at(-1)).toBe(100);
    expect(rsi(range(1, 30).reverse(), 14).at(-1)).toBe(0);
    expect(rsi(new Array(30).fill(3), 14).at(-1)).toBe(50);
  });

  it("needs period + 1 closes and stays within 0 to 100", () => {
    expect(rsi(range(1, 14), 14).every((value) => value === null)).toBe(true);
    expect(rsi(range(1, 15), 14)[14]).toBe(100);
    const noisy = range(1, 200).map((index) => 100 + Math.sin(index) * 10 + index * 0.1);
    for (const value of rsi(noisy, 14)) if (value !== null) expect(value >= 0 && value <= 100).toBe(true);
  });
});

describe("macd", () => {
  it("is the fast-slow EMA gap with an EMA signal and a histogram", () => {
    // On a straight line, EMA(2) = i + 0.5 and EMA(3) = i once seeded, so MACD is a constant 0.5.
    const result = macd(range(0, 5), 2, 3, 2);
    close(result.macd, [null, null, 0.5, 0.5, 0.5, 0.5]);
    close(result.signal, [null, null, null, 0.5, 0.5, 0.5]);
    close(result.histogram, [null, null, null, 0, 0, 0]);
  });

  it("requires fast < slow", () => {
    expect(() => macd([1, 2, 3], 3, 3, 2)).toThrow(RangeError);
  });

  it("is zero on flat prices", () => {
    const result = macd(new Array(60).fill(10), 12, 26, 9);
    expect(result.macd.at(-1)).toBe(0);
    expect(result.histogram.at(-1)).toBe(0);
    expect(result.histogram.findIndex((value) => value !== null)).toBe(26 + 9 - 2);
  });
});

describe("bollinger", () => {
  it("uses the population standard deviation around the SMA", () => {
    const { middle, upper, lower } = bollinger([1, 2, 3], 3, 2);
    const width = 2 * Math.sqrt(2 / 3);
    close(middle, [null, null, 2]);
    close(upper, [null, null, 2 + width]);
    close(lower, [null, null, 2 - width]);
  });

  it("collapses to the average when prices are flat", () => {
    const { upper, lower } = bollinger([4, 4, 4, 4], 2, 2);
    close(upper, [null, 4, 4, 4]);
    close(lower, [null, 4, 4, 4]);
  });
});

describe("closed and forming candles", () => {
  const prices = range(1, 80).map((index) => 100 + Math.sin(index / 3) * 5);
  const all = (values: number[]) => [
    sma(values, 20),
    ema(values, 20),
    rsi(values, 14),
    macd(values, 12, 26, 9).histogram,
    bollinger(values, 20, 2).upper,
  ];

  it("a new or changing last candle never changes earlier values", () => {
    const before = all(prices);
    const changed = [...prices.slice(0, -1), prices.at(-1)! + 7];
    const appended = [...prices, 120];
    for (const variant of [all(changed), all(appended)]) {
      variant.forEach((series, index) => expect(series.slice(0, prices.length - 1)).toEqual(before[index]!.slice(0, -1)));
    }
  });

  it("is fast enough to recompute on every tick", () => {
    const history = range(1, 1_000).map((index) => 100 + Math.sin(index / 7) * 5);
    const start = performance.now();
    for (let tick = 0; tick < 100; tick++) all(history);
    // 100 full recomputes of five indicators over 1,000 candles; typically a few milliseconds each.
    expect((performance.now() - start) / 100).toBeLessThan(25);
  });
});

describe("indicator registry", () => {
  const candles = range(1, 40).map(
    (index): Candle => ({ timestamp: index * 60_000, open: index, high: index + 1, low: index - 0.5, close: index, volume: index % 3 === 0 ? null : index, status: "historical" }),
  );

  it("has unique ids, valid defaults and outputs aligned to candles", () => {
    expect(new Set(indicatorRegistry.map((definition) => definition.id)).size).toBe(indicatorRegistry.length);
    for (const definition of indicatorRegistry) {
      expect(validateIndicatorParams(definition, definition.defaults)).toEqual({});
      const result = definition.calculate(candles, definition.defaults);
      for (const output of definition.outputs) expect(result[output.key]).toHaveLength(candles.length);
    }
  });

  it("covers trend, momentum, volatility and volume", () => {
    expect(new Set(indicatorRegistry.map((definition) => definition.category))).toEqual(
      new Set(["trend", "momentum", "volatility", "volume"]),
    );
    expect(findIndicator("rsi")).toMatchObject({ pane: "separate", levels: [30, 70], defaults: { period: 14 } });
    expect(findIndicator("macd")?.defaults).toEqual({ fast: 12, slow: 26, signal: 9 });
    expect(findIndicator("ema")?.defaults).toEqual({ period: 20 });
  });

  it("keeps missing volume as null instead of zero", () => {
    expect(findIndicator("volume")!.calculate(candles, {}).value!.slice(0, 4)).toEqual([1, 2, null, 4]);
  });

  it("validates parameters, including ranges, whole numbers and cross rules", () => {
    const sma = findIndicator("sma")!;
    expect(validateIndicatorParams(sma, { period: 0 })).toEqual({ period: "Use 1 to 500" });
    expect(validateIndicatorParams(sma, { period: 501 })).toEqual({ period: "Use 1 to 500" });
    expect(validateIndicatorParams(sma, { period: 1 })).toEqual({});
    expect(validateIndicatorParams(sma, { period: 2.5 })).toEqual({ period: "Use a whole number" });
    expect(validateIndicatorParams(sma, { period: Number.NaN })).toEqual({ period: "Enter a number" });
    expect(validateIndicatorParams(sma, { period: 5, extra: 1 })).toHaveProperty("_");
    expect(validateIndicatorParams(findIndicator("macd")!, { fast: 26, slow: 12, signal: 9 })).toEqual({
      _: "Fast period must be shorter than slow period",
    });
    expect(validateIndicatorParams(findIndicator("bollinger")!, { period: 20, deviations: 2.5 })).toEqual({});
  });

  it("supports multiple instances with distinct colors, but only one volume", () => {
    const ema = findIndicator("ema")!;
    const volume = findIndicator("volume")!;
    const first = createIndicatorInstance([], ema, "a");
    const second = createIndicatorInstance([first], ema, "b");
    expect([first.colorSlot, second.colorSlot]).toEqual([0, 1]);
    // A freed slot is reused.
    expect(createIndicatorInstance([second], ema, "c").colorSlot).toBe(0);
    expect(cannotAddIndicator([first, second], ema)).toBeNull();

    const withVolume = [first, createIndicatorInstance([first], volume, "v")];
    expect(cannotAddIndicator(withVolume, volume)).toBe("Already on the chart");
    const full = Array.from({ length: maxIndicatorsPerChart }, (_, index): IndicatorInstance => ({ ...first, id: `i${index}` }));
    expect(cannotAddIndicator(full, ema)).toMatch(/Up to/);
    expect(indicatorLabel({ ...first, params: { period: 50 } })).toBe("EMA 50");
    expect(indicatorLabel({ ...first, indicatorId: "macd", params: { fast: 12, slow: 26, signal: 9 } })).toBe("MACD 12 26 9");
  });

  it("is searchable by name, short name and category", () => {
    expect(searchIndicators("rsi").map((definition) => definition.id)).toEqual(["rsi"]);
    expect(searchIndicators("moving").map((definition) => definition.id)).toEqual(["sma", "ema"]);
    expect(searchIndicators("volatility").map((definition) => definition.id)).toEqual(["bollinger"]);
    expect(searchIndicators("")).toHaveLength(indicatorRegistry.length);
  });
});
