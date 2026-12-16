import { isArray, isRecord } from "./guards.js";
// Live mids for the QRL pairs, derived from USD/USDT quotes (the pairs
// themselves trade nowhere). Sources are tried in order: MEXC first, then
// Biconomy, CoinGecko, and CoinPaprika for whatever earlier sources left
// unpriced. Each pair keeps its own cache and staleness clock. Fail-safe
// posture: never quote blind. Before the first successful fetch, and once a
// pair's cache exceeds its staleness bound, current() returns null for that
// pair and the maker simply stops posting it; in-flight swaps are untouched
// (their amounts were fixed at listing).

import {
  ASSETS,
  ASSET_SYMBOLS,
  type AssetSymbol,
  type PriceIds,
} from "./assets.js";

const MEXC_QRL_SYMBOL = "QRLUSDT";
export const MEXC_TICKER_24HR_URL = "https://api.mexc.com/api/v3/ticker/24hr";
const BICONOMY_QRL_SYMBOL = "QRL_USDT";
export const BICONOMY_TICKERS_URL = "https://api.biconomy.com/api/v1/tickers";
const COINGECKO_QRL_ID = "quantum-resistant-ledger";
const COINPAPRIKA_QRL_ID = "qrl-quantum-resistant-ledger";
export const COINPAPRIKA_TICKER_URL = "https://api.coinpaprika.com/v1/tickers/";

export const MAX_MEXC_SPREAD_RATIO = 0.1;
export const MAX_BICONOMY_SPREAD_RATIO = 0.15;

/** CoinPaprika's keyless budget is 20,000 calls a month per IP and each
 *  attempt costs up to three, so attempts must stay at least this far
 *  apart (about 8,600 calls a month at worst). */
export const MIN_FALLBACK_INTERVAL_S = 900;

/** A refresh on demand (refreshIfOlder) starts at least this many seconds
 *  after the last one ended, so proposals waiting for a fresh price do not
 *  send every order of a tick to a source that is down, and sources that
 *  hang (up to MM_NET_TIMEOUT_MS a round) cost a tick one fetch. */
export const ON_DEMAND_REFRESH_GAP_S = 10;

const USER_AGENT = "quantaswap-marketmaker/0.1";

/** /simple/price for QRL plus the given CoinGecko ids, with upstream
 *  timestamps so the staleness gate covers this source too. */
export function coingeckoUrl(ids: readonly string[]): string {
  const all = [...new Set([...ids, COINGECKO_QRL_ID])].sort();
  return `https://api.coingecko.com/api/v3/simple/price?ids=${all.join(",")}&vs_currencies=usd&include_last_updated_at=true`;
}

/** QRL per one whole unit of the base asset, in integer milli, or null
 *  for garbage inputs. */
export function midMilliFromUsd(
  baseUsd: number,
  qrlUsd: number,
): bigint | null {
  if (
    !Number.isFinite(baseUsd) ||
    !Number.isFinite(qrlUsd) ||
    baseUsd <= 0 ||
    qrlUsd <= 0
  ) {
    return null;
  }
  const milli = Math.round((baseUsd / qrlUsd) * 1000);
  return milli > 0 ? BigInt(milli) : null;
}

/** Has the mid drifted beyond `thresholdBps` from what an order was
 *  quoted at? Drives cancel-and-repost of open listings. */
export function needsReprice(
  quotedMilli: bigint,
  currentMilli: bigint,
  thresholdBps: bigint,
): boolean {
  const diff =
    quotedMilli > currentMilli
      ? quotedMilli - currentMilli
      : currentMilli - quotedMilli;
  return diff * 10_000n > currentMilli * thresholdBps;
}

/** One USD quote; `atS` is the upstream timestamp when the source has one. */
export interface UsdQuote {
  usd: number;
  atS?: number;
}

/** What one source returned: the QRL quote plus whichever requested
 *  assets it could price. */
export interface UsdQuotes {
  qrl: UsdQuote;
  assets: Partial<Record<AssetSymbol, UsdQuote>>;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface PriceSource {
  name: string;
  /** Minimum seconds between two attempts at this source. */
  minIntervalS: number;
  /** `timeoutMs` bounds the whole call. Throws when the QRL quote is
   *  unusable (no pair can be priced then). */
  fetch(symbols: readonly AssetSymbol[], timeoutMs: number): Promise<UsdQuotes>;
}

async function getJson(
  fetchFn: FetchFn,
  url: string,
  signal: AbortSignal,
): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function priceIdsOf(symbol: AssetSymbol): PriceIds | null {
  return ASSETS[symbol].priceIds;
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

export function mexcUrl(symbol: string): string {
  return `${MEXC_TICKER_24HR_URL}?symbol=${encodeURIComponent(symbol)}`;
}

/** MEXC live orderbook mids (/api/v3/ticker/24hr). QRLUSDT is fetched first
 *  so no extra asset requests are spent if QRL is unavailable or its book
 *  spread exceeds `maxSpreadRatio`. */
export function mexcSource(
  fetchFn: FetchFn = fetch,
  maxSpreadRatio = MAX_MEXC_SPREAD_RATIO,
): PriceSource {
  const ticker = async (
    symbol: string,
    signal: AbortSignal,
  ): Promise<UsdQuote> => {
    const body = await getJson(fetchFn, mexcUrl(symbol), signal);
    const bid = isRecord(body) ? parseNumeric(body.bidPrice) : null;
    const ask = isRecord(body) ? parseNumeric(body.askPrice) : null;
    const usd = bookMid(bid, ask, maxSpreadRatio);
    if (usd === null) {
      throw new Error(`${symbol}: malformed or wide-spread ticker`);
    }
    const closeMs = isRecord(body) ? body.closeTime : undefined;
    const quote: UsdQuote = { usd };
    if (
      typeof closeMs === "number" &&
      Number.isFinite(closeMs) &&
      closeMs > 0
    ) {
      quote.atS = Math.floor(closeMs / 1000);
    }
    return quote;
  };
  return {
    name: "mexc",
    minIntervalS: 0,
    async fetch(symbols, timeoutMs) {
      const signal = AbortSignal.timeout(timeoutMs);
      const qrl = await ticker(MEXC_QRL_SYMBOL, signal);
      const priced = symbols.flatMap((symbol) => {
        const ids = priceIdsOf(symbol);
        return ids === null ? [] : [{ symbol, id: ids.mexc }];
      });
      const results = await Promise.allSettled(
        priced.map((p) => ticker(p.id, signal)),
      );
      const quotes: UsdQuotes = { qrl, assets: {} };
      priced.forEach((p, i) => {
        const result = results[i];
        if (result?.status === "fulfilled")
          quotes.assets[p.symbol] = result.value;
      });
      return quotes;
    },
  };
}

/** Single-request Biconomy /api/v1/tickers feed using orderbook buy/sell mids
 *  with a spread sanity bound. */
export function biconomySource(
  fetchFn: FetchFn = fetch,
  maxSpreadRatio = MAX_BICONOMY_SPREAD_RATIO,
): PriceSource {
  return {
    name: "biconomy",
    minIntervalS: 0,
    async fetch(symbols, timeoutMs) {
      const body = await getJson(
        fetchFn,
        BICONOMY_TICKERS_URL,
        AbortSignal.timeout(timeoutMs),
      );
      if (!isRecord(body) || !isArray(body.ticker)) {
        throw new Error("biconomy: malformed tickers response");
      }
      const tsMs = body.timestamp;
      const atS =
        typeof tsMs === "number" && Number.isFinite(tsMs) && tsMs > 0
          ? Math.floor(tsMs / 1000)
          : undefined;

      const bySymbol = new Map<string, UsdQuote>();
      for (const item of body.ticker) {
        if (!isRecord(item) || typeof item.symbol !== "string") continue;
        const usd = bookMid(
          parseNumeric(item.buy),
          parseNumeric(item.sell),
          maxSpreadRatio,
        );
        if (usd === null) continue;
        const quote: UsdQuote = atS === undefined ? { usd } : { usd, atS };
        bySymbol.set(item.symbol, quote);
      }

      const qrl = bySymbol.get(BICONOMY_QRL_SYMBOL);
      if (qrl === undefined) {
        throw new Error(
          `${BICONOMY_QRL_SYMBOL}: missing or wide-spread ticker`,
        );
      }

      const quotes: UsdQuotes = { qrl, assets: {} };
      for (const symbol of symbols) {
        const ids = priceIdsOf(symbol);
        if (ids === null) continue;
        const quote = bySymbol.get(ids.biconomy);
        if (quote !== undefined) quotes.assets[symbol] = quote;
      }
      return quotes;
    },
  };
}

/** One request covers every asset: /simple/price keyed by CoinGecko id. */
export function coingeckoSource(fetchFn: FetchFn = fetch): PriceSource {
  return {
    name: "coingecko",
    minIntervalS: 0,
    async fetch(symbols, timeoutMs) {
      const priced = symbols.flatMap((symbol) => {
        const ids = priceIdsOf(symbol);
        return ids === null ? [] : [{ symbol, id: ids.coingecko }];
      });
      const url = coingeckoUrl(priced.map((p) => p.id));
      const body = await getJson(fetchFn, url, AbortSignal.timeout(timeoutMs));
      const quoteOf = (id: string): UsdQuote => {
        const entry = isRecord(body) ? body[id] : undefined;
        const usd = isRecord(entry) ? entry["usd"] : undefined;
        const at = isRecord(entry) ? entry["last_updated_at"] : undefined;
        const quote: UsdQuote = {
          usd: typeof usd === "number" ? usd : Number.NaN,
        };
        if (typeof at === "number" && Number.isFinite(at)) quote.atS = at;
        return quote;
      };
      const quotes: UsdQuotes = { qrl: quoteOf(COINGECKO_QRL_ID), assets: {} };
      for (const p of priced) quotes.assets[p.symbol] = quoteOf(p.id);
      return quotes;
    },
  };
}

/** One /v1/tickers/<id> request per coin. The QRL ticker goes first and
 *  alone, since no pair prices without it; the asset tickers follow in
 *  parallel only once it succeeded. */
export function coinpaprikaSource(
  minIntervalS: number,
  fetchFn: FetchFn = fetch,
): PriceSource {
  const ticker = async (id: string, signal: AbortSignal): Promise<UsdQuote> => {
    const body = await getJson(
      fetchFn,
      `${COINPAPRIKA_TICKER_URL}${id}?quotes=USD`,
      signal,
    );
    const quotes = isRecord(body) ? body["quotes"] : undefined;
    const usdQuote = isRecord(quotes) ? quotes["USD"] : undefined;
    const price = isRecord(usdQuote) ? usdQuote["price"] : undefined;
    const updated = isRecord(body) ? body["last_updated"] : undefined;
    const atMs = typeof updated === "string" ? Date.parse(updated) : Number.NaN;
    if (typeof price !== "number" || !Number.isFinite(atMs)) {
      throw new Error(`${id}: malformed ticker`);
    }
    return { usd: price, atS: Math.floor(atMs / 1000) };
  };
  return {
    name: "coinpaprika",
    minIntervalS,
    async fetch(symbols, timeoutMs) {
      const signal = AbortSignal.timeout(timeoutMs);
      const qrl = await ticker(COINPAPRIKA_QRL_ID, signal);
      const priced = symbols.flatMap((symbol) => {
        const ids = priceIdsOf(symbol);
        return ids === null ? [] : [{ symbol, id: ids.coinpaprika }];
      });
      const results = await Promise.allSettled(
        priced.map((p) => ticker(p.id, signal)),
      );
      const quotes: UsdQuotes = { qrl, assets: {} };
      priced.forEach((p, i) => {
        const result = results[i];
        if (result?.status === "fulfilled")
          quotes.assets[p.symbol] = result.value;
      });
      return quotes;
    },
  };
}

/** Every asset some source can price, whether stocked or not: a listing
 *  persisted before its asset left MM_ASSETS still needs a mid to be
 *  repriced. tUSDT and friends never enter. */
const FEED_SYMBOLS: readonly AssetSymbol[] = ASSET_SYMBOLS.filter(
  (s) => priceIdsOf(s) !== null,
);

export class PriceFeed {
  /** `atS` is the upstream time the mid's age runs from; `fetchedAtS` is
   *  when this maker last fetched it (its own clock). */
  private readonly mids = new Map<
    AssetSymbol,
    { milli: bigint; atS: number; fetchedAtS: number }
  >();
  private readonly lastAttemptAtS = new Map<string, number>();
  private lastFetchAtS = 0;
  private lastOnDemandAtS = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly opts: {
      /** Tried in order; a later source only sees what earlier ones missed. */
      sources: readonly PriceSource[];
      refreshS: number;
      maxAgeS: number;
      /** Non-null pins the ETH pair's mid and disables fetching entirely;
       *  token pairs then never quote (there is no static mid for them). */
      staticMilli: bigint | null;
      /** Hard deadline on one refresh, split evenly across the sources so
       *  a hanging source cannot hold the maker's tick any longer. */
      timeoutMs: number;
      log: (...args: unknown[]) => void;
    },
  ) {}

  /** Fetch if the refresh interval elapsed. */
  async maybeRefresh(nowS: number): Promise<void> {
    if (this.opts.staticMilli !== null) return;
    if (nowS - this.lastFetchAtS < this.opts.refreshS) return;
    this.lastFetchAtS = nowS;
    await this.fetchRound(nowS, false);
  }

  /** Fetch now, whatever the refresh interval, when this maker last fetched
   *  `asset`'s mid more than `maxAgeS` ago (or never): it is about to answer
   *  a taker at that mid. The regular refresh keeps its own schedule, a
   *  source with a minimum interval between attempts (a call budget) is
   *  left to it, and the next such fetch waits ON_DEMAND_REFRESH_GAP_S from
   *  the end of this one, so `clock` is read again once it is done. */
  async refreshIfOlder(
    clock: () => number,
    asset: AssetSymbol,
    maxAgeS: number,
  ): Promise<void> {
    if (this.opts.staticMilli !== null) return;
    const nowS = clock();
    const cached = this.mids.get(asset);
    if (cached !== undefined && nowS - cached.fetchedAtS <= maxAgeS) return;
    if (nowS - this.lastOnDemandAtS < ON_DEMAND_REFRESH_GAP_S) return;
    this.lastOnDemandAtS = nowS;
    try {
      await this.fetchRound(nowS, true);
    } finally {
      this.lastOnDemandAtS = Math.max(nowS, clock());
    }
  }

  /** When this maker last fetched a usable mid for `asset`, on its own
   *  clock; null before the first one, and for a pinned mid. */
  fetchedAtS(asset: AssetSymbol): number | null {
    if (this.opts.staticMilli !== null) return null;
    return this.mids.get(asset)?.fetchedAtS ?? null;
  }

  /** One fetch round; errors keep the caches. Each feed-backed asset updates
   *  independently, so one unusable quote never blanks the others, and
   *  whatever a source left unpriced goes to the next one. */
  private async fetchRound(nowS: number, onDemand: boolean): Promise<void> {
    const pending = new Set(FEED_SYMBOLS);
    const errors: string[] = [];
    const perSourceMs = Math.max(
      1,
      Math.floor(this.opts.timeoutMs / this.opts.sources.length),
    );
    for (const source of this.opts.sources) {
      if (pending.size === 0) break;
      if (onDemand && source.minIntervalS > 0) {
        errors.push(`${source.name}: regular refresh only`);
        continue;
      }
      const lastAttemptS = this.lastAttemptAtS.get(source.name);
      if (
        lastAttemptS !== undefined &&
        nowS - lastAttemptS < source.minIntervalS
      ) {
        errors.push(
          `${source.name}: next attempt in ${source.minIntervalS - (nowS - lastAttemptS)}s`,
        );
        continue;
      }
      this.lastAttemptAtS.set(source.name, nowS);
      try {
        const quotes = await source.fetch([...pending], perSourceMs);
        const { priced, skipped } = this.apply(nowS, quotes, pending);
        if (skipped.length > 0)
          errors.push(`${source.name}: ${skipped.join(", ")}`);
        if (priced.length > 0 && source !== this.opts.sources[0]) {
          this.opts.log(
            `price feed: ${priced.join(",")} from ${source.name} (${errors.join("; ")})`,
          );
        }
      } catch (err) {
        errors.push(
          `${source.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (pending.size > 0) {
      this.opts.log(
        `price feed error (existing caches kept) for ${[...pending].join(",")}:`,
        errors.join("; "),
      );
    }
  }

  /** Cache every usable pending mid and drop it from `pending`. The cache
   *  age runs from the older upstream timestamp of the two legs, so a
   *  source serving stale data cannot extend the staleness bound, and a
   *  quote older than the cached mid never replaces it. */
  private apply(
    nowS: number,
    quotes: UsdQuotes,
    pending: Set<AssetSymbol>,
  ): { priced: AssetSymbol[]; skipped: string[] } {
    const priced: AssetSymbol[] = [];
    const skipped: string[] = [];
    for (const symbol of pending) {
      const quote = quotes.assets[symbol];
      if (quote === undefined) {
        skipped.push(`${symbol} missing`);
        continue;
      }
      const milli = midMilliFromUsd(quote.usd, quotes.qrl.usd);
      if (milli === null) {
        skipped.push(`${symbol} unusable`);
        continue;
      }
      const atS = Math.min(nowS, quotes.qrl.atS ?? nowS, quote.atS ?? nowS);
      if (nowS - atS > this.opts.maxAgeS) {
        skipped.push(`${symbol} stale (${nowS - atS}s old)`);
        continue;
      }
      const prev = this.mids.get(symbol);
      if (prev !== undefined && atS < prev.atS) {
        skipped.push(`${symbol} older than cache`);
        continue;
      }
      if (prev !== undefined && needsReprice(prev.milli, milli, 100n)) {
        this.opts.log(
          `${symbol} mid moved ${prev.milli} -> ${milli} milli-QRL/${symbol}`,
        );
      }
      this.mids.set(symbol, { milli, atS, fetchedAtS: nowS });
      priced.push(symbol);
    }
    for (const symbol of priced) pending.delete(symbol);
    return { priced, skipped };
  }

  /** The mid to quote `asset` at (milli-QRL per whole unit), or null when
   *  quoting that pair must pause. */
  current(nowS: number, asset: AssetSymbol): bigint | null {
    if (this.opts.staticMilli !== null)
      return asset === "ETH" ? this.opts.staticMilli : null;
    const cached = this.mids.get(asset);
    if (cached === undefined || nowS - cached.atS > this.opts.maxAgeS)
      return null;
    return cached.milli;
  }

  /** `current` plus the upstream timestamp the mid's age runs from. `atS` is
   *  null when the mid is pinned (the feed is off), which callers treat as
   *  always fresh. Returns null exactly when `current` does. */
  currentWithAge(
    nowS: number,
    asset: AssetSymbol,
  ): { milli: bigint; atS: number | null } | null {
    const milli = this.current(nowS, asset);
    if (milli === null) return null;
    if (this.opts.staticMilli !== null) return { milli, atS: null };
    const cached = this.mids.get(asset);
    return cached === undefined ? null : { milli, atS: cached.atS };
  }
}
