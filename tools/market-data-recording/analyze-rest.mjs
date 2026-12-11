// DEVELOPMENT / TEST DATA ONLY. Offline: compares gap-recovery REST responses (rest.ndjson) with the
// recorded stream around each disconnect. No network.
//
// Usage: node tools/market-data-recording/analyze-rest.mjs [recordingDir ...]   (default: all recordings)

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "recordings");
const dirs = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(root).filter((name) => !name.startsWith("verify-")).map((name) => path.join(root, name));

const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

const results = [];
for (const dir of dirs) {
  const rest = lines(path.join(dir, "rest.ndjson"));
  if (rest.length === 0) continue;
  // Stream trades by symbol and id, keeping the first receive time of each id.
  const stream = new Map();
  const closes = [];
  for (const entry of lines(path.join(dir, "stream.ndjson"))) {
    if (entry.kind === "close") closes.push(entry.at);
    if (entry.kind !== "msg") continue;
    const m = /"s":"([A-Z]+)","t":(\d+),"p":"([^"]+)","q":"([^"]+)","T":(\d+)/.exec(entry.raw);
    if (!m) continue;
    const key = `${m[1]}:${m[2]}`;
    if (!stream.has(key)) stream.set(key, { price: m[3], qty: m[4], time: Number(m[5]), receivedAt: entry.receivedAt, conn: entry.conn });
  }
  for (const entry of rest) {
    const trades = entry.status === 200
      ? [...entry.raw.matchAll(/\{"id":(\d+),"price":"([^"]+)","qty":"([^"]+)","quoteQty":"[^"]+","time":(\d+)/g)].map((m) => ({ id: BigInt(m[1]), price: m[2], qty: m[3], time: Number(m[4]) }))
      : [];
    const from = BigInt(entry.fromId);
    const until = BigInt(entry.untilExclusive);
    let contiguous = trades.length === 0 || trades[0].id === from;
    let timeOrdered = true;
    for (let index = 1; index < trades.length; index++) {
      if (trades[index].id !== trades[index - 1].id + 1n) contiguous = false;
      if (trades[index].time < trades[index - 1].time) timeOrdered = false;
    }
    const inGap = trades.filter((trade) => trade.id < until);
    // Overlap: REST trades the stream also delivered (normally just past the gap). Fields must agree.
    const overlap = trades.map((trade) => ({ trade, streamed: stream.get(`${entry.symbol}:${trade.id}`) })).filter((pair) => pair.streamed);
    const mismatched = overlap.filter(({ trade, streamed }) => trade.price !== streamed.price || trade.qty !== streamed.qty || trade.time !== streamed.time);
    const lastClose = closes.filter((at) => at <= entry.requestedAt).at(-1) ?? null;
    results.push({
      recording: path.basename(dir),
      symbol: entry.symbol,
      status: entry.status,
      gapIds: Number(until - from),
      returned: trades.length,
      coversGap: inGap.length === Number(until - from),
      contiguous,
      timeOrdered,
      latencyMs: entry.receivedAt - entry.requestedAt,
      msSinceDisconnect: lastClose === null ? null : entry.requestedAt - lastClose,
      // How old the newest missing trade was (exchange time) when REST returned it, by our clock.
      newestMissingAgeMs: inGap.length ? entry.receivedAt - inGap.at(-1).time : null,
      overlapWithStream: overlap.length,
      overlapMismatches: mismatched.length,
    });
  }
}

const out = path.join(root, "rest-analysis.json");
writeFileSync(out, JSON.stringify({ label: "DEVELOPMENT / TEST DATA ONLY - not live customer data", results }, null, 2));
console.table(results);
