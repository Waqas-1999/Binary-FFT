// DEVELOPMENT / TEST DATA ONLY. Analyzes a recording made by record.mjs (Phase 4, Checkpoint 2).
//
// Usage: node tools/market-data-recording/analyze.mjs <recording-dir>
// Writes <recording-dir>/analysis.json and prints a summary.
//
// Trade ids are read from the raw message text with a regex and compared as BigInt, never as Number.
// Times are epoch milliseconds: E = Binance event time, T = trade time, r = local receive time.

import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
if (!dir) throw new Error("Usage: analyze.mjs <recording-dir>");

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted[0] ?? null,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    p999: percentile(sorted, 99.9),
    max: sorted.at(-1) ?? null,
  };
};

const symbols = new Map(); // symbol -> { trades: [{id, E, T, r, conn, order}] }
const events = [];
let malformed = [];
let lines = 0;
let order = 0;

const input = createInterface({ input: createReadStream(path.join(dir, "stream.ndjson")), crlfDelay: Infinity });
for await (const line of input) {
  if (!line) continue;
  lines += 1;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    malformed.push({ line: lines, reason: "recording line is not JSON", sample: line.slice(0, 200) });
    continue;
  }
  if (entry.kind !== "msg") {
    events.push(entry);
    continue;
  }
  const raw = entry.raw;
  // Structural check with JSON.parse; exact ids come from the raw text, not from the parsed numbers.
  let data;
  try {
    data = JSON.parse(raw).data;
  } catch {
    malformed.push({ line: lines, reason: "message is not JSON", sample: String(raw).slice(0, 200) });
    continue;
  }
  const symbol = /"s":"([A-Z0-9]+)"/.exec(raw)?.[1];
  const id = /"t":(\d+)[,}]/.exec(raw)?.[1];
  const E = /"E":(\d+)[,}]/.exec(raw)?.[1];
  const T = /"T":(\d+)[,}]/.exec(raw)?.[1];
  const priceOk = typeof data?.p === "string" && /^(0|[1-9]\d*)(\.\d+)?$/.test(data.p) && /[1-9]/.test(data.p);
  const qtyOk = typeof data?.q === "string" && /^(0|[1-9]\d*)(\.\d+)?$/.test(data.q);
  if (data?.e !== "trade" || !symbol || !id || !E || !T || !priceOk || !qtyOk) {
    malformed.push({ line: lines, reason: "missing or invalid trade fields", sample: String(raw).slice(0, 200) });
    continue;
  }
  if (!symbols.has(symbol)) symbols.set(symbol, { trades: [] });
  symbols.get(symbol).trades.push({ id: BigInt(id), idText: id, E: Number(E), T: Number(T), r: entry.receivedAt, conn: entry.conn, order: order++ });
}

// Clock: local minus Binance, from the round trips with the shortest latency.
const clockSamples = readFileSync(path.join(dir, "clock.ndjson"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line))
  .filter((sample) => typeof sample.offsetMs === "number");
const bestOffset = (phase) => {
  const samples = clockSamples.filter((sample) => sample.phase === phase).sort((a, b) => a.roundTripMs - b.roundTripMs);
  return samples[0] ? { offsetMs: samples[0].offsetMs, roundTripMs: samples[0].roundTripMs } : null;
};
const clock = { start: bestOffset("start"), end: bestOffset("end") };
// Prefer the start sample; fall back to the end sample (start sampling can fail). 0 only if neither exists.
const offset = clock.start?.offsetMs ?? clock.end?.offsetMs ?? 0;

// REST recovery responses: which ids came back per symbol.
const recovered = new Map();
const restRequests = [];
for (const line of readFileSync(path.join(dir, "rest.ndjson"), "utf8").split("\n").filter(Boolean)) {
  const entry = JSON.parse(line);
  const ids = entry.status === 200 ? [...entry.raw.matchAll(/"id":(\d+)/g)].map((match) => BigInt(match[1])) : [];
  const times = entry.status === 200 ? [...entry.raw.matchAll(/"time":(\d+)/g)].map((match) => Number(match[1])) : [];
  restRequests.push({ symbol: entry.symbol, fromId: entry.fromId, untilExclusive: entry.untilExclusive, status: entry.status, returned: ids.length, latencyMs: entry.receivedAt - entry.requestedAt });
  if (!recovered.has(entry.symbol)) recovered.set(entry.symbol, new Map());
  ids.forEach((id, index) => recovered.get(entry.symbol).set(id, times[index]));
}

const connections = events.filter((event) => event.kind === "open").map((event) => event.conn);
const plannedPause = (() => {
  const close = events.find((event) => event.kind === "planned-close");
  const reopen = close && events.find((event) => event.kind === "open" && event.conn === close.conn + 1);
  return close ? { from: close.at, to: reopen?.at ?? null } : null;
})();
const firstOpen = events.find((event) => event.kind === "open")?.at;
const stopAt = events.find((event) => event.kind === "stop")?.at;

const report = {
  label: "DEVELOPMENT / TEST DATA ONLY - not live customer data",
  recording: dir,
  lines,
  durationMinutes: firstOpen && stopAt ? Number(((stopAt - firstOpen) / 60_000).toFixed(2)) : null,
  connections: connections.length,
  socketEvents: events.filter((event) => event.kind !== "msg").map(({ kind, conn, at, code, reason }) => ({ kind, conn, at, code, reason })),
  plannedPause,
  clock: { ...clock, note: "offsetMs = local clock minus Binance server time (midpoint of the fastest round trip)" },
  malformed: { count: malformed.length, samples: malformed.slice(0, 10) },
  restRequests,
  symbols: {},
};

for (const [symbol, { trades }] of symbols) {
  // Arrival order: duplicates, sequence steps, late arrivals.
  const seen = new Set();
  let duplicates = 0;
  let sequential = 0;
  let backwards = 0;
  const forwardGaps = [];
  let arrivalTimeRegressions = 0;
  let previous = null;
  for (const trade of trades) {
    if (seen.has(trade.idText)) {
      duplicates += 1;
      continue;
    }
    seen.add(trade.idText);
    if (previous) {
      const step = trade.id - previous.id;
      if (step === 1n) sequential += 1;
      else if (step > 1n) forwardGaps.push({ afterId: String(previous.id), beforeId: String(trade.id), missing: String(step - 1n), afterT: previous.T, beforeT: trade.T, conns: [previous.conn, trade.conn] });
      else backwards += 1;
      if (trade.T < previous.T) arrivalTimeRegressions += 1;
    }
    previous = trade;
  }

  // Id order: is trade time monotonic when sorted by id?
  const unique = [...new Map(trades.map((trade) => [trade.idText, trade])).values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let idOrderTimeRegressions = 0;
  let largestRegressionMs = 0;
  for (let index = 1; index < unique.length; index++) {
    const drop = unique[index - 1].T - unique[index].T;
    if (drop > 0) {
      idOrderTimeRegressions += 1;
      largestRegressionMs = Math.max(largestRegressionMs, drop);
    }
  }
  const firstId = unique[0]?.id;
  const lastId = unique.at(-1)?.id;
  const span = firstId !== undefined ? lastId - firstId + 1n : 0n;

  // Gap recovery: missing ids per gap, and whether REST returned all of them (with times inside the gap).
  const restIds = recovered.get(symbol) ?? new Map();
  const gaps = forwardGaps.map((gap) => {
    let returned = 0n;
    let timesInside = true;
    for (let id = BigInt(gap.afterId) + 1n; id < BigInt(gap.beforeId); id++) {
      if (restIds.has(id)) {
        returned += 1n;
        const time = restIds.get(id);
        if (time < gap.afterT || time > gap.beforeT) timesInside = false;
      }
    }
    return { ...gap, recoveredByRest: String(returned), fullyRecovered: returned === BigInt(gap.missing), recoveredTimesWithinGapBounds: timesInside };
  });

  // Would a trade reach us after its 1-minute candle closed plus a grace period? (Clock-corrected receive
  // time against the candle end.) Measures how often finalization would see "late" trades.
  const lateAfterGrace = Object.fromEntries(
    [2_000, 5_000, 10_000, 30_000].map((graceMs) => [
      `${graceMs / 1000}s`,
      trades.filter((trade) => trade.r - offset > Math.floor(trade.T / 60_000) * 60_000 + 60_000 + graceMs).length,
    ]),
  );

  // Timing.
  const eventMinusTrade = trades.map((trade) => trade.E - trade.T);
  const receiveMinusEventRaw = trades.map((trade) => trade.r - trade.E);
  const receiveMinusEventCorrected = trades.map((trade) => trade.r - offset - trade.E);

  // Quiet periods: gaps between consecutive trades, by local receive time (what a stale timer sees) and by
  // trade time (what the market did). The planned reconnect pause is excluded from receive-time gaps.
  const byReceive = [...trades].sort((a, b) => a.r - b.r);
  const receiveGaps = [];
  for (let index = 1; index < byReceive.length; index++) {
    const from = byReceive[index - 1].r;
    const to = byReceive[index].r;
    if (plannedPause && from <= plannedPause.to && to >= plannedPause.from) continue;
    receiveGaps.push({ ms: to - from, at: from });
  }
  const tradeGaps = [];
  for (let index = 1; index < unique.length; index++) tradeGaps.push(Math.max(0, unique[index].T - unique[index - 1].T));
  const quietOver = (gapsMs, threshold) => gapsMs.filter((ms) => ms >= threshold).length;
  const receiveMs = receiveGaps.map((gap) => gap.ms);
  const durationMs = byReceive.length ? byReceive.at(-1).r - byReceive[0].r : 0;

  // Busiest/quietest one-minute windows by trade time.
  const perMinute = new Map();
  for (const trade of unique) perMinute.set(Math.floor(trade.T / 60_000), (perMinute.get(Math.floor(trade.T / 60_000)) ?? 0) + 1);
  const minuteCounts = [...perMinute.values()];

  report.symbols[symbol] = {
    messages: trades.length,
    uniqueTrades: unique.length,
    firstId: String(firstId),
    lastId: String(lastId),
    idSpan: String(span),
    idsNotSeenOnStream: String(span - BigInt(unique.length)),
    duplicates,
    arrival: { sequentialSteps: sequential, forwardGaps: forwardGaps.length, backwardSteps: backwards, tradeTimeRegressions: arrivalTimeRegressions },
    idOrder: { tradeTimeRegressions: idOrderTimeRegressions, largestRegressionMs },
    lateAfterCandleCloseGrace: lateAfterGrace,
    gaps,
    timingMs: {
      eventMinusTrade: summary(eventMinusTrade),
      receiveMinusEventRaw: summary(receiveMinusEventRaw),
      receiveMinusEventClockCorrected: summary(receiveMinusEventCorrected),
    },
    rate: {
      tradesPerSecond: durationMs ? Number((trades.length / (durationMs / 1000)).toFixed(2)) : null,
      tradesPerMinute: summary(minuteCounts),
      minutesWithoutTrades: (() => {
        const minutes = [...perMinute.keys()].sort((a, b) => a - b);
        return minutes.length ? minutes.at(-1) - minutes[0] + 1 - minutes.length : null;
      })(),
    },
    quietByReceiveMs: {
      ...summary(receiveMs),
      over1s: quietOver(receiveMs, 1_000),
      over2s: quietOver(receiveMs, 2_000),
      over5s: quietOver(receiveMs, 5_000),
      over10s: quietOver(receiveMs, 10_000),
      over30s: quietOver(receiveMs, 30_000),
      longest: receiveGaps.sort((a, b) => b.ms - a.ms).slice(0, 5).map((gap) => ({ ms: gap.ms, at: new Date(gap.at).toISOString() })),
    },
    quietByTradeTimeMs: { ...summary(tradeGaps), over5s: quietOver(tradeGaps, 5_000), over30s: quietOver(tradeGaps, 30_000) },
  };
}

// Silence on the whole connection (all symbols together). If every symbol goes quiet at once, the cause is
// the connection or network, not the market.
{
  const all = [...symbols.values()].flatMap(({ trades }) => trades).sort((a, b) => a.r - b.r);
  const silences = [];
  for (let index = 1; index < all.length; index++) {
    const from = all[index - 1].r;
    const to = all[index].r;
    if (plannedPause && from <= plannedPause.to && to >= plannedPause.from) continue;
    if (to - from >= 2_000) {
      // Did the market trade during the silence? Trades received after it with exchange time inside it.
      const tradedInside = all.filter((trade) => trade.T + offset > from && trade.T + offset < to).length;
      silences.push({ ms: to - from, at: new Date(from).toISOString(), tradesWithExchangeTimeInside: tradedInside });
    }
  }
  report.connectionSilences = {
    over2s: silences.length,
    over5s: silences.filter((silence) => silence.ms >= 5_000).length,
    over10s: silences.filter((silence) => silence.ms >= 10_000).length,
    over30s: silences.filter((silence) => silence.ms >= 30_000).length,
    longest: [...silences].sort((a, b) => b.ms - a.ms).slice(0, 10),
  };
}

writeFileSync(path.join(dir, "analysis.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
