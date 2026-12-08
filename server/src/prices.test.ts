import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COINGECKO_SPOT_URL,
  COINPAPRIKA_ETH_URL,
  SHORSCAN_OVERVIEW_URL,
  SpotPriceCache,
  type FetchFn,
} from "./prices.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

void describe("SpotPriceCache", async () => {
  await it("combines ShorScan QRL and CoinGecko ETH and reuses the cache inside TTL", async () => {
    let now = 1_700_000_000_000;
    const calls: string[] = [];
    const fetchFn: FetchFn = (url) => {
      calls.push(url);
      if (url === SHORSCAN_OVERVIEW_URL) {
        return Promise.resolve(
          jsonResponse({ currentPrice: 1.07, priceChange24h: 3.45 }),
        );
      }
      if (url === COINGECKO_SPOT_URL) {
        return Promise.resolve(
          jsonResponse({
            ethereum: {
              usd: 2510.25,
              usd_24h_change: 1.15,
              last_updated_at: 1_699_999_980,
            },
            "quantum-resistant-ledger": {
              usd: 0.99,
              usd_24h_change: -1.0,
              last_updated_at: 1_699_999_980,
            },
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
    assert.deepEqual(first.qrl, {
      usd: 1.07,
      change24hPct: 3.45,
      updatedAtS: 1_700_000_000,
    });
    assert.deepEqual(first.eth, {
      usd: 2510.25,
      change24hPct: 1.15,
      updatedAtS: 1_699_999_980,
    });
    assert.equal(calls.length, 2);

    now += 30_000;
    const second = await cache.get();
    assert.equal(second.qrl?.usd, 1.07);
    assert.equal(second.eth?.usd, 2510.25);
    assert.equal(calls.length, 2);
  });

  await it("falls back to CoinGecko for QRL when ShorScan fails and to CoinPaprika for ETH when CoinGecko fails", async () => {
    let now = 1_700_000_000_000;
    const calls: string[] = [];
    let failShorscan = true;
    let failCoingecko = false;

    const fetchFn: FetchFn = (url) => {
      calls.push(url);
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
      if (url === SHORSCAN_OVERVIEW_URL) {
        return Promise.resolve(jsonResponse({ currentPrice: 1.05 }));
      }
      if (url === COINGECKO_SPOT_URL) {
        return Promise.resolve(jsonResponse({ ethereum: { usd: 2500.0 } }));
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
