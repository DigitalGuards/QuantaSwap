// Refusals, restarts, the fill gate, the sponsor marker, the cooldown and the
// capital bound of the request mode, on the maker harness. Each test names
// what breaks it.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { encodeClaim, getSwapState, SwapStatus } from "./htlc.js";
import {
  OTHER_TAKER_ETH,
  OTHER_TAKER_SEED,
  TAKER_ETH,
  TAKER_SEED,
  answer,
  forgeIntent,
  makerHarness,
  orderIdOf,
  propose,
  randomBytes32,
  requestFor,
  takerLocks,
  toFill,
  type MakerHarness,
  type MakerHarnessOptions,
} from "./maker-test-harness.js";
import type { RefusalReason } from "./request-policy.js";
import { FakeLegSender } from "./taker-test-harness.js";

const ETH_01 = 10n ** 17n;
const ETH_001 = 10n ** 16n;

async function requestHarness(
  options: MakerHarnessOptions = {},
): Promise<MakerHarness> {
  const h = await makerHarness({ mode: "request", ...options });
  await h.engine.tick(); // the first tick publishes the quotes
  return h;
}

/** Post the request, poll once, and expect the refusal and no order. */
async function expectRefused(
  h: MakerHarness,
  request: ReturnType<typeof requestFor>,
  reason: RefusalReason,
): Promise<void> {
  const stored = h.state.all().length;
  const listed = h.book.orders.size;
  h.book.addRequest(request);
  await h.requestMaker?.poll();
  assert.ok(
    h.logs.includes(`request refused: ${reason}`),
    `expected refusal ${reason}, log: ${h.logs.join(" | ")}`,
  );
  assert.equal(h.state.all().length, stored, "nothing was signed or stored");
  assert.equal(h.book.orders.size, listed, "nothing reached the book");
}

void describe("request mode: each refusal reaches the log with nothing signed", () => {
  void it("quote-unknown: the digest names no quote this maker published", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(
        h,
        { ...request, quoteDigest: randomBytes32() },
        "quote-unknown",
      );
    } finally {
      await h.close();
    }
  });

  void it("asset-unknown: an asset this maker does not quote", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(h, { ...request, asset: "USDC" }, "asset-unknown");
    } finally {
      await h.close();
    }
  });

  void it("asset-mismatch: the request's asset is not the quote's", async () => {
    const h = await requestHarness({
      assets: ["ETH", "USDC"],
      usdFeed: true,
    });
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(h, { ...request, asset: "USDC" }, "asset-mismatch");
    } finally {
      await h.close();
    }
  });

  void it("outside-fit: one wei more than the price allows", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(
        h,
        {
          ...request,
          fromAmount: (BigInt(request.fromAmount) + 1n).toString(),
        },
        "outside-fit",
      );
    } finally {
      await h.close();
    }
  });

  void it("outside-limits: priced right but above the published maximum", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: 2n * ETH_01,
      });
      await expectRefused(h, request, "outside-limits");
    } finally {
      await h.close();
    }
  });

  void it("issued-at-skew: a request dated more than 30 s ahead of the maker's clock", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        issuedAt: h.now + 60,
      });
      await expectRefused(h, request, "issued-at-skew");
    } finally {
      await h.close();
    }
  });

  void it("request-expired: answered more than 30 s after it was issued", async () => {
    const h = await requestHarness();
    try {
      h.book.filterExpired = false;
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        issuedAt: h.now - 60,
      });
      await expectRefused(h, request, "request-expired");
    } finally {
      await h.close();
    }
  });

  void it("quote-expired: the named quote ended more than 30 s ago", async () => {
    const h = await requestHarness();
    try {
      h.book.filterExpired = false;
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        issuedAt: h.now + 110,
      });
      h.advance(125);
      await expectRefused(h, request, "quote-expired");
    } finally {
      await h.close();
    }
  });

  void it("taker-cooldown: the taker's QRL account is on the cooldown list", async () => {
    const h = await requestHarness();
    try {
      h.state.addCooldown(h.taker.address, h.now + 1_000);
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(h, request, "taker-cooldown");
    } finally {
      await h.close();
    }
  });

  void it("taker-in-flight: the taker already has a swap running with this maker", async () => {
    const h = await requestHarness();
    try {
      const first = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
      });
      await toFill(h, first);
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
      });
      await expectRefused(h, second, "taker-in-flight");
    } finally {
      await h.close();
    }
  });

  void it("requester-pay-balance: the requester cannot cover the amount to pay", async () => {
    const h = await requestHarness();
    try {
      h.balances.native.set(`eth:${TAKER_ETH}`, 1n);
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      await expectRefused(h, request, "requester-pay-balance");
    } finally {
      await h.close();
    }
  });

  void it("requester-fee-balance: paying leaves nothing for the network fee", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "eth->qrl",
        assetUnits: ETH_01,
      });
      h.balances.native.set(
        `qrl:${h.taker.address.toLowerCase()}`,
        BigInt(request.toAmount),
      );
      await expectRefused(h, request, "requester-fee-balance");
    } finally {
      await h.close();
    }
  });

  void it("requester-read-failed: a failed read signs nothing now and is read again on the next poll", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      h.balances.failNext = true;
      await expectRefused(h, request, "requester-read-failed");
      await h.requestMaker?.poll();
      assert.equal(h.book.orders.size, 1, "the retry found the balance");
    } finally {
      await h.close();
    }
  });

  void it("requester-read-failed is reported once per request however often it is polled", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      h.balances.failAll = true;
      h.book.addRequest(request);
      for (let i = 0; i < 10; i += 1) await h.requestMaker?.poll();
      assert.equal(
        h.logs.filter((l) => l === "request refused: requester-read-failed")
          .length,
        1,
      );
      assert.deepEqual(h.health.snapshot().requestMode?.lastRefusals, [
        "requester-read-failed",
      ]);
      // The retry goes on: when the read works the order is signed.
      h.balances.failAll = false;
      await h.requestMaker?.poll();
      assert.equal(h.book.orders.size, 1);
    } finally {
      await h.close();
    }
  });

  void it("sponsor-off: a sponsored payout while sponsoring is switched off", async () => {
    const h = await requestHarness({ env: { MM_SPONSOR_CLAIMS: "false" } });
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        payout: "sponsored",
      });
      await expectRefused(h, request, "sponsor-off");
    } finally {
      await h.close();
    }
  });

  void it("inflight-cap: a second signing while swaps in flight stand at the cap", async () => {
    const h = await requestHarness({ env: { MM_REQUEST_MAX_INFLIGHT: "1" } });
    try {
      await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      });
      await expectRefused(h, second, "inflight-cap");
    } finally {
      await h.close();
    }
  });

  void it("unanswered-cap: a request while the unanswered orders stand at the cap", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_MAX_UNANSWERED: "1" },
    });
    try {
      await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      });
      await expectRefused(h, second, "unanswered-cap");
    } finally {
      await h.close();
    }
  });

  void it("hour-budget: fills of the last hour plus this order pass the budget", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_ETH_HOUR_BUDGET: "0.15" },
    });
    try {
      // Both requests name the quote published before either fill.
      const first = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        taker: "otherTaker",
      });
      await toFill(h, first);
      await expectRefused(h, second, "hour-budget");
    } finally {
      await h.close();
    }
  });

  void it("day-budget: the swaps of the day are used up", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_DAY_MAX_SWAPS: "1" },
    });
    try {
      await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      });
      await expectRefused(h, second, "day-budget");
    } finally {
      await h.close();
    }
  });

  void it("retained-rows: the maker holds as many rows as it may", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_MAX_RETAINED_ROWS: "1" },
    });
    try {
      await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const second = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      });
      await expectRefused(h, second, "retained-rows");
    } finally {
      await h.close();
    }
  });

  void it("side-closed: the quote closed the side the request needs", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      // With no free ETH above the floor the sell side of the quote closes.
      const limits = h.cfg.requestMode?.assetLimits.get("ETH");
      assert.ok(limits !== undefined);
      limits.floor = 10n ** 30n;
      await h.engine.tick();
      const request = requestFor(h, {
        direction: "eth->qrl",
        assetUnits: ETH_001,
      });
      await expectRefused(h, request, "side-closed");
    } finally {
      await h.close();
    }
  });

  void it("sponsor-fee-reserve: the fee reserve does not cover another sponsored order", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
        payout: "sponsored",
      });
      assert.ok(h.cfg.requestMode !== null);
      h.cfg.requestMode.sponsorFeeQrlWei = 10n ** 30n;
      await expectRefused(h, request, "sponsor-fee-reserve");
    } finally {
      await h.close();
    }
  });

  void it("inventory: the QRL the order needs is not free above the floor", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      if (h.cfg.requestMode === null) throw new Error("not a request maker");
      h.cfg.requestMode.qrlFloorWei = 10n ** 30n;
      await expectRefused(h, request, "inventory");
    } finally {
      await h.close();
    }
  });

  void it("fee-reserve: the fee reserve is no longer intact", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      h.cfg.ethReserveWei = 10n ** 30n;
      await expectRefused(h, request, "fee-reserve");
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: one body per id, through every restart marker", () => {
  void it("restart after persist and before publish republishes the same bytes", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      h.book.failCreate = true;
      const orderId = await answer(h, request);
      assert.equal(h.book.orders.size, 0, "the book never saw it");
      const stored = h.state.all().find((o) => o.id === orderId);
      assert.ok(stored?.protocol !== undefined, "the proof is on disk");
      const digest = stored.protocol.orderDigest;
      h.book.failCreate = false;
      h.restart();
      await h.engine.tick();
      await h.requestMaker?.poll();
      assert.equal(h.book.createBodies.get(orderId)?.size, 1, "one body only");
      assert.equal(h.book.orders.get(orderId)?.digest, digest);
      assert.equal(
        h.state.all().filter((o) => o.id === orderId).length,
        1,
        "the request was not answered a second time",
      );
    } finally {
      await h.close();
    }
  });

  void it("restart after publish leaves the one order alone, whatever the request says again", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const orderId = await answer(h, request);
      const before = h.book.orders.get(orderId)?.digest;
      h.restart();
      await h.engine.tick();
      await h.requestMaker?.poll();
      assert.equal(h.book.createBodies.get(orderId)?.size, 1);
      assert.equal(h.book.orders.get(orderId)?.digest, before);
      assert.equal(h.state.all().length, 1);
    } finally {
      await h.close();
    }
  });

  void it("restart after a delete: the retained admission still blocks a second body", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const orderId = await answer(h, request);
      // The order leaves the state, as it does when it is cancelled or
      // settled; the admission history keeps its id.
      h.state.delete(orderId);
      h.restart();
      await h.requestMaker?.poll();
      assert.equal(h.state.all().length, 0, "no second order for that id");
      assert.equal(h.state.knows(orderId, h.now), true);
    } finally {
      await h.close();
    }
  });

  void it("restart after the fill keeps the fill, the budgets and finishes the swap", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const orderId = await toFill(h, request);
      const proof = h.state.all().find((o) => o.id === orderId)
        ?.protocol?.fillProof;
      assert.ok(proof !== undefined);
      assert.equal(h.state.fills().length, 1, "the fill is in the budget log");
      h.restart();
      assert.equal(h.state.fills().length, 1, "the budget log survived");
      h.advance(2);
      await h.engine.tick();
      h.mine();
      const after = h.state.all().find((o) => o.id === orderId)
        ?.protocol?.fillProof;
      assert.deepEqual(after, proof, "the fill proof is the same bytes");
      assert.equal(
        (await getSwapState(h.legRpc.qrl, proof.fill.hashlock)).status,
        SwapStatus.Open,
        "the lock went out after the restart",
      );
    } finally {
      await h.close();
    }
  });

  void it("restart after the lock does not lock a second time", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_01,
      });
      const orderId = await toFill(h, request);
      h.advance(2);
      await h.engine.tick();
      h.mine();
      const locks = (): number =>
        h.makerSenders.qrl.sent.filter((s) => s.value > 0n).length;
      assert.equal(locks(), 1);
      h.restart();
      h.advance(2);
      await h.engine.tick();
      h.mine();
      assert.equal(locks(), 1, "no second lock");
      const proof = h.state.all().find((o) => o.id === orderId)
        ?.protocol?.fillProof;
      assert.ok(proof !== undefined);
      await takerLocks(h, orderId);
      await h.engine.tick();
      h.mine();
      assert.equal(
        (await getSwapState(h.legRpc.eth, proof.fill.hashlock)).status,
        SwapStatus.Claimed,
        "the swap goes on to the claim",
      );
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: proposals", () => {
  void it("a proposal for another order's digest is not selected", async () => {
    const h = await requestHarness();
    try {
      const a = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const b = await answer(
        h,
        requestFor(h, {
          direction: "qrl->eth",
          assetUnits: ETH_001,
          taker: "otherTaker",
        }),
      );
      // The other taker's own proposal, replayed under the first order.
      propose(h, b, "otherTaker");
      const replayed = h.book.orders.get(b)?.intents[0];
      assert.ok(replayed !== undefined);
      h.book.addIntent(a, { intent: replayed.intent, auth: replayed.auth });
      h.book.orders.get(b)?.intents.pop();
      await h.engine.tick();
      assert.equal(h.book.orders.get(a)?.status, "open", "A was not filled");
      assert.equal(h.book.orders.get(b)?.status, "open");
    } finally {
      await h.close();
    }
  });

  void it("a proposal from accounts the order does not name is ignored, and the named taker is still served", async () => {
    const h = await requestHarness();
    try {
      const orderId = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      // First in line, validly signed, from the wrong QRL account.
      forgeIntent(h, orderId, {
        qrlSeed: OTHER_TAKER_SEED,
        qrl: h.otherTaker.address,
        eth: TAKER_ETH,
      });
      // The right QRL account with another Ethereum account.
      forgeIntent(h, orderId, {
        qrlSeed: TAKER_SEED,
        qrl: h.taker.address,
        eth: OTHER_TAKER_ETH,
      });
      await h.engine.tick();
      assert.equal(h.book.orders.get(orderId)?.status, "open", "not filled");
      assert.equal(
        h.state.all().find((o) => o.id === orderId)?.protocol?.selectedIntent,
        undefined,
        "nothing selected",
      );
      propose(h, orderId, "taker");
      await h.engine.tick();
      assert.equal(h.book.orders.get(orderId)?.status, "locking");
      assert.equal(
        h.book.orders.get(orderId)?.fill?.fill.takerQrlAccount,
        h.taker.address,
      );
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: one taker, one swap", () => {
  void it("a second order for an account that has a swap in flight is declined at the fill gate and cancelled", async () => {
    const h = await requestHarness();
    try {
      // Signing allows both: the first order is unanswered and so holds no slot.
      const first = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const second = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      propose(h, first, "taker");
      propose(h, second, "taker");
      await h.engine.tick();
      assert.equal(h.book.orders.get(first)?.status, "locking");
      assert.equal(h.book.orders.get(second)?.status, "cancelled");
      assert.ok(
        h.logs.some((l) => l.includes("proposal declined (taker-in-flight)")),
      );
      h.advance(2);
      await h.engine.tick();
      assert.equal(
        h.makerSenders.qrl.sent.filter((s) => s.value > 0n).length,
        1,
        "one lock at most",
      );
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: a failing quote post and a failing step", () => {
  void it("a plain error on one asset's quote leaves the other asset quoted and health marked", async () => {
    const h = await makerHarness({
      mode: "request",
      assets: ["ETH", "USDC"],
      usdFeed: true,
    });
    try {
      h.book.rejectQuoteFor = "ETH";
      await h.engine.tick();
      assert.deepEqual(
        h.book.quotes.map((q) => q.quote.asset),
        ["USDC"],
      );
      assert.notEqual(
        h.health.snapshot().requestMode?.lastQuoteAgeS ?? null,
        null,
      );
      assert.equal(
        h.logs.filter((l) => l.startsWith("quote for ETH failed")).length,
        1,
      );
      await h.engine.tick();
      assert.equal(
        h.logs.filter((l) => l.startsWith("quote for ETH failed")).length,
        1,
        "logged once per interval",
      );
    } finally {
      await h.close();
    }
  });

  void it("an error of the request step does not stop the tick", async () => {
    const h = await requestHarness();
    try {
      const maker = h.requestMaker;
      assert.ok(maker !== undefined);
      maker.step = () => Promise.reject(new Error("step broke"));
      await h.engine.tick();
      assert.ok(
        h.logs.some((l) => l.includes("request step error: step broke")),
      );
      assert.equal(h.health.snapshot().lastTickErrorCount, 1);
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: one fill proof per order", () => {
  void it("a second selection for an order that already holds a fill proof signs nothing", async () => {
    const h = await requestHarness();
    try {
      let signed = 0;
      const sign = h.maker.signFillV1.bind(h.maker);
      h.maker.signFillV1 = (...args) => {
        signed += 1;
        return sign(...args);
      };
      const orderId = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      propose(h, orderId, "taker");
      // The fill is signed and stored, but the book never receives it.
      h.book.failFill = true;
      await h.engine.tick();
      assert.equal(signed, 1);
      const proof = h.state.all().find((o) => o.id === orderId)
        ?.protocol?.fillProof;
      assert.ok(proof !== undefined);
      assert.equal(h.book.orders.get(orderId)?.status, "open");
      // Another proposal for the same order shows up while the row is open.
      propose(h, orderId, "taker");
      h.book.failFill = false;
      await h.engine.tick();
      assert.equal(signed, 1, "no second FillV1 was signed");
      assert.deepEqual(
        h.state.all().find((o) => o.id === orderId)?.protocol?.fillProof,
        proof,
      );
      assert.equal(
        h.book.orders.get(orderId)?.fill?.auth.signature,
        proof.auth.signature,
      );
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: the fill gate cancels a declined proposal", () => {
  async function twoOrders(
    h: MakerHarness,
  ): Promise<{ first: string; second: string }> {
    const first = await answer(
      h,
      requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
    );
    const second = await answer(
      h,
      requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      }),
    );
    return { first, second };
  }

  async function expectDeclined(
    h: MakerHarness,
    id: string,
    reason: string,
  ): Promise<void> {
    assert.ok(
      h.logs.some((l) => l.includes(`proposal declined (${reason})`)),
      `expected a decline for ${reason}, log: ${h.logs.join(" | ")}`,
    );
    assert.equal(h.book.orders.get(id)?.status, "cancelled");
    const stored = h.state.all().find((o) => o.id === id);
    assert.equal(stored?.protocol?.selectedIntent, undefined, "no selection");
    assert.ok(stored?.protocol?.cancelProof !== undefined, "a signed cancel");
    // A restart loads the file: a selection beside a cancel would not.
    h.restart();
    await h.engine.tick();
    assert.equal(
      h.state.all().some((o) => o.id === id),
      false,
    );
  }

  void it("inflight-cap: the second proposal is declined while the first swap runs", async () => {
    const h = await requestHarness({ env: { MM_REQUEST_MAX_INFLIGHT: "1" } });
    try {
      const { first, second } = await twoOrders(h);
      propose(h, first, "taker");
      await h.engine.tick();
      assert.equal(h.book.orders.get(first)?.status, "locking");
      propose(h, second, "otherTaker");
      await h.engine.tick();
      await expectDeclined(h, second, "inflight-cap");
      assert.equal(h.book.orders.get(first)?.status, "locking");
    } finally {
      await h.close();
    }
  });

  void it("order-life-short: a proposal with less than 300 s of order life left", async () => {
    const h = await requestHarness();
    try {
      const { first } = await twoOrders(h);
      h.advance(200);
      propose(h, first, "taker");
      await h.engine.tick();
      await expectDeclined(h, first, "order-life-short");
    } finally {
      await h.close();
    }
  });

  void it("day-budget: the budget used by the first fill declines the second", async () => {
    const h = await requestHarness({ env: { MM_REQUEST_DAY_MAX_SWAPS: "1" } });
    try {
      const { first, second } = await twoOrders(h);
      propose(h, first, "taker");
      await h.engine.tick();
      propose(h, second, "otherTaker");
      await h.engine.tick();
      await expectDeclined(h, second, "day-budget");
    } finally {
      await h.close();
    }
  });

  void it("hour-budget: a fill that would pass the hourly budget is declined", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_ETH_HOUR_BUDGET: "0.015" },
    });
    try {
      const { first, second } = await twoOrders(h);
      propose(h, first, "taker");
      await h.engine.tick();
      propose(h, second, "otherTaker");
      await h.engine.tick();
      await expectDeclined(h, second, "hour-budget");
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: capital at risk", () => {
  void it("a third proposal never funds a swap when two are in flight, whatever is unanswered", async () => {
    const h = await requestHarness({
      env: { MM_REQUEST_MAX_UNANSWERED: "6" },
    });
    try {
      const ids = [
        await answer(
          h,
          requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
        ),
        await answer(
          h,
          requestFor(h, {
            direction: "qrl->eth",
            assetUnits: ETH_001,
            taker: "otherTaker",
          }),
        ),
      ];
      // A third order for the first taker: its request was answered before
      // either swap started, so it is unanswered when the cap is reached.
      const third = await answer(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      propose(h, ids[0] ?? "", "taker");
      propose(h, ids[1] ?? "", "otherTaker");
      await h.engine.tick();
      propose(h, third, "taker");
      await h.engine.tick();
      h.advance(2);
      await h.engine.tick();
      h.mine();
      const locks = h.makerSenders.qrl.sent.filter((s) => s.value > 0n);
      assert.equal(locks.length, 2, "only the two filled swaps were funded");
      assert.equal(h.book.orders.get(third)?.status, "cancelled");
      const idle = locks.reduce((sum, s) => sum + s.value, 0n);
      const quote = h.book.quotes[0]?.quote;
      assert.ok(quote !== undefined);
      // The per-order cap, priced at the quote, times the in-flight cap.
      const perOrder =
        (BigInt(quote.maxBuyAssetUnits) * BigInt(quote.buyWeiPerUnit)) /
        10n ** 18n;
      assert.ok(idle <= 2n * perOrder, "idle capital within the bound");
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: the sponsor marker", () => {
  async function swapUntilClaimed(
    h: MakerHarness,
    payout: "sponsored" | "self",
  ): Promise<{ orderId: string; hashlock: string; preimage: string }> {
    const orderId = await toFill(
      h,
      requestFor(h, { direction: "eth->qrl", assetUnits: ETH_001, payout }),
    );
    const hashlock = h.book.orders.get(orderId)?.fill?.fill.hashlock ?? "";
    h.advance(2);
    await h.engine.tick();
    h.mine();
    await takerLocks(h, orderId);
    await h.engine.tick();
    h.mine();
    const claimed = await getSwapState(h.legRpc.qrl, hashlock);
    assert.equal(claimed.status, SwapStatus.Claimed);
    return { orderId, hashlock, preimage: claimed.preimage };
  }

  void it("a sponsored order is still paid out after a restart with the switch off", async () => {
    const h = await requestHarness();
    try {
      const { hashlock } = await swapUntilClaimed(h, "sponsored");
      h.cfg.sponsorClaims = false;
      h.restart();
      await h.engine.tick();
      h.mine();
      assert.equal(
        (await getSwapState(h.legRpc.eth, hashlock)).status,
        SwapStatus.Claimed,
        "the maker paid the taker's leg although the switch is off",
      );
    } finally {
      await h.close();
    }
  });

  void it("a self-paid order is not sponsored while the switch is on", async () => {
    const h = await requestHarness();
    try {
      const { hashlock } = await swapUntilClaimed(h, "self");
      assert.equal(h.cfg.sponsorClaims, true);
      await h.engine.tick();
      h.mine();
      assert.equal(
        (await getSwapState(h.legRpc.eth, hashlock)).status,
        SwapStatus.Open,
        "the taker's leg stays for the taker to collect",
      );
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: the cooldown", () => {
  void it("is written for a taker who never locked, survives a restart, and refuses that taker only", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const fill = h.book.orders.get(orderId)?.fill;
      assert.ok(fill !== null && fill !== undefined);
      h.advance(2);
      await h.engine.tick(); // the maker locks; the taker never does
      h.mine();
      h.advance(fill.fill.initiatorTimeout - h.now + 1);
      h.mine();
      await h.engine.tick(); // the maker refunds and notes the taker
      h.mine();
      assert.equal(
        h.state.cooldownAccounts(h.now).has(h.taker.address.toLowerCase()),
        true,
      );
      h.restart();
      assert.equal(
        h.state.cooldownAccounts(h.now).has(h.taker.address.toLowerCase()),
        true,
        "persisted",
      );
      // The long cooldown: the maker had locked, so it outlasts a day minus a minute.
      assert.equal(
        h.state
          .cooldownAccounts(h.now + 24 * 3600 - 60)
          .has(h.taker.address.toLowerCase()),
        true,
        "the long cooldown applies after the maker locked",
      );
      h.restart();
      await h.engine.tick(); // a fresh quote
      const again = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
      });
      await expectRefused(h, again, "taker-cooldown");
      const other = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: ETH_001,
        taker: "otherTaker",
      });
      const id = await answer(h, other);
      assert.equal(h.book.orders.has(id), true, "another taker is served");
    } finally {
      await h.close();
    }
  });

  void it("is written when the taker's proposal was filled and the taker walked away before the maker locked", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      assert.equal(
        h.state.fills().length,
        1,
        "the fill counts while it stands",
      );
      h.book.release(orderId);
      await h.engine.tick();
      assert.equal(
        h.state.fills().length,
        0,
        "an early release gives the fill's budget place back",
      );
      assert.equal(
        h.makerSenders.qrl.sent.filter((s) => s.value > 0n).length,
        0,
        "the maker never locked",
      );
      assert.equal(h.state.all().length, 0, "the record is gone");
      assert.equal(
        h.state.cooldownAccounts(h.now).has(h.taker.address.toLowerCase()),
        true,
      );
      // The short cooldown: the maker never locked, so ten minutes, after
      // which the same taker is served again.
      h.advance(599);
      assert.equal(
        h.state.cooldownAccounts(h.now).has(h.taker.address.toLowerCase()),
        true,
        "still refused just before ten minutes",
      );
      h.advance(2);
      assert.equal(
        h.state.cooldownAccounts(h.now).has(h.taker.address.toLowerCase()),
        false,
        "served again after ten minutes",
      );
    } finally {
      await h.close();
    }
  });

  void it("is not written when the maker was away past the fill's response window and the taker never released", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      h.advance(400);
      await h.engine.tick();
      assert.equal(
        h.makerSenders.qrl.sent.filter((s) => s.value > 0n).length,
        0,
        "no lock was sent",
      );
      assert.equal(
        h.state.all().some((o) => o.id === orderId),
        false,
        "the record is gone",
      );
      assert.equal(h.state.cooldownAccounts(h.now).size, 0);
    } finally {
      await h.close();
    }
  });

  void it("is not written for a release first seen after the fill's response window ended", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      h.advance(400);
      h.book.release(orderId);
      await h.engine.tick();
      assert.equal(
        h.state.all().some((o) => o.id === orderId),
        false,
      );
      assert.equal(h.state.cooldownAccounts(h.now).size, 0);
    } finally {
      await h.close();
    }
  });

  void it("is not written when the book simply lost the order before any lock", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      h.book.dropOrder(orderId);
      await h.engine.tick();
      assert.equal(h.state.cooldownAccounts(h.now).size, 0);
    } finally {
      await h.close();
    }
  });

  void it("is not written when the taker did lock", async () => {
    const h = await requestHarness();
    try {
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      h.advance(2);
      await h.engine.tick();
      h.mine();
      await takerLocks(h, orderId);
      await h.engine.tick();
      h.mine();
      const fill = h.book.orders.get(orderId)?.fill;
      assert.ok(fill !== null && fill !== undefined);
      const claimed = await getSwapState(h.legRpc.eth, fill.fill.hashlock);
      const taker = new FakeLegSender(h.taker.address, h.chains.qrl);
      await taker.send(
        encodeClaim("qrl", fill.fill.hashlock, claimed.preimage),
        0n,
      );
      h.mine();
      await h.engine.tick();
      assert.equal(h.state.cooldownAccounts(h.now).size, 0);
    } finally {
      await h.close();
    }
  });
});

void describe("request mode: health", () => {
  void it("reports counts and reason codes only", async () => {
    const h = await requestHarness();
    try {
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: 2n * ETH_01,
      });
      await expectRefused(h, request, "outside-limits");
      const snapshot = h.health.snapshot();
      assert.ok(snapshot.requestMode !== undefined);
      assert.deepEqual(snapshot.requestMode.lastRefusals, ["outside-limits"]);
      assert.equal(snapshot.requestMode.inFlight, 0);
      const text = JSON.stringify(snapshot);
      assert.equal(text.includes(h.taker.address), false, "no account");
      assert.equal(text.includes(orderIdOf(request)), false, "no order id");
      assert.equal(text.includes(OTHER_TAKER_ETH), false);
    } finally {
      await h.close();
    }
  });
});
