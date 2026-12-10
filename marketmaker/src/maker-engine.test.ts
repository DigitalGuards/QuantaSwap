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
