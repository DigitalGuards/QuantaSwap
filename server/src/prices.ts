import { isRecord } from "./guards.js";

// Cached USD reference spot prices for the QuantaSwap UI header chips and
// USD form hints. QRL comes from ShorScan's public overview endpoint (with
// CoinGecko fallback); ETH comes from CoinGecko (with CoinPaprika fallback,
// respecting CoinPaprika's keyless rate budget). All upstream errors degrade
// cleanly to stale-while-error up to maxStaleMs and never block the book.

export const SHORSCAN_OVERVIEW_URL = "https://shorscan.com/api/overview";
export const COINGECKO_SPOT_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=ethereum,quantum-resistant-ledger&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true";
export const COINPAPRIKA_ETH_URL =
  "https://api.coinpaprika.com/v1/tickers/eth-ethereum?quotes=USD";

export const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_MAX_STALE_MS = 15 * 60_000;
export const DEFAULT_TIMEOUT_MS = 4_000;
export const DEFAULT_COINPAPRIKA_COOLDOWN_MS = 15 * 60_000;

const USER_AGENT = "quantaswap-orderbook/0.4";

export interface SpotQuote {
  usd: number;
  change24hPct: number | null;
  updatedAtS: number;
}

export interface SpotPricesSnapshot {
  qrl: SpotQuote | null;
  eth: SpotQuote | null;
  fetchedAtS: number;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface SpotPriceCacheOptions {
  fetchFn?: FetchFn;
  nowMs?: () => number;
  ttlMs?: number;
  maxStaleMs?: number;
  timeoutMs?: number;
  coinpaprikaCooldownMs?: number;
  shorscanUrl?: string;
  coingeckoUrl?: string;
  coinpaprikaEthUrl?: string;
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function fetchJson(
  fetchFn: FetchFn,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return res.json();
}

export function parseShorscanQrl(
  body: unknown,
  nowS: number,
): SpotQuote | null {
  if (!isRecord(body)) return null;
  const usd = finitePositive(body.currentPrice);
  if (usd === null) return null;
  const change24hPct = finiteNumber(body.priceChange24h);
  return { usd, change24hPct, updatedAtS: nowS };
}

export function parseCoingeckoSpot(
  body: unknown,
  nowS: number,
): { eth: SpotQuote | null; qrl: SpotQuote | null } {
  if (!isRecord(body)) return { eth: null, qrl: null };
  const readCoin = (key: string): SpotQuote | null => {
    const entry = body[key];
    if (!isRecord(entry)) return null;
    const usd = finitePositive(entry.usd);
    if (usd === null) return null;
    const change24hPct = finiteNumber(entry.usd_24h_change);
    const rawUpdated = finitePositive(entry.last_updated_at);
    const updatedAtS = rawUpdated === null ? nowS : Math.floor(rawUpdated);
    return { usd, change24hPct, updatedAtS };
  };
  return {
    eth: readCoin("ethereum"),
    qrl: readCoin("quantum-resistant-ledger"),
  };
}

export function parseCoinpaprikaEth(
  body: unknown,
  nowS: number,
): SpotQuote | null {
  if (!isRecord(body)) return null;
  const quotes = body.quotes;
  if (!isRecord(quotes)) return null;
  const usdQuote = quotes.USD;
  if (!isRecord(usdQuote)) return null;
  const usd = finitePositive(usdQuote.price);
  if (usd === null) return null;
  const change24hPct = finiteNumber(usdQuote.percent_change_24h);
  const updatedRaw = body.last_updated;
  const parsedMs =
    typeof updatedRaw === "string" ? Date.parse(updatedRaw) : Number.NaN;
  const updatedAtS = Number.isFinite(parsedMs)
    ? Math.floor(parsedMs / 1000)
    : nowS;
  return { usd, change24hPct, updatedAtS };
}

interface CachedQuote {
  quote: SpotQuote;
  cachedAtMs: number;
}

export class SpotPriceCache {
  private readonly fetchFn: FetchFn;
  private readonly nowMs: () => number;
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly timeoutMs: number;
  private readonly coinpaprikaCooldownMs: number;
  private readonly shorscanUrl: string;
  private readonly coingeckoUrl: string;
  private readonly coinpaprikaEthUrl: string;

  private qrl: CachedQuote | null = null;
  private eth: CachedQuote | null = null;
  private lastAttemptMs = -Infinity;
  private lastCoinpaprikaMs = -Infinity;
  private inflight: Promise<SpotPricesSnapshot> | null = null;

  constructor(opts: SpotPriceCacheOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.maxStaleMs = opts.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.coinpaprikaCooldownMs =
      opts.coinpaprikaCooldownMs ?? DEFAULT_COINPAPRIKA_COOLDOWN_MS;
    this.shorscanUrl = opts.shorscanUrl ?? SHORSCAN_OVERVIEW_URL;
    this.coingeckoUrl = opts.coingeckoUrl ?? COINGECKO_SPOT_URL;
    this.coinpaprikaEthUrl = opts.coinpaprikaEthUrl ?? COINPAPRIKA_ETH_URL;
  }

  private snapshot(nowMs: number): SpotPricesSnapshot {
    const freshOrNull = (entry: CachedQuote | null): SpotQuote | null => {
      if (entry === null) return null;
      return nowMs - entry.cachedAtMs <= this.maxStaleMs ? entry.quote : null;
    };
    return {
      qrl: freshOrNull(this.qrl),
      eth: freshOrNull(this.eth),
      fetchedAtS: Math.floor(nowMs / 1000),
    };
  }

  async get(): Promise<SpotPricesSnapshot> {
    if (this.inflight !== null) {
      return this.inflight;
    }
    const now = this.nowMs();
    if (now - this.lastAttemptMs < this.ttlMs) {
      return this.snapshot(now);
    }
    this.inflight = this.refresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async refresh(): Promise<SpotPricesSnapshot> {
    const startedMs = this.nowMs();
    const nowS = Math.floor(startedMs / 1000);
    this.lastAttemptMs = startedMs;

    const [shorscanRes, coingeckoRes] = await Promise.allSettled([
      fetchJson(this.fetchFn, this.shorscanUrl, this.timeoutMs),
      fetchJson(this.fetchFn, this.coingeckoUrl, this.timeoutMs),
    ]);

    const shorscanQrl =
      shorscanRes.status === "fulfilled"
        ? parseShorscanQrl(shorscanRes.value, nowS)
        : null;
    const cg =
      coingeckoRes.status === "fulfilled"
        ? parseCoingeckoSpot(coingeckoRes.value, nowS)
        : { eth: null, qrl: null };

    const qrlNext = shorscanQrl ?? cg.qrl;
    if (qrlNext !== null) {
      this.qrl = { quote: qrlNext, cachedAtMs: startedMs };
    }

    let ethNext = cg.eth;
    if (
      ethNext === null &&
      startedMs - this.lastCoinpaprikaMs >= this.coinpaprikaCooldownMs
    ) {
      this.lastCoinpaprikaMs = startedMs;
      try {
        const body = await fetchJson(
          this.fetchFn,
          this.coinpaprikaEthUrl,
          this.timeoutMs,
        );
        ethNext = parseCoinpaprikaEth(body, nowS);
      } catch {
        ethNext = null;
      }
    }

    if (ethNext !== null) {
      this.eth = { quote: ethNext, cachedAtMs: startedMs };
    }

    return this.snapshot(this.nowMs());
  }
}
