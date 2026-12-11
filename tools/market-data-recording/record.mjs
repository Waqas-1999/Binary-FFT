// DEVELOPMENT / TEST DATA ONLY. Records Binance public spot trade streams for analysis (Phase 4, Checkpoint 2).
// Not a production ingestor and never a customer-facing feed. Public market-data endpoints only: no
// credentials are requested or stored.
//
// Usage: node tools/market-data-recording/record.mjs [minutes=60] [forcedReconnectAtMinute=30] [streamHost]
//   streamHost defaults to data-stream.binance.vision (market data only); stream.binance.com:443 is the
//   other documented public host.
//
// Output (gitignored): tools/market-data-recording/recordings/<run>/
//   stream.ndjson  one line per socket event; messages keep the original text in `raw`, untouched
//   rest.ndjson    gap-recovery responses from GET /api/v3/historicalTrades, raw text untouched
//   clock.ndjson   local clock vs Binance server time (GET /api/v3/time), sampled at start and end
//   meta.json      run settings and labels
//
// Trade ids are extracted from the raw text with a regex and handled as BigInt, never as Number.

import { createWriteStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const minutes = Number(process.argv[2] ?? 60);
const forcedAtMinute = Number(process.argv[3] ?? 30);
const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
const streamHost = process.argv[4] ?? "data-stream.binance.vision";
const streamUrl = `wss://${streamHost}/stream?streams=${symbols.map((symbol) => `${symbol.toLowerCase()}@trade`).join("/")}`;
const restBase = "https://api.binance.com/api/v3/historicalTrades";
const maxFileBytes = 1024 ** 3; // bounded recording: stop at 1 GiB
const forcedPauseMs = 15_000;
const maxRecoveryRequestsPerGap = 30;
const failureWindowMs = 5 * 60_000;
const maxFailuresInWindow = 5;

const run = new Date().toISOString().replace(/[:.]/g, "-");
const dir = path.join(import.meta.dirname, "recordings", run);
mkdirSync(dir, { recursive: true });
const stream = createWriteStream(path.join(dir, "stream.ndjson"));
const rest = createWriteStream(path.join(dir, "rest.ndjson"));
const clock = createWriteStream(path.join(dir, "clock.ndjson"));
const write = (target, entry) => target.write(`${JSON.stringify(entry)}\n`);

/** Local clock minus Binance server time, estimated at the midpoint of each round trip. */
async function sampleClock(phase) {
  for (let sample = 0; sample < 5; sample++) {
    const sentAt = Date.now();
    try {
      const response = await fetch("https://api.binance.com/api/v3/time", { signal: AbortSignal.timeout(5_000) });
      const raw = await response.text();
      const receivedAt = Date.now();
      const serverTime = Number(/"serverTime":(\d+)/.exec(raw)?.[1]);
      write(clock, { phase, sentAt, receivedAt, serverTime, roundTripMs: receivedAt - sentAt, offsetMs: Math.round((sentAt + receivedAt) / 2 - serverTime) });
    } catch (error) {
      write(clock, { phase, sentAt, error: error.message });
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

writeFileSync(
  path.join(dir, "meta.json"),
  JSON.stringify(
    {
      label: "DEVELOPMENT / TEST DATA ONLY - not live customer data",
      provider: "binance-spot (public market data)",
      streamUrl,
      restBase,
      symbols,
      plannedMinutes: minutes,
      forcedReconnectAtMinute: forcedAtMinute,
      forcedPauseMs,
      startedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);

const startedAt = Date.now();
const endAt = startedAt + minutes * 60_000;
let connection = 0;
let socket = null;
let stopping = false;
let forcedDone = false;
const failures = [];
/** Last trade id seen per symbol, and per connection the first id seen. */
const lastId = new Map();
const pendingRecovery = new Map(); // symbol -> last id before the break

function extractId(raw) {
  const symbol = /"s":"([A-Z0-9]+)"/.exec(raw)?.[1];
  const id = /"t":(\d+)/.exec(raw)?.[1];
  return symbol && id ? { symbol, id: BigInt(id) } : null;
}

async function recover(symbol, afterId, firstNewId) {
  // Missing ids: (afterId, firstNewId). Fetch them oldest first, at most 1 request per second.
  let fromId = afterId + 1n;
  for (let request = 0; request < maxRecoveryRequestsPerGap && fromId < firstNewId; request++) {
    const url = `${restBase}?symbol=${symbol}&fromId=${fromId}&limit=1000`;
    const requestedAt = Date.now();
    let status = 0;
    let raw = "";
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      status = response.status;
      raw = await response.text();
    } catch (error) {
      raw = `fetch failed: ${error.message}`;
    }
    write(rest, { symbol, fromId: String(fromId), untilExclusive: String(firstNewId), requestedAt, receivedAt: Date.now(), status, raw });
    if (status !== 200) return;
    const ids = [...raw.matchAll(/"id":(\d+)/g)].map((match) => BigInt(match[1]));
    if (ids.length === 0) return;
    fromId = ids.reduce((max, id) => (id > max ? id : max)) + 1n;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

function connect() {
  if (stopping) return;
  connection += 1;
  const current = connection;
  socket = new WebSocket(streamUrl);
  socket.addEventListener("open", () => write(stream, { kind: "open", conn: current, at: Date.now() }));
  socket.addEventListener("message", (event) => {
    const receivedAt = Date.now();
    lastMessageAt = receivedAt;
    const raw = typeof event.data === "string" ? event.data : `[binary ${event.data?.byteLength ?? "?"} bytes]`;
    write(stream, { kind: "msg", conn: current, receivedAt, raw });
    const parsed = extractId(raw);
    if (!parsed) return;
    const pending = pendingRecovery.get(parsed.symbol);
    if (pending !== undefined) {
      pendingRecovery.delete(parsed.symbol);
      if (parsed.id > pending + 1n) void recover(parsed.symbol, pending, parsed.id);
    }
    const previous = lastId.get(parsed.symbol);
    if (previous === undefined || parsed.id > previous) lastId.set(parsed.symbol, parsed.id);
  });
  // A failed handshake may report `error` without a later `close`, so both end the connection, once.
  let ended = false;
  const end = (event, kind) => {
    if (kind === "error") write(stream, { kind: "error", conn: current, at: Date.now(), message: String(event.message ?? "error") });
    else write(stream, { kind: "close", conn: current, at: Date.now(), code: event.code, reason: event.reason });
    if (ended) return;
    ended = true;
    onEnded(current);
  };
  socket.addEventListener("error", (event) => end(event, "error"));
  socket.addEventListener("close", (event) => end(event, "close"));
}

function onEnded(current) {
  for (const [symbol, id] of lastId) pendingRecovery.set(symbol, id);
  if (stopping) return finish();
  const now = Date.now();
  const planned = current === plannedCloseConnection;
  if (!planned) {
    failures.push(now);
    while (failures.length && now - failures[0] > failureWindowMs) failures.shift();
    if (failures.length >= maxFailuresInWindow) {
      write(stream, { kind: "abort", at: now, reason: `${failures.length} connection failures within 5 minutes` });
      stopping = true;
      return finish();
    }
  }
  const delay = planned ? forcedPauseMs : Math.min(30_000, 1_000 * 2 ** (failures.length - 1));
  write(stream, { kind: "reconnect-scheduled", conn: current, at: now, delayMs: delay, planned });
  setTimeout(connect, delay);
}

let plannedCloseConnection = -1;
let lastMessageAt = Date.now();
const watchdogMs = 60_000;
const timer = setInterval(() => {
  const now = Date.now();
  // Silent but "open" sockets happen; force a reconnect rather than record nothing.
  if (!stopping && socket?.readyState === WebSocket.OPEN && now - lastMessageAt > watchdogMs) {
    write(stream, { kind: "watchdog-close", conn: connection, at: now, silentMs: now - lastMessageAt });
    lastMessageAt = now;
    socket.close(4000, "watchdog");
  }
  if (!forcedDone && now - startedAt >= forcedAtMinute * 60_000 && socket?.readyState === WebSocket.OPEN) {
    forcedDone = true;
    plannedCloseConnection = connection;
    write(stream, { kind: "planned-close", conn: connection, at: now, pauseMs: forcedPauseMs });
    socket.close(1000, "planned reconnect test");
  }
  let size = 0;
  try {
    size = statSync(path.join(dir, "stream.ndjson")).size;
  } catch {
    // not created yet
  }
  if (now >= endAt || size >= maxFileBytes) {
    write(stream, { kind: "stop", at: now, reason: now >= endAt ? "duration reached" : "size cap reached" });
    stopping = true;
    clearInterval(timer);
    if (socket && socket.readyState === WebSocket.OPEN) socket.close(1000, "recording finished");
    else finish();
  }
}, 1_000);

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  clearInterval(timer);
  // Let in-flight recovery requests land, then close files.
  setTimeout(async () => {
    await sampleClock("end");
    stream.end();
    clock.end();
    rest.end(() => console.log(`Recording finished: ${dir}`));
  }, 35_000);
}

process.on("SIGINT", () => {
  stopping = true;
  write(stream, { kind: "stop", at: Date.now(), reason: "interrupted" });
  socket?.close(1000, "interrupted");
  finish();
});

console.log(`Recording ${symbols.join(", ")} for ${minutes} min to ${dir} (development/test data only)`);
await sampleClock("start");
connect();
