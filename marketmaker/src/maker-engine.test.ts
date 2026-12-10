// The maker lifecycle on the injected seam: one ladder swap from posting to
// settlement, with real proofs, real JSON-RPC over in-memory HTLCs and the real
// state file. It pins the engine that request mode builds on: if the move out
// of index.ts changed a decision, this swap does not finish.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { encodeClaim, encodeLock, SwapStatus, getSwapState } from "./htlc.js";
import {
  TAKER_ETH,
  makerHarness,
  propose,
  randomBytes32,
  type MakerHarness,
} from "./maker-test-harness.js";

/** Drive one eth->qrl ladder swap to the point where the next tick sponsors
 * the taker's ETH claim. Returns the hashlock. */
async function toSponsorTick(h: MakerHarness): Promise<string> {
  await h.engine.tick();
  const row = [...h.book.orders.values()].find(
    (r) => r.signed.order.direction === "eth->qrl",
  );
  assert.ok(row !== undefined);
  h.book.addIntent(
    row.id,
    h.taker.signFillIntentV1({
      order: row.signed,
      orderDigest: row.digest,
      takerEthAccount: TAKER_ETH,
      releaseSecret: randomBytes32(),
      issuedAt: h.now,
    }),
  );
  await h.engine.tick();
  const fill = h.book.orders.get(row.id)?.fill;
  assert.ok(fill !== null && fill !== undefined);
  h.advance(2);
  await h.engine.tick();
  h.mine();
  await h.takerSenders.qrl.send(
    encodeLock(
      "qrl",
      fill.fill.hashlock,
      h.maker.address,
      fill.fill.responderTimeout,
    ),
    BigInt(row.signed.order.toAmount),
  );
  h.mine();
  await h.engine.tick(); // claims the QRL leg, revealing the secret
  h.mine();
  return fill.fill.hashlock;
}

async function settleLadderSwap(h: MakerHarness): Promise<void> {
  await h.engine.tick(); // posts one rung per direction
  const row = [...h.book.orders.values()].find(
    (r) => r.signed.order.direction === "eth->qrl",
  );
  assert.ok(row !== undefined, "the ladder posted an eth->qrl order");
  const proposal = h.taker.signFillIntentV1({
    order: row.signed,
    orderDigest: row.digest,
    takerEthAccount: TAKER_ETH,
    releaseSecret: randomBytes32(),
    issuedAt: h.now,
  });
  h.book.addIntent(row.id, proposal);
  await h.engine.tick(); // selects the proposal and publishes the fill
  const filled = h.book.orders.get(row.id);
  assert.ok(filled !== undefined);
  assert.equal(filled.status, "locking");
  const fill = filled.fill;
  assert.ok(fill !== null);

  h.advance(2);
  await h.engine.tick(); // locks the ETH leg
  h.mine();
  const lockedEth = await getSwapState(h.legRpc.eth, fill.fill.hashlock);
  assert.equal(lockedEth.status, SwapStatus.Open);

  // The taker escrows the QRL the order asks for, inside the responder window.
  await h.takerSenders.qrl.send(
    encodeLock(
      "qrl",
      fill.fill.hashlock,
      h.maker.address,
      fill.fill.responderTimeout,
    ),
    BigInt(row.signed.order.toAmount),
  );
  h.mine();
  await h.engine.tick(); // claims the taker's QRL, which reveals the secret
  h.mine();
  const claimed = await getSwapState(h.legRpc.qrl, fill.fill.hashlock);
  assert.equal(claimed.status, SwapStatus.Claimed);
  await h.engine.tick(); // sponsors the taker's ETH claim
  h.mine();
  const paid = await getSwapState(h.legRpc.eth, fill.fill.hashlock);
  assert.equal(paid.status, SwapStatus.Claimed);
  await h.engine.tick(); // both legs settled: the record is retired
  assert.equal(
    h.state.all().some((o) => o.id === row.id),
    false,
    "the finished swap leaves the state",
  );
}

void describe("maker engine on the injected seam", () => {
  void it("runs a ladder swap from posting to settlement", async () => {
    const h = await makerHarness();
    try {
      await settleLadderSwap(h);
    } finally {
      await h.close();
    }
  });

  void it("logs a sponsored claim the taker beat as not needed, not as a failure", async () => {
    const h = await makerHarness();
    try {
      const hashlock = await toSponsorTick(h);
      const preimage = h.state
        .all()
        .find((o) => o.hashlock === hashlock)?.preimage;
      assert.ok(typeof preimage === "string");
      // The race seen on Base Sepolia: the preflight passes, then the taker's
      // own claim lands before the maker's transaction is accepted.
      const eth = h.makerSenders.eth;
      const realSend = eth.send.bind(eth);
      eth.send = async () => {
        await h.takerSenders.eth.send(
          encodeClaim("eth", hashlock, preimage),
          0n,
          undefined,
          { settlement: true },
        );
        h.mine();
        throw new Error("nonce too low");
      };
      await h.engine.tick();
      eth.send = realSend;
      const paid = await getSwapState(h.legRpc.eth, hashlock);
      assert.equal(paid.status, SwapStatus.Claimed);
      assert.ok(
        h.logs.some((l) =>
          l.includes(
            "sponsored claim not needed: the eth leg is already claimed",
          ),
        ),
        h.logs.join("\n"),
      );
      assert.equal(
        h.logs.some((l) => l.includes("sponsored claim skipped")),
        false,
      );
    } finally {
      await h.close();
    }
  });

  void it("names no claimer when the maker's own claim was mined after a failed wait", async () => {
    const h = await makerHarness();
    try {
      const hashlock = await toSponsorTick(h);
      // The maker's claim is broadcast and mined, but the receipt wait times
      // out first, so the send still throws.
      const eth = h.makerSenders.eth;
      const realSend = eth.send.bind(eth);
      eth.send = async (...args: Parameters<typeof realSend>) => {
        await realSend(...args);
        h.mine();
        throw new Error("timeout waiting for the receipt");
      };
      await h.engine.tick();
      eth.send = realSend;
      const paid = await getSwapState(h.legRpc.eth, hashlock);
      assert.equal(paid.status, SwapStatus.Claimed);
      assert.ok(
        h.logs.some((l) =>
          l.includes(
            "sponsored claim not needed: the eth leg is already claimed",
          ),
        ),
        h.logs.join("\n"),
      );
      assert.equal(
        h.logs.some((l) => l.includes("the taker claimed")),
        false,
      );
    } finally {
      await h.close();
    }
  });

  void it("still logs a sponsored claim that genuinely failed as skipped", async () => {
    const h = await makerHarness();
    try {
      const hashlock = await toSponsorTick(h);
      const eth = h.makerSenders.eth;
      const realSend = eth.send.bind(eth);
      eth.send = () => Promise.reject(new Error("rpc down"));
      await h.engine.tick();
      eth.send = realSend;
      const open = await getSwapState(h.legRpc.eth, hashlock);
      assert.equal(open.status, SwapStatus.Open);
      assert.ok(
        h.logs.some((l) =>
          l.includes("sponsored claim skipped: eth claim submission failed"),
        ),
        h.logs.join("\n"),
      );
    } finally {
      await h.close();
    }
  });
});

// --- early replacement of a rung before its signed expiry -------------------

interface Rung {
  id: string;
  direction: string;
  level: number;
  expiresAt: number;
}

function rungs(h: MakerHarness): Rung[] {
  return h.state.all().map((o) => {
    const expiresAt = o.protocol?.orderAuth.expiresAt;
    assert.ok(expiresAt !== undefined, "a ladder rung carries a signed order");
    return { id: o.id, direction: o.direction, level: o.level, expiresAt };
  });
}

/** The one stored rung of a direction and level that is open on the book. */
function openRung(h: MakerHarness, direction: string, level: number): Rung {
  const open = rungs(h).filter(
    (r) =>
      r.direction === direction &&
      r.level === level &&
      h.book.orders.get(r.id)?.status === "open",
  );
  assert.equal(open.length, 1, `one open ${direction} rung at level ${level}`);
  const [rung] = open;
  assert.ok(rung !== undefined);
  return rung;
}

/** Every open book row is a stored rung, and each direction and level holds
 *  at most one of them. */
function assertOneListingPerLevel(h: MakerHarness, expected: number): void {
  const stored = new Map(h.state.all().map((o) => [o.id, o]));
  const levels = new Set<string>();
  let open = 0;
  for (const row of h.book.orders.values()) {
    if (row.status !== "open") continue;
    open += 1;
    const managed = stored.get(row.id);
    assert.ok(managed !== undefined, `open row ${row.id} has no stored rung`);
    const key = `${managed.direction} level ${managed.level}`;
    assert.equal(levels.has(key), false, `two open rows for ${key}`);
    levels.add(key);
  }
  assert.equal(open, expected, "open rows on the book");
}

const createCalls = (h: MakerHarness): number =>
  h.book.calls.filter((c) => c.method === "POST" && c.path === "/orders/signed")
    .length;

/** Level 0 in both directions, then level 1 one tick later, as a fresh
 *  ladder fills up: four rungs whose expiries are one tick apart. */
async function postLadder(h: MakerHarness): Promise<Rung[]> {
  await h.engine.tick();
  h.advance(15);
  await h.engine.tick();
  const posted = rungs(h);
  assert.equal(posted.length, 4);
  assertOneListingPerLevel(h, 4);
  return posted;
}

void describe("maker engine replaces a rung before its signed expiry", () => {
  void it("keeps an idle rung at the lead plus one tick and replaces it one second later", async () => {
    const h = await makerHarness();
    try {
      assert.equal(h.cfg.orderRefreshLeadS, 90);
      assert.equal(h.cfg.tickMs, 15_000);
      const posted = await postLadder(h);
      const level0 = posted.filter((r) => r.level === 0);
      const level1 = posted.filter((r) => r.level === 1);
      const expiresAt = level0[0]?.expiresAt ?? 0;

      h.advance(expiresAt - h.now - 105);
      await h.engine.tick();
      assert.deepEqual(
        rungs(h).map((r) => r.id),
        posted.map((r) => r.id),
        "105 s left: every rung stays",
      );

      h.advance(1);
      await h.engine.tick();
      for (const old of level0) {
        const row = h.book.orders.get(old.id);
        assert.ok(row !== undefined);
        assert.equal(row.status, "cancelled");
        assert.ok(row.cancel !== null, "withdrawn with a signed cancellation");
        assert.ok(
          h.logs.some((l) =>
            l.includes(
              `order ${old.id.slice(0, 8)} refreshed off the book with 104s`,
            ),
          ),
        );
        const fresh = openRung(h, old.direction, 0);
        assert.notEqual(fresh.id, old.id);
        assert.equal(fresh.expiresAt, h.now + h.cfg.orderLifetimeS);
      }
      // Level 1 was posted a tick later and still has 119 s left.
      for (const r of level1) {
        assert.equal(openRung(h, r.direction, 1).id, r.id);
      }
      assertOneListingPerLevel(h, 4);
      assert.equal(h.state.all().length, 4);
    } finally {
      await h.close();
    }
  });

  void it("serves a proposal that arrived before the refresh tick and replaces only the idle rung", async () => {
    const h = await makerHarness();
    try {
      const posted = await postLadder(h);
      const ask = posted.find(
        (r) => r.direction === "eth->qrl" && r.level === 0,
      );
      const bid = posted.find(
        (r) => r.direction === "qrl->eth" && r.level === 0,
      );
      assert.ok(ask !== undefined && bid !== undefined);

      // The taker clicks with 110 s left; the next tick runs with 95 s left,
      // below the 90 s lead plus the 15 s tick.
      h.advance(ask.expiresAt - h.now - 110);
      await h.engine.tick();
      propose(h, ask.id);
      h.advance(15);
      await h.engine.tick();

      const taken = h.book.orders.get(ask.id);
      assert.ok(taken !== undefined);
      assert.equal(taken.status, "locking");
      assert.equal(taken.cancel, null);
      const stored = h.state.all().find((o) => o.id === ask.id);
      assert.equal(stored?.protocol?.cancelProof, undefined);
      // The taker gets the rung's remaining 95 s to respond.
      assert.equal(stored?.protocol?.fillProof?.auth.expiresAt, ask.expiresAt);
      assert.equal(
        h.logs.some((l) => l.includes("expiry is too near")),
        false,
      );

      // The idle rung of the other direction was replaced in the same tick.
      assert.equal(h.book.orders.get(bid.id)?.status, "cancelled");
      assert.notEqual(openRung(h, "qrl->eth", 0).id, bid.id);
    } finally {
      await h.close();
    }
  });

  void it("fills a proposal that arrives right after a refresh on the fresh rung", async () => {
    const h = await makerHarness();
    try {
      await h.engine.tick();
      const old = openRung(h, "eth->qrl", 0);
      h.advance(old.expiresAt - h.now - 89);
      await h.engine.tick();
      const fresh = openRung(h, "eth->qrl", 0);
      assert.notEqual(fresh.id, old.id);

      h.advance(1);
      propose(h, fresh.id);
      await h.engine.tick();

      const taken = h.book.orders.get(fresh.id);
      assert.equal(taken?.status, "locking");
      const stored = h.state.all().find((o) => o.id === fresh.id);
      // The fresh rung's whole remaining life is the response window.
      assert.equal(
        stored?.protocol?.fillProof?.auth.expiresAt,
        fresh.expiresAt,
      );
      assert.equal(h.book.orders.get(old.id)?.fill, null);
      assert.equal(h.book.orders.get(old.id)?.status, "cancelled");
    } finally {
      await h.close();
    }
  });

  void it("keeps one listing per direction and level and counts every signed order across a refresh", async () => {
    const h = await makerHarness();
    try {
      const posted = await postLadder(h);
      const level0 = posted.filter((r) => r.level === 0);
      const retained = h.state.retainedAdmissionCount(h.now);
      assert.equal(retained, 4);

      h.advance((level0[0]?.expiresAt ?? 0) - h.now - 104);
      const callsBefore = h.book.calls.length;
      const createsBefore = createCalls(h);
      await h.engine.tick();

      // Both withdrawals reached the book before either replacement.
      const calls = h.book.calls.slice(callsBefore);
      const cancels = calls.flatMap((c, i) =>
        c.path.endsWith("/cancel/signed") ? [i] : [],
      );
      const creates = calls.flatMap((c, i) =>
        c.method === "POST" && c.path === "/orders/signed" ? [i] : [],
      );
      assert.equal(cancels.length, 2);
      assert.equal(creates.length, 2);
      assert.ok(Math.max(...cancels) < Math.min(...creates));
      assert.equal(createCalls(h), createsBefore + 2);

      assertOneListingPerLevel(h, 4);
      assert.equal(h.state.all().length, 4);
      // A withdrawn order stays retained until its signed expiry plus the
      // grace, and each replacement is one more signed order.
      assert.equal(h.state.retainedAdmissionCount(h.now), retained + 2);
      for (const old of level0) {
        assert.equal(h.state.knows(old.id, h.now), true);
      }

      // A proposal on a withdrawn order is never served.
      const old = level0[0];
      assert.ok(old !== undefined);
      propose(h, old.id);
      await h.engine.tick();
      assert.equal(h.book.orders.get(old.id)?.fill, null);
      assert.equal(h.book.orders.get(old.id)?.status, "cancelled");
      assertOneListingPerLevel(h, 4);
      assert.equal(createCalls(h), createsBefore + 2);
    } finally {
      await h.close();
    }
  });

  void it("keeps a rung whose refresh cancel fails and its level until the same cancel lands", async () => {
    const h = await makerHarness();
    try {
      const posted = await postLadder(h);
      const level0 = posted.filter((r) => r.level === 0);

      h.book.failCancel = true;
      h.advance((level0[0]?.expiresAt ?? 0) - h.now - 104);
      const createsBefore = createCalls(h);
      await h.engine.tick();

      assert.equal(createCalls(h), createsBefore, "no rung posted beside it");
      assertOneListingPerLevel(h, 4);
      const proofs = level0.map((old) => {
        assert.equal(h.book.orders.get(old.id)?.status, "open");
        const proof = h.state.all().find((o) => o.id === old.id)
          ?.protocol?.cancelProof;
        assert.ok(proof !== undefined, "the signed cancellation is persisted");
        return proof;
      });
      assert.ok(h.logs.some((l) => l.includes("refresh cancel failed")));

      // One second later, while level 1 still has more than the lead plus
      // one tick left.
      h.book.failCancel = false;
      h.advance(1);
      await h.engine.tick();
      for (const [i, old] of level0.entries()) {
        const row = h.book.orders.get(old.id);
        assert.ok(row !== undefined);
        assert.equal(row.status, "cancelled");
        assert.deepEqual(row.cancel, proofs[i], "the persisted proof landed");
        assert.notEqual(openRung(h, old.direction, 0).id, old.id);
      }
      assert.equal(createCalls(h), createsBefore + 2);
      assertOneListingPerLevel(h, 4);
      assert.equal(h.state.all().length, 4);
    } finally {
      await h.close();
    }
  });

  // Staging, 10 Dec 2026: a rung posted at 08:22:41Z was taken at once by a
  // taker who loaded the page at 08:27:36Z, 295 s after the post, and the
  // maker cancelled it because its signed expiry was too near.
  void it("fills a take made 295 s after the post, the staging timeline", async () => {
    const h = await makerHarness();
    try {
      await h.engine.tick();
      const postedAt = h.now;
      while (h.now + 15 < postedAt + 295) {
        h.advance(15);
        await h.engine.tick();
      }
      h.advance(postedAt + 295 - h.now);
      const open = openRung(h, "eth->qrl", 0);
      propose(h, open.id);
      await h.engine.tick();

      assert.equal(h.book.orders.get(open.id)?.status, "locking");
      assert.equal(
        h.logs.some((l) => l.includes("expiry is too near")),
        false,
      );
    } finally {
      await h.close();
    }
  });

  // The timer skips a tick that falls while the previous one still runs, so a
  // proposal can wait two ticks. With the lead at its floor of 60 s plus one
  // tick, a rung kept at 75 s left would have 45 s at that tick.
  void it("fills a take served after a skipped tick with the lead at its floor", async () => {
    const h = await makerHarness({ env: { MM_ORDER_REFRESH_LEAD_S: "75" } });
    try {
      await h.engine.tick();
      const first = openRung(h, "eth->qrl", 0);
      h.advance(first.expiresAt - h.now - 75);
      await h.engine.tick();
      const open = openRung(h, "eth->qrl", 0);
      propose(h, open.id);
      h.advance((2 * h.cfg.tickMs) / 1000);
      await h.engine.tick();

      assert.equal(h.book.orders.get(open.id)?.status, "locking");
      assert.equal(
        h.logs.some((l) => l.includes("expiry is too near")),
        false,
      );
    } finally {
      await h.close();
    }
  });

  void it("drops a withdrawn rung whose cancellation never landed once it expired and the book dropped its row", async () => {
    const h = await makerHarness();
    try {
      await h.engine.tick();
      const level0 = rungs(h);
      assert.equal(level0.length, 2);
      const expiresAt = level0[0]?.expiresAt ?? 0;
      h.book.failCancel = true;
      h.advance(expiresAt - h.now - 89);
      await h.engine.tick();
      for (const old of level0) {
        const stored = h.state.all().find((o) => o.id === old.id);
        assert.ok(stored?.protocol?.cancelProof !== undefined);
      }

      // The book takes no cancellation until past the signed expiry, and
      // prunes the expired rows 300 s after it.
      h.advance(expiresAt + 301 - h.now);
      for (const old of level0) h.book.dropOrder(old.id);
      h.book.failCancel = false;
      await h.engine.tick();

      for (const old of level0) {
        assert.equal(
          h.state.all().some((o) => o.id === old.id),
          false,
        );
        assert.ok(
          h.logs.some((l) =>
            l.includes(
              `order ${old.id.slice(0, 8)} expired before its signed cancellation landed`,
            ),
          ),
        );
        assert.notEqual(openRung(h, old.direction, 0).id, old.id);
      }
    } finally {
      await h.close();
    }
  });

  void it("drops a withdrawn rung once the book refuses its cancellation as expired", async () => {
    const h = await makerHarness();
    try {
      await h.engine.tick();
      const level0 = rungs(h);
      assert.equal(level0.length, 2);
      const expiresAt = level0[0]?.expiresAt ?? 0;
      h.book.failCancel = true;
      h.advance(expiresAt - h.now - 89);
      await h.engine.tick();

      // The book is back one second after the signed expiry: it still lists
      // the row when read and refuses the cancellation as expired.
      h.book.failCancel = false;
      h.book.refuseExpiredCancel = true;
      h.advance(expiresAt + 1 - h.now);
      await h.engine.tick();

      for (const old of level0) {
        assert.equal(
          h.state.all().some((o) => o.id === old.id),
          false,
        );
        assert.equal(h.book.orders.get(old.id)?.cancel, null);
        assert.notEqual(openRung(h, old.direction, 0).id, old.id);
      }
      assert.equal(
        h.logs.some((l) => l.includes("referenced order is expired")),
        false,
        "the refusal ends the record without a tick error",
      );
    } finally {
      await h.close();
    }
  });

  void it("keeps an expired cancelled order that holds a selected proposal", async () => {
    const h = await makerHarness();
    try {
      await h.engine.tick();
      const order = openRung(h, "eth->qrl", 0);
      h.advance(order.expiresAt - h.now - 120);
      await h.engine.tick();
      propose(h, order.id);
      // Selected with 50 s left, too near the expiry to fill, and the
      // cancellation does not reach the book.
      h.advance(70);
      h.book.failCancel = true;
      await h.engine.tick();
      const held = h.state.all().find((o) => o.id === order.id);
      assert.ok(held?.protocol?.selectedIntent !== undefined);
      assert.ok(held.protocol.cancelProof !== undefined);

      h.advance(order.expiresAt + 301 - h.now);
      h.book.dropOrder(order.id);
      h.book.failCancel = false;
      await h.engine.tick();
      assert.ok(h.state.all().some((o) => o.id === order.id));
    } finally {
      await h.close();
    }
  });
});
