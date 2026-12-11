# Market data engine (Phase 4)

Status: **Checkpoint 3** (multi-asset ingestion foundation). Contracts, the provider-independent ingestion
core, durable PostgreSQL storage, a shared Redis rate budget, the Binance development adapter (off by default),
and the operator backend contract. Nothing serves browsers yet. The terminal still uses the demo adapter and
its "Demo data" labels. See "Checkpoint 3" below.

Binance is approved for **internal development and testing only**. Production customer display stays disabled
(`DisplayPermission`) until written commercial permission or a suitable licensed alternative is confirmed.

## Data flow

```
Provider message ──► @repo/validation schema ──► provider normalizer ──► NormalizedTrade
  (e.g. Binance @trade)   binanceTradeMessageSchema     normalizeBinanceTrade(…, clockOffsetMs)
                                                                     │
                       ┌─────────────────────────────────────────────┤
                       ▼                                             ▼
   ingestTrade ─► finalizeDue (watermark)                 assessOutlier + transitionFeed
        │   gaps ─► recovery task ─► REST ─► ingest       (FeedStatus per asset, connection-level)
        │                      └─ exhausted ─► abandonGap  symbolActivity (informational)
        │   quiet ─► quietReconcileDue ─► assessRestHistory ─► boundary trade, or stay provisional
        ▼
   rollUp (5m … 1w) ──► toChartCandle (numbers, display only) ──► chart

   estimateClock (provider server time samples) ──► clockOffsetMs, estimateProviderNow
```

Later checkpoints add the provider socket (worker), storage (Postgres/Redis), and delivery (API WebSocket).
They call these functions; they don't reimplement them.

## Modules

| Module | Purpose |
|---|---|
| `@repo/trading` `market-data/decimal.ts` | Exact decimal strings on BigInt: compare, add, median, outlier band. No floats for financial values. |
| `market-data/contracts.ts` | `NormalizedTrade`, `MarketCandle`, `FinalizationEvidence`/`FinalizationRecord`, `GapAbandonment`, `ProviderViolation`, `CandleCorrection`, `FeedStatus`, thresholds, instrument map, `MarketDataProvider` (REST page + clock sample). |
| `market-data/aggregation.ts` | `trade-agg-v1`: interval bounds, ingestion, violation detection, watermark finalization, REST history assessment, abandonment, corrections, roll-ups. |
| `market-data/recovery.ts` | Bounded retry state machine with capped exponential backoff, plus `classifyRestFailure` (429 `Retry-After`, 418/403 stop, 5xx/timeout retry, other 4xx stop). |
| `market-data/clock.ts` | Provider clock offset estimate and grading (`synced` / `drifting` / `unsynced` / `unknown`). |
| `market-data/feed-health.ts` | Feed state machine (`transitionFeed`), per-symbol inactivity (`symbolActivity`), outlier detection. Clock injected through events. |
| `market-data/binance.ts` | Pure Binance `@trade` → `NormalizedTrade` mapping. No network. |
| `@repo/validation` `market-data.ts` | Boundary schemas: Binance trade, stream envelope, normalized trade, thresholds, browser stream messages, history query. |

## Contract decisions

- **Price.** The display price is the last traded price of the configured source, which is always labelled.
  This is not a settlement method; Phase 5 decides entry/expiry price rules.
- **Decimals.** Prices and quantities are canonical decimal strings (`"100.1"`, never `"100.10"` or a float)
  from normalization to storage. `toDisplayNumber` and `toChartCandle` convert to numbers only for rendering.
- **Times** (epoch ms, UTC), all kept as distinct values on every `NormalizedTrade`:
  - `exchangeTime`: when the trade happened, per the provider. Decides which candle a trade belongs to.
  - `eventTime`: when the provider emitted the message.
  - `receivedAt`: our socket read, by our clock. Feed health and diagnostics only, never a settlement timestamp.
  - `processedAt`: after normalization, by our clock.
  - `clockOffsetMs`: estimated provider clock minus ours at receive time, or `null`. Recorded, never applied.
- **Provenance.** Every trade and candle carries `providerId`. Candles also carry `methodology: "trade-agg-v1"`
  and a `revision`. Instruments are mapped explicitly (`BTCUSDT` ↔ `btc-usdt`, quote currency USDT). Unknown
  symbols are rejected, never substituted.
- **Candles (`trade-agg-v1`).**
  - 1m candles are built from trades. Longer intervals are rolled up from 1m candles only.
  - Intervals are UTC `[open, close)`. Days start at 00:00 UTC; weeks start Monday 00:00 UTC.
  - Open and close are the earliest and latest trades by (exchange time, trade id), so arrival order doesn't matter.
  - Volume is the exact sum of quantities, or `null` if any quantity is unknown. It is never zero for unknown.
  - A minute with no trades has no candle. Nothing is invented.
- **Quality.**
  - `complete`: every trade id was seen and the interval's end was established by evidence.
  - `partial`: ingestion started inside the interval, so earlier trades were not seen.
  - `gap`: an id gap overlapped the candle and was abandoned after recovery was exhausted.
- **Duplicates.** A trade id already seen is ignored (`duplicate`).

## Finalization and completeness

A timer never finalizes a candle. `finalizeDue(state)` takes no time argument.

1. **Completeness watermark.** `contiguousThroughId` is the highest id such that every id up to it was
   received or explicitly abandoned. Out-of-order trades above a missing id wait in `ahead`; they update their
   forming candle, but don't move the watermark.
2. **Boundary evidence (`boundary-trade`).** A 1m candle `[open, close)` becomes final when the watermark
   trade's exchange time is `>= close`. Given the two monitored hypotheses below, no unseen trade can then
   belong to the candle: every lower id is accounted for, and no higher id can have an earlier time.
3. **Gaps block.** An unresolved id gap holds the watermark below it, so every candle that could contain the
   missing trades stays forming. Candles the watermark has already passed may still finalize.
4. **Delayed delivery.** A delayed burst can only delay finalization. It can't cause an incomplete candle to
   be labelled complete, because completeness depends on ids and exchange time, not on arrival time.
5. **Order.** Candles finalize oldest first and stop at the first one without evidence.
6. **Violations block what they could affect.** Each violation is a `ViolationRecord` with a time `scope`. A
   candle overlapping an unresolved violation isn't finalized, and neither is anything after it.
   Acknowledgement never unblocks anything by itself (Checkpoint 3, "Integrity violations").
7. Each final candle comes with a `FinalizationRecord` (`method`, `throughTradeId`, `boundaryTime`) to store
   beside revision 1.

### Quiet market

When a symbol stops trading, no boundary trade arrives.

1. **Provisional timeout.** `quietReconcileDue(state, providerNow, thresholds)` returns a request once
   `providerNow >= closeTime + quietReconcileAfterMs` (default 35 s, configurable). This triggers a REST read.
   It is **not** proof of completeness. Nothing is due if the clock isn't `synced`, a gap is open, or a
   violation is unacknowledged.
2. **Paginated REST read.** The caller fetches `fetchTradePage(instrument, fromId, limit)` from
   `watermark + 1`, calling `assessRestHistory` after each page:
   - `continue`: the last page was full; fetch the next from the returned `fromId`.
   - `boundary`: a contiguous trade with time `>= closeTime` was found. Ingest `trades`; `finalizeDue`
     finalizes through the normal boundary rule. This is the **only** way REST can close a candle.
   - `no-boundary`: a short or empty page ended the history before `closeTime`. Ingest `trades`, record a
     failed attempt, and keep the candle provisional.
   - `incomplete`: `restMaxPages` full pages and still no boundary. A failed attempt.
   - `inconsistent`: the pages broke a checked assumption. A failed attempt plus a `rest-inconsistent` violation.

   Checked on every page: the first page starts at `fromId`; each page starts where the previous ended; ids
   are contiguous and ascending; times never decrease; no page exceeds its limit; no page follows a short
   page; no page requested more than `restPageLimit`.
3. **Why an empty page proves nothing** (Checkpoint 2.1). The quiet-confirmation rule (`rest-quiet`,
   `confirmQuietBoundary`) proposed in Checkpoint 2 is **withdrawn**:
   - `historicalTrades` is documented as reading from the *Database* source, and the docs say "some delay in
     the response is normal and expected", with no stated bound.
   - The response carries no snapshot or server time. The only time is the HTTP `Date` header, at 1 s
     resolution and stamped at an unknown edge point.
   - `/api/v3/time` is a separate request, possibly to a different backend, with a measured round trip of
     400–760 ms. It dates that request, not the history snapshot.

   So no combination of empty pages and server-time samples shows that a trade executed before `closeTime`
   isn't still on its way to the database. Repeated agreement only measures typical behaviour; it doesn't
   bound the worst case.
4. **When completeness can't be established,** the candle stays `forming` (provisional), and the exhausted
   quiet task is reported. A boundary trade (stream or REST) arriving later finalizes it normally. A quiet
   candle is never finalized on the timer or on empty pages, and never marked `gap` merely for being quiet.

## Recovery and feed health

- **Bounded retries.** `startRecovery` → `recordRecoveryFailure` / `recordRecoverySuccess`; `recoveryDue(task, now)`.
  The delay is `recoveryBaseDelayMs × 2^(attempt−1)`, capped at `recoveryMaxDelayMs`. After
  `recoveryMaxAttempts` failures the task is `exhausted`, and finished tasks reject further updates.
- **After exhaustion, never silent.**
  - Gap: the exhausted task stays visible and the gap keeps blocking. Nothing abandons it automatically. An
    authorized operator either restarts recovery (a new round) or calls `abandonGap(state, task, decision)`,
    which only accepts an exhausted gap task. That marks the overlapping forming candles `gap`, moves the
    watermark past the abandoned ids, and records a `GapAbandonment` (ids, time bounds, attempts, last error,
    the operator's decision). Abandoned ids that arrive later are `late`.
  - Quiet: the candle stays provisional, as described above.
- **Failure classes.** See `classifyRestFailure` and the Checkpoint 2.1 section below.
- **Connection-level health.** Stale (5 s) and unavailable (30 s) are provisional defaults, measured from
  `lastConnectionActivityAt`. That is any message on the provider connection: any symbol's trades, pings,
  control frames (`FeedEvent` `activity`).
- **Per-symbol inactivity is informational.** `symbolActivity(status, now)` reports `lastTradeAgeMs` and
  `inactive` (no trade for `symbolInactivityMs`, default 15 s). It never changes the feed state, so a quiet SOL
  on a busy connection stays `live` while showing its last-trade age.
- **States unchanged.** `connecting`, `live`, `stale`, `unavailable`, `disconnected`, `recovering`. Sticky
  `unavailable` reasons (`anomaly`, `circuit-open`, `disabled`) are unchanged. Only `live` is current
  (`isFeedCurrent`).
- **Clock.** `estimateClock` takes provider server-time samples (`MarketDataProvider.sampleClock`) and uses the
  shortest round trip: offset = `serverTime − (sentAt + receivedAt)/2`, uncertainty = rtt/2. It grades
  `|offset| + uncertainty` against `clockOffsetWarnMs` (250 ms, `drifting`) and `clockOffsetMaxMs` (1 s,
  `unsynced`). With no sample younger than `clockSampleMaxAgeMs` the clock is `unknown`. Quiet reconciliation
  requires `synced`. Receive time remains a diagnostic, never an official timestamp.

## Late trades and corrections

A trade whose candle is already final is `late`. Its id still counts toward the watermark, so it can't stall
it, but the candle is untouched. Under the hypotheses, a late trade with a new id always also produces a
`time-order` violation, which stops further finalization until reviewed.

The only way to change a final candle is `correctCandle(previous, fullTradeSet, reason, decision)`. It
produces revision n+1 and a `CandleCorrection` holding both revisions, the reason (`late-trades`,
`gap-recovered`, `manual-backfill`), the authorizing operator decision, and the trade ids used. Ingestion only
*proposes* corrections (`market_correction_proposals`); an authorized operator applies them. Final candles
are never rewritten silently, and the database refuses updates to stored revisions.

## Provider behaviours: observed hypotheses, monitored

These are observations for the recorded samples (Oct 17–18 2026, development data only), not guarantees.
Each is detected at runtime:

| Hypothesis | Detection | Handling |
|---|---|---|
| Trade ids increase by exactly one per symbol | Id jump → `openGaps` | Blocks finalization; recovery; abandon after exhaustion |
| Exchange time is non-decreasing with id | Neighbour check on every trade → `time-order` | Finalization suspended until acknowledged |
| Duplicates carry the same id | Id already seen | `duplicate`, ignored |
| REST `fromId` is inclusive, ascending, contiguous; pages join | `assessRestHistory` checks | `inconsistent` → failed attempt + `rest-inconsistent` |
| REST trades equal streamed trades (price, qty, time) | Not yet checked at runtime (see question 4) | — |
| Reconnects lose nothing that REST can't recover | Feed `recovering` until gaps are filled or abandoned | Never `live` mid-recovery |

## Checkpoint 2.1: REST recovery verification

Tools (development only, outputs gitignored under `tools/market-data-recording/recordings/`):
`verify-rest.mjs` is a bounded live probe. It used 38 requests and stays under 40% of the weight limit.
`analyze-rest.mjs` compares the recorded gap recoveries with the recorded stream, offline.

**Official parameters** (Binance Spot REST docs, read 2026-10-18), with what was measured:

| | Documented | Measured |
|---|---|---|
| `GET /api/v3/historicalTrades` | `symbol`, `fromId` ("TradeId to fetch from"), `limit` default 500, max 1 000; weight 25; source **Database** | Weight 25 at `limit=1` and at `limit=1000`. No API key needed. |
| `fromId` | Inclusivity not stated | **Inclusive**: the first id equals `fromId` |
| Ordering | Not stated | Ascending by id, contiguous, times non-decreasing (all pages) |
| `limit=1001` | Max 1 000 | **HTTP 200 with 1 000 trades.** The limit is clamped without an error, so a guard was added. |
| `limit=0`, `fromId=-1`, unknown symbol | — | 400 (-1102, -1100, -1121) |
| `fromId` = tip+1, or far beyond the tip | — | 200 `[]` |
| Repeated identical request on settled history | — | Byte-identical (3 of 3) |
| Rate limit | `REQUEST_WEIGHT` per IP via `exchangeInfo` | 6 000 per minute. Headers include `x-mbx-used-weight(-1m)`; no server-time header. |
| 429 / 418 / 5xx | 429 rate limit with `Retry-After` (s); 418 IP ban (2 min to 3 days); 5xx status unknown | Not provoked (it would risk a ban). Covered by `classifyRestFailure` tests. |

**Pagination across known gaps** (16 recorded recoveries, 4 sessions). Every successful response was
contiguous from `fromId` and time-ordered, and the gaps were fully covered (one ETH gap of 1 767 ids took 2
pages). In 14 responses, trades overlapped the stream after reconnect: 0 mismatches in price, quantity or
time across 834 overlapping trades. One SOL recovery failed with a network error (`fetch failed`). The
recorder gives up on the first non-200 response, so that gap stayed unrecovered. This is why bounded retries matter.

**Recovery latency.** One response took 311–4 483 ms (median about 1.7 s), with the request sent 19–53 s
after the disconnect. Live: 25 `historicalTrades` round trips took 395–2 184 ms.

**Freshness against the live stream** (6 samples, BTC and SOL). Every streamed trade was already visible over
REST on the first poll, and REST was never behind the stream; twice it returned trades the stream hadn't
delivered yet. This is encouraging, but it is a typical-case measurement from 6 samples, not a bound.

**Clock.** `/api/v3/time` round trips were 404–763 ms, so the uncertainty is ±202–382 ms. The provider clock
read about 530 ms ahead of the development machine. That grades `drifting` (bound 732 ms > 250 ms): the
machine's clock needs NTP attention before any timing-sensitive work.

**Contract changes supported by this verification:**
- Withdrawn: the `rest-quiet` finalization, `confirmQuietBoundary`, `QuietObservation`, the
  `quiet-contradicted` violation, the thresholds `restQuietMarginMs`, `restQuietConfirmations` and
  `restQuietSpacingMs`, and `RestTradePage.serverTime`. REST can close a candle only by supplying a
  boundary trade.
- Added: a `restPageLimit` guard. A page that requested more than the limit is `inconsistent`, because the
  provider clamps silently. The schema already caps it at 1 000.
- Added: `classifyRestFailure`, plus `recordRecoveryFailure(…, failure)`. 429 waits at least `Retry-After`
  (the maximum delay if absent). 418 and 403 exhaust immediately and set `providerBlocked`, so the feed
  circuit opens. Other 4xx exhaust immediately. 5xx, timeouts and network errors back off.

## Checkpoint 3: multi-asset ingestion foundation

### Architecture

```
                    @repo/trading (provider-independent, pure where possible)
  capabilities.ts   ProviderCapabilities, requireCapability, capabilityProblems
  instruments.ts    InstrumentDefinition (asset class, session, precision, tick, availability), exact symbol mapping
  quotes.ts         NormalizedQuote contract: bid/ask/midpoint, sequence, freshness (no quote provider yet)
  ingestion.ts      InstrumentIngestor + ProviderIngestion over ports: IngestionStore, RateBudget, MarketDataProvider
  rate-budget.ts    RateBudget port, InMemoryRateBudget
                               │ ports implemented by
                    services/api src/market-data (NestJS module in the modular monolith)
  binance-provider.ts           WebSocket @trade + REST historicalTrades/time; lossless ids; validated payloads
  prisma-ingestion-store.ts     IngestionStore on PostgreSQL (one transaction per commit, version-checked)
  redis-rate-budget.ts          RateBudget on Redis (Lua check-and-count; shared by every process)
  market-data-ingestion.service Starts only with MARKET_DATA_DEV_INGESTION=true (refused in production)
  market-data-operator.service  Authorized operator actions (backend contract; no endpoint)
```

The ingestion runs in the API process, not the worker: the worker has no database access (the Prisma client
is generated inside `services/api`), and durable state must be written in the same transaction as the trades
it accounts for. BullMQ is not used. Recovery is driven by the ingestion's own tick, against durable task
rows, so a job queue would only duplicate that state.

### Trades and quotes

Trade feeds and quote feeds are separate contracts. `NormalizedQuote` has bid, ask and an optional sequence;
`quoteMidpoint` is an exact derived value. A quote never becomes a trade, a last price or volume, and quotes
never use the trade-id recovery model (`assessQuoteSequence` only classifies a sequence). No quote provider is
implemented. `ProviderIngestion` refuses providers without `streamingTrades` and mappings that aren't trade feeds.

### Capabilities (declared vs implemented)

| Capability | Binance declares | Implemented here |
|---|---|---|
| streamingTrades | yes | yes (`@trade` combined stream) |
| historicalTrades | yes | yes (`historicalTrades`, verified contract) |
| sequenceIds | `contiguous` (monitored hypothesis) | yes (gap detection) |
| recoverableSequenceGaps / reconnectRecovery | yes | yes |
| eventTimestamps / volume | yes | yes |
| streamingQuotes / historicalQuotes / historicalCandles / marketSessions | no | contracts only |

Binance offers book tickers, klines and so on, but they aren't implemented, so they are declared `false`.
Declarations are validated by `providerCapabilitiesSchema` and checked for contradictions at start.

### Instruments

`InstrumentDefinition` carries canonical id, display symbol, asset class (crypto, forex, metal, commodity,
stock, index), base and quote currency (nullable), price and quantity precision, tick size, session
(`continuous`, or `scheduled` with an IANA timezone and calendar), and availability. All three instruments are
`development-only`, so `isCustomerDisplayAllowed` is false. Provider symbols map by exact
(provider, symbol, feed type) only; spelling is never matched.

Session evaluation and holiday calendars are typed but not implemented, because no scheduled instrument
exists yet.

### One path for stream and REST trades

`submit(trade, "stream" | "rest")` → `flush`:
1. Within the batch, and against stored rows (`findTrades`), each trade id is compared on price, quantity
   and exchange time.
   - Identical: a duplicate, ignored.
   - Different: a critical `conflicting-observation` violation. The stored observation is kept, never
     overwritten.
2. New trades go through `ingestTrade` (watermark, gap and time-order checks), then `finalizeDue`.
3. Every open gap gets a recovery task (deterministic id `gap:<from>-<to>`). Tasks whose ids are all
   accounted for succeed.
4. One atomic commit: snapshot, trades, final revisions, violations, tasks, attempts, proposals, decisions.

Ids stay strings from the socket to PostgreSQL `BIGINT`. Raw JSON has its id fields quoted before parsing
(`quoteJsonIntegerField`), the schemas require digit strings, and numeric ids above 2^53 are refused
(`unsafe-id`). REST history has no event time, so `NormalizedTrade.eventTime` is nullable.

### Integrity violations

Each violation is a `ViolationRecord`: a deterministic id, a `scope` (the candles it blocks), and a
lifecycle of `open` → `acknowledged` → `resolved`.

| Kind | Blocks | Resolved when |
|---|---|---|
| `time-order` | Candles between the two trades' times | Acknowledged by an operator **and** the watermark covers both ids |
| `rest-inconsistent` | Everything from the watermark on | Acknowledged **and** the watermark passes the request's `fromId` |
| `conflicting-observation` (critical) | Candles at both observed times | Only an explicit `resolveConflict` (keep the recorded observation). Replacing it is a correction. |

Acknowledgement records the decision but never resolves on its own, and never clears a gap.

### Durability and restart

- **PostgreSQL is the source of truth.** Ten tables (migration `20261018120000_market_data_ingestion`, with
  the trigger message fixed in `20261018120100_market_append_only_errcode`):
  - `market_ingestion_states`: snapshot, version, watermark.
  - `market_trades`
  - `market_candle_revisions`
  - `market_candle_corrections`
  - `market_correction_proposals`
  - `market_integrity_violations`
  - `market_operator_decisions`
  - `market_recovery_tasks`
  - `market_recovery_attempts`
  - `market_data_operator_grants`
- **Transaction boundary.** One commit is one transaction. It starts with a version-conditional update of the
  state row, which takes the row lock: a stale commit is refused before anything is written, and the ingestor
  reloads and recomputes its batch.
- **Idempotency.** Rows are keyed on trades (provider, symbol, trade id), revisions (provider, asset,
  interval, open time, revision), attempts (task, round, attempt), and proposals and violations
  (deterministic ids). Replays insert nothing new.
- **Database guards.** Canonical-decimal `CHECK` constraints. Append-only triggers on trades, revisions,
  corrections, decisions and attempts. `to_revision = from_revision + 1`.
- **Restart.** Each instrument reloads its snapshot (watermark, `ahead`, provisional candles, violations,
  tasks). Trades received but not yet committed are lost safely: after restart the next live trade exposes
  them as a gap, and they are recovered from history. Exhausted tasks stay exhausted across restarts.
- **Redis** holds only the rate budget (counters, 429 pause, 418/403 block). It is never the sole record of
  gaps or tasks.

### Shared rate budget

One budget per provider and IP (`RedisRateBudget`), used by every task in every process. The Lua script
checks and counts in one step.
- Recovery may use 25% of Binance's 6 000 weight per minute (1 500, or 60 history pages). Operational calls
  (clock samples) may use up to 40%. The remaining 60% is never used, as headroom.
- The provider's `X-MBX-USED-WEIGHT-1M` is trusted when it is higher than our count.
- 429 pauses every task until `Retry-After` (or the maximum delay, if absent).
- 418 and 403 block the provider until an operator clears it.
- Other 4xx exhaust the task immediately. 5xx, timeouts, network errors and invalid 200 bodies back off.
- A budget denial defers a task without counting an attempt. Redis being unavailable denies (fails closed).
- Gap pages request only the missing ids (`limit = remaining`).

### Feed health

`ProviderIngestion.health(now)` reports these as separate fields: connection feed state, per-symbol
last-trade age and inactivity (informational), quote freshness (`null` for trade feeds), active and exhausted
recovery, unresolved gaps, unresolved and critical violations, forming candles, `finalizedThrough`, the clock
estimate, and the rate-budget status. Stale and unavailable remain connection-level, at 5 s and 30 s.

### Operator authorization (backend contract only)

There is no role system or admin workflow in the repository. `MarketDataOperatorService` is the safe backend
contract:
- `authorize(userId)` requires an `ACTIVE` user with an unrevoked row in `market_data_operator_grants`, and
  returns a token object only the service can create.
- Every action needs that token and a 10–500 character reason, and is committed with a
  `market_operator_decisions` row: operator, reason, target, evidence (the violation record or task,
  including trade ids), and time.
- Actions: acknowledge a violation, resolve a conflict, restart recovery, abandon a gap, and apply a
  correction proposal (a new revision, transactional, applied once).

**Before operational use:** an authenticated endpoint (session auth plus recent re-authentication, CSRF and
origin checks) or an admin UI, a way to grant and revoke operator rights, and alerts on exhausted recovery and
critical violations. None of these exist yet.

### Clock (measured 2026-10-18)

`estimateClock` over 5 live `/api/v3/time` samples gave: provider **≈725 ms ahead** of this machine, ±242 ms
(round trips 483–2 753 ms). Grade `drifting`, worse than the ≈530 ms measured in Checkpoint 2.1. Nothing is
adjusted: exchange timestamps are stored as sent, the offset is recorded per trade (`clockOffsetMs`), and
quiet-market reconciliation stays off unless `synced`. The machine's time synchronization needs attention.

### Running it (development only)

`MARKET_DATA_DEV_INGESTION=true` in `.env`, then `pnpm db:migrate`, then start the API. The migrations are
**not** applied to the dev database by this checkpoint. Production config refuses the flag.

## Thresholds (all configurable, `marketDataThresholdsSchema`)

| Key | Default | Notes |
|---|---|---|
| `staleAfterMs` / `unavailableAfterMs` | 5 000 / 30 000 | Connection level, provisional |
| `symbolInactivityMs` | 15 000 | Informational |
| `quoteStaleAfterMs` | 5 000 | Quote feeds only (none implemented) |
| `quietReconcileAfterMs` | 35 000 | Provisional trigger, not proof |
| `restPageLimit` / `restMaxPages` | 1 000 / 10 | 1 000 is the verified maximum. Weight is 25 per page regardless of size. |
| `recoveryMaxAttempts` / `recoveryBaseDelayMs` / `recoveryMaxDelayMs` | 5 / 1 000 / 30 000 | Base ≤ max enforced. At most 50 pages (1 250 weight) per task. |
| `clockOffsetWarnMs` / `clockOffsetMaxMs` / `clockSampleMaxAgeMs` | 250 / 1 000 / 300 000 | Warn < max enforced |
| `outlierBandBps` / `outlierWindowMs` / `outlierRunToUnavailable` | 500 / 60 000 / 5 | Unchanged |

`finalizeGraceMs` and the three `restQuiet*` keys are removed. A config that still has them is rejected,
because the schema is strict.

## Unresolved questions

1. **Quiet candles stay provisional indefinitely** until the symbol trades again. Is that acceptable for
   display, or does the product need an explicit "provisional" indicator (a UI change for a later checkpoint)?
2. **Database lag bound.** The freshness sample is small and from one session. A longer run, especially
   under volatility, would show typical lag. No measurement can turn it into a guarantee.
3. **Rate-limit behaviour live.** 429/418 were not provoked live. The shared budget exists (Checkpoint 3); the
   cross-process window uses each process's clock, so skewed hosts could split a window.
4. **REST-vs-stream content check.** Implemented in Checkpoint 3: every repeated observation is compared, and a
   mismatch is a critical violation.
5. **Development machine clock.** It is about 0.7 s behind the provider (Checkpoint 3), and drifting. Check
   time synchronization before trusting clock-graded behaviour.
6. **Operator workflow.** The backend contract exists; the endpoint or UI, grant management and alerting do not.
7. **Large ids in JSON.** Handled: raw JSON ids are quoted before parsing (Checkpoint 3).
8. **Correction policy** (who triggers, and the time limit) is a storage and operations decision.
9. **Provider terms.** Internal only until permission is confirmed.
10. **Storage growth.** Every trade is stored (needed for conflict checks and corrections). No retention or
    partitioning yet; fine for development, not for production volumes.
11. **Scheduled sessions and calendars** are typed but not evaluated. Required before any forex, metal, stock
    or index provider.
12. **Roll-ups of corrected candles.** Longer intervals are rolled up from 1m on read; nothing materializes
    them yet, so a correction has no cached roll-up to invalidate.
