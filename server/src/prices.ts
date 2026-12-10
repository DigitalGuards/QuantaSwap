import { isArray, isRecord } from "./guards.js";

// Cached USD reference spot prices for the QuantaSwap UI header chips,
// USD form hints, and QRL/ETH order book pricing. Primary venue is MEXC
// (book mid from bidPrice/askPrice with a spread guard); fallback chain is
// Biconomy, then ShorScan (QRL) and CoinGecko, then CoinPaprika (ETH,
// cooldown-gated). All upstream errors degrade cleanly to stale-while-error
// up to maxStaleMs and never block the book.

export const MEXC_TICKER_24HR_URL = "https://api.mexc.com/api/v3/ticker/24hr";
export const BICONOMY_TICKERS_URL = "https://api.biconomy.com/api/v1/tickers";
export const SHORSCAN_OVERVIEW_URL = "https://shorscan.com/api/overview";
export const COINGECKO_SPOT_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=ethereum,quantum-resistant-ledger&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true";
export const COINPAPRIKA_ETH_URL =
  "https://api.coinpaprika.com/v1/tickers/eth-ethereum?quotes=USD";

export const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_MAX_STALE_MS = 15 * 60_000;
export const DEFAULT_TIMEOUT_MS = 4_000;
export const DEFAULT_COINPAPRIKA_COOLDOWN_MS = 15 * 60_000;

export const MAX_MEXC_SPREAD_RATIO = 0.1;
export const MAX_BICONOMY_SPREAD_RATIO = 0.15;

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
  mexcTickerUrl?: string;
  biconomyTickersUrl?: string;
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

function parseNumeric(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function bookMid(
  bid: number | null,
  ask: number | null,
  maxSpreadRatio: number,
): number | null {
  if (bid === null || ask === null || bid <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  if ((ask - bid) / mid > maxSpreadRatio) return null;
  return mid;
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

export function mexcTickerUrl(
  symbol: string,
  baseUrl = MEXC_TICKER_24HR_URL,
): string {
  return `${baseUrl}?symbol=${encodeURIComponent(symbol)}`;
}

export function parseMexcTicker(
  body: unknown,
  nowS: number,
  maxSpreadRatio = MAX_MEXC_SPREAD_RATIO,
): SpotQuote | null {
  if (!isRecord(body)) return null;
  const usd = bookMid(
    parseNumeric(body.bidPrice),
    parseNumeric(body.askPrice),
    maxSpreadRatio,
  );
  if (usd === null) return null;
  const rawPct = parseNumeric(body.priceChangePercent);
  // MEXC /api/v3/ticker/24hr reports priceChangePercent as a decimal ratio
  // (e.g. "0.0205" for +2.05%).
  const change24hPct = rawPct === null ? null : rawPct * 100;
  const closeMs = finitePositive(body.closeTime);
  const updatedAtS = closeMs === null ? nowS : Math.floor(closeMs / 1000);
  return { usd, change24hPct, updatedAtS };
}

export function parseBiconomyTickers(
  body: unknown,
  nowS: number,
  maxSpreadRatio = MAX_BICONOMY_SPREAD_RATIO,
): { qrl: SpotQuote | null; eth: SpotQuote | null } {
  if (!isRecord(body) || !isArray(body.ticker)) {
    return { qrl: null, eth: null };
  }
  const tsMs = finitePositive(body.timestamp);
  const updatedAtS = tsMs === null ? nowS : Math.floor(tsMs / 1000);
  let qrl: SpotQuote | null = null;
  let eth: SpotQuote | null = null;
  for (const item of body.ticker) {
    if (!isRecord(item)) continue;
    const symbol = item.symbol;
    if (symbol !== "QRL_USDT" && symbol !== "ETH_USDT") continue;
    const usd = bookMid(
      parseNumeric(item.buy),
      parseNumeric(item.sell),
      maxSpreadRatio,
    );
    if (usd === null) continue;
    const change24hPct = parseNumeric(item.change);
    const quote: SpotQuote = { usd, change24hPct, updatedAtS };
    if (symbol === "QRL_USDT") qrl = quote;
    else eth = quote;
  }
  return { qrl, eth };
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
  private readonly mexcBaseUrl: string;
  private readonly biconomyTickersUrl: string;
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
    this.mexcBaseUrl = opts.mexcTickerUrl ?? MEXC_TICKER_24HR_URL;
    this.biconomyTickersUrl = opts.biconomyTickersUrl ?? BICONOMY_TICKERS_URL;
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

    // 1. Primary: MEXC live orderbook mids (QRLUSDT and ETHUSDT).
    const [mexcQrlRes, mexcEthRes] = await Promise.allSettled([
      fetchJson(
        this.fetchFn,
        mexcTickerUrl("QRLUSDT", this.mexcBaseUrl),
        this.timeoutMs,
      ),
      fetchJson(
        this.fetchFn,
        mexcTickerUrl("ETHUSDT", this.mexcBaseUrl),
        this.timeoutMs,
      ),
    ]);

    let qrlNext =
      mexcQrlRes.status === "fulfilled"
        ? parseMexcTicker(mexcQrlRes.value, nowS)
        : null;
    let ethNext =
      mexcEthRes.status === "fulfilled"
        ? parseMexcTicker(mexcEthRes.value, nowS)
        : null;

    // 2. First fallback: Biconomy tickers when either leg is missing from MEXC.
    if (qrlNext === null || ethNext === null) {
      try {
        const body = await fetchJson(
          this.fetchFn,
          this.biconomyTickersUrl,
          this.timeoutMs,
        );
        const bic = parseBiconomyTickers(body, nowS);
        qrlNext ??= bic.qrl;
        ethNext ??= bic.eth;
      } catch {
        // Continue to remaining fallbacks.
      }
    }

    // 3. Secondary fallback: ShorScan (QRL) and CoinGecko (QRL + ETH).
    if (qrlNext === null || ethNext === null) {
      const [shorscanRes, coingeckoRes] = await Promise.allSettled([
        qrlNext === null
          ? fetchJson(this.fetchFn, this.shorscanUrl, this.timeoutMs)
          : Promise.resolve(null),
        fetchJson(this.fetchFn, this.coingeckoUrl, this.timeoutMs),
      ]);
      const shorscanQrl =
        qrlNext === null && shorscanRes.status === "fulfilled"
          ? parseShorscanQrl(shorscanRes.value, nowS)
          : null;
      const cg =
        coingeckoRes.status === "fulfilled"
          ? parseCoingeckoSpot(coingeckoRes.value, nowS)
          : { eth: null, qrl: null };
      qrlNext ??= shorscanQrl ?? cg.qrl;
      ethNext ??= cg.eth;
    }

    // 4. Tertiary ETH fallback: CoinPaprika (cooldown-gated).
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

    if (qrlNext !== null) {
      this.qrl = { quote: qrlNext, cachedAtMs: startedMs };
    }
    if (ethNext !== null) {
      this.eth = { quote: ethNext, cachedAtMs: startedMs };
    }

    return this.snapshot(this.nowMs());
  }
}
