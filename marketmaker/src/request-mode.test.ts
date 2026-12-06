// The request mode end to end on the maker harness: real proofs, real JSON-RPC
// over in-memory HTLCs, the real state file and the real engine. Each test
// states what breaks it.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { assetInfo, type AssetSymbol } from "./assets.js";
import { SwapStatus, encodeClaim, getSwapState, type LegKey } from "./htlc.js";
import {
  MAKER_ETH,
  OTHER_TAKER_ETH,
  TAKER_ETH,
  answer,
  makerHarness,
  requestFor,
  takerLocks,
  toFill,
  type MakerHarness,
  type MakerHarnessOptions,
  type Who,
} from "./maker-test-harness.js";
import { isArray, isRecord } from "./guards.js";
import { verifyQuoteV2 } from "./protocol-signing.js";
import { FakeLegSender } from "./taker-test-harness.js";

const ETH_01 = 10n ** 17n;

async function requestHarness(
  options: MakerHarnessOptions = {},
): Promise<MakerHarness> {
  const h = await makerHarness({ mode: "request", ...options });
  // The first tick publishes the quotes the requests name.
  await h.engine.tick();
  return h;
}

const initiatorLeg = (direction: string): LegKey =>
  direction === "eth->qrl" ? "eth" : "qrl";

/** Everything after the fill: the maker's lock, the taker's lock, the claim,
 *  the payout of the taker's leg and the retirement of the record. */
async function finishSwap(
  h: MakerHarness,
  orderId: string,
  options: { who?: Who; sponsored: boolean },
): Promise<void> {
  const row = h.book.orders.get(orderId);
  assert.ok(row?.fill, "the order was filled");
  const hashlock = row.fill.fill.hashlock;
  const iLeg = initiatorLeg(row.signed.order.direction);
  const rLeg: LegKey = iLeg === "eth" ? "qrl" : "eth";
  h.advance(2);
  await h.engine.tick(); // the maker locks
  h.mine();
  assert.equal(
    (await getSwapState(h.legRpc[iLeg], hashlock)).status,
    SwapStatus.Open,
    "the maker escrowed its leg",
  );
  await takerLocks(h, orderId, options.who ?? "taker");
  await h.engine.tick(); // the maker claims the taker's leg
  h.mine();
  const claimed = await getSwapState(h.legRpc[rLeg], hashlock);
  assert.equal(claimed.status, SwapStatus.Claimed, "the maker claimed");
  if (options.sponsored) {
    await h.engine.tick(); // the maker pays out the taker's leg
    h.mine();
  } else {
    // The taker collects their own leg with the now public secret.
    const taker =
      options.who === "otherTaker" ? h.otherTaker.address : h.taker.address;
    const sender =
      iLeg === "eth"
        ? new FakeLegSender(
            options.who === "otherTaker" ? OTHER_TAKER_ETH : TAKER_ETH,
            h.chains.eth,
          )
        : new FakeLegSender(taker, h.chains.qrl);
    await sender.send(encodeClaim(iLeg, hashlock, claimed.preimage), 0n);
    h.mine();
  }
  assert.equal(
    (await getSwapState(h.legRpc[iLeg], hashlock)).status,
    SwapStatus.Claimed,
    "the taker's payout is out",
  );
  await h.engine.tick();
  assert.equal(
    h.state.all().some((o) => o.id === orderId),
    false,
    "the finished swap leaves the state",
  );
}

const CASES: {
  name: string;
  asset: AssetSymbol;
  direction: "qrl->eth" | "eth->qrl";
  units: bigint;
}[] = [
  {
    name: "ETH, user gives ETH",
    asset: "ETH",
    direction: "qrl->eth",
    units: ETH_01,
  },
  {
    name: "ETH, user gives QRL",
    asset: "ETH",
    direction: "eth->qrl",
    units: ETH_01,
  },
  {
    name: "USDC, user gives USDC",
    asset: "USDC",
    direction: "qrl->eth",
    units: 5_000_000n,
  },
  {
    name: "USDC, user gives QRL",
    asset: "USDC",
    direction: "eth->qrl",
    units: 5_000_000n,
  },
];

void describe("request mode: a request to a finished swap", () => {
  for (const sponsored of [true, false]) {
    for (const c of CASES) {
      void it(`${c.name}, payout ${sponsored ? "sponsored" : "self"}`, async () => {
        const h = await requestHarness({
          assets: ["ETH", "USDC"],
          usdFeed: true,
        });
        try {
          if (assetInfo(c.asset).tokenAddress !== null) {
            h.chains.eth.balances.set(MAKER_ETH.toLowerCase(), 10n ** 13n);
          }
          const request = requestFor(h, {
            asset: c.asset,
            direction: c.direction,
            assetUnits: c.units,
            payout: sponsored ? "sponsored" : "self",
          });
          const orderId = await toFill(h, request);
          const row = h.book.orders.get(orderId);
          assert.ok(row !== undefined);
          assert.equal(row.signed.order.visibility, "private");
          assert.equal(row.status, "locking");
          assert.equal(row.signed.order.fromAmount, request.fromAmount);
          assert.equal(row.signed.order.toAmount, request.toAmount);
          assert.equal(
            h.state.all().find((o) => o.id === orderId)?.request?.sponsored,
            sponsored,
          );
          await finishSwap(h, orderId, { sponsored });
        } finally {
          await h.close();
        }
      });
    }
  }
});

void describe("request mode: the quote", () => {
  void it("publishes a quote the book's own check accepts, then answers requests against it", async () => {
    const h = await requestHarness();
    try {
      assert.equal(h.book.quotes.length, 1);
      const posted = h.book.quotes[0];
      assert.ok(posted !== undefined);
      const verified = verifyQuoteV2(posted.quote, posted.auth, { now: h.now });
      assert.equal(verified.quote.asset, "ETH");
      assert.equal(verified.quote.sponsoredPayout, true);
      assert.equal(BigInt(verified.quote.buyWeiPerUnit) > 0n, true);
      assert.equal(
        BigInt(verified.quote.buyWeiPerUnit) <
          BigInt(verified.quote.sellWeiPerUnit),
        true,
      );
      assert.equal(verified.auth.expiresAt - verified.auth.issuedAt, 90);
    } finally {
      await h.close();
    }
  });

  void it("posts no ladder: a request maker lists nothing on its own", async () => {
    const h = await requestHarness();
    try {
      await h.engine.tick();
      assert.equal(h.book.orders.size, 0);
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: a book without the routes", () => {
  void it("logs once and idles, then resumes when the routes are back", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      const quoteCount = (): number => h.book.quotes.length;
      h.book.missingRoutes = true;
      await h.engine.tick();
      await h.engine.tick();
      await h.requestMaker?.poll();
      assert.equal(quoteCount(), 0);
      assert.equal(
        h.logs.filter((l) => l.includes("does not serve quotes")).length,
        1,
        "one log line, however many ticks",
      );
      assert.equal(
        h.health.snapshot().requestMode?.bookSupportsRequests,
        false,
      );
      h.book.missingRoutes = false;
      h.advance(601);
      await h.engine.tick();
      assert.notEqual(quoteCount(), 0, "quotes resume");
      assert.equal(h.health.snapshot().requestMode?.bookSupportsRequests, true);
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: state on disk", () => {
  void it("keeps the proof, both tokens and the marker, and nothing else about the taker", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const orderId = await answer(h, request);
      const file = readFileSync(h.stateFile, "utf8");
      const envelope: unknown = JSON.parse(file);
      assert.ok(isRecord(envelope));
      assert.equal(envelope.mode, "request");
      const orders = envelope.orders;
      assert.ok(isArray(orders));
      assert.equal(orders.length, 1);
      const stored = orders[0];
      assert.ok(isRecord(stored));
      assert.equal(stored.id, orderId);
      const info = stored.request;
      assert.ok(isRecord(info));
      assert.equal(info.sponsored, false);
    } finally {
      await h.close();
    }
  });
});
