import {
  BarSeries,
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { Drawing, DrawingAnchor, DrawingTool } from "../drawings/drawings.ts";
import { findIndicator, type IndicatorDefinition, type IndicatorInstance, type IndicatorOutput } from "../indicators/registry.ts";
import type { Candle, ChartType } from "../types.ts";
import { DrawingInteraction, type DrawingCallbacks } from "./interaction.ts";
import { DrawingsOverlay, ExpiryOverlay, type CoordinateMapper } from "./primitives.ts";

/**
 * Chart engine: an imperative wrapper around lightweight-charts that speaks the normalized Candle model.
 * It only draws. It never decides outcomes, payouts or balances. UI frameworks wrap this; the library
 * itself never leaks past this module, so it can be replaced without touching the terminal.
 */

/** Concrete colors for the canvas. Read them from the design tokens with `readChartTheme`. */
export interface ChartTheme {
  background: string;
  text: string;
  textStrong: string;
  grid: string;
  crosshair: string;
  up: string;
  down: string;
  line: string;
  /** Indicator colors, assigned to instances by palette slot. */
  palette: string[];
  muted: string;
  drawing: string;
  fontFamily: string;
}

export interface TradingChartOptions {
  type: ChartType;
  /** Price decimals for the axis and crosshair. */
  precision: number;
  theme: ChartTheme;
  /** BCP 47 locale for time labels; defaults to the browser's. */
  locale?: string;
  /** Labels the volume pane, e.g. "Volume (demo)" for generated data. */
  volumeLabel?: string;
  /** Creates ids for new drawings. */
  createId?: () => string;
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
  /** Replaces the configured indicators. Hidden instances are kept out of the chart. */
  setIndicators(instances: readonly IndicatorInstance[]): void;
  setDrawings(drawings: readonly Drawing[], selectedId: string | null): void;
  /** Hides indicators and drawings (Simple mode) without forgetting them. */
  setOverlaysVisible(visible: boolean): void;
  /** Active drawing tool; null leaves drawing mode. */
  setDrawingTool(tool: DrawingTool | null): void;
  setDrawingCallbacks(callbacks: DrawingCallbacks): void;
  /** Previewed trade expiry (epoch ms), or null to hide the marker. */
  setExpiry(time: number | null): void;
  destroy(): void;
}

const tokenNames = {
  background: "--surface",
  text: "--text-secondary",
  textStrong: "--text-primary",
  grid: "--border",
  crosshair: "--text-muted",
  up: "--success",
  down: "--danger",
  line: "--brand",
  muted: "--text-secondary",
  drawing: "--brand",
} as const;
const paletteTokens = ["--info", "--warning", "--brand", "--text-secondary"];

/** Resolves the design tokens on `element` (normally <html>) into canvas colors for the current theme. */
export function readChartTheme(element: Element): ChartTheme {
  const style = getComputedStyle(element);
  const read = (token: string) => style.getPropertyValue(token).trim();
  const entries = Object.entries(tokenNames).map(([key, token]) => [key, read(token)]);
  return { ...Object.fromEntries(entries), palette: paletteTokens.map(read), fontFamily: style.fontFamily } as ChartTheme;
}

/** `#rrggbb` (or `#rgb`) with an alpha; other formats are returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)?.[1];
  if (!hex) return color;
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const toSeconds = (timestamp: number) => Math.floor(timestamp / 1000) as UTCTimestamp;
const toMilliseconds = (time: Time) => (time as number) * 1000;

function seriesPoint(type: ChartType, candle: Candle) {
  const time = toSeconds(candle.timestamp);
  return type === "line"
    ? { time, value: candle.close }
    : { time, open: candle.open, high: candle.high, low: candle.low, close: candle.close };
}

interface IndicatorSeries {
  instance: IndicatorInstance;
  definition: IndicatorDefinition;
  outputs: Array<{ output: IndicatorOutput; series: ISeriesApi<SeriesType> }>;
}

let fallbackId = 0;

export function createTradingChart(container: HTMLElement, options: TradingChartOptions): TradingChart {
  let type = options.type;
  let precision = options.precision;
  let theme = options.theme;
  // Candles oldest first; the forming candle is last.
  let candles: Candle[] = [];
  const listeners = new Set<(candle: Candle | null) => void>();
  let indicatorConfig: readonly IndicatorInstance[] = [];
  let indicatorSeries: IndicatorSeries[] = [];
  let overlaysVisible = true;
  let drawings: readonly Drawing[] = [];
  let selectedId: string | null = null;

  const timeLabel = new Intl.DateTimeFormat(options.locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const clockLabel = new Intl.DateTimeFormat(options.locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
      panes: { separatorColor: theme.grid, enableResize: false },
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
    handleScroll: true,
    handleScale: true,
  });
  // Vertical touch drags scroll the page; horizontal drags pan the chart; pinch zooms.
  const gestures = (enabled: boolean) =>
    chart.applyOptions({
      handleScroll: enabled ? { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false } : false,
      handleScale: enabled ? { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true } : false,
    });
  gestures(true);

  const seriesOptions = () => {
    const priceFormat = { type: "price" as const, precision, minMove: 10 ** -precision };
    // The current-price line and its axis label follow the latest candle.
    const current = { priceLineVisible: true, lastValueVisible: true, priceLineStyle: LineStyle.Dotted };
    if (type === "line") return { ...current, color: theme.line, lineWidth: 2 as const, priceFormat };
    const colors = { ...current, upColor: theme.up, downColor: theme.down };
    return type === "candles"
      ? { ...colors, borderUpColor: theme.up, borderDownColor: theme.down, wickUpColor: theme.up, wickDownColor: theme.down, priceFormat }
      : { ...colors, thinBars: false, priceFormat };
  };

  const createSeries = (): ISeriesApi<SeriesType> => {
    const definition = type === "line" ? LineSeries : type === "bars" ? BarSeries : CandlestickSeries;
    return chart.addSeries(definition, seriesOptions(), 0);
  };

  // ---------------------------------------------------------------------------------------------
  // Market coordinates <-> pixels. Candles are evenly spaced, so time maps linearly onto the logical
  // (bar index) axis, including times inside the forming candle and in the future.
  // ---------------------------------------------------------------------------------------------
  const interval = () => {
    const last = candles.at(-1);
    const previous = candles.at(-2);
    return last && previous ? last.timestamp - previous.timestamp : 60_000;
  };

  const timeToLogical = (time: number): number | null => {
    if (candles.length === 0) return null;
    let low = 0;
    let high = candles.length - 1;
    if (time <= candles[0]!.timestamp) return (time - candles[0]!.timestamp) / interval();
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (candles[middle]!.timestamp <= time) low = middle;
      else high = middle - 1;
    }
    return low + (time - candles[low]!.timestamp) / interval();
  };

  const logicalToTime = (logical: number): number | null => {
    if (candles.length === 0) return null;
    const index = Math.max(0, Math.min(candles.length - 1, Math.floor(logical)));
    return Math.round(candles[index]!.timestamp + (logical - index) * interval());
  };

  let series = createSeries();

  const mapper: CoordinateMapper = {
    timeToX: (time) => {
      const logical = timeToLogical(time);
      return logical === null ? null : chart.timeScale().logicalToCoordinate(logical as never);
    },
    priceToY: (price) => series.priceToCoordinate(price),
  };

  const drawingStyle = () => ({ stroke: theme.drawing, fill: withAlpha(theme.drawing, 0.08), handleFill: theme.background });
  const expiryStyle = () => ({ line: theme.textStrong, labelText: theme.background, labelBackground: theme.textStrong });
  const drawingsOverlay = new DrawingsOverlay(mapper, drawingStyle());
  const expiryOverlay = new ExpiryOverlay(mapper, expiryStyle(), (time) => clockLabel.format(time));
  const attachOverlays = () => {
    series.attachPrimitive(drawingsOverlay);
    series.attachPrimitive(expiryOverlay);
  };
  attachOverlays();

  const interaction = new DrawingInteraction(
    {
      container,
      drawings: () => drawings,
      selectedId: () => selectedId,
      points: (drawing) => drawingsOverlay.points(drawing),
      toAnchor: ({ x, y }) => {
        const logical = chart.timeScale().coordinateToLogical(x);
        const price = series.coordinateToPrice(y);
        const time = logical === null ? null : logicalToTime(logical);
        return time === null || price === null ? null : { time, price };
      },
      shift: (anchor, logicalDelta, priceDelta) => {
        const logical = timeToLogical(anchor.time);
        const time = logical === null ? anchor.time : (logicalToTime(logical + logicalDelta) ?? anchor.time);
        return { time, price: anchor.price + priceDelta };
      },
      xToLogical: (x) => chart.timeScale().coordinateToLogical(x),
      yToPrice: (y) => series.coordinateToPrice(y),
      setDraft: (drawing) => drawingsOverlay.setDraft(drawing),
      setChartGestures: gestures,
      overlaysVisible: () => overlaysVisible,
    },
    {},
    options.createId ?? (() => `d${Date.now().toString(36)}${(fallbackId++).toString(36)}`),
  );

  // ---------------------------------------------------------------------------------------------
  // Indicators
  // ---------------------------------------------------------------------------------------------
  const outputColor = (output: IndicatorOutput, instance: IndicatorInstance) => {
    const { palette } = theme;
    if (output.color === "muted") return theme.muted;
    const slot = instance.colorSlot + (output.color === "accent2" ? 1 : 0);
    return palette[slot % palette.length] ?? theme.line;
  };

  /** Points for one output, aligned to candles; gaps are whitespace so every series shares the time axis. */
  const outputPoint = (output: IndicatorOutput, value: number | null | undefined, candle: Candle) => {
    const time = toSeconds(candle.timestamp);
    if (value === null || value === undefined) return { time };
    if (output.color !== "direction") return { time, value };
    const rising = output.key === "histogram" ? value >= 0 : candle.close >= candle.open;
    return { time, value, color: withAlpha(rising ? theme.up : theme.down, 0.5) };
  };

  const calculate = (entry: IndicatorSeries) => entry.definition.calculate(candles, entry.instance.params);

  const fillIndicators = () => {
    for (const entry of indicatorSeries) {
      const values = calculate(entry);
      for (const { output, series: target } of entry.outputs) {
        target.setData(candles.map((candle, index) => outputPoint(output, values[output.key]?.[index], candle)));
      }
    }
  };

  /** After a tick: full recalculation is cheap (see docs), but only the changed points are sent to the chart. */
  const updateIndicators = (count: number) => {
    for (const entry of indicatorSeries) {
      const values = calculate(entry);
      for (const { output, series: target } of entry.outputs) {
        for (let index = Math.max(0, candles.length - count); index < candles.length; index++) {
          target.update(outputPoint(output, values[output.key]?.[index], candles[index]!), index < candles.length - 1);
        }
      }
    }
  };

  const buildIndicators = () => {
    for (const entry of indicatorSeries) for (const { series: target } of entry.outputs) chart.removeSeries(target);
    indicatorSeries = [];
    for (let pane = chart.panes().length - 1; pane > 0; pane--) chart.removePane(pane);
    if (!overlaysVisible) return;

    let nextPane = 1;
    for (const instance of indicatorConfig) {
      const definition = findIndicator(instance.indicatorId);
      if (!definition || !instance.visible) continue;
      const paneIndex = definition.pane === "price" ? 0 : nextPane++;
      const label = [definition.shortName, ...definition.params.map((spec) => instance.params[spec.key])].join(" ");
      const outputs = definition.outputs.map((output, index) => {
        const common = {
          priceLineVisible: false,
          lastValueVisible: index === definition.outputs.length - 1 || output.style === "line",
          // Only the first output carries the name, to keep the price axis readable.
          title: index === 0 ? (definition.id === "volume" ? (options.volumeLabel ?? "Volume") : label) : "",
          crosshairMarkerVisible: false,
        };
        const target =
          output.style === "histogram"
            ? chart.addSeries(HistogramSeries, { ...common, color: theme.muted, priceFormat: { type: "volume" } }, paneIndex)
            : chart.addSeries(LineSeries, { ...common, color: outputColor(output, instance), lineWidth: 2 }, paneIndex);
        return { output, series: target };
      });
      for (const level of definition.levels ?? []) {
        outputs[0]?.series.createPriceLine({
          price: level,
          color: theme.muted,
          lineStyle: LineStyle.Dashed,
          lineWidth: 1,
          axisLabelVisible: true,
          title: "",
        });
      }
      indicatorSeries.push({ instance, definition, outputs });
    }
    // Indicator panes share the space below the price chart.
    chart.panes().forEach((pane, index) => pane.setStretchFactor(index === 0 ? 3 : 1));
    fillIndicators();
  };

  // ---------------------------------------------------------------------------------------------
  // Crosshair
  // ---------------------------------------------------------------------------------------------
  const byTime = new Map<number, Candle>();
  const onCrosshair = (param: MouseEventParams) => {
    const candle = param.time === undefined || !param.point ? null : (byTime.get(toMilliseconds(param.time)) ?? null);
    listeners.forEach((listener) => listener(candle));
  };
  chart.subscribeCrosshairMove(onCrosshair);

  const resetView = () => {
    chart.priceScale("right").applyOptions({ autoScale: true });
    chart.timeScale().resetTimeScale();
  };

  return {
    setData(next) {
      candles = [...next].sort((a, b) => a.timestamp - b.timestamp);
      byTime.clear();
      candles.forEach((candle) => byTime.set(candle.timestamp, candle));
      series.setData(candles.map((candle) => seriesPoint(type, candle)));
      fillIndicators();
      resetView();
    },
    update(candle) {
      const last = candles.at(-1);
      let changed = 1;
      if (!last || candle.timestamp > last.timestamp) {
        candles.push(candle);
        changed = 2;
      } else if (candle.timestamp === last.timestamp) {
        candles[candles.length - 1] = candle;
      } else {
        // An older candle (e.g. one just closed): replace it in place.
        const index = candles.findIndex((existing) => existing.timestamp === candle.timestamp);
        if (index < 0) return;
        candles[index] = candle;
        changed = candles.length - index;
      }
      byTime.set(candle.timestamp, candle);
      series.update(seriesPoint(type, candle), candle.timestamp < candles.at(-1)!.timestamp);
      updateIndicators(changed);
    },
    setType(nextType) {
      if (nextType === type) return;
      const range = chart.timeScale().getVisibleLogicalRange();
      series.detachPrimitive(drawingsOverlay);
      series.detachPrimitive(expiryOverlay);
      chart.removeSeries(series);
      type = nextType;
      series = createSeries();
      series.setData(candles.map((candle) => seriesPoint(type, candle)));
      attachOverlays();
      if (range) chart.timeScale().setVisibleLogicalRange(range);
    },
    setPrecision(nextPrecision) {
      precision = nextPrecision;
      series.applyOptions(seriesOptions());
    },
    setTheme(nextTheme) {
      theme = nextTheme;
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: theme.background },
          textColor: theme.text,
          fontFamily: theme.fontFamily,
          panes: { separatorColor: theme.grid },
        },
        grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
        crosshair: {
          vertLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
          horzLine: { color: theme.crosshair, labelBackgroundColor: theme.crosshair },
        },
        rightPriceScale: { borderColor: theme.grid },
        timeScale: { borderColor: theme.grid },
      });
      series.applyOptions(seriesOptions());
      drawingsOverlay.setStyle(drawingStyle());
      expiryOverlay.setStyle(expiryStyle());
      buildIndicators();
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
    setIndicators(instances) {
      indicatorConfig = instances;
      buildIndicators();
    },
    setDrawings(next, nextSelected) {
      drawings = next;
      selectedId = nextSelected;
      drawingsOverlay.set(next, nextSelected);
      interaction.refresh();
    },
    setOverlaysVisible(visible) {
      if (visible === overlaysVisible) return;
      overlaysVisible = visible;
      drawingsOverlay.setVisible(visible);
      buildIndicators();
    },
    setDrawingTool(tool) {
      interaction.setTool(tool);
    },
    setDrawingCallbacks(callbacks) {
      interaction.setCallbacks(callbacks);
    },
    setExpiry(time) {
      expiryOverlay.set(time);
    },
    destroy() {
      listeners.clear();
      interaction.destroy();
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.remove();
    },
  };
}

export type { DrawingCallbacks } from "./interaction.ts";
export type { DrawingAnchor };
