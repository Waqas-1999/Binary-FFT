import { providerInstruments, type ProviderEvent } from "@repo/trading";
import { describe, expect, it } from "vitest";
import { BinanceSpotProvider } from "./binance-provider.ts";

const btc = providerInstruments.find((entry) => entry.providerSymbol === "BTCUSDT")!;

function respond(status: number, body: string, headers: Record<string, string> = {}): typeof fetch {
  return (async () => new Response(body, { status, headers })) as typeof fetch;
}

const provider = (fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof BinanceSpotProvider>[0]> = {}) =>
  new BinanceSpotProvider({ fetch: fetchImpl, now: () => 1_000, clockOffset: () => 530, ...extra });

describe("Binance REST history adapter", () => {
  it("parses history losslessly and exactly, through the shared normalization contract", async () => {
    let url = "";
    const body = '[{"id":9007199254740993,"price":"81709.98000000","qty":"0.01378000","quoteQty":"1125.96352440","time":1792306477232,"isBuyerMaker":false,"isBestMatch":true}]';
    const result = await provider((async (input: string) => {
      url = input;
      return new Response(body, { status: 200, headers: { "x-mbx-used-weight-1m": "125" } });
    }) as typeof fetch).fetchTradePage(btc, "9007199254740993", 1_000);
    expect(url).toBe("https://api.binance.com/api/v3/historicalTrades?symbol=BTCUSDT&fromId=9007199254740993&limit=1000");
    expect(result).toEqual({
      ok: true,
      usedWeight: 125,
      value: {
        requestedFromId: "9007199254740993",
        limit: 1_000,
        trades: [
          { assetId: "btc-usdt", providerId: "binance-spot", providerSymbol: "BTCUSDT", tradeId: "9007199254740993", price: "81709.98", quantity: "0.01378", exchangeTime: 1792306477232, eventTime: null, receivedAt: 1_000, processedAt: 1_000, clockOffsetMs: 530 },
        ],
      },
    });
  });

  it("reports HTTP failures with Retry-After and the error code, never throwing", async () => {
    expect(await provider(respond(429, '{"code":-1003,"msg":"Too many requests"}', { "retry-after": "17" })).fetchTradePage(btc, "1", 10)).toEqual({
      ok: false,
      failure: { kind: "http", status: 429, retryAfterSeconds: 17, code: -1003 },
      usedWeight: null,
    });
    expect(await provider(respond(418, "", { "retry-after": "120" })).fetchTradePage(btc, "1", 10)).toMatchObject({ ok: false, failure: { status: 418, retryAfterSeconds: 120 } });
    expect(await provider(respond(403, "<html>WAF</html>")).fetchTradePage(btc, "1", 10)).toMatchObject({ ok: false, failure: { status: 403, code: null } });
    expect(await provider(respond(400, '{"code":-1121,"msg":"Invalid symbol."}')).fetchTradePage(btc, "1", 10)).toMatchObject({ ok: false, failure: { status: 400, code: -1121 } });
    expect(await provider(respond(503, "")).fetchTradePage(btc, "1", 10)).toMatchObject({ ok: false, failure: { status: 503 } });
  });

  it("reports timeouts and network errors as such", async () => {
    const timeout = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as typeof fetch;
    expect(await provider(timeout).fetchTradePage(btc, "1", 10)).toEqual({ ok: false, failure: { kind: "timeout" }, usedWeight: null });
    const network = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await provider(network).fetchTradePage(btc, "1", 10)).toEqual({ ok: false, failure: { kind: "network" }, usedWeight: null });
    // A real slow server hits the request timeout.
    const slow = ((_: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    expect(await provider(slow, { requestTimeoutMs: 10 }).fetchTradePage(btc, "1", 10)).toMatchObject({ ok: false, failure: { kind: "timeout" } });
  });

  it("refuses invalid 200 bodies, including numeric ids that skipped lossless parsing", async () => {
    for (const body of ["not json", '[{"id":1}]', '[{"id":"1","price":"1e3","qty":"1","quoteQty":"1","time":1,"isBuyerMaker":true,"isBestMatch":true}]', '{"code":0}']) {
      expect(await provider(respond(200, body)).fetchTradePage(btc, "1", 10), body).toMatchObject({ ok: false, failure: { kind: "invalid-response" } });
    }
  });

  it("refuses to build invalid requests (limits above the clamping point, non-digit ids)", async () => {
    const p = provider(respond(200, "[]"));
    await expect(p.fetchTradePage(btc, "1", 1_001)).rejects.toThrow();
    await expect(p.fetchTradePage(btc, "1e3", 10)).rejects.toThrow();
    await expect(p.fetchTradePage(btc, "-1", 10)).rejects.toThrow();
  });

  it("samples the server clock", async () => {
    const result = await provider(respond(200, '{"serverTime":1530}')).sampleClock();
    expect(result).toEqual({ ok: true, value: { sentAt: 1_000, receivedAt: 1_000, serverTime: 1530 }, usedWeight: null });
  });
});

/** A WebSocket stand-in the test drives by hand. */
class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  closed: number | null = null;
  constructor(readonly url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  message(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  drop(code = 1006) {
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
  close(code: number) {
    this.closed = code;
  }
}

describe("Binance trade stream adapter", () => {
  it("connects to the combined stream, parses ids losslessly, and reconnects with backoff", async () => {
    FakeSocket.instances = [];
    const events: ProviderEvent[] = [];
    const p = new BinanceSpotProvider({ webSocket: FakeSocket as unknown as new (url: string) => WebSocket, now: () => 5, clockOffset: () => null, reconnectBaseMs: 5, reconnectMaxMs: 20 });
    p.start(providerInstruments, (event) => events.push(event));
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toBe("wss://data-stream.binance.vision/stream?streams=btcusdt@trade/ethusdt@trade/solusdt@trade");
    socket.open();
    socket.message('{"stream":"btcusdt@trade","data":{"e":"trade","E":7,"s":"BTCUSDT","t":12345678901234567,"p":"50123.45000000","q":"0.00100000","T":6,"m":true,"M":true}}');
    socket.message('{"stream":"btcusdt@trade","data":{"e":"trade","E":7,"s":"BTCUSD","t":1,"p":"1","q":"1","T":6,"m":true}}');
    socket.message("garbage");
    socket.message('{"result":null,"id":1}');
    expect(events.map((event) => event.type)).toEqual(["connecting", "connected", "trade", "rejected", "rejected", "activity"]);
    expect(events[2]).toMatchObject({ trade: { tradeId: "12345678901234567", price: "50123.45", quantity: "0.001", exchangeTime: 6, eventTime: 7, receivedAt: 5, clockOffsetMs: null } });
    expect(events[3]).toMatchObject({ reason: "unknown-symbol" });

    socket.drop();
    expect(events.at(-1)).toMatchObject({ type: "disconnected", reason: "close 1006" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(FakeSocket.instances).toHaveLength(2);
    await p.stop();
    expect(FakeSocket.instances[1]!.closed).toBe(1000);
  });
});
