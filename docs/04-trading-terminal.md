# Trading terminal (Phase 3A)

> Simple for the beginner. Deep for the expert. Authoritative on the server. Fast on the device.

`/trade` is the terminal. Phase 3A builds the **foundation**: chart, market data abstraction, asset and
interval selection, Simple/Advanced modes and the trade panel UI. **Nothing places, settles or pays a
trade.** UP and DOWN are disabled and say why.

## Architecture

```
Trading terminal (apps/web/components/trade)
├── Market view
│   ├── MarketHeader      asset button, last price, "Demo data" badge, Simple/Advanced
│   └── ChartPanel        toolbar (interval, chart type, reset, fit, full screen) + PriceChart
└── TradePanel            How long? · How much? · Payout · Possible return · DOWN / UP (disabled)

Market data source → MarketDataAdapter → normalized Candle → chart engine → canvas
```

| Layer | Location | Notes |
| --- | --- | --- |
| Domain models, config | `packages/trading` (`@repo/trading`) | Framework-free: assets, timeframes, durations, payout math, candles |
| Market data | `@repo/trading` `market-data/` | `MarketDataAdapter` interface, `DemoMarketDataAdapter` |
| Chart engine | `@repo/trading/chart` | Imperative wrapper over lightweight-charts; separate entry so the domain import stays light |
| Config schemas | `@repo/validation` `trading.ts` | Validate fixtures now, server-sent config later |
| React terminal | `apps/web/components/trade` | Client components; page shell is a Server Component |

The chart is visualization only. It never decides outcomes, settlement, payout or balance; those belong
to future server-side Trading → Risk → Settlement engines.

### State

No state library. Three separate concerns:

- **View state** (`useTerminalState`): asset, chart interval, chart type, mode. Mirrored to the URL
  (`?asset=eth-usdt&interval=5m&chart=line&view=advanced`, defaults omitted) with `history.replaceState`.
- **Market state**: lives inside `PriceChart` (pushed straight into the chart engine) and `LivePrice`
  (`useLatestCandle`). Ticks re-render only the price text and the chart legend, never the page.
- **Trading state**: local to `TradePanel` (duration, amount). The future trading engine extends it there.

## Chart library decision

Chosen: **[lightweight-charts](https://github.com/tradingview/lightweight-charts) 5.x** (Apache-2.0).

| Option | Verdict |
| --- | --- |
| **lightweight-charts** | Purpose-built financial canvas chart: candlestick, bar, line built in; crosshair, wheel/pinch zoom, drag pan, time and price scales; `series.update()` for realtime; strong TypeScript; ~50 kB gzipped. Plugin API (custom series, primitives) covers future indicators and drawing tools; several charts can share a page for multi-chart. |
| KLineChart | Apache-2.0, similar size with built-in indicators/drawings, but a smaller ecosystem and less flexible styling; built-ins we'd mostly hide. |
| ECharts | Capable, but a large general-purpose library (hundreds of kB). Rejected by dependency rules. |
| Highcharts Stock | Excellent, but commercial license. |
| uPlot | Tiny and fast, but no native candlestick/bar series or financial interactions. |
| Custom renderer | Too much work to reach the same quality; no benefit. |

License note: the Apache-2.0 NOTICE asks for attribution, so the library's small attribution link is kept
on (`attributionLogo: true`). Mobile: vertical touch drags scroll the page, horizontal drags pan, pinch
zooms. The library is loaded with `next/dynamic` (`ssr: false`), so it never blocks first paint.

## Chart types

Candles (default), Line, Bars. `ChartType` in `@repo/trading` and `chartTypes` list the options; the
engine maps each to a series. Adding Area or Heikin-Ashi means one entry there plus one branch in
`createTradingChart` (Heikin-Ashi as a data transform). Switching type keeps the visible range.

## Candles

`Candle { timestamp (ms, UTC interval start), open, high, low, close, volume (number | null), status }`
where `volume: null` means the source has no volume (never shown as zero), and status is
`historical` (from the history request), `forming` (current interval, still changing) or `closed`
(finished during this session). `normalizeCandle` rounds to the asset's precision, repairs inverted
high/low and rejects non-finite or non-positive prices.

Money is never floating point: stakes are integer cents, payouts integer basis points
(`calculatePayout` rounds profit **down**), typed amounts are parsed by `parseAmountToMinor`.

## Timeframes and trade durations

Chart intervals (`timeframes`: 1m, 5m, 15m, 30m, 1h, 4h, 1D, 1W) are `{ id, label, description,
durationMs, enabled }`. Intervals align to UTC; weeks start Monday. Trade durations (`tradeDurations`:
30s, 1m, 2m, 5m, 15m) are a **separate** list. Changing one never changes the other.

## Assets

`Asset { id, symbol, displayName, category, quoteCurrency, status, tradingEnabled, pricePrecision }`.
`developmentAssets` (BTC/USDT, ETH/USDT, SOL/USDT) are fixtures with `tradingEnabled: false`;
components receive assets through `MarketDataProvider` and never import the fixtures. Categories are
ready for crypto, forex, stocks, commodities and indices; the selector shows a category filter only
when more than one is present. Search ignores case, spaces and slashes. The selector is a `BottomSheet`
(sheet on phones, centered on larger screens).

## Market data

```ts
interface MarketDataAdapter {
  source: { id; kind: "demo" | "live"; label };
  getHistory({ assetId, timeframeId, limit }): Promise<Candle[]>;
  subscribe({ assetId, timeframeId }, listener): () => void;   // forming/closed candle events
}
```

`DemoMarketDataAdapter` is the only implementation. It needs no network or API key. Prices come from one
deterministic tree of nested intervals per asset: week → 7 days → 6 × 4h → 4 × 1h → 2 × 30m →
2 × 15m → 3 × 5m → 5 × 1m → 60 one-second ticks. Week boundary prices come from slow smooth noise;
inside each interval, the child boundaries are a random walk bridged from open to close and
stretched or squeezed so it touches the interval's high and low exactly. Every chart interval is a
level of that tree, so:

- a 5m candle is exactly its five 1m candles (open, close, high, low and integer volume), at every level;
- prices move once a second and the latest price is identical on every interval;
- a forming candle is the aggregate of the ticks so far, so its high/low only widen, and it closes
  exactly as history later shows it (no reload or interval change rewrites a candle).

The browser computes this lazily with a small cache: about 5–50 ms for 300 candles of history and
under 1 ms per tick. Each active asset/interval feed ticks once a second on one shared timer, which
stops when the last listener leaves. Errors are `MarketDataError` with `UNKNOWN_ASSET`,
`UNSUPPORTED_TIMEFRAME` or `UNAVAILABLE`.

**Demo data is not market data.** The terminal shows a "Demo data" badge whenever `source.kind` is
`demo`, and the trade panel repeats it. A future server-backed adapter (WebSocket from the API) replaces
the demo one through `<TradingTerminal adapter={...} assets={...} />` without other changes.

## Payout

`PayoutQuote { assetId, durationId, payoutBps, source }`. Today `developmentPayoutQuote` returns 83%
with `source: "development"` and the panel labels it as an example. The trade panel takes a `getQuote`
function, which the payout engine will supply from the server.

## Modes

- **Simple** (default): market, chart, a caption ("1 minute candles"), reset and full screen, then
  How long? / How much? / Payout / Possible return / DOWN · UP.
- **Advanced**: adds the interval selector, chart-type sheet, "Fit all", **Indicators** and
  **Drawing tools** (Phase 3B, below). On phones, Indicators and Drawing tools live in the chart sheet.
- Saved indicators and drawings are hidden (not deleted) in Simple mode. The expiry preview shows in both.

## Interactions

Crosshair with a legend (time and OHLC, or price for line charts; latest candle when not hovering).
Wheel/pinch zoom, drag pan, double-click the price axis to reset it. Keyboard on the focused chart:
←/→ pan, +/− zoom, 0 reset. Full screen uses the Fullscreen API; where it's missing or refused (e.g.
iPhone Safari) the panel becomes a fixed full-viewport overlay that Escape closes. The chart follows
theme changes live by reading the semantic tokens (`--surface`, `--border`, `--text-secondary`,
`--success`, `--danger`, `--brand`).

## Responsive

- **< 1024px:** stacked. Market header wraps; chart height `clamp(17rem, 48dvh, 30rem)`; trade panel
  below. Advanced interval segments scroll horizontally; chart type lives in a bottom sheet.
- **≥ 1024px:** two columns, chart `1fr` and panel 21-23rem, filling the viewport height. Indicators and
  Tools appear inline from 1536px (in the chart sheet below that).

## States

Chart loading skeleton, empty state, friendly error with retry (no raw messages), unknown asset
(offers the default market), unsupported interval from a URL (offers 1 minute), invalid amount
(inline error, return shown as "—").

## Future extension points

Server adapter and realtime feed; server-provided assets and status; payout engine quotes; admin control
of assets, durations, payout and maintenance; indicators and drawing tools via chart plugins; more chart
types; multi-chart (one engine instance per pane).

## Phase 3A boundaries

Not built: trade placement, settlement, win/loss, risk or payout engines, wallet, balances, deposits,
withdrawals, real market data or external APIs, WebSockets, indicators, drawing tools, multi-chart,
saved layouts, admin trading controls, and trading database tables. No endpoints were added.
(Indicators, drawing tools and locally saved layouts followed in Phase 3B.)

# Phase 3B: indicators, drawings and expiry preview

## Indicators

Pure math in `@repo/trading` (`indicators/calculations.ts`), registered in `indicators/registry.ts`.
Each `IndicatorDefinition` has a stable id, name, category (trend, momentum, volatility, volume),
parameter specs (range, step, whole number), defaults, cross-parameter checks, outputs (line or
histogram, with a color *role*), optional reference levels and `calculate(candles, params)`, which
returns one value per candle (`null` = not enough history). Adding an indicator is one registry entry.

| Indicator | Defaults | Pane | Convention |
| --- | --- | --- | --- |
| SMA | 20 | price | mean of the last N closes |
| EMA | 20 | price | alpha = 2/(N+1); seeded with the SMA of the first N closes (first value at index N-1) |
| Bollinger Bands | 20, 2 | price | SMA ± k × *population* standard deviation |
| RSI | 14 | own pane, 30/70 lines | Wilder: first averages are simple means of N changes (first value at index N), then (prev×(N-1)+x)/N. No losses = 100, no gains = 0, flat = 50 |
| MACD | 12, 26, 9 | own pane | EMA(fast) − EMA(slow); signal = EMA of MACD from its first value; histogram = MACD − signal; fast < slow |
| Volume | — | own pane | candle volume; `null` stays a gap. Labelled "Volume (demo)" for demo data. One per chart |

`IndicatorInstance { id, indicatorId, params, visible, colorSlot }`: several EMAs (etc.) can coexist,
each with its own palette slot. Up to 8 per chart. Indicator values never influence trades.

**Updates.** Each tick recalculates every visible indicator over the loaded history (300 candles), but
only changed points (the forming candle, plus the previous one when a candle closes) are sent to the
chart with `series.update`. A test enforces that a full recalculation of SMA, EMA, RSI, MACD and
Bollinger over 1,000 candles averages under 25 ms, so incremental math isn't needed yet. A changing
last candle never alters earlier values (tested).

## Drawings

Tools: trend line, ray, horizontal line, vertical line, rectangle. No text, Fibonacci or channels.

- **Model** (`drawings/drawings.ts`): `Drawing { id, tool, anchors: {time (epoch ms), price}[] }`, in
  market coordinates, never pixels, so drawings follow zoom, pan, resize, theme and reloads. Times can
  fall inside a candle or in the future: the engine maps time to the logical (bar) axis linearly.
- **Rendering**: an `ISeriesPrimitive` (`chart/primitives.ts`) on the price series, using only the
  documented plugin API (`attachPrimitive`, `paneViews`, `requestUpdate`, `priceToCoordinate`,
  `logicalToCoordinate`). It is re-attached when a chart-type change replaces the series and freed on destroy.
- **Interaction** (`chart/interaction.ts`): pointer events on the chart container. Two-point tools: tap
  start then end, or press-drag-release. Tap a drawing to select it, drag it to move, drag a handle to
  reshape. While a drawing gesture owns the pointer, the chart's pan/zoom is switched off with the
  documented `handleScroll`/`handleScale` options. With a tool or selection active, `touch-action: none`
  lets touch drags edit instead of scrolling the page.
- **History**: `DrawingHistory` undoes and redoes create, move/edit, delete and clear (one step). A new
  action drops the redo stack; only the last 50 steps are kept. Up to 100 drawings per chart.
- **Controls**: a drawing-tools sheet (tools, undo, redo, "Clear all" with confirmation) and a bar while
  drawing or with a selection (hint, undo, redo, delete, done/cancel). Keyboard on the focused chart:
  Escape cancels/deselects, Delete removes, Ctrl/⌘+Z undoes, Ctrl/⌘+Shift+Z or Ctrl+Y redoes.
- **Interval changes**: a layout belongs to one asset **and** one interval. Changing interval shows that
  interval's own layout, and returning brings the previous one back. Deliberate: a 1m layout rarely fits 1D.

## Persistence

`apps/web/lib/chart-layout-store.ts`, plain `localStorage` with try/catch like the theme preference.
Key `chart-layout:v1:<assetId>:<intervalId>`, value `{ version: 1, indicators, drawings }`, validated
with `parseChartLayout` (`@repo/trading`: no unknown keys, finite numbers, size caps) on every read. It
is hand-written rather than zod so `/trade` doesn't load the schema library (a measured ~93 kB gzipped).
Invalid JSON, another version, unknown keys or bad values load as an empty layout. Unavailable storage,
server rendering and quota errors are tolerated (the layout still works for the visit). Empty layouts
remove their key; unknown indicator ids are dropped on load. Only chart settings are stored.
`useChartLayout(assetId, intervalId)` owns the state and saves after each change.

## Current price

The price series shows a dotted current-price line with an axis label (`priceLineVisible`,
`lastValueVisible`), moved by `series.update` on each tick without recreating the chart. Tested for all
chart types and kept separate from the expiry marker and drawings.

## Expiry preview

- **Rule** (`expiry.ts`, `previewExpiry`): expiries sit on a grid of the trade duration (UTC epoch
  multiples). The preview takes the first grid time at least half a duration away, so a 1m preview counts
  from 01:30 down to 00:31, then moves to the next minute. A placeholder for the trading engine's rule.
- **Marker**: a dashed vertical line labelled "Expiry preview", with its time on the time axis, drawn by
  a second series primitive. Placed by time, independent of the chart interval. If the time is right of
  the visible area, a tag at the right edge points to it. It moves without React re-rendering.
- **Countdown**: "Expiry preview 11:05:00 · in 00:37" under "How long?". Never negative; invalid input
  shows `--:--`.
- **Clock**: one shared timer (`components/trade/clock.ts`) on whole seconds, started by the first
  subscriber and stopped by the last. Only the countdown and the marker subscribe, so ticks don't
  re-render the terminal. It is the **device clock**; if that is wrong, so is the preview.
- **Independence**: the terminal owns the trade duration and passes it to the panel and the chart.
  Changing duration never changes the chart interval and vice versa (tested); switching asset keeps it.
- **Preview only**: no trade exists, nothing happens at zero, there are no trade ids or entry prices,
  and UP/DOWN stay disabled.
- **Future accepted trades**: `AcceptedTrade { tradeId, assetId, direction, enteredAt, expiresAt,
  entryPrice (decimal string), status }` is a type only. With real trading, the server assigns entry and
  expiry, the countdown uses `expiresAt` against a server-synchronised clock, and only the server
  decides the result.

## Phase 3B limitations and deferred work

- Drawings have no styles or labels; no text annotations, Fibonacci or channels.
- Layouts are per device (no cloud sync) and per interval.
- The expiry rule and countdown use the device clock.
- Indicator panes have fixed proportions (pane resizing is off).
