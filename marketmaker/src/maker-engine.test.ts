// The maker lifecycle on the injected seam: one ladder swap from posting to
// settlement, with real proofs, real JSON-RPC over in-memory HTLCs and the real
// state file. It pins the engine that request mode builds on: if the move out
// of index.ts changed a decision, this swap does not finish.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { encodeLock, SwapStatus, getSwapState } from "./htlc.js";
import {
  TAKER_ETH,
  makerHarness,
  randomBytes32,
  type MakerHarness,
} from "./maker-test-harness.js";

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
});
