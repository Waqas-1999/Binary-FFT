import {
  BarSeries,
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  LineSeries,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { Candle, ChartType } from "../types.ts";

/**
 * Chart engine: an imperative wrapper around lightweight-charts that speaks the normalized Candle model.
 * It only draws. It never decides outcomes, payouts or balances. UI frameworks wrap this; the library
 * itself never leaks past this module, so it can be replaced without touching the terminal.
 */

/** Concrete colors for the canvas. Read them from the design tokens with `readChartTheme`. */
export interface ChartTheme {
  background: string;
  text: string;
  grid: string;
  crosshair: string;
  up: string;
  down: string;
  line: string;
  fontFamily: string;
}

export interface TradingChartOptions {
  type: ChartType;
  /** Price decimals for the axis and crosshair. */
  precision: number;
  theme: ChartTheme;
  /** BCP 47 locale for time labels; defaults to the browser's. */
  locale?: string;
}

export interface TradingChart {
  /** Replaces all data and fits the view to the latest candles. */
  setData(candles: readonly Candle[]): void;
  /** Adds or updates the newest candle (forming or just closed). */
  update(candle: Candle): void;
  setType(type: ChartType): void;
  setPrecision(precision: number): void;
  setTheme(theme: ChartTheme): void;
  /** Shows every loaded candle. */
  fitContent(): void;
  /** Back to the default zoom, scrolled to the latest candle, with price auto-scaling on. */
  resetView(): void;
  /** Positive moves toward newer candles. */
  pan(bars: number): void;
  /** Factor > 1 zooms in, < 1 zooms out, anchored at the right edge. */
  zoom(factor: number): void;
  /** Called with the candle under the crosshair, or `null` when the pointer leaves the chart. */
  onCrosshairMove(listener: (candle: Candle | null) => void): () => void;
  destroy(): void;
}

const tokenNames: Record<keyof Omit<ChartTheme, "fontFamily">, string> = {
  background: "--surface",
  text: "--text-secondary",
  grid: "--border",
  crosshair: "--text-muted",
  up: "--success",
  down: "--danger",
  line: "--brand",
};

/** Resolves the design tokens on `element` (normally <html>) into canvas colors for the current theme. */
export function readChartTheme(element: Element): ChartTheme {
  const style = getComputedStyle(element);
  const entries = Object.entries(tokenNames).map(([key, token]) => [key, style.getPropertyValue(token).trim()]);
  return { ...Object.fromEntries(entries), fontFamily: style.fontFamily } as ChartTheme;
}

const toSeconds = (timestamp: number) => Math.floor(timestamp / 1000) as UTCTimestamp;
const toMilliseconds = (time: Time) => (time as number) * 1000;

function seriesPoint(type: ChartType, candle: Candle) {
  const time = toSeconds(candle.timestamp);
  return type === "line"
    ? { time, value: candle.close }
    : { time, open: candle.open, high: candle.high, low: candle.low, close: candle.close };
}

export function createTradingChart(container: HTMLElement, options: TradingChartOptions): TradingChart {
  let type = options.type;
  let precision = options.precision;
  let theme = options.theme;
  const candles = new Map<number, Candle>();
  const listeners = new Set<(candle: Candle | null) => void>();

  const timeLabel = new Intl.DateTimeFormat(options.locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const tickLabels = {
    time: new Intl.DateTimeFormat(options.locale, { hour: "2-digit", minute: "2-digit" }),
    day: new Intl.DateTimeFormat(options.locale, { month: "short", day: "numeric" }),
    month: new Intl.DateTimeFormat(options.locale, { month: "short" }),
    year: new Intl.DateTimeFormat(options.locale, { year: "numeric" }),
  };

  const chart: IChartApi = createChart(container, {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: theme.background },
      textColor: theme.text,
      fontFamily: theme.fontFamily,
      fontSize: 12,
      // Required by the library's license (Apache-2.0 NOTICE): a small link to its authors.
      attributionLogo: true,
    },
    grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
      horzLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
    },
    rightPriceScale: { borderColor: theme.grid },
    timeScale: {
      borderColor: theme.grid,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 6,
      tickMarkFormatter: (time: Time, tickMarkType: number) => {
        const date = new Date(toMilliseconds(time));
        // TickMarkType: 0 year, 1 month, 2 day of month, 3 time, 4 time with seconds.
        const format = [tickLabels.year, tickLabels.month, tickLabels.day, tickLabels.time, tickLabels.time][tickMarkType];
        return format?.format(date) ?? null;
      },
    },
    localization: {
      locale: options.locale,
      timeFormatter: (time: Time) => timeLabel.format(new Date(toMilliseconds(time))),
    },
    // Vertical touch drags scroll the page; horizontal drags pan the chart; pinch zooms.
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
  });

  const seriesOptions = () => {
    const priceFormat = { type: "price" as const, precision, minMove: 10 ** -precision };
    if (type === "line") return { color: theme.line, lineWidth: 2 as const, priceFormat };
    const colors = { upColor: theme.up, downColor: theme.down };
    return type === "candles"
      ? { ...colors, borderUpColor: theme.up, borderDownColor: theme.down, wickUpColor: theme.up, wickDownColor: theme.down, priceFormat }
      : { ...colors, thinBars: false, priceFormat };
  };

  const createSeries = (): ISeriesApi<SeriesType> => {
    const definition = type === "line" ? LineSeries : type === "bars" ? BarSeries : CandlestickSeries;
    return chart.addSeries(definition, seriesOptions());
  };

  let series = createSeries();
  const sorted = () => [...candles.values()].sort((a, b) => a.timestamp - b.timestamp);

  const onCrosshair = (param: MouseEventParams) => {
    const candle = param.time === undefined || !param.point ? null : (candles.get(toMilliseconds(param.time)) ?? null);
    listeners.forEach((listener) => listener(candle));
  };
  chart.subscribeCrosshairMove(onCrosshair);

  const resetView = () => {
    chart.priceScale("right").applyOptions({ autoScale: true });
    chart.timeScale().resetTimeScale();
  };

  return {
    setData(next) {
      candles.clear();
      next.forEach((candle) => candles.set(candle.timestamp, candle));
      series.setData(sorted().map((candle) => seriesPoint(type, candle)));
      resetView();
    },
    update(candle) {
      candles.set(candle.timestamp, candle);
      series.update(seriesPoint(type, candle));
    },
    setType(nextType) {
      if (nextType === type) return;
      const range = chart.timeScale().getVisibleLogicalRange();
      chart.removeSeries(series);
      type = nextType;
      series = createSeries();
      series.setData(sorted().map((candle) => seriesPoint(type, candle)));
      if (range) chart.timeScale().setVisibleLogicalRange(range);
    },
    setPrecision(nextPrecision) {
      precision = nextPrecision;
      series.applyOptions(seriesOptions());
    },
    setTheme(nextTheme) {
      theme = nextTheme;
      chart.applyOptions({
        layout: { background: { type: ColorType.Solid, color: theme.background }, textColor: theme.text, fontFamily: theme.fontFamily },
        grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
        crosshair: {
          vertLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
          horzLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
        },
        rightPriceScale: { borderColor: theme.grid },
        timeScale: { borderColor: theme.grid },
      });
      series.applyOptions(seriesOptions());
    },
    fitContent() {
      chart.priceScale("right").applyOptions({ autoScale: true });
      chart.timeScale().fitContent();
    },
    resetView,
    pan(bars) {
      const timeScale = chart.timeScale();
      timeScale.scrollToPosition(timeScale.scrollPosition() + bars, false);
    },
    zoom(factor) {
      const range = chart.timeScale().getVisibleLogicalRange();
      if (!range) return;
      const width = Math.max(10, (range.to - range.from) / factor);
      chart.timeScale().setVisibleLogicalRange({ from: range.to - width, to: range.to });
    },
    onCrosshairMove(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      listeners.clear();
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.remove();
    },
  };
}
