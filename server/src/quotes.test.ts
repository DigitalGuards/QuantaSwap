import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ApiError } from "./errors.js";
import { loadMadeToSizeVectors } from "./vector-test-helper.js";
import {
  deriveSwapRequestIds,
  type QuoteV2Body,
  type SwapRequestV1,
} from "./order-signing.js";
import {
  baseQuoteBody,
  signQuote,
  testKey,
  type QuoteBodyInput,
  type TestKey,
} from "./quote-test-helper.js";
import type { FitCase } from "./vector-test-helper.js";
import {
  MAX_PENDING_REQUESTS,
  MAX_QUOTE_SIGNERS,
  QuoteTable,
  RequestTable,
  requestMisfit,
} from "./quotes.js";

const vectors = loadMadeToSizeVectors();

const T0 = 1_800_000_000;
const key = testKey(7);

class Clock {
  constructor(public seconds: number) {}
  now = (): number => this.seconds;
}

function quoteFor(
  signer: TestKey,
  issuedAt: number,
  overrides: QuoteBodyInput = {},
  lifetime = 90,
): ReturnType<typeof signQuote> {
  return signQuote(
    { ...baseQuoteBody(signer), ...overrides },
    {
      issuedAt,
      expiresAt: issuedAt + lifetime,
      nonce: `0x${issuedAt.toString(16).padStart(64, "0")}`,
    },
    signer,
  );
}

function refusedWith(run: () => unknown, status: number): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    return true;
  });
}

function quoteBodyOf(
  fit: Pick<
    FitCase,
    | "sponsoredPayout"
    | "asset"
    | "buyWeiPerUnit"
    | "sellWeiPerUnit"
    | "minAssetUnits"
    | "maxBuyAssetUnits"
    | "maxSellAssetUnits"
  >,
): QuoteV2Body {
  return {
    makerEthAccount: `0x${"1".repeat(40)}`,
    makerQrlAccount: key.account,
    asset: fit.asset,
    buyWeiPerUnit: fit.buyWeiPerUnit,
    sellWeiPerUnit: fit.sellWeiPerUnit,
    minAssetUnits: fit.minAssetUnits,
    maxBuyAssetUnits: fit.maxBuyAssetUnits,
    maxSellAssetUnits: fit.maxSellAssetUnits,
    orderLifetimeS: 480,
    sponsoredPayout: fit.sponsoredPayout,
  };
}

function requestBodyOf(
  fit: Pick<
    FitCase,
    "asset" | "direction" | "fromAmount" | "toAmount" | "payout"
  >,
): SwapRequestV1 {
  return {
    v: 1,
    makerQrlAccount: key.account,
    quoteDigest: `0x${"00".repeat(32)}`,
    direction: fit.direction,
    asset: fit.asset,
    fromAmount: fit.fromAmount,
    toAmount: fit.toAmount,
    takerEthAccount: `0x${"2".repeat(40)}`,
    takerQrlAccount: `Q${"3".repeat(128)}`,
    payout: fit.payout,
    issuedAt: T0,
    expiresAt: T0 + 30,
    nonce: `0x${"47".repeat(32)}`,
  };
}

void describe("requestMisfit against the shared fit cases", () => {
  for (const fit of vectors.fitCases) {
    void it(fit.name, () => {
      assert.equal(
        requestMisfit(requestBodyOf(fit), quoteBodyOf(fit)) === null,
        fit.fits,
      );
    });
  }

  void it("refuses a request for another asset than the quote", () => {
    const eth = vectors.fitCases[0];
    assert.ok(eth !== undefined);
    assert.notEqual(
      requestMisfit(requestBodyOf({ ...eth, asset: "USDC" }), quoteBodyOf(eth)),
      null,
    );
  });
});

void describe("QuoteTable", () => {
  void it("stores a quote and lists it until it expires", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    const { quote, auth } = quoteFor(key, T0);
    assert.equal(table.submit(quote, auth, "src"), "stored");
    assert.equal(table.list().length, 1);
    clock.seconds = T0 + 89;
    assert.equal(table.list().length, 1);
    clock.seconds = T0 + 90;
    assert.equal(table.list().length, 0);
    assert.equal(table.signerCount, 0);
  });

  void it("replaces a quote with a newer one and refuses an older one", () => {
    const clock = new Clock(T0 + 10);
    const table = new QuoteTable({ now: clock.now });
    table.submit(...submitArgs(quoteFor(key, T0 + 5)), "src");
    table.submit(
      ...submitArgs(
        quoteFor(key, T0 + 8, { buyWeiPerUnit: "1900000000000000000000" }),
      ),
      "src",
    );
    const [only] = table.list();
    assert.equal(table.list().length, 1);
    assert.equal(only?.quote.buyWeiPerUnit, "1900000000000000000000");
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(key, T0 + 6)), "src"),
      409,
    );
    assert.equal(
      table.list()[0]?.quote.buyWeiPerUnit,
      "1900000000000000000000",
    );
  });

  void it("answers an identical resubmission as unchanged and refuses a different quote with the same issuance", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    const same = quoteFor(key, T0);
    table.submit(...submitArgs(same), "src");
    assert.equal(table.submit(...submitArgs(same), "src"), "unchanged");
    refusedWith(
      () =>
        table.submit(
          ...submitArgs(quoteFor(key, T0, { buyWeiPerUnit: "1" })),
          "src",
        ),
      409,
    );
  });

  void it("keeps one quote per asset for the same signer", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    table.submit(...submitArgs(quoteFor(key, T0)), "src");
    table.submit(
      ...submitArgs(
        quoteFor(key, T0, { asset: "USDC", minAssetUnits: "1000000" }),
      ),
      "src",
    );
    assert.equal(table.list().length, 2);
    assert.equal(table.signerCount, 1);
  });

  void it("refuses an expired quote and a bad proof without storing anything", () => {
    const clock = new Clock(T0 + 200);
    const table = new QuoteTable({ now: clock.now });
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(key, T0)), "src"),
      400,
    );
    clock.seconds = T0;
    const good = quoteFor(key, T0);
    refusedWith(
      () =>
        table.submit({ ...good.quote, buyWeiPerUnit: "1" }, good.auth, "src"),
      401,
    );
    assert.equal(table.signerCount, 0);
  });

  void it("bounds the signer accounts at sixteen and refuses the seventeenth", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    for (let index = 0; index < MAX_QUOTE_SIGNERS; index += 1) {
      table.submit(
        ...submitArgs(quoteFor(testKey(20 + index), T0)),
        `src${String(index)}`,
      );
    }
    assert.equal(table.signerCount, MAX_QUOTE_SIGNERS);
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(testKey(60), T0)), "other"),
      503,
    );
    // A known signer can still update and add assets: the bound counts signers.
    assert.equal(
      table.submit(
        ...submitArgs(
          quoteFor(testKey(20), T0, {
            asset: "USDC",
            minAssetUnits: "1000000",
          }),
        ),
        "src0",
      ),
      "stored",
    );
  });

  void it("bounds one source at two signer accounts", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    table.submit(...submitArgs(quoteFor(testKey(30), T0)), "same");
    table.submit(...submitArgs(quoteFor(testKey(31), T0)), "same");
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(testKey(32), T0)), "same"),
      429,
    );
    assert.equal(
      table.submit(...submitArgs(quoteFor(testKey(32), T0)), "elsewhere"),
      "stored",
    );
  });

  void it("frees a source's signer slots when its quotes expire", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    table.submit(...submitArgs(quoteFor(testKey(30), T0)), "same");
    table.submit(...submitArgs(quoteFor(testKey(31), T0)), "same");
    clock.seconds = T0 + 91;
    assert.equal(
      table.submit(...submitArgs(quoteFor(testKey(32), T0 + 91)), "same"),
      "stored",
    );
  });

  void it("lets reserved signers bypass the table bound", () => {
    const clock = new Clock(T0);
    const reservedKey = testKey(70);
    const table = new QuoteTable({
      now: clock.now,
      reserved: [reservedKey.account],
    });
    for (let index = 0; index < MAX_QUOTE_SIGNERS; index += 1) {
      table.submit(
        ...submitArgs(quoteFor(testKey(20 + index), T0)),
        `src${String(index)}`,
      );
    }
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(testKey(60), T0)), "x"),
      503,
    );
    assert.equal(
      table.submit(...submitArgs(quoteFor(reservedKey, T0)), "y"),
      "stored",
    );
    assert.equal(table.signerCount, MAX_QUOTE_SIGNERS + 1);
  });

  void it("holds reserved signers to the per-source bound", () => {
    const clock = new Clock(T0);
    const reservedKey = testKey(71);
    const table = new QuoteTable({
      now: clock.now,
      reserved: [reservedKey.account, testKey(72).account],
    });
    table.submit(...submitArgs(quoteFor(reservedKey, T0)), "same");
    table.submit(...submitArgs(quoteFor(testKey(72), T0)), "same");
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(testKey(73), T0)), "same"),
      429,
    );
  });

  void it("keeps a signer with the source that first stored it", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    const [k1, k2, k3, k4] = [30, 31, 32, 33].map((seed) => testKey(seed));
    assert.ok(k1 && k2 && k3 && k4);
    table.submit(...submitArgs(quoteFor(k1, T0)), "Q");
    table.submit(...submitArgs(quoteFor(k2, T0)), "Q");
    clock.seconds = T0 + 1;
    table.submit(...submitArgs(quoteFor(k1, T0 + 1)), "P");
    table.submit(...submitArgs(quoteFor(k2, T0 + 1)), "P");
    refusedWith(
      () => table.submit(...submitArgs(quoteFor(k3, T0 + 1)), "Q"),
      429,
    );
    // Source P holds no signer, so it can still add two of its own.
    table.submit(...submitArgs(quoteFor(k3, T0 + 1)), "P");
    table.submit(...submitArgs(quoteFor(k4, T0 + 1)), "P");
  });

  void it("refuses a replay of a replaced quote after its replacement expired", () => {
    const clock = new Clock(100);
    const table = new QuoteTable({ now: clock.now });
    const a = quoteFor(key, 100, {}, 120);
    table.submit(...submitArgs(a), "m");
    clock.seconds = 110;
    table.submit(...submitArgs(quoteFor(key, 110, {}, 20)), "m");
    clock.seconds = 131;
    assert.equal(table.list().length, 0);
    refusedWith(() => table.submit(...submitArgs(a), "m"), 409);
    // Newer issuance is accepted again.
    assert.equal(
      table.submit(...submitArgs(quoteFor(key, 131, {}, 90)), "m"),
      "stored",
    );
  });

  void it("finds a live quote by signer and digest only", () => {
    const clock = new Clock(T0);
    const table = new QuoteTable({ now: clock.now });
    const stored = quoteFor(key, T0);
    table.submit(...submitArgs(stored), "src");
    const digest = table.list()[0]?.quoteDigest ?? "";
    assert.ok(table.find(key.account, digest) !== undefined);
    assert.equal(table.find(key.account, `0x${"00".repeat(32)}`), undefined);
    assert.equal(table.find(testKey(8).account, digest), undefined);
    clock.seconds = T0 + 90;
    assert.equal(table.find(key.account, digest), undefined);
  });
});

function submitArgs(signed: ReturnType<typeof signQuote>): [unknown, unknown] {
  return [signed.quote, signed.auth];
}

function requestFor(
  quoteDigest: string,
  issuedAt: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    makerQrlAccount: key.account,
    quoteDigest,
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "10000000000000000",
    toAmount: "20200000000000000000",
    takerEthAccount: `0x${"2".repeat(40)}`,
    takerQrlAccount: `Q${"3".repeat(128)}`,
    payout: "sponsored",
    issuedAt,
    expiresAt: issuedAt + 30,
    nonce: `0x${issuedAt.toString(16).padStart(64, "0")}`,
    ...overrides,
  };
}

function setup(): {
  clock: Clock;
  quotes: QuoteTable;
  requests: RequestTable;
  digest: string;
} {
  const clock = new Clock(T0);
  const quotes = new QuoteTable({ now: clock.now });
  quotes.submit(...submitArgs(quoteFor(key, T0, {}, 120)), "maker");
  const digest = quotes.list()[0]?.quoteDigest ?? "";
  return {
    clock,
    quotes,
    requests: new RequestTable({ now: clock.now, quotes }),
    digest,
  };
}

void describe("RequestTable", () => {
  void it("stores a fitting request, answers its identifiers and lists it for its maker", () => {
    const { requests, digest } = setup();
    const raw = requestFor(digest, T0);
    const result = requests.submit(raw, "a");
    assert.equal(result.duplicate, false);
    const pending = requests.pendingFor(key.account);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.requestDigest, result.requestDigest);
    const first = pending.at(0);
    assert.ok(first !== undefined);
    assert.equal(deriveSwapRequestIds(first.request).orderId, result.orderId);
    assert.deepEqual(requests.pendingFor(testKey(8).account), []);
  });

  void it("drops a request at its expiry", () => {
    const { clock, requests, digest } = setup();
    requests.submit(requestFor(digest, T0), "a");
    clock.seconds = T0 + 29;
    assert.equal(requests.size, 1);
    clock.seconds = T0 + 30;
    assert.equal(requests.size, 0);
    assert.deepEqual(requests.pendingFor(key.account), []);
  });

  void it("refuses a request without a live quote", () => {
    const { clock, requests, digest } = setup();
    refusedWith(
      () => requests.submit(requestFor(`0x${"00".repeat(32)}`, T0), "a"),
      409,
    );
    clock.seconds = T0 + 121;
    refusedWith(() => requests.submit(requestFor(digest, T0 + 121), "a"), 409);
  });

  void it("accepts a request naming a replaced quote until that quote expires", () => {
    const { clock, quotes, requests, digest } = setup();
    clock.seconds = T0 + 5;
    quotes.submit(...submitArgs(quoteFor(key, T0 + 5, {}, 120)), "maker");
    assert.notEqual(quotes.list()[0]?.quoteDigest, digest);
    assert.equal(quotes.list().length, 1);
    assert.doesNotThrow(() => requests.submit(requestFor(digest, T0 + 5), "a"));
    // The first quote expires at T0 + 120; the second lives until T0 + 125.
    clock.seconds = T0 + 120;
    assert.equal(quotes.list().length, 1);
    refusedWith(() => requests.submit(requestFor(digest, T0 + 120), "b"), 409);
  });

  void it("keeps at most 24 replaced quotes per signer and asset, oldest dropped first", () => {
    const { clock, quotes, requests, digest } = setup();
    const digests = [digest];
    for (let index = 1; index <= 26; index += 1) {
      clock.seconds = T0 + index;
      quotes.submit(...submitArgs(quoteFor(key, T0 + index, {}, 120)), "maker");
      digests.push(quotes.list()[0]?.quoteDigest ?? "");
    }
    assert.equal(quotes.supersededCount(key.account, "ETH"), 24);
    assert.equal(quotes.list().length, 1);
    // Digests 0 and 1 were dropped; 2 is the oldest kept; 26 is the newest.
    refusedWith(
      () => requests.submit(requestFor(digests[0] ?? "", T0 + 26), "a"),
      409,
    );
    refusedWith(
      () => requests.submit(requestFor(digests[1] ?? "", T0 + 26), "b"),
      409,
    );
    assert.doesNotThrow(() =>
      requests.submit(requestFor(digests[2] ?? "", T0 + 26), "c"),
    );
  });

  void it("runs the fit check against the quote the request names", () => {
    const { clock, quotes, requests, digest } = setup();
    clock.seconds = T0 + 5;
    quotes.submit(
      ...submitArgs(
        quoteFor(
          key,
          T0 + 5,
          { sellWeiPerUnit: "3000000000000000000000" },
          120,
        ),
      ),
      "maker",
    );
    // 20.2 QRL for 0.01 ETH fits the first quote's price, not the second's.
    assert.doesNotThrow(() => requests.submit(requestFor(digest, T0 + 5), "a"));
  });

  void it("refuses a request after its expiry by the book clock", () => {
    const { clock, requests, digest } = setup();
    clock.seconds = T0 + 30;
    refusedWith(() => requests.submit(requestFor(digest, T0), "a"), 400);
    clock.seconds = T0 + 29;
    assert.doesNotThrow(() => requests.submit(requestFor(digest, T0), "a"));
  });

  void it("refuses a QRL amount under the minimum and over the maximum, on both sides", () => {
    const { requests, digest } = setup();
    // eth->qrl: toAmount is QRL. 1 wei is under the 0.001 QRL minimum.
    refusedWith(
      () => requests.submit(requestFor(digest, T0, { toAmount: "1" }), "a"),
      400,
    );
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, { toAmount: (10n ** 29n).toString() }),
          "b",
        ),
      400,
    );
    // qrl->eth: fromAmount is QRL.
    const give = { direction: "qrl->eth", toAmount: "10000000000000000" };
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, { ...give, fromAmount: "1" }),
          "c",
        ),
      400,
    );
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, {
            ...give,
            fromAmount: (10n ** 25n).toString(),
          }),
          "d",
        ),
      400,
    );
  });

  void it("refuses a request outside the fit check", () => {
    const { requests, digest } = setup();
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, { toAmount: "20199999999999999999" }),
          "a",
        ),
      400,
    );
  });

  void it("refuses a request outside the size limits", () => {
    const { requests, digest } = setup();
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, {
            fromAmount: "50000000000000001",
            toAmount: "200000000000000000000",
          }),
          "a",
        ),
      400,
    );
  });

  void it("refuses a request for a closed side", () => {
    const clock = new Clock(T0);
    const quotes = new QuoteTable({ now: clock.now });
    quotes.submit(
      ...submitArgs(quoteFor(key, T0, { sellWeiPerUnit: "0" }, 120)),
      "m",
    );
    const requests = new RequestTable({ now: clock.now, quotes });
    const digest = quotes.list()[0]?.quoteDigest ?? "";
    refusedWith(() => requests.submit(requestFor(digest, T0), "a"), 400);
  });

  void it("refuses issuance more than 30 seconds from the book clock", () => {
    const { clock, requests, digest } = setup();
    clock.seconds = T0 + 31;
    refusedWith(() => requests.submit(requestFor(digest, T0), "a"), 400);
    refusedWith(() => requests.submit(requestFor(digest, T0 + 62), "a"), 400);
    assert.doesNotThrow(() => requests.submit(requestFor(digest, T0 + 2), "a"));
  });

  void it("refuses an expiry that is not issuance plus 30", () => {
    const { requests, digest } = setup();
    refusedWith(
      () =>
        requests.submit(requestFor(digest, T0, { expiresAt: T0 + 31 }), "a"),
      400,
    );
  });

  void it("holds one pending request per source and spends nothing on a refusal", () => {
    const { clock, requests, digest } = setup();
    requests.submit(requestFor(digest, T0), "a");
    refusedWith(() => requests.submit(requestFor(digest, T0 + 1), "a"), 429);
    // The refused request did not use a slot of the 10-minute budget either.
    clock.seconds = T0 + 30;
    assert.doesNotThrow(() =>
      requests.submit(requestFor(digest, T0 + 30), "a"),
    );
    // A different source is unaffected.
    assert.doesNotThrow(() =>
      requests.submit(requestFor(digest, T0 + 30), "b"),
    );
  });

  void it("answers an identical pending request as a duplicate without a second slot", () => {
    const { requests, digest } = setup();
    const raw = requestFor(digest, T0);
    const first = requests.submit(raw, "a");
    const again = requests.submit(raw, "a");
    assert.equal(again.duplicate, true);
    assert.equal(again.requestDigest, first.requestDigest);
    assert.equal(requests.size, 1);
    // Another source posting the same request also adds nothing.
    assert.equal(requests.submit(raw, "b").duplicate, true);
    assert.equal(requests.size, 1);
  });

  void it("allows six requests per ten minutes and refuses the seventh", () => {
    const { clock, requests, quotes, digest } = setup();
    let digestNow = digest;
    for (let index = 0; index < 6; index += 1) {
      clock.seconds = T0 + index * 31;
      digestNow = refreshQuote(quotes, clock.seconds);
      requests.submit(requestFor(digestNow, clock.seconds), "a");
    }
    clock.seconds = T0 + 6 * 31;
    digestNow = refreshQuote(quotes, clock.seconds);
    refusedWith(
      () => requests.submit(requestFor(digestNow, clock.seconds), "a"),
      429,
    );
    // After the first acceptance leaves the ten-minute window, one more fits.
    clock.seconds = T0 + 601;
    digestNow = refreshQuote(quotes, clock.seconds);
    assert.doesNotThrow(() =>
      requests.submit(requestFor(digestNow, clock.seconds), "a"),
    );
  });

  void it("allows twenty requests per day and refuses the twenty-first", () => {
    const { clock, requests, quotes } = setup();
    for (let index = 0; index < 20; index += 1) {
      clock.seconds = T0 + index * 601;
      const digestNow = refreshQuote(quotes, clock.seconds);
      requests.submit(requestFor(digestNow, clock.seconds), "a");
    }
    clock.seconds = T0 + 20 * 601;
    const digestNow = refreshQuote(quotes, clock.seconds);
    refusedWith(
      () => requests.submit(requestFor(digestNow, clock.seconds), "a"),
      429,
    );
    clock.seconds = T0 + 86_401;
    const later = refreshQuote(quotes, clock.seconds);
    assert.doesNotThrow(() =>
      requests.submit(requestFor(later, clock.seconds), "a"),
    );
  });

  void it("refuses a sponsored payout against a quote that does not sponsor", () => {
    const clock = new Clock(T0);
    const quotes = new QuoteTable({ now: clock.now });
    quotes.submit(
      ...submitArgs(quoteFor(key, T0, { sponsoredPayout: false }, 120)),
      "m",
    );
    const requests = new RequestTable({ now: clock.now, quotes });
    const digest = quotes.list()[0]?.quoteDigest ?? "";
    refusedWith(
      () =>
        requests.submit(requestFor(digest, T0, { payout: "sponsored" }), "a"),
      400,
    );
    assert.doesNotThrow(() =>
      requests.submit(requestFor(digest, T0, { payout: "self" }), "b"),
    );
  });

  void it("keeps a source at its daily limit refused after many other sources", () => {
    const { clock, quotes } = setup();
    const bounded = new RequestTable({
      now: clock.now,
      quotes,
      maxTrackedSources: 10,
    });
    for (let index = 0; index < 20; index += 1) {
      clock.seconds = T0 + index * 601;
      bounded.submit(
        requestFor(refreshQuote(quotes, clock.seconds), clock.seconds),
        "a",
      );
    }
    for (let index = 0; index < 40; index += 1) {
      clock.seconds += 31;
      bounded.submit(
        requestFor(refreshQuote(quotes, clock.seconds), clock.seconds),
        `other${String(index)}`,
      );
    }
    clock.seconds += 31;
    refusedWith(
      () =>
        bounded.submit(
          requestFor(refreshQuote(quotes, clock.seconds), clock.seconds),
          "a",
        ),
      429,
    );
  });

  void it("bounds the table at 32 pending requests", () => {
    const { clock, requests, digest } = setup();
    for (let index = 0; index < MAX_PENDING_REQUESTS; index += 1) {
      requests.submit(
        requestFor(digest, T0, {
          nonce: `0x${index.toString(16).padStart(64, "0")}`,
        }),
        `src${String(index)}`,
      );
    }
    assert.equal(requests.size, MAX_PENDING_REQUESTS);
    refusedWith(
      () =>
        requests.submit(
          requestFor(digest, T0, { nonce: `0x${"ee".repeat(32)}` }),
          "late",
        ),
      503,
    );
    clock.seconds = T0 + 30;
    assert.equal(requests.size, 0);
  });
});

function refreshQuote(quotes: QuoteTable, now: number): string {
  quotes.submit(...submitArgs(quoteFor(key, now, {}, 120)), "maker");
  return quotes.list()[0]?.quoteDigest ?? "";
}
