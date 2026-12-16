// The OrderRegistry publisher against an in-memory chain, driven by the real
// maker engine and state file: what goes on chain and when, the spend guard,
// nonce recovery, restarts, and isolation from quoting when the chain fails.

import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import {
  REGISTRY_SLOT_S,
  registryPostLifeS,
  type RegistryConfig,
} from "./config.js";
import {
  TAKER_ETH,
  makerHarness,
  randomBytes32,
  type MakerHarness,
} from "./maker-test-harness.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import { RegistryStatus, registryPostManyBytes } from "./registry-calls.js";
import { LOCAL_NONCE_TRUST_MS, QrlNonceLane } from "./registry-lane.js";
import {
  BATCH_MIN_LIFE_S,
  INCLUSION_ALLOWANCE_S,
  MAX_CLEAR_GAS,
  MAX_REGISTRY_FEE_WEI,
  MAX_FEE_BUMPS,
  RECEIPT_MISSING_GIVE_UP_S,
  REPLACE_AFTER_S,
  RegistryPublisher,
  STALE_SENT_S,
  type RegistryJournalRecord,
} from "./registry-publisher.js";
import {
  BASE_FEE,
  BATCH_GAS,
  SELECTORS,
  FakeRegistryChain,
  GAS,
  TIP,
} from "./registry-test-chain.js";

interface Rig {
  h: MakerHarness;
  chain: FakeRegistryChain;
  lane: QrlNonceLane;
  publisher: RegistryPublisher;
  logs: string[];
  journalFile: string;
  failWrite(): void;
  restart(): void;
  records(): RegistryJournalRecord[];
}

const rigs: Rig[] = [];

async function rig(
  options: {
    fill?: boolean;
    maxGasPerHour?: bigint;
    confirmations?: number;
    lifetimeS?: number;
    batchMax?: number;
    batchMaxBytes?: number;
    /** The registry runtime takes postMany and cancelMany (default true;
     *  batches still need batchMax above 1). */
    batchRegistry?: boolean;
  } = {},
): Promise<Rig> {
  // The engine gets the registry hooks the daemon gives it whenever the
  // publisher is on; requests posted on chain stay off here.
  const live: { publisher?: RegistryPublisher } = {};
  const h = await makerHarness({
    env: { MM_ORDER_LIFETIME_S: String(options.lifetimeS ?? 1800) },
    engineRegistry: {
      canRecordFill: (orderId) =>
        live.publisher?.canRecordFill(orderId) ?? false,
      fillState: (orderId) => live.publisher?.fillState(orderId) ?? "none",
    },
  });
  const chain = new FakeRegistryChain(h.maker.address, h.clock);
  const lane = new QrlNonceLane(() => Promise.resolve(chain.pendingCount()));
  const journalFile = `${h.stateFile}.registry`;
  const logs: string[] = [];
  const cfg: RegistryConfig = {
    address: protocolV2Config.qrlHtlc,
    post: true,
    fill: options.fill ?? true,
    intents: false,
    maxGasPerHour: options.maxGasPerHour ?? 20_000_000n,
    confirmations: options.confirmations ?? 3,
    minPostLifeS: registryPostLifeS(options.confirmations ?? 3, 90, 15),
    batchMax: options.batchMax ?? 1,
    batchMaxBytes: options.batchMaxBytes ?? 16_384,
  };
  let writeFailure = false;
  const build = (): RegistryPublisher =>
    new RegistryPublisher({
      cfg,
      chain,
      lane,
      chainId: protocolV2Config.qrlChainId,
      journalFile,
      orders: () => h.state.all(),
      assertOwned: () => {
        if (writeFailure) {
          writeFailure = false;
          throw new Error("journal write interrupted");
        }
      },
      nowS: h.clock,
      log: (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      },
      onHealth: (info) => {
        h.health.markRegistry(info);
      },
      batchRegistry: options.batchRegistry ?? true,
    });
  const make = (): RegistryPublisher => {
    live.publisher = build();
    return live.publisher;
  };
  const r: Rig = {
    h,
    chain,
    lane,
    publisher: make(),
    logs,
    journalFile,
    failWrite: () => {
      writeFailure = true;
    },
    restart: () => {
      r.publisher = make();
    },
    records: () => r.publisher.snapshot(),
  };
  rigs.push(r);
  return r;
}

after(async () => {
  for (const r of rigs) await r.h.close();
});

/** Mine one block, then enough empty ones for three confirmations. */
async function settle(r: Rig): Promise<void> {
  r.chain.mine();
  r.chain.advanceBlocks(3);
  await r.publisher.pump();
}

function stateOf(r: Rig, orderId: string): RegistryJournalRecord {
  const record = r.records().find((x) => x.orderId === `0x${orderId}`);
  assert.ok(record !== undefined, `a record for ${orderId.slice(0, 8)}`);
  return record;
}

void describe("registry publishing lifecycle", () => {
  void it("posts each public ladder order once, follows it to its confirmations, and remembers it across a restart", async () => {
    const r = await rig();
    await r.h.engine.tick();
    const orders = r.h.state.all();
    assert.equal(orders.length, 2);
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
    assert.deepEqual([...r.chain.pool.keys()], [0n, 1n]);
    for (const order of orders) {
      const record = stateOf(r, order.id);
      assert.equal(record.post.state, "sent");
      assert.equal(record.post.hashes.length, 1);
    }
    r.chain.mine();
    await r.publisher.pump();
    assert.equal(stateOf(r, orders[0]?.id ?? "").post.state, "mined");
    r.chain.advanceBlocks(2);
    await r.publisher.pump();
    assert.equal(r.publisher.health().posted, 0);
    assert.equal(r.publisher.health().pending, 2);
    r.chain.advanceBlocks(1);
    await r.publisher.pump();
    for (const order of orders) {
      const record = stateOf(r, order.id);
      assert.equal(record.post.state, "confirmed");
      assert.equal(record.post.data, undefined, "calldata dropped once final");
      assert.equal(
        r.chain.statuses.get(`0x${order.id}`)?.status,
        RegistryStatus.Open,
      );
    }
    const health = r.h.health.snapshot().registry;
    assert.equal(health.enabled, true);
    assert.equal(health.posted, 2);
    assert.equal(health.gasSpentLastHour, 2 * 88_586);
    assert.equal(
      health.weiSpentLastHour,
      (2n * 88_586n * (BASE_FEE + TIP)).toString(),
    );

    // A restart reads the journal and posts nothing again.
    r.restart();
    const signsBefore = r.chain.calls.filter((c) => c === "sign").length;
    await r.publisher.pump();
    await r.h.engine.tick();
    await r.publisher.pump();
    const posted = r.chain.mined.length + r.chain.pool.size;
    assert.ok(posted >= 2);
    const newOrders = r.h.state
      .all()
      .filter((o) => !orders.some((x) => x.id === o.id));
    assert.equal(
      r.chain.calls.filter((c) => c === "sign").length - signsBefore,
      newOrders.length,
      "only orders the journal does not hold are posted",
    );
  });

  void it("cancels a repriced order on chain and posts its replacement", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const [old] = r.h.state.all();
    assert.ok(old !== undefined);
    // A drifted mid makes the next tick withdraw the rung and post anew.
    old.quotedMidMilli = "1";
    r.h.state.upsert(old);
    await r.h.engine.tick();
    assert.equal(
      r.h.state.all().some((o) => o.id === old.id),
      false,
      "the maker withdrew the old order",
    );
    await r.publisher.pump();
    const pending = [...r.chain.pool.values()];
    // The cancel of the old order, and posts of its replacement and of the
    // ladder's next rung.
    const kinds = r.chain.kinds(pending);
    assert.equal(kinds.filter((k) => k === "cancel").length, 1);
    const replacement = r.h.state
      .all()
      .find((o) => o.direction === old.direction && o.level === old.level);
    assert.ok(replacement !== undefined && replacement.id !== old.id);
    assert.ok(
      pending.some(
        (tx) => tx.kind === "post" && tx.data.slice(10, 74) === replacement.id,
      ),
      "the replacement is posted",
    );
    const cancel = pending.find((tx) => tx.kind === "cancel");
    assert.equal(cancel?.data.slice(10, 74), old.id);
    await settle(r);
    assert.equal(
      r.chain.statuses.get(`0x${old.id}`)?.status,
      RegistryStatus.Cancelled,
    );
    assert.equal(r.h.health.snapshot().registry.cancelled, 1);
    // Nothing more is sent for it.
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 0);
  });

  void it("records an accepted fill on chain ahead of the lock, once, and never cancels a filled order", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const target = r.h.state.all().find((o) => o.direction === "eth->qrl");
    assert.ok(target !== undefined);
    const row = r.h.book.orders.get(target.id);
    assert.ok(row !== undefined);
    r.h.book.addIntent(
      row.id,
      r.h.taker.signFillIntentV1({
        order: row.signed,
        orderDigest: row.digest,
        takerEthAccount: TAKER_ETH,
        releaseSecret: randomBytes32(),
        issuedAt: r.h.now,
      }),
    );
    await r.h.engine.tick(); // signs and publishes the fill
    const filled = r.h.state.all().find((o) => o.id === target.id);
    assert.ok(filled?.protocol?.fillProof !== undefined);
    assert.equal(filled.lockSentAt, null, "the lock is not sent yet");
    await r.publisher.pump();
    const fills = [...r.chain.pool.values()].filter((tx) => tx.kind === "fill");
    assert.equal(fills.length, 1);
    assert.equal(fills[0]?.data.slice(10, 74), target.id);
    await settle(r);
    assert.equal(
      r.chain.statuses.get(`0x${target.id}`)?.status,
      RegistryStatus.Filled,
    );
    assert.equal(r.h.health.snapshot().registry.filled, 1);
    // The swap goes on; nothing else is sent for this order, and when the
    // order leaves the state after settling no cancel follows.
    r.h.advance(2);
    await r.h.engine.tick();
    r.h.state.delete(target.id);
    await r.publisher.pump();
    assert.deepEqual(
      r.chain.kinds(r.chain.pool.values()).filter((k) => k !== "post"),
      [],
    );
  });

  void it("with fills off, records no fill and still never cancels a filled order", async () => {
    const r = await rig({ fill: false });
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const target = r.h.state.all().find((o) => o.direction === "eth->qrl");
    assert.ok(target !== undefined);
    const row = r.h.book.orders.get(target.id);
    assert.ok(row !== undefined);
    r.h.book.addIntent(
      row.id,
      r.h.taker.signFillIntentV1({
        order: row.signed,
        orderDigest: row.digest,
        takerEthAccount: TAKER_ETH,
        releaseSecret: randomBytes32(),
        issuedAt: r.h.now,
      }),
    );
    await r.h.engine.tick();
    await r.publisher.pump();
    r.h.state.delete(target.id);
    await r.publisher.pump();
    assert.deepEqual(
      r.chain.kinds(r.chain.pool.values()).filter((k) => k !== "post"),
      [],
    );
    assert.equal(stateOf(r, target.id).sawFill, true);
  });

  void it("lets expiry and the refresh near expiry retire orders with no transaction", async () => {
    const r = await rig({ lifetimeS: 600 });
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const first = r.h.state.all().map((o) => o.id);
    // The default refresh withdraws a rung with under 105 s of life left.
    r.h.advance(500);
    await r.h.engine.tick();
    assert.ok(
      first.every((id) => !r.h.state.all().some((o) => o.id === id)),
      "the maker refreshed both rungs",
    );
    await r.publisher.pump();
    assert.deepEqual(
      r.chain.kinds(r.chain.pool.values()).filter((k) => k === "cancel"),
      [],
      "no cancel for an order about to expire",
    );
    // Expiry itself needs nothing either.
    await settle(r);
    r.h.advance(400);
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.deepEqual(
      r.chain
        .kinds([...r.chain.mined, ...r.chain.pool.values()])
        .filter((k) => k === "cancel"),
      [],
    );
  });

  void it("does not post an order the maker withdrew before the post went out", async () => {
    const r = await rig();
    r.chain.down = true;
    await r.h.engine.tick();
    await r.publisher.pump(); // plans the posts, cannot send
    const [order] = r.h.state.all();
    assert.ok(order !== undefined);
    r.h.state.delete(order.id);
    r.chain.down = false;
    r.h.advance(20);
    await r.publisher.pump();
    assert.equal(stateOf(r, order.id).post.state, "skipped");
    assert.equal(stateOf(r, order.id).cancel, undefined);
    assert.equal(r.chain.pool.size, 1);
  });
});

void describe("registry spend guard", () => {
  void it("stops posts at the hourly limit, logs once, lets cancels through, and resumes after the hour", async () => {
    const r = await rig({ maxGasPerHour: 250_000n });
    await r.h.engine.tick();
    await r.h.engine.tick(); // the second rung of each direction
    assert.equal(r.h.state.all().length, 4);
    await r.publisher.pump();
    // Each post reserves 1.2x its 88,586 gas estimate: two fit, two do not.
    assert.equal(r.chain.pool.size, 2);
    const skipped = r.records().filter((x) => x.post.reason === "guard");
    assert.equal(skipped.length, 2);
    let health = r.h.health.snapshot().registry;
    assert.equal(health.guardTripped, true);
    assert.equal(
      r.logs.filter((l) => l.includes("spend guard reached")).length,
      1,
    );
    await settle(r);
    // A posted order the maker withdraws is still cancelled.
    const posted = r.records().find((x) => x.post.state === "confirmed");
    assert.ok(posted !== undefined);
    r.h.state.delete(posted.orderId.slice(2));
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["cancel"]);
    await settle(r);
    // An hour later the guard lets posts through again.
    r.h.advance(3_601);
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.ok(r.chain.kinds(r.chain.pool.values()).includes("post"));
    health = r.h.health.snapshot().registry;
    assert.equal(health.guardTripped, false);
    assert.ok(r.logs.some((l) => l.includes("spend guard clear")));
  });
});

void describe("registry nonces", () => {
  void it("hands out consecutive nonces, trusts its own count briefly, and asks the node again after a failure", async () => {
    let pending = 5n;
    let nowMs = 1_000_000;
    const lane = new QrlNonceLane(
      () => Promise.resolve(pending),
      () => nowMs,
    );
    const seen = await Promise.all(
      [0, 1, 2].map(() => lane.submit((nonce) => Promise.resolve(nonce))),
    );
    assert.deepEqual(seen, [5n, 6n, 7n], "a node that lags the broadcasts");
    pending = 9n;
    assert.equal(await lane.submit((n) => Promise.resolve(n)), 9n);
    pending = 4n; // the node lost transactions 4 to 9
    nowMs += LOCAL_NONCE_TRUST_MS;
    assert.equal(await lane.submit((n) => Promise.resolve(n)), 4n);
    await assert.rejects(
      lane.submit(() => Promise.reject(new Error("refused"))),
    );
    assert.equal(await lane.submit((n) => Promise.resolve(n)), 4n);
  });

  void it("re-sends a transaction the node lost with its own nonce", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    const before = new Map(
      [...r.chain.pool.entries()].map(([n, tx]) => [n, tx.hash]),
    );
    r.chain.pool.clear();
    r.h.advance(STALE_SENT_S);
    await r.publisher.pump();
    assert.deepEqual([...r.chain.pool.keys()].sort(), [0n, 1n]);
    for (const [nonce, tx] of r.chain.pool) {
      assert.notEqual(tx.hash, before.get(nonce), "signed again");
    }
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
  });

  void it("sends again with a new nonce when another transaction took the old one", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    r.chain.takeNonces(2);
    r.h.advance(STALE_SENT_S);
    await r.publisher.pump();
    assert.deepEqual([...r.chain.pool.keys()].sort(), [2n, 3n]);
    assert.equal(r.h.health.snapshot().registry.lastError, "dropped");
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
  });

  void it("raises the fee of a transaction stuck in the pool", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    const firstTip = r.chain.pool.get(0n)?.maxPriorityFeePerGas;
    r.h.advance(REPLACE_AFTER_S);
    await r.publisher.pump();
    const bumped = r.chain.pool.get(0n);
    assert.ok(bumped !== undefined && firstTip !== undefined);
    assert.ok(bumped.maxPriorityFeePerGas * 4n >= firstTip * 5n);
    assert.equal(stateOf(r, bumped.data.slice(10, 74)).post.hashes.length, 2);
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
  });

  void it("follows the journal after a restart and sends nothing twice", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 2);
    r.restart();
    const signs = r.chain.calls.filter((c) => c === "sign").length;
    await r.publisher.pump();
    assert.equal(r.chain.calls.filter((c) => c === "sign").length, signs);
    assert.equal(r.publisher.health().observed, 0);
    assert.equal(r.publisher.health().pending, 2);
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
    assert.equal(r.chain.mined.length, 2);
  });

  void it("adopts a post that landed before the journal recorded it", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    // The journal is lost: the next publisher plans the posts again, finds
    // them on chain through the reverting estimate, and sends nothing.
    writeFileSync(r.journalFile, "{not json");
    r.restart();
    assert.ok(r.logs.some((l) => l.includes("not JSON")));
    const signs = r.chain.calls.filter((c) => c === "sign").length;
    await r.publisher.pump();
    assert.equal(r.chain.calls.filter((c) => c === "sign").length, signs);
    assert.equal(r.publisher.health().observed, 2);
    assert.equal(r.publisher.health().posted, 0);
    assert.ok(
      r
        .records()
        .every(
          (x) => x.post.state === "observed" && x.post.reason === "on-chain",
        ),
    );
  });
});

void describe("registry recovery journal and fee limits", () => {
  async function pending(): Promise<Rig> {
    const r = await rig({ lifetimeS: 600 });
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 2);
    // The last useful send time, then the inclusion allowance after it.
    r.h.advance(120 + INCLUSION_ALLOWANCE_S);
    return r;
  }

  for (const step of ["fees", "estimateClearGas", "signClear", "write"]) {
    void it(`continues nonce recovery across an interrupted ${step} and restart`, async () => {
      const r = await pending();
      if (step === "write") r.failWrite();
      else r.chain.interrupt = step;
      await r.publisher.pump();
      assert.equal(r.chain.pool.get(0n)?.kind, "post");
      r.restart();
      assert.equal(r.publisher.health().oldestUnresolvedNonce, "0");
      assert.equal(r.publisher.health().pending, 2);
      assert.equal(r.records()[0]?.post.clear?.hashes.length, 0);
      await r.publisher.pump();
      assert.equal(r.chain.pool.get(0n)?.kind, "clear");
      assert.equal(r.publisher.health().recovering, 2);
      assert.equal(r.chain.calls.filter((name) => name === "sign").length, 2);
      await settle(r);
      assert.equal(r.publisher.health().cleared, 2);
      assert.equal(r.publisher.health().pending, 0);
      assert.equal(r.publisher.health().oldestUnresolvedNonce, null);
    });
  }

  void it("resumes a legacy stuck journal without call data or a first recovery hash", async () => {
    const r = await pending();
    const records = r.records();
    for (const { post } of records) {
      post.state = "failed";
      post.reason = "stuck";
      delete post.data;
    }
    writeFileSync(
      r.journalFile,
      JSON.stringify({
        version: 1,
        chainId: protocolV2Config.qrlChainId,
        registry: protocolV2Config.qrlHtlc,
        account: r.chain.account,
        records,
        spend: [],
      }),
    );
    r.restart();
    assert.equal(r.publisher.health().recovering, 2);
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["clear", "clear"]);
    await settle(r);
    assert.equal(r.publisher.health().cleared, 2);
  });

  void it("attributes a late original and a successful recovery by receipt exactly once", async () => {
    const r = await pending();
    r.chain.refuseSends = 1;
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "clear"]);
    assert.equal(
      r.publisher.health().gasReserved,
      2 * Math.floor(88_586 * 1.2),
    );
    r.h.advance(60);
    r.chain.mine();
    r.chain.advanceBlocks(2);
    await r.publisher.pump();
    const expected = r.chain.mined.reduce(
      (sum, tx) =>
        sum + (GAS[tx.kind] ?? 0n) * (BASE_FEE + tx.maxPriorityFeePerGas),
      0n,
    );
    assert.equal(r.publisher.health().cleared, 0);
    r.restart();
    r.chain.advanceBlocks(1);
    await r.publisher.pump();
    await r.publisher.pump();
    const info = r.publisher.health();
    assert.equal(info.posted, 1);
    assert.equal(info.cleared, 1);
    assert.equal(info.gasSpentLastHour, 88_586 + 21_000);
    assert.equal(info.weiSpentLastHour, expected.toString());
    assert.equal(info.gasReserved, 0);
  });

  void it("follows a recovery receipt through a shallow reorg and a different winner", async () => {
    const r = await pending();
    const originals = [...r.chain.pool.values()];
    await r.publisher.pump();
    r.chain.mine();
    await r.publisher.pump();
    assert.equal(r.publisher.health().gasSpentLastHour, 42_000);
    r.chain.receipts.clear();
    r.chain.minedCount = 0n;
    for (const tx of originals) r.chain.pool.set(tx.nonce, tx);
    await r.publisher.pump();
    assert.equal(r.publisher.health().gasSpentLastHour, 0);
    await settle(r);
    assert.equal(r.publisher.health().gasSpentLastHour, 2 * 88_586);
    assert.equal(r.publisher.health().cleared, 0);
    assert.equal(r.publisher.health().posted, 2);
  });

  void it("keeps an unresolved nonce visible when the account advances without receipts", async () => {
    const r = await pending();
    await r.publisher.pump();
    r.chain.takeNonces(2);
    await r.publisher.pump();
    assert.equal(r.publisher.health().cleared, 0);
    assert.equal(r.publisher.health().pending, 2);
    assert.equal(r.publisher.health().lastError, "receipt-missing");
  });

  void it("bounds recovery gas, fee, tip and total cost even across repeated retries", async () => {
    const r = await pending();
    const estimate = r.chain.estimateClearGas.bind(r.chain);
    const fees = r.chain.fees.bind(r.chain);
    r.chain.estimateClearGas = () => Promise.resolve(MAX_CLEAR_GAS + 1n);
    await r.publisher.pump();
    assert.equal(r.publisher.health().lastError, "recovery-limit");
    assert.equal(r.chain.calls.includes("signClear"), false);
    r.chain.estimateClearGas = estimate;
    r.chain.fees = () =>
      Promise.resolve({ baseFee: MAX_REGISTRY_FEE_WEI, tip: TIP });
    r.h.advance(REPLACE_AFTER_S);
    await r.publisher.pump();
    assert.equal(r.chain.calls.includes("signClear"), false);
    r.chain.fees = fees;
    for (let step = 0; step < 20; step += 1) {
      r.h.advance(REPLACE_AFTER_S);
      await r.publisher.pump();
      for (const tx of r.chain.pool.values()) {
        assert.equal(tx.kind, "clear");
        assert.ok(tx.maxPriorityFeePerGas <= 50_000_000_000n);
        assert.ok(tx.maxFeePerGas <= MAX_REGISTRY_FEE_WEI);
        assert.ok(tx.gas * tx.maxFeePerGas <= 10_000_000_000_000_000n);
      }
    }
    const before = r.records()[0]?.post.clear?.hashes.length;
    r.restart();
    r.h.advance(REPLACE_AFTER_S);
    await r.publisher.pump();
    assert.equal(r.records()[0]?.post.clear?.hashes.length, before);
    assert.equal(r.records()[0]?.post.reason, "recovery-limit");
    assert.equal(r.publisher.health().recoveryLimited, 2);
    assert.equal(r.publisher.health().pending, 2);
    await settle(r);
    assert.equal(r.publisher.health().gasSpentLastHour, 42_000);
    assert.equal(r.publisher.health().cleared, 2);
  });

  void it("moves pending cancels and fills to recovery at their own deadlines", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const target = r.h.state.all().find((o) => o.direction === "eth->qrl");
    const withdrawn = r.h.state.all().find((o) => o.direction !== "eth->qrl");
    assert.ok(target !== undefined && withdrawn !== undefined);
    const row = r.h.book.orders.get(target.id);
    assert.ok(row !== undefined);
    r.h.book.addIntent(
      row.id,
      r.h.taker.signFillIntentV1({
        order: row.signed,
        orderDigest: row.digest,
        takerEthAccount: TAKER_ETH,
        releaseSecret: randomBytes32(),
        issuedAt: r.h.now,
      }),
    );
    await r.h.engine.tick();
    r.h.state.delete(withdrawn.id);
    await r.publisher.pump();
    const fill = stateOf(r, target.id).fill;
    const cancel = stateOf(r, withdrawn.id).cancel;
    assert.ok(fill !== undefined && cancel !== undefined);
    assert.equal(fill.state, "sent");
    assert.equal(cancel.state, "sent");
    // Broadcast actions get the inclusion allowance, never past expiry.
    const lateAt = (deadline: number, expiresAt: number): number =>
      Math.min(deadline + INCLUSION_ALLOWANCE_S, expiresAt);
    r.h.advance(
      Math.max(
        lateAt(fill.deadline, stateOf(r, target.id).expiresAt),
        lateAt(cancel.deadline, stateOf(r, withdrawn.id).expiresAt),
      ) - r.h.now,
    );
    await r.publisher.pump();
    for (const op of [
      stateOf(r, target.id).fill,
      stateOf(r, withdrawn.id).cancel,
    ]) {
      assert.equal(op?.reason, "late");
      assert.equal(op.hashes.length, 1);
      assert.equal(op.clear?.hashes.length, 1);
    }
  });

  void it("skips a new post when the estimate runs past its deadline", async () => {
    const r = await rig({ lifetimeS: 600 });
    await r.h.engine.tick();
    r.chain.estimateGas = () => {
      r.h.advance(120);
      return Promise.resolve(88_586n);
    };
    await r.publisher.pump();
    assert.equal(r.chain.calls.includes("sign"), false);
    assert.equal(r.publisher.health().pending, 0);
    assert.ok(r.records().every(({ post }) => post.reason === "late"));
  });

  void it("checks withdrawal again before bumping an existing post", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    const [order] = r.h.state.all();
    assert.ok(order !== undefined);
    r.h.advance(REPLACE_AFTER_S);
    r.h.state.delete(order.id);
    await r.publisher.pump();
    const op = stateOf(r, order.id).post;
    assert.equal(op.reason, "withdrawn");
    assert.equal(op.hashes.length, 1);
    assert.equal(op.clear?.hashes.length, 1);
  });

  void it("keeps quotes on the ladder through inclusion, reader depth, polling and response", async () => {
    for (const delay of [1, 60, 120]) {
      const r = await rig({ lifetimeS: 600 });
      await r.h.engine.tick();
      const [order] = r.h.state.all();
      assert.ok(order !== undefined);
      await r.publisher.pump();
      r.h.advance(delay);
      r.chain.mine();
      r.h.advance(180);
      r.chain.advanceBlocks(3);
      await r.publisher.pump();
      assert.equal(stateOf(r, order.id).post.state, "confirmed");
      r.h.advance(15 + 60);
      await r.h.engine.tick();
      assert.ok(r.h.state.all().some((row) => row.id === order.id));
    }
  });
});

void describe("registry failure isolation", () => {
  void it("keeps quoting when the registry chain is down, reports it, and catches up later", async () => {
    const r = await rig();
    r.chain.down = true;
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(r.h.book.orders.size, 2, "both orders reached the book");
    const snapshot = r.h.health.snapshot();
    assert.equal(snapshot.lastTickErrorCount, 0);
    assert.equal(snapshot.registry.lastError, "rpc");
    assert.ok(snapshot.registry.failures >= 1);
    assert.ok(
      r.logs.some((l) => l.includes("quoting and settlement continue")),
    );
    // A tick during the outage is unaffected too.
    await r.h.engine.tick();
    assert.equal(r.h.health.snapshot().lastTickErrorCount, 0);
    // Back up: after the backoff the posts go out.
    r.chain.down = false;
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 0, "still backing off");
    r.h.advance(16);
    await r.publisher.pump();
    assert.ok(r.chain.pendingCount() >= 2n);
  });

  void it("returns a refused broadcast to the queue and retries it", async () => {
    const r = await rig();
    await r.h.engine.tick();
    r.chain.refuseSends = 2;
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 0);
    const queued = r.records().filter((x) => x.post.state === "queued");
    assert.equal(queued.length, 2);
    assert.ok(queued.every((x) => x.post.attempts === 1));
    r.h.advance(16);
    await r.publisher.pump();
    assert.deepEqual([...r.chain.pool.keys()].sort(), [0n, 1n]);
  });

  void it("never throws out of a pump, even when the state cannot be read", async () => {
    const r = await rig();
    const publisher = new RegistryPublisher({
      cfg: {
        address: protocolV2Config.qrlHtlc,
        post: true,
        fill: true,
        intents: false,
        maxGasPerHour: 20_000_000n,
        confirmations: 3,
        minPostLifeS: 480,
        batchMax: 1,
        batchMaxBytes: 16_384,
      },
      chain: r.chain,
      lane: r.lane,
      chainId: protocolV2Config.qrlChainId,
      journalFile: `${r.journalFile}.other`,
      orders: () => {
        throw new Error("state poisoned");
      },
      assertOwned: () => {
        throw new Error("lease lost");
      },
      nowS: r.h.clock,
      log: () => undefined,
    });
    await publisher.pump();
    assert.equal(publisher.health().queued, 0);
  });
});

void describe("registry review fixes", () => {
  void it("replaces a registry nonce stuck past every fee raise, so a later QRL send is not held up past the bound", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    const first = r.chain.pool.get(0n);
    assert.equal(first?.kind, "post");
    // The node keeps it pending at any fee: nothing is mined.
    const bound = REPLACE_AFTER_S * (MAX_FEE_BUMPS + 1);
    for (let waited = 0; waited < bound; waited += REPLACE_AFTER_S) {
      r.h.advance(REPLACE_AFTER_S);
      await r.publisher.pump();
    }
    const replaced = r.chain.pool.get(0n);
    assert.equal(replaced?.kind, "clear", "an empty send holds the nonce");
    const post = r
      .records()
      .find((x) => x.post.nonce === "0" && x.post.clear !== undefined);
    assert.ok(post !== undefined, "the post is given up");
    assert.equal(post.post.state, "sent");
    assert.equal(r.h.health.snapshot().registry.recovering, 2);
    // A settlement send after it takes the next nonce and mines with it.
    const settlement = await r.lane.submit((nonce) => {
      r.chain.pool.set(nonce, {
        data: "0x01",
        nonce,
        gas: 21_000n,
        maxFeePerGas: TIP * 2n,
        maxPriorityFeePerGas: TIP,
        hash: `0x${"5e".repeat(64)}`,
        kind: "htlc",
      });
      return Promise.resolve(nonce);
    });
    r.chain.mine();
    assert.ok(
      r.chain.mined.some((tx) => tx.kind === "htlc" && tx.nonce === settlement),
    );
    await r.publisher.pump();
    assert.equal(r.publisher.health().cleared, 0);
    assert.equal(r.publisher.health().gasSpentLastHour, 42_000);
    r.chain.advanceBlocks(3);
    await r.publisher.pump();
    assert.equal(r.h.health.snapshot().registry.cleared, 2);
  });

  void it("follows a post whose broadcast answer was lost, and cancels it on withdrawal", async () => {
    const r = await rig();
    await r.h.engine.tick();
    r.chain.loseAnswers = 2;
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 2, "the node took both");
    assert.ok(
      r
        .records()
        .every((x) => x.post.state === "sent" && x.post.hashes.length === 1),
    );
    const [order] = r.h.state.all();
    assert.ok(order !== undefined);
    r.h.state.delete(order.id);
    await r.publisher.pump();
    await settle(r); // posts confirmed; the cancel goes out
    await settle(r); // the cancel lands
    assert.equal(
      r.chain.statuses.get(`0x${order.id}`)?.status,
      RegistryStatus.Cancelled,
      "a withdrawn order does not stay open on chain",
    );
  });

  void it("holds a fill until its post is on chain", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump(); // posts sent, not mined
    const target = r.h.state.all().find((o) => o.direction === "eth->qrl");
    assert.ok(target !== undefined);
    const row = r.h.book.orders.get(target.id);
    assert.ok(row !== undefined);
    r.h.book.addIntent(
      row.id,
      r.h.taker.signFillIntentV1({
        order: row.signed,
        orderDigest: row.digest,
        takerEthAccount: TAKER_ETH,
        releaseSecret: randomBytes32(),
        issuedAt: r.h.now,
      }),
    );
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.deepEqual(
      r.chain.kinds(r.chain.pool.values()).filter((k) => k === "fill"),
      [],
      "no fill ahead of its post",
    );
    assert.equal(stateOf(r, target.id).fill?.state, "queued");
    await settle(r); // the post lands; the fill goes out
    assert.ok(r.chain.kinds(r.chain.pool.values()).includes("fill"));
    await settle(r);
    assert.equal(
      r.chain.statuses.get(`0x${target.id}`)?.status,
      RegistryStatus.Filled,
    );
  });

  void it("re-queues a post the guard held until the hour's window frees room", async () => {
    const r = await rig({ maxGasPerHour: 250_000n });
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r); // 2 x 88,586 gas mined now
    const minedAt = r.h.now;
    r.h.advance(2_400);
    await r.h.engine.tick(); // the old orders expired; new ones listed
    await r.publisher.pump();
    const held = r
      .records()
      .filter((x) => x.post.state === "queued" && x.post.reason === "guard");
    assert.ok(held.length >= 1, "held, not dropped");
    assert.ok(held.every((x) => x.post.nextAttemptAt === minedAt + 3_601));
    r.h.advance(minedAt + 3_601 - r.h.now);
    await r.publisher.pump();
    const sent = new Set(
      [...r.chain.pool.values()].map((tx) => tx.data.slice(10, 74)),
    );
    assert.ok(held.some((x) => sent.has(x.orderId.slice(2))));
  });
});

void describe("registry recovery review fixes", () => {
  void it("holds a recovery raise at the tip ceiling while the ceiling still replaces the stuck copy", async () => {
    const r = await rig();
    const tipCeiling = 50_000_000_000n;
    // A busy node: the first tip is close enough to the ceiling that a 25%
    // raise passes it.
    r.chain.fees = () =>
      Promise.resolve({ baseFee: BASE_FEE, tip: 44_000_000_000n });
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
    r.h.advance(REPLACE_AFTER_S);
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["clear", "clear"]);
    for (const tx of r.chain.pool.values()) {
      assert.equal(tx.maxPriorityFeePerGas, tipCeiling);
      assert.ok(tx.maxFeePerGas <= MAX_REGISTRY_FEE_WEI);
      assert.ok(
        tx.maxFeePerGas * 10n >= (2n * BASE_FEE + 44_000_000_000n) * 11n,
      );
    }
    assert.equal(r.publisher.health().recoveryLimited, 0);
    // At the ceiling no further raise can replace it: visible at the limit.
    r.h.advance(REPLACE_AFTER_S);
    await r.publisher.pump();
    assert.equal(r.publisher.health().recoveryLimited, 2);
    await settle(r);
    assert.equal(r.publisher.health().cleared, 2);
  });

  void it("lets a post broadcast just before its deadline land within its inclusion allowance", async () => {
    const r = await rig({ lifetimeS: 600 });
    await r.h.engine.tick();
    r.h.advance(119); // one second before the last send time
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
    r.h.advance(INCLUSION_ALLOWANCE_S / 2);
    await r.publisher.pump();
    assert.deepEqual(
      r.chain.kinds(r.chain.pool.values()),
      ["post", "post"],
      "not replaced while it can still be included",
    );
    assert.equal(r.publisher.health().recovering, 0);
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
    assert.equal(r.publisher.health().posted, 2);
  });

  void it("gives up a recovery nonce taken with no receipt so later sends go out", async () => {
    const r = await rig({ lifetimeS: 600 });
    await r.h.engine.tick();
    await r.publisher.pump();
    r.h.advance(120 + INCLUSION_ALLOWANCE_S);
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["clear", "clear"]);
    r.chain.takeNonces(2);
    await r.publisher.pump();
    assert.equal(r.publisher.health().lastError, "receipt-missing");
    assert.equal(r.publisher.health().pending, 2);
    r.h.advance(RECEIPT_MISSING_GIVE_UP_S);
    await r.publisher.pump();
    assert.equal(r.publisher.health().pending, 0);
    assert.equal(r.publisher.health().oldestUnresolvedNonce, null);
    for (const { post } of r.records()) {
      assert.equal(post.state, "failed");
      assert.equal(post.reason, "nonce-used");
      assert.equal(post.clear, undefined);
    }
    assert.ok(r.logs.some((l) => l.includes("given up")));
    // A restart keeps them finished.
    r.restart();
    assert.equal(r.publisher.health().pending, 0);
    // New orders post at the node's next nonces.
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.deepEqual([...r.chain.pool.keys()].sort(), [2n, 3n]);
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
  });

  void it("waits for receipts from the first pass that finds the nonce taken, even after a long stay at the limit", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    // Withdrawn posts move to recovery, which stays at the limit and
    // broadcasts nothing.
    r.chain.estimateClearGas = () => Promise.resolve(MAX_CLEAR_GAS + 1n);
    r.h.advance(REPLACE_AFTER_S);
    for (const order of r.h.state.all()) r.h.state.delete(order.id);
    await r.publisher.pump();
    assert.equal(r.publisher.health().recoveryLimited, 2);
    r.h.advance(RECEIPT_MISSING_GIVE_UP_S + REGISTRY_SLOT_S);
    r.chain.takeNonces(2);
    await r.publisher.pump();
    assert.equal(
      r.publisher.health().pending,
      2,
      "a lagging receipt gets its wait",
    );
    assert.equal(r.publisher.health().lastError, "receipt-missing");
    r.h.advance(RECEIPT_MISSING_GIVE_UP_S - REGISTRY_SLOT_S);
    await r.publisher.pump();
    assert.equal(r.publisher.health().pending, 2);
    r.h.advance(REGISTRY_SLOT_S);
    await r.publisher.pump();
    assert.equal(r.publisher.health().pending, 0);
    for (const { post } of r.records()) {
      assert.equal(post.state, "failed");
      assert.equal(post.reason, "nonce-used");
    }
  });
});

/** Post calldata bytes of a journal record, for the batch size limit. */
function payloadBytes(record: RegistryJournalRecord): number {
  const data = record.post.data ?? "";
  return Number(BigInt(`0x${data.slice(10 + 3 * 128, 10 + 4 * 128)}`));
}

void describe("registry batches", () => {
  void it("posts fresh orders together in one postMany, follows it to its confirmations, and counts every order", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    const orders = r.h.state.all();
    assert.equal(orders.length, 2);
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["postMany"]);
    const [batch] = r.publisher.batchSnapshot();
    assert.ok(batch !== undefined);
    assert.equal(batch.nonce, "0");
    assert.deepEqual(
      [...batch.members].sort(),
      orders.map((o) => `0x${o.id}`).sort(),
    );
    for (const order of orders) {
      const post = stateOf(r, order.id).post;
      assert.equal(post.state, "sent");
      assert.equal(post.batch, batch.id);
      assert.equal(post.viaBatch, true);
      assert.equal(post.hashes.length, 0, "the batch holds the hash");
    }
    assert.equal(r.publisher.health().pending, 2);
    r.chain.mine();
    await r.publisher.pump();
    for (const order of orders) {
      assert.equal(stateOf(r, order.id).post.state, "mined");
    }
    r.chain.advanceBlocks(3);
    await r.publisher.pump();
    for (const order of orders) {
      const post = stateOf(r, order.id).post;
      assert.equal(post.state, "confirmed");
      assert.equal(post.batch, undefined);
      assert.equal(
        r.chain.statuses.get(`0x${order.id}`)?.status,
        RegistryStatus.Open,
      );
    }
    assert.equal(r.publisher.batchSnapshot().length, 0, "pruned once final");
    const health = r.h.health.snapshot().registry;
    assert.equal(health.posted, 2);
    const gas = BATCH_GAS.base + 2n * BATCH_GAS.post;
    assert.equal(health.gasSpentLastHour, Number(gas));
    assert.ok(
      r.logs.some((l) => l.includes("post batch of 2 orders confirmed")),
    );
    // A restart posts nothing again.
    r.restart();
    const signs = r.chain.calls.filter((c) => c === "sign").length;
    await r.publisher.pump();
    assert.equal(r.chain.calls.filter((c) => c === "sign").length, signs);
  });

  void it("sends every action on its own when batches are off or the registry has no batch calls", async () => {
    for (const options of [
      { batchMax: 1 },
      { batchMax: 32, batchRegistry: false },
    ]) {
      const r = await rig(options);
      await r.h.engine.tick();
      await r.publisher.pump();
      assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
      assert.equal(r.publisher.batchSnapshot().length, 0);
    }
  });

  void it("cancels withdrawn orders in one cancelMany ahead of the next postMany", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    const old = r.h.state.all();
    assert.equal(old.length, 2);
    for (const order of old) r.h.state.delete(order.id);
    await r.h.engine.tick(); // quotes the ladder again
    await r.publisher.pump();
    const pending = [...r.chain.pool.values()].sort((a, b) =>
      a.nonce < b.nonce ? -1 : 1,
    );
    assert.deepEqual(r.chain.kinds(pending), ["cancelMany", "postMany"]);
    await settle(r);
    for (const order of old) {
      assert.equal(
        r.chain.statuses.get(`0x${order.id}`)?.status,
        RegistryStatus.Cancelled,
      );
      assert.equal(stateOf(r, order.id).cancel?.state, "confirmed");
    }
    assert.equal(r.h.health.snapshot().registry.cancelled, 2);
  });

  void it("sends the orders of a reverted batch one by one, counts one found on chain, and sends no cancel for one withdrawn meanwhile", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    await r.publisher.pump();
    const [a, b] = r.h.state.all();
    assert.ok(a !== undefined && b !== undefined);
    // Order a is on chain already, so the batch reverts as a whole.
    const recordA = stateOf(r, a.id);
    r.chain.statuses.set(`0x${a.id}`, {
      status: RegistryStatus.Open,
      expiresAt: BigInt(recordA.expiresAt),
    });
    r.chain.mine();
    await r.publisher.pump();
    assert.equal(r.publisher.batchSnapshot()[0]?.reason, "reverted");
    // Inside the confirmation window the maker withdraws order b: its
    // post never landed, so nothing may let a cancel go out.
    r.h.state.delete(b.id);
    await r.publisher.pump();
    assert.equal(stateOf(r, b.id).post.state, "sent");
    assert.equal(stateOf(r, b.id).cancel?.state, "queued");
    r.chain.advanceBlocks(3);
    await r.publisher.pump();
    assert.equal(stateOf(r, a.id).post.state, "observed");
    assert.equal(stateOf(r, b.id).post.state, "skipped");
    assert.equal(stateOf(r, b.id).post.reason, "withdrawn");
    await r.publisher.pump();
    assert.equal(stateOf(r, b.id).cancel?.state, "skipped");
    assert.equal(stateOf(r, b.id).cancel?.reason, "unposted");
    const sent = [...r.chain.mined, ...r.chain.pool.values()];
    assert.deepEqual(
      sent.filter((tx) => tx.kind === "cancel" || tx.kind === "cancelMany"),
      [],
    );
    assert.equal(r.h.health.snapshot().registry.lastError, "reverted");
  });

  void it("takes back a batch the endpoint refuses and sends its orders one by one from the same nonce", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    const orders = r.h.state.all();
    assert.equal(orders.length, 2);
    r.chain.refuseSends = 1;
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 0);
    assert.equal(r.publisher.batchSnapshot().length, 0);
    for (const order of orders) {
      const post = stateOf(r, order.id).post;
      assert.equal(post.state, "queued");
      assert.equal(post.attempts, 1);
      assert.equal(post.batch, undefined);
      assert.equal(post.viaBatch, undefined);
      assert.deepEqual(post.hashes, []);
    }
    assert.ok(
      r.logs.some((l) =>
        l.includes("post batch of 2 orders not sent: insufficient funds"),
      ),
    );
    // After the backoff each order goes out alone, and the first takes the
    // nonce the refused batch had: the lane skipped none.
    r.h.advance(15);
    await r.publisher.pump();
    const pending = [...r.chain.pool.values()].sort((a, b) =>
      a.nonce < b.nonce ? -1 : 1,
    );
    assert.deepEqual(r.chain.kinds(pending), ["post", "post"]);
    assert.deepEqual(
      pending.map((tx) => tx.nonce),
      [0n, 1n],
    );
    assert.equal(r.publisher.batchSnapshot().length, 0);
  });

  void it("sends the orders one by one in the same pass when the batch estimate fails", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    r.chain.interrupt = "estimateGas";
    await r.publisher.pump();
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post", "post"]);
    assert.equal(r.publisher.batchSnapshot().length, 0);
    assert.ok(
      r.logs.some((l) =>
        l.includes(
          "post batch of 2 orders not sent (temporary estimateGas failure); its orders go out one by one (1 so far)",
        ),
      ),
    );
  });

  void it("leaves the orders to the single path when one is withdrawn while the batch is prepared", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    const [a, b] = r.h.state.all();
    assert.ok(a !== undefined && b !== undefined);
    const estimate = r.chain.estimateGas.bind(r.chain);
    r.chain.estimateGas = (data: string) => {
      if (SELECTORS[data.slice(0, 10)] === "postMany") r.h.state.delete(b.id);
      return estimate(data);
    };
    await r.publisher.pump();
    assert.equal(r.publisher.batchSnapshot().length, 0);
    assert.deepEqual(r.chain.kinds(r.chain.pool.values()), ["post"]);
    const postA = stateOf(r, a.id).post;
    assert.equal(postA.state, "sent");
    assert.equal(postA.nonce, "0");
    assert.equal(postA.viaBatch, undefined);
    assert.equal(stateOf(r, b.id).post.state, "skipped");
    assert.equal(stateOf(r, b.id).post.reason, "withdrawn");
  });

  void it("sends the orders of a batch whose nonce another transaction took one by one", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    await r.publisher.pump();
    const [a, b] = r.h.state.all();
    assert.ok(a !== undefined && b !== undefined);
    r.chain.takeNonces(1);
    r.chain.statuses.set(`0x${a.id}`, {
      status: RegistryStatus.Open,
      expiresAt: BigInt(stateOf(r, a.id).expiresAt),
    });
    r.h.advance(STALE_SENT_S);
    await r.publisher.pump();
    assert.equal(stateOf(r, a.id).post.state, "observed");
    const single = [...r.chain.pool.values()];
    assert.deepEqual(r.chain.kinds(single), ["post"]);
    const [tx] = single;
    assert.ok(tx !== undefined);
    assert.equal(tx.nonce, 1n);
    assert.equal(tx.data.slice(10, 74), b.id);
    assert.equal(stateOf(r, b.id).post.attempts, 1);
    assert.equal(r.h.health.snapshot().registry.lastError, "dropped");
    await settle(r);
    assert.equal(stateOf(r, b.id).post.state, "confirmed");
  });

  void it("replaces a batch stuck past its orders' deadlines with an empty send and gives the orders up", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    await r.publisher.pump();
    const bound = REPLACE_AFTER_S * (MAX_FEE_BUMPS + 1);
    for (let waited = 0; waited < bound; waited += REPLACE_AFTER_S) {
      r.h.advance(REPLACE_AFTER_S);
      await r.publisher.pump();
    }
    assert.equal(r.chain.pool.get(0n)?.kind, "clear");
    const [batch] = r.publisher.batchSnapshot();
    assert.ok(batch?.clear !== undefined);
    assert.equal(batch.bumps, MAX_FEE_BUMPS);
    assert.equal(batch.reason, "late");
    assert.equal(r.h.health.snapshot().registry.recovering, 1);
    await settle(r);
    assert.equal(r.h.health.snapshot().registry.cleared, 1);
    for (const record of r.records()) {
      assert.equal(record.post.state, "skipped");
      assert.equal(record.post.reason, "late");
    }
    await r.publisher.pump();
    assert.equal(r.chain.pool.size, 0, "nothing goes out again");
  });

  void it("sends a batch the node lost again unchanged, and follows it after a restart", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    r.chain.loseAnswers = 1;
    await r.publisher.pump();
    const first = r.chain.pool.get(0n);
    assert.equal(first?.kind, "postMany");
    assert.ok(r.logs.some((l) => l.includes("broadcast outcome unknown")));
    // The node does not hold it after all.
    r.chain.pool.clear();
    r.restart();
    r.h.advance(STALE_SENT_S);
    await r.publisher.pump();
    const again = r.chain.pool.get(0n);
    assert.equal(again?.kind, "postMany");
    assert.equal(again.data, first.data);
    assert.equal(again.maxPriorityFeePerGas, first.maxPriorityFeePerGas);
    const [batch] = r.publisher.batchSnapshot();
    assert.equal(batch?.hashes.length, 2);
    assert.equal(batch.bumps, 0);
    await settle(r);
    assert.ok(r.records().every((x) => x.post.state === "confirmed"));
    assert.equal(r.h.health.snapshot().registry.posted, 2);
  });

  void it("sends an order too close to its deadline on its own", async () => {
    const life = 480 + BATCH_MIN_LIFE_S;
    const near = await rig({ batchMax: 32, lifetimeS: life });
    await near.h.engine.tick();
    await near.publisher.pump();
    assert.deepEqual(near.chain.kinds(near.chain.pool.values()), [
      "post",
      "post",
    ]);
    const roomy = await rig({ batchMax: 32, lifetimeS: life + 1 });
    await roomy.h.engine.tick();
    await roomy.publisher.pump();
    assert.deepEqual(roomy.chain.kinds(roomy.chain.pool.values()), [
      "postMany",
    ]);
  });

  void it("splits fresh orders by the batch byte limit and shrinks a batch to the hour's room", async () => {
    const sized = await rig({ batchMax: 32 });
    await sized.h.engine.tick();
    await sized.h.engine.tick();
    sized.chain.down = true;
    await sized.publisher.pump(); // plans four posts, sends nothing
    sized.chain.down = false;
    const lengths = sized.records().map(payloadBytes);
    assert.equal(lengths.length, 4);
    const two = Math.max(
      registryPostManyBytes(lengths.slice(0, 2)),
      registryPostManyBytes(lengths.slice(2, 4)),
    );
    const small = await rig({ batchMax: 32, batchMaxBytes: two });
    await small.h.engine.tick();
    await small.h.engine.tick();
    await small.publisher.pump();
    assert.deepEqual(small.chain.kinds(small.chain.pool.values()), [
      "postMany",
      "postMany",
    ]);
    // Four posts in one batch reserve 1.2x 294,400 gas; 250,000 holds two.
    const guarded = await rig({ batchMax: 32, maxGasPerHour: 250_000n });
    await guarded.h.engine.tick();
    await guarded.h.engine.tick();
    await guarded.publisher.pump();
    assert.deepEqual(guarded.chain.kinds(guarded.chain.pool.values()), [
      "postMany",
    ]);
    assert.equal(guarded.publisher.batchSnapshot()[0]?.members.length, 2);
    assert.equal(
      guarded.records().filter((x) => x.post.reason === "guard").length,
      2,
    );
  });

  void it("sends the actions of a lost batch on their own after a restart", async () => {
    const r = await rig({ batchMax: 32 });
    await r.h.engine.tick();
    await r.publisher.pump();
    // A journal written without its batches list, as after a lost entry.
    writeFileSync(
      r.journalFile,
      JSON.stringify({
        version: 1,
        chainId: protocolV2Config.qrlChainId,
        registry: protocolV2Config.qrlHtlc,
        account: r.chain.account,
        records: r.records(),
        spend: [],
      }),
    );
    r.restart();
    assert.ok(
      r.logs.some((l) =>
        l.includes("2 action(s) of a lost batch go out on their own"),
      ),
    );
    for (const record of r.records()) {
      assert.equal(record.post.state, "queued");
      assert.equal(record.post.batch, undefined);
      assert.equal(record.post.viaBatch, true);
      assert.equal(record.post.attempts, 1);
    }
  });
});
