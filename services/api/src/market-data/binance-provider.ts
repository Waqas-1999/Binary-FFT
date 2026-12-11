import {
  binanceSpotCapabilities,
  normalizeBinanceHistoricalTrade,
  normalizeBinanceTrade,
  quoteJsonIntegerField,
  type ClockSample,
  type MarketDataProvider,
  type NormalizedTrade,
  type ProviderEvent,
  type ProviderInstrument,
  type RestFailure,
  type RestResult,
  type RestTradePage,
} from "@repo/trading";
import { binanceErrorSchema, binanceHistoricalTradesSchema, binanceServerTimeSchema, binanceStreamEnvelopeSchema, binanceTradeMessageSchema } from "@repo/validation";

/**
 * Binance spot adapter: `<symbol>@trade` combined stream and `GET /api/v3/historicalTrades`. Public market
 * data, no credentials. Internal development and testing only.
 *
 * Ids never pass through Number: raw JSON has its id fields quoted before `JSON.parse`, and the schemas
 * require digit strings. Every payload is validated by @repo/validation before normalization.
 */

export interface BinanceProviderOptions {
  restBase?: string;
  streamBase?: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
  webSocket?: new (url: string) => WebSocket;
  now?: () => number;
  /** Current provider-minus-local clock offset, recorded on every trade; never applied. */
  clockOffset: () => number | null;
  requestTimeoutMs?: number;
  /** Reconnect backoff: base doubling to max. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

/** Measured in Checkpoint 2.1: 25 at every limit. */
const historicalTradesWeight = 25;
const serverTimeWeight = 1;

export class BinanceSpotProvider implements MarketDataProvider {
  readonly id = "binance-spot" as const;
  readonly capabilities = binanceSpotCapabilities;
  readonly tradePageWeight = historicalTradesWeight;
  readonly serverTimeWeight = serverTimeWeight;

  private readonly restBase: string;
  private readonly streamBase: string;
  private readonly fetch: typeof fetch;
  private readonly WebSocketImpl: new (url: string) => WebSocket;
  private readonly now: () => number;
  private socket: WebSocket | null = null;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor(private readonly options: BinanceProviderOptions) {
    this.restBase = options.restBase ?? "https://api.binance.com/api/v3";
    this.streamBase = options.streamBase ?? "wss://data-stream.binance.vision/stream";
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = options.webSocket ?? globalThis.WebSocket;
    this.now = options.now ?? Date.now;
  }

  start(instruments: readonly ProviderInstrument[], onEvent: (event: ProviderEvent) => void): void {
    this.stopped = false;
    const symbols = instruments.filter((entry) => entry.providerId === this.id && entry.feedType === "trade").map((entry) => entry.providerSymbol);
    const url = `${this.streamBase}?streams=${symbols.map((symbol) => `${symbol.toLowerCase()}@trade`).join("/")}`;
    const connect = () => {
      if (this.stopped) return;
      onEvent({ type: "connecting", at: this.now() });
      const socket = new this.WebSocketImpl(url);
      this.socket = socket;
      socket.addEventListener("open", () => {
        this.failures = 0;
        onEvent({ type: "connected", at: this.now() });
      });
      socket.addEventListener("message", (message: MessageEvent) => {
        const receivedAt = this.now();
        onEvent(this.parseStreamFrame(String(message.data), receivedAt));
      });
      socket.addEventListener("close", (close: { code: number }) => {
        if (this.socket !== socket) return;
        this.socket = null;
        onEvent({ type: "disconnected", at: this.now(), reason: `close ${close.code}` });
        this.scheduleReconnect(connect);
      });
      // An error is followed by close; nothing else to do here.
      socket.addEventListener("error", () => undefined);
    };
    connect();
  }

  private scheduleReconnect(connect: () => void): void {
    if (this.stopped) return;
    const base = this.options.reconnectBaseMs ?? 1_000;
    const delay = Math.min(this.options.reconnectMaxMs ?? 30_000, base * 2 ** this.failures);
    this.failures++;
    this.reconnectTimer = setTimeout(connect, delay);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close(1000);
    this.socket = null;
  }

  /** One raw frame to a provider event. Exported behaviour for tests via `parseStreamFrame`. */
  parseStreamFrame(raw: string, receivedAt: number): ProviderEvent {
    const sample = raw.slice(0, 200);
    let parsed: unknown;
    try {
      parsed = JSON.parse(quoteJsonIntegerField(raw, "t"));
    } catch {
      return { type: "rejected", at: receivedAt, reason: "invalid-message", sample };
    }
    const envelope = binanceStreamEnvelopeSchema.safeParse(parsed);
    // Anything that isn't a trade frame (e.g. a subscription response) is still connection activity.
    if (!envelope.success) return { type: "activity", at: receivedAt };
    const message = binanceTradeMessageSchema.safeParse(envelope.data.data);
    if (!message.success || typeof message.data.t !== "string") return { type: "rejected", at: receivedAt, reason: "invalid-message", sample };
    const result = normalizeBinanceTrade(message.data, receivedAt, this.now(), this.options.clockOffset());
    if (!result.ok) return { type: "rejected", at: receivedAt, reason: result.reason === "unknown-symbol" ? "unknown-symbol" : "invalid-message", sample };
    return { type: "trade", trade: result.trade };
  }

  async fetchTradePage(instrument: ProviderInstrument, fromId: string, limit: number): Promise<RestResult<RestTradePage>> {
    if (!/^(0|[1-9]\d*)$/.test(fromId) || !Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new RangeError("Invalid history request");
    const query = new URLSearchParams({ symbol: instrument.providerSymbol, fromId, limit: String(limit) });
    const response = await this.request(`/historicalTrades?${query}`);
    if (!response.ok) return response;
    const receivedAt = this.now();
    let rows: unknown;
    try {
      rows = JSON.parse(quoteJsonIntegerField(response.value, "id"));
    } catch {
      return { ok: false, failure: { kind: "invalid-response" }, usedWeight: response.usedWeight };
    }
    const parsed = binanceHistoricalTradesSchema.safeParse(rows);
    if (!parsed.success) return { ok: false, failure: { kind: "invalid-response" }, usedWeight: response.usedWeight };
    const trades: NormalizedTrade[] = [];
    for (const row of parsed.data) {
      const result = normalizeBinanceHistoricalTrade(instrument.providerSymbol, row, receivedAt, this.now(), this.options.clockOffset());
      if (!result.ok) return { ok: false, failure: { kind: "invalid-response" }, usedWeight: response.usedWeight };
      trades.push(result.trade);
    }
    return { ok: true, value: { requestedFromId: fromId, limit, trades }, usedWeight: response.usedWeight };
  }

  async sampleClock(): Promise<RestResult<ClockSample>> {
    const sentAt = this.now();
    const response = await this.request("/time");
    const receivedAt = this.now();
    if (!response.ok) return response;
    const parsed = binanceServerTimeSchema.safeParse(safeJson(response.value));
    if (!parsed.success) return { ok: false, failure: { kind: "invalid-response" }, usedWeight: response.usedWeight };
    return { ok: true, value: { sentAt, receivedAt, serverTime: parsed.data.serverTime }, usedWeight: response.usedWeight };
  }

  private async request(path: string): Promise<RestResult<string>> {
    let response: Response;
    try {
      response = await this.fetch(`${this.restBase}${path}`, { signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 10_000) });
    } catch (error) {
      const name = (error as { name?: string }).name;
      return { ok: false, failure: { kind: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" }, usedWeight: null };
    }
    const header = Number(response.headers.get("x-mbx-used-weight-1m"));
    const usedWeight = Number.isFinite(header) && response.headers.has("x-mbx-used-weight-1m") ? header : null;
    let body: string;
    try {
      body = await response.text();
    } catch {
      return { ok: false, failure: { kind: "network" }, usedWeight };
    }
    if (response.status === 200) return { ok: true, value: body, usedWeight };
    const retryAfter = Number(response.headers.get("retry-after"));
    const error = binanceErrorSchema.safeParse(safeJson(body));
    const failure: RestFailure = {
      kind: "http",
      status: response.status,
      retryAfterSeconds: response.headers.has("retry-after") && Number.isFinite(retryAfter) ? retryAfter : null,
      code: error.success ? error.data.code : null,
    };
    return { ok: false, failure, usedWeight };
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
