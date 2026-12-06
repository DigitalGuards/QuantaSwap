// The counters the request mode derives from the state file, on orders the
// harness really signed.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  answer,
  makerHarness,
  propose,
  requestFor,
  type MakerHarness,
} from "./maker-test-harness.js";
import type { ManagedOrder } from "./policy.js";
import {
  LOCK_UNCONFIRMED_S,
  countInFlight,
  countUnanswered,
  daySwapCount,
  hourUsedUnits,
  inFlightAccounts,
  isInFlight,
  reservations,
  sponsoredLive,
} from "./request-state.js";
import type { FillRecord } from "./state.js";

const ETH_001 = 10n ** 16n;

async function signedOrder(
  h: MakerHarness,
  direction: "qrl->eth" | "eth->qrl",
  payout: "sponsored" | "self" = "self",
): Promise<ManagedOrder> {
  const id = await answer(
    h,
    requestFor(h, { direction, assetUnits: ETH_001, payout }),
  );
  const order = h.state.all().find((o) => o.id === id);
  assert.ok(order !== undefined);
  return order;
}

void describe("request state counters", () => {
  void it("counts an order as unanswered until a proposal is selected, and as in flight from then on", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      const order = await signedOrder(h, "qrl->eth");
      const now = h.now;
      assert.equal(countUnanswered([order], now), 1);
      assert.equal(countInFlight([order]), 0);
      // The persisted selection alone holds the slot, before any fill.
      propose(h, order.id);
      const intent = h.book.orders.get(order.id)?.intents[0];
      assert.ok(intent !== undefined && order.protocol !== undefined);
      const selected: ManagedOrder = {
        ...order,
        protocol: { ...order.protocol, selectedIntent: intent },
      };
      assert.equal(isInFlight(selected), true);
      assert.equal(countInFlight([selected]), 1);
      assert.equal(countInFlight([selected], selected.id), 0, "excluding self");
      assert.equal(countUnanswered([selected], now), 0);
      assert.deepEqual(
        [...inFlightAccounts([selected])],
        [intent.intent.takerQrlAccount.toLowerCase()],
      );
    } finally {
      await h.close();
    }
  });

  void it("stops counting an order as unanswered once it has expired", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      const order = await signedOrder(h, "qrl->eth");
      assert.ok(order.protocol !== undefined);
      assert.equal(
        countUnanswered([order], order.protocol.orderAuth.expiresAt + 1),
        0,
      );
    } finally {
      await h.close();
    }
  });

  void it("reserves QRL across assets and asset units for one asset until the lock is mined", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      const qrlOrder = await signedOrder(h, "qrl->eth");
      const ethOrder = await signedOrder(h, "eth->qrl");
      const now = h.now;
      const held = reservations([qrlOrder, ethOrder], "ETH", now);
      assert.equal(held.qrlWei, BigInt(qrlOrder.fromAmount));
      assert.equal(held.assetUnits, BigInt(ethOrder.fromAmount));
      assert.equal(
        reservations([qrlOrder, ethOrder], "USDC", now).assetUnits,
        0n,
        "another asset's units are not held",
      );
      const sent = { ...qrlOrder, lockSentAt: now - 10 };
      assert.equal(
        reservations([sent], "ETH", now).qrlWei,
        BigInt(sent.fromAmount),
      );
      const mined = { ...qrlOrder, lockSentAt: now - LOCK_UNCONFIRMED_S - 1 };
      assert.equal(reservations([mined], "ETH", now).qrlWei, 0n);
    } finally {
      await h.close();
    }
  });

  void it("counts sponsored orders per lock network", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      const a = await signedOrder(h, "qrl->eth", "sponsored");
      const b = await signedOrder(h, "eth->qrl", "sponsored");
      const c = await signedOrder(h, "eth->qrl", "self");
      assert.deepEqual(sponsoredLive([a, b, c]), { qrl: 1, eth: 1 });
    } finally {
      await h.close();
    }
  });

  void it("windows the fill log by hour and by day", () => {
    const now = 1_800_000_000;
    const fill = (
      at: number,
      units: string,
      asset: "ETH" | "USDC" = "ETH",
    ): FillRecord => ({
      orderId: "a".repeat(64),
      asset,
      at,
      assetUnits: units,
    });
    const log = [
      fill(now - 10, "5"),
      fill(now - 3599, "7"),
      fill(now - 3600, "100"),
      fill(now - 86_399, "100", "USDC"),
      fill(now - 86_400, "100"),
    ];
    assert.equal(hourUsedUnits(log, "ETH", now), 12n);
    assert.equal(hourUsedUnits(log, "USDC", now), 0n);
    assert.equal(daySwapCount(log, now), 4);
  });
});

void describe("request mode quotes follow the price feed's age", () => {
  void it("publishes nothing while the mid is older than the bound, and again when it is fresh", async () => {
    const stale = await makerHarness({
      mode: "request",
      usdFeed: true,
      usdFeedAgeS: 700,
    });
    try {
      await stale.engine.tick();
      assert.equal(stale.book.quotes.length, 0, "a 700 s old mid is too old");
    } finally {
      await stale.close();
    }
    const fresh = await makerHarness({
      mode: "request",
      usdFeed: true,
      usdFeedAgeS: 500,
    });
    try {
      await fresh.engine.tick();
      assert.equal(fresh.book.quotes.length, 1, "a 500 s old mid is fine");
    } finally {
      await fresh.close();
    }
  });

  void it("treats the pinned mid of a feed that is switched off as fresh", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      h.advance(10_000);
      await h.engine.tick();
      assert.equal(h.book.quotes.length, 1);
    } finally {
      await h.close();
    }
  });
});
