import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BICONOMY_TICKERS_URL,
  COINGECKO_SPOT_URL,
  COINPAPRIKA_ETH_URL,
  SHORSCAN_OVERVIEW_URL,
  SpotPriceCache,
  mexcTickerUrl,
  parseBiconomyTickers,
  parseMexcTicker,
  type FetchFn,
} from "./prices.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const MEXC_QRL_URL = mexcTickerUrl("QRLUSDT");
const MEXC_ETH_URL = mexcTickerUrl("ETHUSDT");

void describe("SpotPriceCache", async () => {
  await it("prefers MEXC live book mids and reuses the cache inside TTL without hitting fallbacks", async () => {
    let now = 1_700_000_000_000;
    const calls: string[] = [];
    const fetchFn: FetchFn = (url) => {
      calls.push(url);
      if (url === MEXC_QRL_URL) {
        return Promise.resolve(
          jsonResponse({
            symbol: "QRLUSDT",
            bidPrice: "1.56",
            askPrice: "1.58",
            priceChangePercent: "0.025",
            closeTime: 1_699_999_990_000,
          }),
        );
      }
      if (url === MEXC_ETH_URL) {
        return Promise.resolve(
          jsonResponse({
            symbol: "ETHUSDT",
            bidPrice: "1450.00",
            askPrice: "1450.20",
            priceChangePercent: "-0.012",
            closeTime: 1_699_999_995_000,
          }),
        );
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    };

    const cache = new SpotPriceCache({
      fetchFn,
      nowMs: () => now,
      ttlMs: 60_000,
    });

    const first = await cache.get();
    assert.ok(first.qrl !== null);
    assert.equal(first.qrl.usd, 1.57);
    assert.ok(
      first.qrl.change24hPct !== null &&
        Math.abs(first.qrl.change24hPct - 2.5) < 1e-9,
    );
    assert.equal(first.qrl.updatedAtS, 1_699_999_990);
    assert.ok(first.eth !== null);
    assert.equal(first.eth.usd, 1450.1);
    assert.ok(
      first.eth.change24hPct !== null &&
        Math.abs(first.eth.change24hPct - -1.2) < 1e-9,
    );
    assert.equal(first.eth.updatedAtS, 1_699_999_995);
    assert.equal(calls.length, 2);

    now += 30_000;
    const second = await cache.get();
    assert.equal(second.qrl?.usd, 1.57);
    assert.equal(second.eth?.usd, 1450.1);
    assert.equal(calls.length, 2);
  });

  await it("rejects crossed or excessive spreads and falls back to Biconomy", async () => {
    const now = 1_700_000_000_000;
    assert.equal(
      parseMexcTicker({ bidPrice: "1.60", askPrice: "1.50" }, 100),
      null,
    );
    assert.equal(
      parseMexcTicker({ bidPrice: "1.00", askPrice: "1.50" }, 100),
      null,
    );
    assert.deepEqual(
      parseBiconomyTickers(
        {
          timestamp: 1_700_000_000_000,
          ticker: [
            { symbol: "QRL_USDT", buy: "0", sell: "0", change: "0" },
            { symbol: "ETH_USDT", buy: "1500", sell: "1400", change: "0" },
          ],
        },
        100,
      ),
      { qrl: null, eth: null },
    );

    const calls: string[] = [];
    const fetchFn: FetchFn = (url) => {
      calls.push(url);
      if (url === MEXC_QRL_URL) {
        // Blown-out 50% spread should be rejected.
        return Promise.resolve(
          jsonResponse({ bidPrice: "1.00", askPrice: "1.70" }),
        );
      }
      if (url === MEXC_ETH_URL) {
        return Promise.resolve(
          jsonResponse({
            bidPrice: "1457.70",
            askPrice: "1457.80",
            priceChangePercent: "-0.01",
          }),
        );
      }
      if (url === BICONOMY_TICKERS_URL) {
        return Promise.resolve(
          jsonResponse({
            timestamp: 1_699_999_990_000,
            ticker: [
              {
                symbol: "QRL_USDT",
                buy: "1.56",
                sell: "1.64",
                change: "4.25",
              },
              {
                symbol: "ETH_USDT",
                buy: "1460.00",
                sell: "1460.10",
                change: "-1.5",
              },
            ],
          }),
        );
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    };

    const cache = new SpotPriceCache({
      fetchFn,
      nowMs: () => now,
      ttlMs: 60_000,
    });
    const snap = await cache.get();
    // QRL filled from Biconomy; ETH kept from MEXC.
    assert.ok(snap.qrl !== null);
    assert.ok(Math.abs(snap.qrl.usd - 1.6) < 1e-9);
    assert.equal(snap.qrl.change24hPct, 4.25);
    assert.equal(snap.eth?.usd, 1457.75);
    assert.equal(calls.filter((u) => u === BICONOMY_TICKERS_URL).length, 1);
  });

  await it("falls back to ShorScan, CoinGecko, and cooldown-gated CoinPaprika when MEXC and Biconomy fail", async () => {
    let now = 1_700_000_000_000;
    const calls: string[] = [];
    let failShorscan = true;
    let failCoingecko = false;

    const fetchFn: FetchFn = (url) => {
      calls.push(url);
      if (
        url === MEXC_QRL_URL ||
        url === MEXC_ETH_URL ||
        url === BICONOMY_TICKERS_URL
      ) {
        return Promise.resolve(jsonResponse({ error: "unavailable" }, 503));
      }
      if (url === SHORSCAN_OVERVIEW_URL) {
        return failShorscan
          ? Promise.resolve(jsonResponse({ error: "down" }, 503))
          : Promise.resolve(
              jsonResponse({ currentPrice: 1.12, priceChange24h: 2.1 }),
            );
      }
      if (url === COINGECKO_SPOT_URL) {
        return failCoingecko
          ? Promise.resolve(jsonResponse({ error: "rate limited" }, 429))
          : Promise.resolve(
              jsonResponse({
                ethereum: { usd: 2480.0, usd_24h_change: 0.5 },
                "quantum-resistant-ledger": {
                  usd: 1.04,
                  usd_24h_change: 4.2,
                },
              }),
            );
      }
      if (url === COINPAPRIKA_ETH_URL) {
        return Promise.resolve(
          jsonResponse({
            last_updated: "2023-11-14T22:13:00Z",
            quotes: { USD: { price: 2495.5, percent_change_24h: -0.4 } },
          }),
        );
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    };

    const cache = new SpotPriceCache({
      fetchFn,
      nowMs: () => now,
      ttlMs: 60_000,
      coinpaprikaCooldownMs: 900_000,
    });

    const first = await cache.get();
    assert.equal(first.qrl?.usd, 1.04);
    assert.equal(first.eth?.usd, 2480.0);

    // Advance past TTL: ShorScan recovers, CoinGecko 429s -> CoinPaprika prices ETH.
    now += 61_000;
    failShorscan = false;
    failCoingecko = true;
    const second = await cache.get();
    assert.equal(second.qrl?.usd, 1.12);
    assert.deepEqual(second.eth, {
      usd: 2495.5,
      change24hPct: -0.4,
      updatedAtS: Math.floor(Date.parse("2023-11-14T22:13:00Z") / 1000),
    });
    assert.equal(calls.filter((u) => u === COINPAPRIKA_ETH_URL).length, 1);

    // Next refresh within CoinPaprika cooldown keeps cached ETH without hammering CoinPaprika.
    now += 61_000;
    const third = await cache.get();
    assert.equal(third.eth?.usd, 2495.5);
    assert.equal(calls.filter((u) => u === COINPAPRIKA_ETH_URL).length, 1);
  });

  await it("deduplicates concurrent refreshes and expires stale quotes after maxStaleMs", async () => {
    let now = 1_700_000_000_000;
    let fetches = 0;
    let healthy = true;

    const fetchFn: FetchFn = (url) => {
      fetches += 1;
      if (!healthy) return Promise.reject(new Error("network offline"));
      if (url === MEXC_QRL_URL) {
        return Promise.resolve(
          jsonResponse({ bidPrice: "1.04", askPrice: "1.06" }),
        );
      }
      if (url === MEXC_ETH_URL) {
        return Promise.resolve(
          jsonResponse({ bidPrice: "2499.5", askPrice: "2500.5" }),
        );
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    };

    const cache = new SpotPriceCache({
      fetchFn,
      nowMs: () => now,
      ttlMs: 60_000,
      maxStaleMs: 120_000,
      coinpaprikaCooldownMs: 900_000,
    });

    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    assert.equal(a.qrl?.usd, 1.05);
    assert.equal(b.eth?.usd, 2500.0);
    assert.equal(fetches, 2);

    // Offline within maxStaleMs retains last good values.
    healthy = false;
    now += 65_000;
    const staleOk = await cache.get();
    assert.equal(staleOk.qrl?.usd, 1.05);
    assert.equal(staleOk.eth?.usd, 2500.0);

    // Offline past maxStaleMs drops expired quotes cleanly to null.
    now += 65_000;
    const expired = await cache.get();
    assert.equal(expired.qrl, null);
    assert.equal(expired.eth, null);
  });
});
