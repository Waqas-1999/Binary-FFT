import type { Asset, AssetCategory } from "./types.ts";

export const assetCategories: ReadonlyArray<{ id: AssetCategory; label: string }> = [
  { id: "crypto", label: "Crypto" },
  { id: "forex", label: "Forex" },
  { id: "stocks", label: "Stocks" },
  { id: "commodities", label: "Commodities" },
  { id: "indices", label: "Indices" },
];

/**
 * Development fixtures only. Real listings will come from server configuration (admin-managed);
 * components receive assets as data and never reference these directly.
 */
export const developmentAssets: readonly Asset[] = [
  {
    id: "btc-usdt",
    symbol: "BTC/USDT",
    displayName: "Bitcoin",
    category: "crypto",
    quoteCurrency: "USDT",
    status: "open",
    tradingEnabled: false,
    pricePrecision: 2,
  },
  {
    id: "eth-usdt",
    symbol: "ETH/USDT",
    displayName: "Ethereum",
    category: "crypto",
    quoteCurrency: "USDT",
    status: "open",
    tradingEnabled: false,
    pricePrecision: 2,
  },
  {
    id: "sol-usdt",
    symbol: "SOL/USDT",
    displayName: "Solana",
    category: "crypto",
    quoteCurrency: "USDT",
    status: "open",
    tradingEnabled: false,
    pricePrecision: 3,
  },
];

export function findAsset(assets: readonly Asset[], id: string | null | undefined): Asset | undefined {
  return assets.find((asset) => asset.id === id);
}

/** Case-insensitive match on symbol, name or id; spaces and slashes are ignored ("btc usdt" finds BTC/USDT). */
export function searchAssets(assets: readonly Asset[], query: string): Asset[] {
  const normalize = (value: string) => value.toLowerCase().replace(/[\s/-]+/g, "");
  const needle = normalize(query);
  if (!needle) return [...assets];
  return assets.filter((asset) =>
    [asset.symbol, asset.displayName, asset.id].some((field) => normalize(field).includes(needle)),
  );
}
