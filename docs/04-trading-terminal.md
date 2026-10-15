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

`Candle { timestamp (ms, UTC interval start), open, high, low, close, volume, status }` where status is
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

`DemoMarketDataAdapter` is the only implementation. Prices are a pure function of asset and time
(layered smooth value noise from seconds to months), so they are deterministic, agree across intervals
and reloads, and need no network or API key. It ticks once a second per active feed (one shared timer
per asset/interval, stopped when the last listener leaves). Errors are `MarketDataError` with
`UNKNOWN_ASSET`, `UNSUPPORTED_TIMEFRAME` or `UNAVAILABLE`.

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
- **Advanced**: adds the interval selector, chart-type sheet, "Fit all", and visible but inert
  **Indicators** and **Tools** entries marked "Coming later". Nothing fake is operable.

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
  Tools appear inline from 1280px.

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
