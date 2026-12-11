// DEVELOPMENT / TEST DATA ONLY. Bounded verification of Binance spot REST recovery behaviour (Phase 4,
// Checkpoint 2.1). Public market-data endpoints only: no credentials are requested or stored. Not an
// ingestor. Never deliberately provokes 429/418: rate-limit handling is checked from headers and docs.
//
// Usage: node tools/market-data-recording/verify-rest.mjs
//
// Output (gitignored): tools/market-data-recording/recordings/verify-<run>/
//   requests.ndjson  every request: url, status, timings, rate-limit headers, raw body (untouched)
//   report.json      the findings computed from those requests
//
// Budget: stops issuing requests once X-MBX-USED-WEIGHT-1M passes 40% of the published REQUEST_WEIGHT
// limit, and never sends more than `maxRequests` in total.

import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const api = "https://api.binance.com/api/v3";
const streamUrl = "wss://data-stream.binance.vision/stream?streams=btcusdt@trade/solusdt@trade";
const maxRequests = 120;
const budgetShare = 0.4;

const run = new Date().toISOString().replace(/[:.]/g, "-");
const dir = path.join(import.meta.dirname, "recordings", `verify-${run}`);
mkdirSync(dir, { recursive: true });
const log = createWriteStream(path.join(dir, "requests.ndjson"));
const report = { label: "DEVELOPMENT / TEST DATA ONLY - not live customer data", startedAt: new Date().toISOString() };

let sent = 0;
let usedWeight = 0;
let weightLimit = 6_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class BudgetExhausted extends Error {}

/** One request. Ids are read from raw text as BigInt, never through Number. */
async function get(pathAndQuery, { timeoutMs = 10_000, note } = {}) {
  if (sent >= maxRequests || usedWeight > weightLimit * budgetShare) throw new BudgetExhausted(`budget reached (sent ${sent}, weight ${usedWeight})`);
  sent++;
  const url = `${api}${pathAndQuery}`;
  const sentAt = Date.now();
  const entry = { note, url, sentAt };
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const raw = await response.text();
    const receivedAt = Date.now();
    const headers = Object.fromEntries([...response.headers].filter(([name]) => /^x-mbx|^date$|^retry-after$|^x-cache|^server$/i.test(name)));
    const weight = Number(response.headers.get("x-mbx-used-weight-1m"));
    if (Number.isFinite(weight)) usedWeight = weight;
    Object.assign(entry, { status: response.status, receivedAt, roundTripMs: receivedAt - sentAt, headers, raw });
    log.write(`${JSON.stringify(entry)}\n`);
    return entry;
  } catch (error) {
    Object.assign(entry, { error: error.name, message: error.message, failedAt: Date.now() });
    log.write(`${JSON.stringify(entry)}\n`);
    return entry;
  }
}

const tradesOf = (entry) =>
  entry.status === 200
    ? [...entry.raw.matchAll(/\{"id":(\d+),"price":"([^"]+)","qty":"([^"]+)","quoteQty":"[^"]+","time":(\d+)/g)].map((m) => ({
        id: BigInt(m[1]),
        price: m[2],
        qty: m[3],
        time: Number(m[4]),
      }))
    : [];

/** Ascending by id, contiguous, times non-decreasing. */
function shape(trades) {
  let contiguous = true;
  let ascending = true;
  let timeOrdered = true;
  for (let index = 1; index < trades.length; index++) {
    if (trades[index].id !== trades[index - 1].id + 1n) contiguous = false;
    if (trades[index].id <= trades[index - 1].id) ascending = false;
    if (trades[index].time < trades[index - 1].time) timeOrdered = false;
  }
  return {
    count: trades.length,
    firstId: trades[0] ? String(trades[0].id) : null,
    lastId: trades.at(-1) ? String(trades.at(-1).id) : null,
    ascending,
    contiguous,
    timeOrdered,
  };
}

const historical = (symbol, fromId, limit, note) => get(`/historicalTrades?symbol=${symbol}${fromId === null ? "" : `&fromId=${fromId}`}${limit === null ? "" : `&limit=${limit}`}`, { note });

async function latestId(symbol) {
  const entry = await get(`/trades?symbol=${symbol}&limit=1`, { note: "latest id" });
  return tradesOf(entry)[0]?.id ?? null;
}

async function main() {
  // 1. Published limits.
  const info = await get("/exchangeInfo?symbol=BTCUSDT", { note: "rate limits" });
  const rateLimits = info.status === 200 ? JSON.parse(info.raw).rateLimits : null;
  const requestWeight = rateLimits?.find((limit) => limit.rateLimitType === "REQUEST_WEIGHT" && limit.interval === "MINUTE");
  if (requestWeight) weightLimit = requestWeight.limit / (requestWeight.intervalNum ?? 1);
  report.rateLimits = rateLimits;
  report.exchangeInfoWeightObserved = usedWeight;

  // 2. Clock: /time round trips, plus the HTTP Date header on the same responses.
  const clock = [];
  for (let sample = 0; sample < 5; sample++) {
    const entry = await get("/time", { note: "clock" });
    if (entry.status === 200) {
      const serverTime = Number(/"serverTime":(\d+)/.exec(entry.raw)[1]);
      const mid = (entry.sentAt + entry.receivedAt) / 2;
      clock.push({ roundTripMs: entry.roundTripMs, offsetMs: Math.round(serverTime - mid), uncertaintyMs: Math.ceil(entry.roundTripMs / 2), dateHeader: entry.headers.date ?? null });
    }
    await sleep(300);
  }
  report.clock = clock;

  // 3. Weight per endpoint, measured as the change in the used-weight header.
  const weightOf = async (pathAndQuery, note) => {
    const before = usedWeight;
    const entry = await get(pathAndQuery, { note });
    return { note, status: entry.status, weightDelta: usedWeight - before, headerNames: Object.keys(entry.headers ?? {}) };
  };
  report.weights = [
    await weightOf("/historicalTrades?symbol=BTCUSDT&limit=1", "historicalTrades limit=1"),
    await weightOf("/historicalTrades?symbol=BTCUSDT&limit=1000", "historicalTrades limit=1000"),
    await weightOf("/trades?symbol=BTCUSDT&limit=1", "trades limit=1"),
  ];

  // 4. fromId semantics, ordering, pagination and page boundaries (BTCUSDT, recent ids).
  const tip = await latestId("BTCUSDT");
  const start = tip - 1_500n;
  const page1 = await historical("BTCUSDT", start, 1_000, "page 1");
  const p1 = tradesOf(page1);
  const page2 = await historical("BTCUSDT", p1.at(-1).id + 1n, 1_000, "page 2");
  const p2 = tradesOf(page2);
  const exact = await historical("BTCUSDT", tip - 99n, 100, "exact boundary: 100 ids up to the tip");
  const ex = tradesOf(exact);
  const afterExact = await historical("BTCUSDT", ex.at(-1).id + 1n, 100, "page after exact boundary");
  const beyond = await historical("BTCUSDT", tip + 10_000_000n, 10, "fromId far beyond the tip");
  const justBeyond = await historical("BTCUSDT", (await latestId("BTCUSDT")) + 1n, 10, "fromId = tip + 1");
  const noFrom = await historical("BTCUSDT", null, 10, "no fromId");
  report.pagination = {
    tip: String(tip),
    page1: { requestedFromId: String(start), inclusive: p1[0]?.id === start, ...shape(p1) },
    page2: { requestedFromId: String(p1.at(-1).id + 1n), joinsPage1: p2[0]?.id === p1.at(-1).id + 1n, ...shape(p2) },
    exactBoundary: { requestedFromId: String(tip - 99n), ...shape(ex), next: { status: afterExact.status, ...shape(tradesOf(afterExact)) } },
    farBeyondTip: { status: beyond.status, body: beyond.raw?.slice(0, 200) ?? beyond.error },
    tipPlusOne: { status: justBeyond.status, body: justBeyond.raw?.slice(0, 200) ?? justBeyond.error },
    noFromId: { status: noFrom.status, ...shape(tradesOf(noFrom)), lagBehindTip: tradesOf(noFrom).at(-1) ? String(tip - tradesOf(noFrom).at(-1).id) : null },
  };

  // 5. Repeated identical requests on settled history: same bytes?
  const repeats = [];
  for (let attempt = 0; attempt < 3; attempt++) repeats.push((await historical("BTCUSDT", start, 1_000, `repeat ${attempt}`)).raw);
  report.repeatedRequestsIdentical = repeats.every((raw) => raw === page1.raw);

  // 6. Invalid parameters and a client-side timeout.
  report.invalid = [];
  for (const [query, note] of [
    ["/historicalTrades?symbol=BTCUSDT&limit=1001", "limit 1001"],
    ["/historicalTrades?symbol=BTCUSDT&limit=0", "limit 0"],
    ["/historicalTrades?symbol=BTCUSDT&fromId=-1", "fromId -1"],
    ["/historicalTrades?symbol=NOPEUSDT&limit=1", "unknown symbol"],
  ]) {
    const entry = await get(query, { note });
    report.invalid.push({ note, status: entry.status, body: entry.raw?.slice(0, 200) ?? entry.error });
  }
  const timeout = await get("/historicalTrades?symbol=BTCUSDT&limit=1000", { timeoutMs: 1, note: "1 ms client timeout" });
  report.clientTimeout = { error: timeout.error ?? null, status: timeout.status ?? null };

  // 7. REST freshness against the live stream: how long until a streamed trade is visible over REST, and
  //    does a short page right after a streamed trade omit trades the stream already delivered?
  const streamed = { BTCUSDT: [], SOLUSDT: [] };
  const socket = new WebSocket(streamUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("message", (event) => {
    const raw = String(event.data);
    const symbol = /"s":"([A-Z]+)"/.exec(raw)?.[1];
    const id = /"t":(\d+)/.exec(raw)?.[1];
    if (symbol in streamed && id) streamed[symbol].push({ id: BigInt(id), receivedAt: Date.now(), time: Number(/"T":(\d+)/.exec(raw)[1]), price: /"p":"([^"]+)"/.exec(raw)[1], qty: /"q":"([^"]+)"/.exec(raw)[1] });
  });
  await sleep(3_000);

  report.freshness = [];
  report.shortPageVsStream = [];
  try {
    for (const symbol of ["BTCUSDT", "SOLUSDT", "BTCUSDT", "SOLUSDT", "BTCUSDT", "SOLUSDT"]) {
      // Wait for a fresh trade on this symbol.
      const seen = streamed[symbol].length;
      const waitUntil = Date.now() + 20_000;
      while (streamed[symbol].length === seen && Date.now() < waitUntil) await sleep(20);
      const target = streamed[symbol].at(-1);
      if (!target || streamed[symbol].length === seen) {
        report.freshness.push({ symbol, result: "no streamed trade within 20 s" });
        continue;
      }
      // Short-page check: ask for everything after the trade before the newest streamed one.
      const highestStreamed = streamed[symbol].at(-1).id;
      const tail = await historical(symbol, highestStreamed, 1_000, "short page right after stream");
      const tailTrades = tradesOf(tail);
      const restHighest = tailTrades.at(-1)?.id ?? null;
      report.shortPageVsStream.push({
        symbol,
        streamHighestAtRequest: String(highestStreamed),
        restCount: tailTrades.length,
        restHighest: restHighest === null ? null : String(restHighest),
        restMissedStreamedTrades: restHighest === null || restHighest < highestStreamed,
        msSinceStreamReceive: tail.sentAt - streamed[symbol].at(-1).receivedAt,
      });
      // Freshness: poll until the target id is visible.
      let found = null;
      let polls = 0;
      while (polls < 8 && !found) {
        polls++;
        const entry = await historical(symbol, target.id, 1, `freshness poll ${polls}`);
        const trade = tradesOf(entry)[0];
        if (trade?.id === target.id) found = { entry, trade };
        else await sleep(250);
      }
      report.freshness.push({
        symbol,
        tradeId: String(target.id),
        polls,
        visibleAfterStreamMs: found ? found.entry.receivedAt - target.receivedAt : null,
        fieldsMatchStream: found ? found.trade.price === target.price && found.trade.qty === target.qty && found.trade.time === target.time : null,
      });
    }
  } catch (error) {
    if (!(error instanceof BudgetExhausted)) throw error;
    report.budgetStop = error.message;
  }
  socket.close();

  report.finishedAt = new Date().toISOString();
  report.requestsSent = sent;
  report.finalUsedWeight1m = usedWeight;
  report.weightLimit1m = weightLimit;
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 2));
  log.end();
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  report.fatal = String(error?.stack ?? error);
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 2));
  console.error(error);
  process.exitCode = 1;
});
