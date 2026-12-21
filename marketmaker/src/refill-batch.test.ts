// MM_REFILL_BATCH on the injected seam: a pair's missing listings are signed
// and stored in one tick, so the registry publisher posts them in one batch,
// a staggered ladder lines up within a round, and a listing a taker took
// still comes back one per pair and direction per tick.

import { strict as assert } from "node:assert";
import { after, describe, it } from "node:test";
import type { Config } from "./config.js";
import {
  MAKER_ETH,
  TAKER_ETH,
  configWith,
  makerHarness,
  randomBytes32,
  type MakerHarness,
  type UsdFeedControl,
} from "./maker-test-harness.js";
import type { ManagedOrder } from "./policy.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import { QrlNonceLane } from "./registry-lane.js";
import { BATCH_MIN_LIFE_S, RegistryPublisher } from "./registry-publisher.js";
import {
  FakeRegistryChain,
  batchEntries,
  type FakeTx,
} from "./registry-test-chain.js";

const TICK_S = 5;

interface Rig {
  h: MakerHarness;
  chain: FakeRegistryChain;
  publisher: RegistryPublisher;
  /** Every registry transaction broadcast so far, by hash. */
  sent: Map<string, FakeTx>;
  /** Pump the publisher and remember what it broadcast. */
  pump(): Promise<void>;
}

const rigs: Rig[] = [];
after(async () => {
  for (const r of rigs) await r.h.close();
});

async function rig(
  options: {
    assets?: ("ETH" | "USDC")[];
    env?: Record<string, string>;
    refillBatch?: boolean;
    feed?: UsdFeedControl;
  } = {},
): Promise<Rig> {
  const live: { publisher?: RegistryPublisher } = {};
  const h = await makerHarness({
    assets: options.assets ?? ["ETH"],
    usdFeed: true,
    ...(options.feed === undefined ? {} : { usdFeedControl: options.feed }),
    env: {
      MM_TICK_MS: String(TICK_S * 1000),
      MM_ORDERS_PER_LEVEL: "2",
      MM_ORDER_LIFETIME_S: "1800",
      MM_REGISTRY_ADDRESS: protocolV2Config.qrlHtlc,
      MM_REGISTRY_POST: "true",
      MM_REGISTRY_FILL: "true",
      MM_REGISTRY_BATCH_MAX: "32",
      MM_REGISTRY_BATCH_MAX_BYTES: "120000",
      MM_REFILL_BATCH: options.refillBatch === false ? "off" : "on",
      ...(options.env ?? {}),
    },
    engineRegistry: {
      canRecordFill: (orderId) =>
        live.publisher?.canRecordFill(orderId) ?? false,
      fillState: (orderId) => live.publisher?.fillState(orderId) ?? "none",
    },
  });
  const registryCfg = h.cfg.registry;
  assert.ok(registryCfg !== null, "the harness config has the registry on");
  const chain = new FakeRegistryChain(h.maker.address, h.clock);
  const lane = new QrlNonceLane(() => Promise.resolve(chain.pendingCount()));
  const publisher = new RegistryPublisher({
    cfg: registryCfg,
    chain,
    lane,
    chainId: protocolV2Config.qrlChainId,
    journalFile: `${h.stateFile}.registry`,
    orders: () => h.state.all(),
    assertOwned: () => undefined,
    nowS: h.clock,
    log: () => undefined,
    batchRegistry: true,
  });
  live.publisher = publisher;
  const sent = new Map<string, FakeTx>();
  const r: Rig = {
    h,
    chain,
    publisher,
    sent,
    pump: async () => {
      await publisher.pump();
      for (const tx of chain.pool.values()) sent.set(tx.hash, tx);
    },
  };
  rigs.push(r);
  return r;
}

/** One tick of the daemon: the clock moves a tick, the engine ticks, the
 *  publisher pumps after it, and a block lands every minute. */
async function step(r: Rig, ticks = 1): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    r.h.advance(TICK_S);
    await r.h.engine.tick();
    await r.pump();
    if (r.h.now % 60 === 0) {
      r.chain.mine();
      r.chain.advanceBlocks(3);
      await r.pump();
    }
  }
}

type PairKey = string;
const pairOf = (m: ManagedOrder): PairKey => `${m.asset} ${m.direction}`;

/** Listings that hold a rung: signed, with no take and no withdrawal. */
function idle(h: MakerHarness): ManagedOrder[] {
  return h.state
    .all()
    .filter(
      (m) =>
        m.protocol !== undefined &&
        m.protocol.fillProof === undefined &&
        m.protocol.cancelProof === undefined &&
        m.protocol.selectedIntent === undefined,
    );
}

/** The transactions that carried each order's post. */
function postTxs(r: Rig): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const tx of r.sent.values()) {
    if (tx.kind !== "postMany" && tx.kind !== "post") continue;
    const ids =
      tx.kind === "postMany"
        ? batchEntries(tx.data).map((e) => e.orderId)
        : [`0x${tx.data.slice(10, 74)}`];
    for (const id of ids) {
      const list = out.get(id) ?? [];
      list.push(tx.hash);
      out.set(id, list);
    }
  }
  return out;
}

function count(h: MakerHarness, pair: PairKey): number {
  return idle(h).filter((m) => pairOf(m) === pair).length;
}

/** A taker's proposal on an open listing, as the book holds it. */
function propose(h: MakerHarness, orderId: string): void {
  const row = h.book.orders.get(orderId);
  assert.ok(row !== undefined, "the book lists the order");
  h.book.addIntent(
    orderId,
    h.taker.signFillIntentV1({
      order: row.signed,
      orderDigest: row.digest,
      takerEthAccount: TAKER_ETH,
      releaseSecret: randomBytes32(),
      issuedAt: h.now,
    }),
  );
}

void describe("MM_REFILL_BATCH setting", () => {
  void it("is off by default and reads on or off only", () => {
    const base = {
      MM_ASSETS: "ETH",
      MM_PRICE_FEED: "off",
    };
    const read = (value?: string): Config =>
      configWith(
        value === undefined ? base : { ...base, MM_REFILL_BATCH: value },
      );
    assert.equal(read().refillBatch, false);
    assert.equal(read("off").refillBatch, false);
    assert.equal(read("on").refillBatch, true);
    assert.equal(read("ON").refillBatch, true);
    for (const bad of ["true", "1", "yes", "enabled"]) {
      assert.throws(() => read(bad), /MM_REFILL_BATCH must be on or off/);
    }
  });

  void it("leaves a ladder without the registry at one listing per pair and direction per tick", async () => {
    const h = await makerHarness({
      env: { MM_ORDERS_PER_LEVEL: "2", MM_REFILL_BATCH: "on" },
    });
    try {
      assert.equal(h.cfg.refillBatch, true);
      await h.engine.tick();
      assert.equal(h.state.all().length, 2);
      h.advance(15);
      await h.engine.tick();
      assert.equal(h.state.all().length, 4);
    } finally {
      await h.close();
    }
  });

  void it("refills one listing per pair and direction per tick while off, with the registry on", async () => {
    const r = await rig({ refillBatch: false });
    await step(r);
    assert.equal(r.h.state.all().length, 2);
    await step(r);
    assert.equal(r.h.state.all().length, 4);
    assert.equal(r.h.state.relistAfterFill().length, 0);
  });
});

void describe("MM_REFILL_BATCH rounds", () => {
  void it("posts a whole ladder in one tick and one postMany", async () => {
    const r = await rig();
    await step(r);
    const orders = r.h.state.all();
    // Two rungs of two listings in each direction.
    assert.equal(orders.length, 8);
    assert.equal(
      new Set(orders.map((o) => o.protocol?.orderAuth.issuedAt)).size,
      1,
    );
    assert.deepEqual(r.chain.kinds(r.sent.values()), ["postMany"]);
    for (const o of orders) {
      assert.equal(
        o.protocol?.orderAuth.expiresAt,
        (o.protocol?.orderAuth.issuedAt ?? 0) + r.h.cfg.orderLifetimeS,
      );
    }
  });

  void it("keeps one postMany per round when a pump runs inside a book call", async () => {
    const r = await rig();
    // A timer pump that fires while refill waits on the book.
    r.h.book.beforeCall = async (method, path) => {
      if (method === "POST" && path === "/orders/signed") await r.pump();
    };
    await step(r);
    assert.equal(r.h.state.all().length, 8);
    const kinds = r.chain.kinds(r.sent.values());
    assert.deepEqual(kinds, ["postMany"]);
  });

  void it("lines up a staggered two-pair ladder in one round and posts each later round in one batch", async () => {
    const r = await rig({
      assets: ["ETH", "USDC"],
      env: { MM_ORDERS_PER_DIRECTION: "4", MM_USDC_ORDERS_PER_DIRECTION: "3" },
    });
    // USDC to list on the Ethereum leg.
    r.h.chains.eth.balances.set(MAKER_ETH.toLowerCase(), 10n ** 12n);
    // A paced start, as the ladder runs today: one listing per pair and
    // direction per tick, so expiries are five seconds apart.
    r.h.cfg.refillBatch = false;
    r.h.restart();
    await step(r, 8);
    const pairs = new Map<PairKey, number>([
      ["ETH eth->qrl", 8],
      ["ETH qrl->eth", 8],
      ["USDC eth->qrl", 6],
      ["USDC qrl->eth", 6],
    ]);
    for (const [pair, n] of pairs) assert.equal(count(r.h, pair), n, pair);
    const staggered = new Set(
      idle(r.h).map((m) => m.protocol?.orderAuth.expiresAt),
    );
    assert.equal(staggered.size, 8, "eight expiries, one per paced tick");

    r.h.cfg.refillBatch = true;
    r.h.restart();
    const life = r.h.cfg.orderLifetimeS;
    // Three rounds.
    const roundEnds: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      await step(r, life / TICK_S);
      roundEnds.push(r.h.now);
      for (const [pair, n] of pairs) {
        assert.equal(count(r.h, pair), n, `${pair} stays stocked`);
      }
    }
    // From the second round on, each pair holds one expiry, signed in one
    // tick, and its posts went out in one postMany.
    const posts = postTxs(r);
    for (const pair of pairs.keys()) {
      const listings = idle(r.h).filter((m) => pairOf(m) === pair);
      const expiries = new Set(
        listings.map((m) => m.protocol?.orderAuth.expiresAt),
      );
      const issued = new Set(
        listings.map((m) => m.protocol?.orderAuth.issuedAt),
      );
      assert.equal(expiries.size, 1, `${pair} has one expiry`);
      assert.equal(issued.size, 1, `${pair} was signed in one tick`);
      const txs = new Set(
        listings.flatMap((m) => posts.get(`0x${m.id}`) ?? []),
      );
      assert.equal(txs.size, 1, `${pair} went out in one transaction`);
      const [hash] = [...txs];
      assert.equal(r.sent.get(hash ?? "")?.kind, "postMany");
    }
    // The last round took one postMany for the whole ladder.
    const lastRound = [...r.sent.values()].filter(
      (tx) =>
        (tx.kind === "postMany" || tx.kind === "post") &&
        postIssuedAfter(r, tx, (roundEnds[1] ?? 0) + 1),
    );
    assert.equal(lastRound.length, 1);
    assert.equal(lastRound[0]?.kind, "postMany");
  });

  void it("withdraws siblings that share an expiry in one tick while the tick's book calls take time", async () => {
    const r = await rig();
    await step(r);
    const first = r.h.state.all();
    assert.equal(first.length, 8);
    const expiry = first[0]?.protocol?.orderAuth.expiresAt ?? 0;
    // The next tick starts with exactly the lead plus two ticks of life
    // left: not due yet by the tick's clock, which keeps one tick of margin.
    r.h.advance(expiry - r.h.now - r.h.cfg.orderRefreshLeadS - 3 * TICK_S);
    // A slow book: its first four reads each take a second.
    let slow = 4;
    r.h.book.beforeCall = (method) => {
      if (method === "GET" && slow > 0) {
        slow -= 1;
        r.h.advance(1);
      }
      return Promise.resolve();
    };
    await step(r);
    assert.deepEqual(
      idle(r.h)
        .map((o) => o.id)
        .sort(),
      first.map((o) => o.id).sort(),
      "no sibling is withdrawn ahead of the others",
    );
    await step(r);
    const fresh = idle(r.h);
    assert.equal(fresh.length, 8);
    assert.ok(fresh.every((o) => !first.some((f) => f.id === o.id)));
    assert.equal(
      new Set(fresh.map((o) => o.protocol?.orderAuth.issuedAt)).size,
      1,
    );
  });

  void it("adopts the pair's latest idle expiry when it leaves a batch's life, and a full lifetime otherwise", async () => {
    const r = await rig();
    await step(r);
    const first = r.h.state.all();
    const sibling = first.find((o) => o.direction === "eth->qrl");
    assert.ok(sibling?.protocol !== undefined);
    const firstExpiry = sibling.protocol.orderAuth.expiresAt;
    const minPostLifeS = r.h.cfg.registry?.minPostLifeS ?? 0;

    // Plenty of life left: a listing that leaves its rung for another
    // reason comes back on its siblings' expiry.
    r.h.advance(300);
    const gone = first.find(
      (o) => o.direction === "eth->qrl" && o.id !== sibling.id,
    );
    assert.ok(gone !== undefined);
    r.h.state.delete(gone.id);
    r.h.book.dropOrder(gone.id);
    await step(r);
    const adopted = r.h.state
      .all()
      .filter((o) => !first.some((f) => f.id === o.id));
    assert.equal(adopted.length, 1);
    const auth = adopted[0]?.protocol?.orderAuth;
    assert.ok(auth !== undefined);
    assert.equal(auth.expiresAt, firstExpiry);
    assert.equal(auth.issuedAt, r.h.now);
    // The book listing and the registry post carry the signed expiry.
    const adoptedId = adopted[0]?.id ?? "";
    assert.equal(
      r.h.book.orders.get(adoptedId)?.signed.auth.expiresAt,
      firstExpiry,
    );
    r.chain.mine();
    r.chain.advanceBlocks(3);
    await r.pump();
    assert.equal(
      r.chain.statuses.get(`0x${adoptedId}`)?.expiresAt,
      BigInt(firstExpiry),
    );

    // Too little life left for a batch: a full lifetime.
    const threshold = minPostLifeS + BATCH_MIN_LIFE_S + TICK_S;
    r.h.advance(firstExpiry - r.h.now - threshold - TICK_S);
    const before = r.h.state.all();
    const other = before.find(
      (o) => o.direction === "eth->qrl" && o.id !== sibling.id,
    );
    assert.ok(other !== undefined);
    r.h.state.delete(other.id);
    r.h.book.dropOrder(other.id);
    await step(r);
    const fresh = r.h.state
      .all()
      .filter((o) => !before.some((b) => b.id === o.id));
    assert.equal(fresh.length, 1);
    assert.equal(
      fresh[0]?.protocol?.orderAuth.expiresAt,
      r.h.now + r.h.cfg.orderLifetimeS,
    );
  });

  void it("brings a taken listing back one per tick, its siblings as a round, and keeps the pace across a restart", async () => {
    const r = await rig({ env: { MM_MAX_INFLIGHT: "4" } });
    await step(r);
    const first = r.h.state.all();
    assert.equal(first.length, 8);
    // Near the refresh: every idle rung is due at the next tick.
    const expiry = first[0]?.protocol?.orderAuth.expiresAt ?? 0;
    r.h.advance(expiry - r.h.now - r.h.cfg.orderRefreshLeadS - TICK_S);
    // A taker takes both listings of rung 0 eth->qrl.
    const taken = first.filter(
      (o) => o.direction === "eth->qrl" && o.level === 0,
    );
    assert.equal(taken.length, 2);
    for (const o of taken) propose(r.h, o.id);
    await step(r);
    const marks = r.h.state.relistAfterFill();
    assert.equal(marks.length, 1, "one taken listing waits");
    assert.ok(taken.some((o) => o.id === marks[0]?.orderId));
    const signedNow = r.h.state
      .all()
      .filter((o) => !first.some((f) => f.id === o.id));
    // Six refreshed siblings as a round plus one taken listing.
    assert.equal(signedNow.length, 7);
    assert.equal(
      new Set(signedNow.map((o) => o.protocol?.orderAuth.issuedAt)).size,
      1,
    );
    assert.equal(count(r.h, "ETH eth->qrl"), 3);
    assert.equal(count(r.h, "ETH qrl->eth"), 4);

    // A restart between the fill and its relist keeps the pace.
    r.h.restart();
    assert.equal(r.h.state.relistAfterFill().length, 1);
    await step(r);
    assert.equal(r.h.state.relistAfterFill().length, 0);
    assert.equal(count(r.h, "ETH eth->qrl"), 4);
  });

  void it("reposts a ladder withdrawn just before a crash as one round after the restart", async () => {
    const r = await rig();
    await step(r);
    const first = r.h.state.all();
    assert.equal(first.length, 8);
    // The refresh withdrew every rung, and the process stopped before its
    // refill ran.
    for (const o of first) {
      r.h.state.delete(o.id);
      r.h.book.dropOrder(o.id);
    }
    r.h.restart();
    await step(r);
    const back = idle(r.h);
    assert.equal(back.length, 8);
    assert.equal(
      new Set(back.map((o) => o.protocol?.orderAuth.issuedAt)).size,
      1,
    );
    const posts = postTxs(r);
    const txs = new Set(back.flatMap((o) => posts.get(`0x${o.id}`) ?? []));
    assert.equal(txs.size, 1, "one postMany for the round");
  });

  void it("holds the round while a pair cannot post and refills it in one tick once freed", async () => {
    const market: UsdFeedControl = { ethUsd: 2_000, down: false, fetches: 0 };
    const r = await rig({ feed: market });
    // No QRL to list: the qrl->eth side waits; eth->qrl goes on.
    const qrl = r.h.makerSenders.qrl;
    const realBalance = qrl.balance.bind(qrl);
    qrl.balance = () => Promise.resolve(1n);
    await step(r);
    assert.equal(count(r.h, "ETH eth->qrl"), 4);
    assert.equal(count(r.h, "ETH qrl->eth"), 0);
    assert.ok(
      r.h.logs.some((l) => l.includes("ETH qrl->eth not quoting")),
      "the thin side is reported",
    );
    qrl.balance = realBalance;
    await step(r);
    const side = idle(r.h).filter((m) => m.direction === "qrl->eth");
    assert.equal(side.length, 4);
    assert.equal(
      new Set(side.map((m) => m.protocol?.orderAuth.issuedAt)).size,
      1,
      "the freed side came back in one tick",
    );

    // No price: the feed is down past its age limit and the ladder has
    // expired meanwhile, so nothing is signed; with the price back the whole
    // ladder returns in one tick.
    market.down = true;
    r.h.advance(2_000);
    await step(r);
    await step(r);
    assert.equal(idle(r.h).length, 0);
    market.down = false;
    await step(r);
    const back = idle(r.h);
    assert.equal(back.length, 8);
    assert.equal(
      new Set(back.map((m) => m.protocol?.orderAuth.issuedAt)).size,
      1,
    );
  });

  void it("stops a round at the inflight cap and refills it in one tick once a swap leaves", async () => {
    const r = await rig({ env: { MM_MAX_INFLIGHT: "1" } });
    await step(r);
    const first = r.h.state.all();
    assert.equal(first.length, 8);
    const taken = first.find((o) => o.direction === "eth->qrl");
    assert.ok(taken !== undefined);
    propose(r.h, taken.id);
    // The siblings leave their rungs meanwhile.
    for (const o of first) {
      if (o.id === taken.id) continue;
      r.h.state.delete(o.id);
      r.h.book.dropOrder(o.id);
    }
    await step(r);
    assert.equal(idle(r.h).length, 0, "the inflight cap holds the round");
    // The swap leaves: its record goes.
    r.h.state.delete(taken.id);
    await step(r);
    // Seven as a round, and the taken listing at the paced rate in the same
    // tick: one per pair and direction.
    const back = idle(r.h);
    assert.equal(back.length, 8);
    assert.equal(r.h.state.relistAfterFill().length, 0);
  });
});

/** Whether a post transaction carries orders signed at or after `from`. */
function postIssuedAfter(r: Rig, tx: FakeTx, from: number): boolean {
  const ids = new Set(
    (tx.kind === "postMany"
      ? batchEntries(tx.data).map((e) => e.orderId)
      : [`0x${tx.data.slice(10, 74)}`]
    ).map((id) => id.slice(2)),
  );
  return r.h.state
    .all()
    .some(
      (o) => ids.has(o.id) && (o.protocol?.orderAuth.issuedAt ?? 0) >= from,
    );
}
