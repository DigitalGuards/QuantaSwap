// The maker's last look at the price before it answers a taker on a ladder
// order. The reprice check of a tick reads the cached mid, which is fetched
// every MM_PRICE_REFRESH_S (300 s by default), so a market move can sit
// unseen for minutes. Before a proposal is selected, the maker must have
// fetched the pair's mid at most MM_FILL_PRICE_MAX_AGE_S (30 s) ago: an
// older fetch is repeated, a moved mid withdraws the order, and without a
// fresh fetch the proposal waits for a later tick.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  makerHarness,
  propose,
  type MakerHarness,
  type UsdFeedControl,
} from "./maker-test-harness.js";

/** A ladder maker on a live USD feed refreshed every 300 s, its first rungs
 *  posted at ETH 2000 USD (QRL 1 USD): a mid of 2,000,000 milli-QRL. The
 *  source reports each price `trailS` seconds older than the fetch. */
async function ladder(
  trailS = 0,
): Promise<{ h: MakerHarness; market: UsdFeedControl }> {
  const market: UsdFeedControl = { ethUsd: 2_000, down: false, fetches: 0 };
  const h = await makerHarness({
    usdFeed: true,
    usdFeedAgeS: trailS,
    usdFeedControl: market,
    usdFeedRefreshS: 300,
  });
  await h.engine.tick();
  assert.equal(market.fetches, 1);
  return { h, market };
}

/** An eth->qrl rung open on the book. */
function openAsk(h: MakerHarness): string {
  const ask = h.state
    .all()
    .find(
      (o) =>
        o.direction === "eth->qrl" &&
        h.book.orders.get(o.id)?.status === "open",
    );
  assert.ok(ask !== undefined, "an open eth->qrl rung");
  assert.equal(ask.quotedMidMilli, "2000000");
  return ask.id;
}

/** Every open rung, in both directions. */
function openRungs(h: MakerHarness): string[] {
  return h.state
    .all()
    .filter((o) => h.book.orders.get(o.id)?.status === "open")
    .map((o) => o.id);
}

void describe("last look at the price before a fill", () => {
  void it("withdraws the order a taker proposes on after a 50% move the cached price missed", async () => {
    const { h, market } = await ladder();
    try {
      const ask = openAsk(h);
      // The market moves 50% while the cached mid is 40 s old: inside the
      // 300 s refresh, so the tick fetches nothing and reprices nothing.
      h.advance(40);
      market.ethUsd = 3_000;
      await h.engine.tick();
      assert.equal(market.fetches, 1);
      assert.equal(h.book.orders.get(ask)?.status, "open");

      propose(h, ask);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 2, "the last look fetched the price");
      const row = h.book.orders.get(ask);
      assert.equal(row?.status, "cancelled");
      assert.equal(row.fill, null, "no fill signed");
      assert.equal(
        h.state.all().some((o) => o.id === ask),
        false,
      );
      assert.ok(
        h.logs.some(
          (l) =>
            l.includes("repriced off the book at the last look") &&
            l.includes("now 3000000"),
        ),
      );
      // Refill posts the rung again at the new mid in the same tick.
      assert.ok(
        h.state
          .all()
          .some(
            (o) => o.direction === "eth->qrl" && o.quotedMidMilli === "3000000",
          ),
      );
    } finally {
      await h.close();
    }
  });

  void it("fetches the price again and fills when it has not moved", async () => {
    const { h, market } = await ladder();
    try {
      const ask = openAsk(h);
      h.advance(40);
      await h.engine.tick();
      propose(h, ask);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 2);
      assert.equal(h.book.orders.get(ask)?.status, "locking");
    } finally {
      await h.close();
    }
  });

  void it("answers on a price young enough without fetching it again", async () => {
    const { h, market } = await ladder();
    try {
      const ask = openAsk(h);
      propose(h, ask);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 1);
      assert.equal(h.book.orders.get(ask)?.status, "locking");
    } finally {
      await h.close();
    }
  });

  void it("fills on a fresh fetch from a source whose own timestamps trail by 90 s", async () => {
    // CoinGecko and CoinPaprika report a price a minute or more old; the
    // age runs from the maker's fetch, so such a source still answers.
    const { h, market } = await ladder(90);
    try {
      const ask = openAsk(h);
      h.advance(40);
      await h.engine.tick();
      propose(h, ask);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 2, "the last look fetched the price");
      assert.equal(h.book.orders.get(ask)?.status, "locking");
    } finally {
      await h.close();
    }
  });

  void it("starts one price fetch per tick while the source hangs, however many takers wait", async () => {
    const { h, market } = await ladder();
    try {
      const [first, second] = openRungs(h);
      assert.ok(first !== undefined && second !== undefined, "two open rungs");
      h.advance(40);
      await h.engine.tick();
      market.down = true;
      market.hangS = 15;
      propose(h, first);
      propose(h, second);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 2, "one attempt for both takers");
      assert.equal(h.book.orders.get(first)?.status, "open");
      assert.equal(h.book.orders.get(second)?.status, "open");
    } finally {
      await h.close();
    }
  });

  void it("never selects a proposal that lapsed while the price was fetched", async () => {
    const { h, market } = await ladder();
    try {
      const ask = openAsk(h);
      // The proposal is issued with the order and expires 120 s later, 10 s
      // after this tick starts; the source answers after 15 s, so the
      // proposal lapses during that fetch.
      const issuedAt = h.now;
      h.advance(110);
      market.hangS = 15;
      propose(h, ask, "taker", { issuedAt });
      await h.engine.tick();

      assert.equal(market.fetches, 2, "the last look fetched the price");
      const row = h.book.orders.get(ask);
      assert.equal(row?.status, "open", "the order stays listed");
      assert.equal(row.fill, null, "no fill signed");
      assert.equal(
        h.state.all().find((o) => o.id === ask)?.protocol?.selectedIntent,
        undefined,
        "no selection on disk",
      );
      assert.ok(
        h.logs.some((l) => l.includes("proposal lapsed during the last look")),
      );
    } finally {
      await h.close();
    }
  });

  void it("leaves the proposal on the book while the feed is down and fills once a fresh price comes", async () => {
    const { h, market } = await ladder();
    try {
      const ask = openAsk(h);
      h.advance(40);
      await h.engine.tick();
      market.down = true;
      propose(h, ask);
      h.advance(15);
      await h.engine.tick();

      assert.equal(market.fetches, 2, "one attempt");
      const waiting = h.book.orders.get(ask);
      assert.equal(waiting?.status, "open", "the order stays listed");
      assert.equal(waiting.fill, null, "no fill signed");
      assert.equal(
        h.state.all().find((o) => o.id === ask)?.protocol?.selectedIntent,
        undefined,
        "no selection on disk",
      );
      assert.ok(
        h.logs.some((l) =>
          l.includes(
            "leaves a proposal for now: no fresh price (last fetched 55s ago)",
          ),
        ),
      );

      market.down = false;
      h.advance(15);
      await h.engine.tick();
      assert.equal(market.fetches, 3);
      assert.equal(h.book.orders.get(ask)?.status, "locking");
    } finally {
      await h.close();
    }
  });
});
