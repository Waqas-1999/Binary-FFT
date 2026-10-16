import { developmentAssets, type Candle, type MarketDataAdapter } from "@repo/trading";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TradingTerminal } from "./trading-terminal";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
// The real chart needs a canvas; a stub shows what the terminal asks it to draw.
vi.mock("next/dynamic", () => ({
  default: () =>
    function ChartStub(props: { asset: { id: string }; timeframe: { id: string }; chartType: string }) {
      return (
        <div data-testid="chart" data-asset={props.asset.id} data-timeframe={props.timeframe.id} data-type={props.chartType} />
      );
    },
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});

const candle: Candle = { timestamp: 0, open: 100, high: 110, low: 90, close: 105.5, volume: 1, status: "forming" };
const adapter: MarketDataAdapter = {
  source: { id: "test", kind: "demo", label: "Demo data" },
  getHistory: vi.fn(async () => [candle]),
  subscribe: vi.fn(() => () => {}),
};

const setUrl = (search = "") => window.history.replaceState(null, "", `/trade${search}`);
const renderTerminal = () => render(<TradingTerminal adapter={adapter} assets={developmentAssets} />);
const chart = () => screen.getByTestId("chart");

beforeEach(() => setUrl());
afterEach(cleanup);

describe("TradingTerminal", () => {
  it("renders the simple terminal: market, demo label, chart and trade panel", async () => {
    renderTerminal();
    expect(screen.getByRole("button", { name: /Market: BTC\/USDT/ })).toBeTruthy();
    expect(screen.getByText("Demo data")).toBeTruthy();
    expect(chart().dataset).toMatchObject({ asset: "btc-usdt", timeframe: "1m", type: "candles" });
    expect(await screen.findByText("105.50")).toBeTruthy();
    expect(screen.getByRole("group", { name: "How long?" })).toBeTruthy();
    expect(screen.getByLabelText("How much?")).toBeTruthy();
    // Simple mode keeps chart tools out of the way.
    expect(screen.queryByRole("group", { name: "Chart interval" })).toBeNull();
    expect(screen.getByRole("button", { name: "Full screen chart" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset chart view" })).toBeTruthy();
  });

  it("shows payout and possible return from the configured payout, in exact cents", async () => {
    const user = userEvent.setup();
    renderTerminal();
    expect(screen.getByText("83%")).toBeTruthy();
    expect(screen.getByTestId("possible-return").textContent).toBe("$18.30");
    expect(screen.getByText(/\$10\.00 back plus \$8\.30 profit/)).toBeTruthy();

    const amount = screen.getByLabelText("How much?");
    // Cents are allowed, so phones must show a keyboard with a decimal point.
    expect(amount.getAttribute("inputmode")).toBe("decimal");
    await user.clear(amount);
    await user.type(amount, "25.5");
    expect(screen.getByTestId("possible-return").textContent).toBe("$46.66");

    await user.clear(amount);
    await user.type(amount, "0.5");
    expect(screen.getByText("The minimum is $1.00")).toBeTruthy();
    expect(screen.getByTestId("possible-return").textContent).toBe("—");
  });

  it("never places trades: UP and DOWN are disabled and explain why", () => {
    renderTerminal();
    const direction = screen.getByRole("group", { name: "Direction" });
    const buttons = within(direction).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["DOWN", "UP"]);
    expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    expect(direction.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText(/Trading isn't open yet\. Prices are demo data\. The payout is an example\./)).toBeTruthy();
  });

  it("falls back to an in-page full screen chart when the Fullscreen API is unavailable", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("button", { name: "Full screen chart" }));
    const panel = screen.getByRole("region", { name: "Chart" });
    expect(panel.className).toContain("fixed");

    await user.keyboard("{Escape}");
    expect(panel.className).not.toContain("fixed");
    expect(screen.getByRole("button", { name: "Full screen chart" })).toBeTruthy();
  });

  it("switches to Advanced, which reveals the chart toolbar, and keeps it in the URL", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("radio", { name: "Advanced" }));
    expect(screen.getByRole("group", { name: "Chart interval" })).toBeTruthy();
    expect(screen.getAllByText("Indicators").length).toBeGreaterThan(0);
    expect(window.location.search).toBe("?view=advanced");

    await user.click(screen.getByRole("radio", { name: "Simple" }));
    expect(screen.queryByRole("group", { name: "Chart interval" })).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("changes the chart interval without touching the trade duration", async () => {
    const user = userEvent.setup();
    setUrl("?view=advanced");
    renderTerminal();
    const interval = screen.getByRole("group", { name: "Chart interval" });
    await user.click(within(interval).getByRole("radio", { name: "5 minutes" }));
    expect(chart().dataset.timeframe).toBe("5m");
    expect(window.location.search).toContain("interval=5m");

    const howLong = screen.getByRole("group", { name: "How long?" });
    expect((within(howLong).getByRole("radio", { name: "1 minute" }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(howLong).getByRole("radio", { name: "30 seconds" }));
    expect(chart().dataset.timeframe).toBe("5m");
  });

  it("changes the chart type from the chart sheet", async () => {
    const user = userEvent.setup();
    setUrl("?view=advanced");
    renderTerminal();
    await user.click(screen.getByRole("button", { name: /change chart type/ }));
    const sheet = screen.getByRole("dialog", { name: "Chart" });
    await user.click(within(sheet).getByRole("radio", { name: "Line" }));
    expect(chart().dataset.type).toBe("line");
    expect(window.location.search).toContain("chart=line");

    await user.click(screen.getByRole("button", { name: /change chart type/ }));
    await user.click(within(screen.getByRole("dialog", { name: "Chart" })).getByRole("radio", { name: "Bars" }));
    expect(chart().dataset.type).toBe("bars");
  });

  it("selects an asset by search", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("button", { name: /Market: BTC\/USDT/ }));
    const dialog = screen.getByRole("dialog", { name: "Choose a market" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);

    await user.type(within(dialog).getByLabelText("Search markets"), "sol");
    const results = within(dialog).getAllByRole("listitem");
    expect(results).toHaveLength(1);
    await user.click(within(results[0]!).getByRole("button"));

    expect(screen.getByRole("button", { name: /Market: SOL\/USDT/ })).toBeTruthy();
    expect(chart().dataset.asset).toBe("sol-usdt");
    expect(window.location.search).toBe("?asset=sol-usdt");
  });

  it("explains an empty search", async () => {
    const user = userEvent.setup();
    renderTerminal();
    await user.click(screen.getByRole("button", { name: /Market: BTC\/USDT/ }));
    await user.type(screen.getByLabelText("Search markets"), "doge");
    expect(screen.getByText("No markets found")).toBeTruthy();
  });

  it("restores the view from the URL", () => {
    setUrl("?asset=eth-usdt&interval=1h&chart=bars&view=advanced");
    renderTerminal();
    expect(chart().dataset).toMatchObject({ asset: "eth-usdt", timeframe: "1h", type: "bars" });
    const interval = screen.getByRole("group", { name: "Chart interval" });
    expect((within(interval).getByRole("radio", { name: "1 hour" }) as HTMLInputElement).checked).toBe(true);
  });

  it("explains an unknown asset and offers the default one", async () => {
    const user = userEvent.setup();
    setUrl("?asset=doge-usdt");
    renderTerminal();
    expect(screen.getByText("We couldn't find that market")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show BTC/USDT" }));
    expect(chart().dataset.asset).toBe("btc-usdt");
  });

  it("explains an unsupported interval and offers a supported one", async () => {
    const user = userEvent.setup();
    setUrl("?interval=2h");
    renderTerminal();
    expect(screen.getByText("This chart interval isn't available")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show 1 minute chart" }));
    expect(chart().dataset.timeframe).toBe("1m");
  });
});
