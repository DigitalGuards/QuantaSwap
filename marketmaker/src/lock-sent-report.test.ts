// The maker's broadcast-lock report. The initiator lock hands its hash to the
// book as soon as the node holds the transaction, so the taker's page can link
// it during the minute before the block that includes it. No other send
// reports anything, and the post is best effort: a book that refuses it or is
// down changes nothing for the swap.

import { strict as assert } from "node:assert";
import { setImmediate as settle } from "node:timers/promises";
import { describe, it } from "node:test";
import { assetInfo } from "./assets.js";
import {
  SwapStatus,
  encodeApprove,
  encodeClaim,
  encodeLock,
  encodeLockToken,
  encodeRefund,
  getSwapState,
  type LegKey,
} from "./htlc.js";
import {
  MAKER_ETH,
  TAKER_ETH,
  makerHarness,
  randomBytes32,
  requestFor,
  takerLocks,
  toFill,
  type MakerHarness,
} from "./maker-test-harness.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import type { FakeSentRecord } from "./taker-test-harness.js";

const H = `0x${"11".repeat(32)}`;
const ETH_001 = 10n ** 16n;
const selectorOf = (data: string): string => data.slice(0, 10);

/** Every lock calldata the maker can send, by selector. */
function lockSelectors(h: MakerHarness): Set<string> {
  const usdc = assetInfo("USDC").tokenAddress;
  assert.ok(usdc !== null);
  return new Set([
    selectorOf(encodeLock("eth", H, TAKER_ETH, 1)),
    selectorOf(encodeLock("qrl", H, h.taker.address, 1)),
    selectorOf(encodeLockToken(H, TAKER_ETH, usdc, 1n, 1)),
  ]);
}

const allSends = (h: MakerHarness): FakeSentRecord[] => [
  ...h.makerSenders.eth.sent,
  ...h.makerSenders.qrl.sent,
];

/** Only lock sends carry a callback, and each of them got one. */
function assertOnlyLocksReport(h: MakerHarness): void {
  const locks = lockSelectors(h);
  for (const sent of allSends(h)) {
    assert.equal(
      sent.reported !== undefined,
      locks.has(selectorOf(sent.data)),
      `send ${selectorOf(sent.data)} ${sent.reported === undefined ? "did not report" : "reported"}`,
    );
  }
}

const reportFailures = (h: MakerHarness): string[] =>
  h.logs.filter((line) => line.includes("lock not reported to the book"));

/** One eth->qrl ladder swap from posting to settlement. Returns the order. */
async function settleLadderSwap(
  h: MakerHarness,
): Promise<{ orderId: string; makerToken: string }> {
  await h.engine.tick(); // posts one rung per direction
  const row = [...h.book.orders.values()].find(
    (r) => r.signed.order.direction === "eth->qrl",
  );
  assert.ok(row !== undefined, "the ladder posted an eth->qrl order");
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
  await h.engine.tick(); // selects the proposal and publishes the fill
  const fill = h.book.orders.get(row.id)?.fill;
  assert.ok(fill !== null && fill !== undefined);
  h.advance(2);
  await h.engine.tick(); // locks the ETH leg
  h.mine();
  await settle();
  assert.equal(
    (await getSwapState(h.legRpc.eth, fill.fill.hashlock)).status,
    SwapStatus.Open,
  );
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
  await h.engine.tick(); // sponsors the taker's ETH claim
  h.mine();
  assert.equal(
    (await getSwapState(h.legRpc.eth, fill.fill.hashlock)).status,
    SwapStatus.Claimed,
  );
  await h.engine.tick(); // both legs settled: the record is retired
  await settle();
  assert.equal(
    h.state.all().some((o) => o.id === row.id),
    false,
    "the finished swap leaves the state",
  );
  return { orderId: row.id, makerToken: row.makerToken };
}

/** The lock sends of one leg, by selector. */
function lockSendsOn(h: MakerHarness, leg: LegKey): FakeSentRecord[] {
  const locks = lockSelectors(h);
  return h.makerSenders[leg].sent.filter((sent) =>
    locks.has(selectorOf(sent.data)),
  );
}

void describe("maker reports its broadcast initiator lock to the book", () => {
  void it("reports a ladder swap's native ETH lock once and nothing else", async () => {
    const h = await makerHarness();
    try {
      const { orderId, makerToken } = await settleLadderSwap(h);
      const [lock, ...moreLocks] = lockSendsOn(h, "eth");
      assert.ok(lock !== undefined && moreLocks.length === 0);
      assert.ok(lock.reported !== undefined, "the lock handed out its hash");
      assert.match(lock.reported, /^0x[0-9a-f]{64}$/);
      assert.deepEqual(h.book.lockSentPosts, [
        {
          orderId,
          body: { leg: "eth", txHash: lock.reported, token: makerToken },
          headerToken: makerToken,
        },
      ]);
      // The claim of the taker's QRL and the sponsored ETH claim report
      // nothing.
      const claims = allSends(h).filter(
        (sent) =>
          selectorOf(sent.data) === selectorOf(encodeClaim("eth", H, H)) ||
          selectorOf(sent.data) === selectorOf(encodeClaim("qrl", H, H)),
      );
      assert.equal(claims.length, 2);
      assertOnlyLocksReport(h);
      assert.deepEqual(reportFailures(h), []);
    } finally {
      await h.close();
    }
  });

  void it("reports a made-to-size order's QRL lock with its 64-byte hash", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick(); // publishes the quotes
      const orderId = await toFill(
        h,
        requestFor(h, { direction: "qrl->eth", assetUnits: ETH_001 }),
      );
      const row = h.book.orders.get(orderId);
      assert.ok(row !== undefined);
      assert.equal(row.signed.order.visibility, "private");
      h.advance(2);
      await h.engine.tick(); // the maker locks the QRL leg
      h.mine();
      await settle();
      const [lock, ...moreLocks] = lockSendsOn(h, "qrl");
      assert.ok(lock !== undefined && moreLocks.length === 0);
      assert.ok(lock.reported !== undefined);
      assert.match(lock.reported, /^0x[0-9a-f]{128}$/);
      assert.deepEqual(h.book.lockSentPosts, [
        {
          orderId,
          body: { leg: "qrl", txHash: lock.reported, token: row.makerToken },
          headerToken: row.makerToken,
        },
      ]);
      // The swap goes on to the maker's claim, which reports nothing.
      await takerLocks(h, orderId);
      await h.engine.tick();
      h.mine();
      await settle();
      const proof = row.fill;
      assert.ok(proof !== null);
      assert.equal(
        (await getSwapState(h.legRpc.eth, proof.fill.hashlock)).status,
        SwapStatus.Claimed,
      );
      assert.equal(h.book.lockSentPosts.length, 1);
      assertOnlyLocksReport(h);
      assert.deepEqual(reportFailures(h), []);
    } finally {
      await h.close();
    }
  });

  void it("reports a token lock and none of the approvals before it", async () => {
    const h = await makerHarness({
      mode: "request",
      assets: ["ETH", "USDC"],
      usdFeed: true,
    });
    try {
      const usdc = assetInfo("USDC").tokenAddress;
      assert.ok(usdc !== null);
      h.chains.eth.balances.set(MAKER_ETH.toLowerCase(), 10n ** 12n);
      await h.engine.tick(); // publishes the quotes
      const orderId = await toFill(
        h,
        requestFor(h, {
          asset: "USDC",
          direction: "eth->qrl",
          assetUnits: 5n * 10n ** 6n,
        }),
      );
      const row = h.book.orders.get(orderId);
      assert.ok(row !== undefined && row.fill !== null, h.logs.join(" | "));
      h.advance(2);
      await h.engine.tick(); // approves exactly the amount, then locks
      h.mine();
      await settle();
      const approvals = h.makerSenders.eth.sent.filter(
        (sent) =>
          selectorOf(sent.data) ===
          selectorOf(encodeApprove(protocolV2Config.ethHtlc, 1n)),
      );
      assert.equal(approvals.length, 1, "one exact-amount approval");
      assert.equal(approvals[0]?.reported, undefined);
      const [lock, ...moreLocks] = lockSendsOn(h, "eth");
      assert.ok(lock !== undefined && moreLocks.length === 0);
      assert.equal(
        selectorOf(lock.data),
        selectorOf(encodeLockToken(H, TAKER_ETH, usdc, 1n, 1)),
      );
      assert.ok(lock.reported !== undefined);
      assert.deepEqual(h.book.lockSentPosts, [
        {
          orderId,
          body: { leg: "eth", txHash: lock.reported, token: row.makerToken },
          headerToken: row.makerToken,
        },
      ]);
      assertOnlyLocksReport(h);
      assert.deepEqual(reportFailures(h), []);
    } finally {
      await h.close();
    }
  });

  void it("reports nothing for the refund of a lock the taker never answered", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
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
      await h.engine.tick(); // the maker takes its QRL back
      h.mine();
      await settle();
      assert.equal(
        (await getSwapState(h.legRpc.qrl, fill.fill.hashlock)).status,
        SwapStatus.Refunded,
      );
      const refunds = h.makerSenders.qrl.sent.filter(
        (sent) => selectorOf(sent.data) === selectorOf(encodeRefund("qrl", H)),
      );
      assert.equal(refunds.length, 1);
      assert.equal(refunds[0]?.reported, undefined);
      assert.equal(h.book.lockSentPosts.length, 1, "the lock's report only");
      assertOnlyLocksReport(h);
    } finally {
      await h.close();
    }
  });

  void it("goes on with the swap when the book cannot take the report", async () => {
    const h = await makerHarness();
    try {
      h.book.failLockSent = true;
      const { orderId } = await settleLadderSwap(h);
      assert.equal(h.book.lockSentPosts.length, 1, "the report was tried");
      assert.equal(h.book.lockSentPosts[0]?.orderId, orderId);
      assert.deepEqual(reportFailures(h), [
        `order ${orderId.slice(0, 8)} lock not reported to the book: order book is down`,
      ]);
    } finally {
      await h.close();
    }
  });
});
