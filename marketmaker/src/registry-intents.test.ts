// Requests takers post on the OrderRegistry (MM_REGISTRY_INTENTS), driven
// through the real maker engine, state file, publisher and request reader on
// an in-memory chain: one answer per order, the earliest valid request first,
// restarts, a fill that reverts, and the registry side of the ladder going on
// while the order book does not answer.

import { strict as assert } from "node:assert";
import { after, describe, it } from "node:test";
import { registryPostLifeS, type RegistryConfig } from "./config.js";
import type { EngineRegistry } from "./maker-engine.js";
import {
  OTHER_TAKER_ETH,
  TAKER_ETH,
  makerHarness,
  randomBytes32,
  type MakerHarness,
  type UsdFeedControl,
} from "./maker-test-harness.js";
import type { ManagedOrder } from "./policy.js";
import {
  buildFillIntentV1Payload,
  protocolMessageBytes,
} from "./protocol-signing.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  RegistryStatus,
  encodeRegistryFill,
  kitRegistryPolicy,
  registryFillArgs,
  registryPostArgs,
  wireAccount,
} from "./registry-calls.js";
import type { RegistryIntentLog } from "./registry-chain.js";
import { RegistryIntentReader } from "./registry-intents.js";
import { QrlNonceLane } from "./registry-lane.js";
import {
  decodeRegistryLog,
  registryOrderFromBytes,
  sha256Hex,
  verifyIntentPosted,
  verifyOrderFilled,
} from "./registry-payload.js";
import { RegistryPublisher } from "./registry-publisher.js";
import { FakeRegistryChain } from "./registry-test-chain.js";

interface Rig {
  h: MakerHarness;
  chain: FakeRegistryChain;
  publisher: RegistryPublisher;
  reader: RegistryIntentReader;
  /** Publisher and reader lines. */
  logs: string[];
  /** A process restart: state, engine, publisher and reader built anew over
   *  the same files. */
  restart(): void;
}

const rigs: Rig[] = [];

after(async () => {
  for (const r of rigs) await r.h.close();
});

async function rig(
  options: {
    lifetimeS?: number;
    /** A live USD feed refreshed every 300 s, where the default pins the
     *  ETH mid. */
    market?: UsdFeedControl;
  } = {},
): Promise<Rig> {
  const live: {
    publisher?: RegistryPublisher;
    reader?: RegistryIntentReader;
  } = {};
  const engineRegistry: EngineRegistry = {
    requests: (orderId) => live.reader?.requestsFor(orderId) ?? [],
    canRecordFill: (orderId) => live.publisher?.canRecordFill(orderId) ?? false,
    fillState: (orderId) => live.publisher?.fillState(orderId) ?? "none",
  };
  const h = await makerHarness({
    env: { MM_ORDER_LIFETIME_S: String(options.lifetimeS ?? 600) },
    engineRegistry,
    ...(options.market === undefined
      ? {}
      : {
          usdFeed: true,
          usdFeedControl: options.market,
          usdFeedRefreshS: 300,
        }),
  });
  const chain = new FakeRegistryChain(h.maker.address, h.clock);
  const logs: string[] = [];
  const log = (...args: unknown[]): void => {
    logs.push(args.map(String).join(" "));
  };
  const cfg: RegistryConfig = {
    address: protocolV2Config.qrlHtlc,
    post: true,
    fill: true,
    intents: true,
    maxGasPerHour: 20_000_000n,
    confirmations: 3,
    minPostLifeS: registryPostLifeS(3, 90, 15),
    batchMax: 1,
    batchMaxBytes: 16_384,
  };
  const build = (): void => {
    live.publisher = new RegistryPublisher({
      cfg,
      chain,
      lane: new QrlNonceLane(() => Promise.resolve(chain.pendingCount())),
      chainId: protocolV2Config.qrlChainId,
      journalFile: `${h.stateFile}.registry`,
      orders: () => h.state.all(),
      assertOwned: () => undefined,
      nowS: h.clock,
      log,
    });
    live.reader = new RegistryIntentReader({
      chain,
      chainId: protocolV2Config.qrlChainId,
      registry: cfg.address,
      cursorFile: `${h.stateFile}.registry-intents`,
      orders: () => h.state.all(),
      assertOwned: () => undefined,
      nowS: h.clock,
      log,
    });
  };
  build();
  const r: Rig = {
    h,
    chain,
    get publisher() {
      assert.ok(live.publisher !== undefined);
      return live.publisher;
    },
    get reader() {
      assert.ok(live.reader !== undefined);
      return live.reader;
    },
    logs,
    restart: () => {
      h.restart();
      build();
    },
  };
  rigs.push(r);
  return r;
}

/** Mine one block, then enough empty ones for three confirmations. */
async function settle(r: Rig): Promise<void> {
  r.chain.mine();
  r.chain.advanceBlocks(3);
  await r.publisher.pump();
}

/** The ladder's first orders, posted and confirmed on chain. */
async function posted(r: Rig): Promise<ManagedOrder> {
  await r.h.engine.tick();
  await r.publisher.pump();
  await settle(r);
  const target = r.h.state.all().find((o) => o.direction === "eth->qrl");
  assert.ok(target !== undefined);
  assert.equal(
    r.chain.statuses.get(`0x${target.id}`)?.status,
    RegistryStatus.Open,
  );
  return target;
}

/** A taker's `intent` for this order with the unsigned FillIntentV2 bytes,
 *  in the next block. */
function request(
  r: Rig,
  managed: ManagedOrder,
  options: {
    who?: "taker" | "otherTaker";
    issuedAt?: number;
    /** Another id than the SHA-256 of the bytes. */
    intentId?: string;
    /** Another poster than the intent's taker account. */
    poster?: string;
  } = {},
): { intentId: string; log: RegistryIntentLog; taker: string } {
  const protocol = managed.protocol;
  assert.ok(protocol !== undefined);
  const other = options.who === "otherTaker";
  const signer = other ? r.h.otherTaker : r.h.taker;
  const proposal = signer.signFillIntentV1({
    order: { order: protocol.order, auth: protocol.orderAuth },
    orderDigest: protocol.orderDigest,
    takerEthAccount: other ? OTHER_TAKER_ETH : TAKER_ETH,
    releaseSecret: randomBytes32(),
    issuedAt: options.issuedAt ?? r.h.now,
  });
  const payload = protocolMessageBytes(
    buildFillIntentV1Payload(proposal.intent, proposal.auth),
  );
  const log = r.chain.postIntent({
    maker: r.h.maker.address,
    taker: options.poster ?? signer.address,
    orderId: `0x${managed.id}`,
    payload,
    expiresAt: proposal.auth.expiresAt,
    ...(options.intentId === undefined ? {} : { intentId: options.intentId }),
  });
  return { intentId: sha256Hex(payload), log, taker: signer.address };
}

/** The undecided quotes that hold a rung. */
function quotes(r: Rig): ManagedOrder[] {
  return r.h.state
    .all()
    .filter(
      (o) =>
        o.protocol?.cancelProof === undefined &&
        o.protocol?.fillProof === undefined,
    );
}

/** Let detached book calls finish. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function registryTxs(r: Rig, id: string, kind: string): number {
  return [...r.chain.mined, ...r.chain.pool.values()].filter(
    (tx) => tx.kind === kind && tx.data.slice(10, 74) === id,
  ).length;
}

function order(r: Rig, id: string): ManagedOrder | undefined {
  return r.h.state.all().find((o) => o.id === id);
}

function fillTxs(r: Rig, id: string): number {
  return [...r.chain.mined, ...r.chain.pool.values()].filter(
    (tx) => tx.kind === "fill" && tx.data.slice(10, 74) === id,
  ).length;
}

/** What the taker checks: the fill on chain against the order and the
 *  request it posted, at the block the fill landed in. */
function takerAccepts(r: Rig, managed: ManagedOrder, log: RegistryIntentLog) {
  const fill = r.chain.mined.find(
    (tx) => tx.kind === "fill" && tx.data.slice(10, 74) === managed.id,
  );
  assert.ok(fill !== undefined, "the fill is mined");
  const receipt = r.chain.receipts.get(fill.hash);
  assert.ok(receipt?.success === true);
  const at = r.chain.blockTimes.get(receipt.blockNumber);
  assert.ok(at !== undefined);
  const held = registryOrderFromBytes(
    registryPostArgs(managed).order,
    kitRegistryPolicy,
  );
  const posted = decodeRegistryLog(log);
  assert.ok(posted.kind === "IntentPosted");
  const intent = verifyIntentPosted(
    posted,
    held,
    r.chain.blockTimes.get(log.blockNumber) ?? at,
  );
  const args = registryFillArgs(managed);
  assert.equal(args.intentId, intent.intentId);
  // The mined call carries exactly the arguments checked below.
  assert.equal(fill.data, encodeRegistryFill(args), "the mined calldata");
  return verifyOrderFilled(
    {
      maker: wireAccount(r.h.maker.address),
      orderId: args.orderId,
      taker: args.taker,
      intentId: args.intentId,
      hashlock: args.hashlock,
      payload: args.fill,
    },
    at,
    { order: held, intent },
  );
}

void describe("requests posted on the OrderRegistry", () => {
  void it("answers a valid request once and locks to its taker, with the book down", async () => {
    const r = await rig();
    const target = await posted(r);
    r.h.book.unavailable = true;
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 1);

    await r.h.engine.tick();
    const selected = order(r, target.id);
    assert.equal(
      selected?.protocol?.registryIntent?.intentDigest,
      posted1.intentId,
    );
    assert.ok(selected.protocol.fillProof !== undefined, "fill signed");
    assert.equal(
      selected.protocol.fillProof.fill.intentDigest,
      posted1.intentId,
    );
    assert.equal(selected.takerQrlAccount, posted1.taker);
    assert.equal(selected.lockSentAt, null, "no lock before the fill lands");

    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);
    // Not mined yet: nothing is locked.
    r.h.advance(5);
    await r.h.engine.tick();
    assert.equal(order(r, target.id)?.lockSentAt, null);

    r.chain.mine();
    await r.publisher.pump();
    assert.equal(r.publisher.fillState(target.id), "on-chain");
    const filled = order(r, target.id);
    assert.ok(filled !== undefined);
    const accepted = takerAccepts(r, filled, posted1.log);
    assert.equal(accepted.terms.takerQrlAccount, posted1.taker);
    assert.equal(accepted.intentChecked, true);

    const ethSends = r.h.makerSenders.eth.sent.length;
    r.h.advance(5);
    await r.h.engine.tick();
    const locked = order(r, target.id);
    assert.ok(locked?.lockSentAt !== null && locked?.lockSentAt !== undefined);
    assert.equal(locked.protocol?.fillAcknowledged, true);
    assert.equal(r.h.makerSenders.eth.sent.length, ethSends + 1, "one lock");
    assert.equal(
      r.h.book.lockSentPosts.length,
      0,
      "nothing about the chain fill goes to the book",
    );

    // Later passes answer nothing again and lock nothing again.
    for (let i = 0; i < 4; i += 1) {
      r.h.advance(15);
      r.chain.mine();
      await r.reader.poll();
      await r.h.engine.tick();
      await r.publisher.pump();
    }
    assert.equal(fillTxs(r, target.id), 1);
    assert.equal(r.h.makerSenders.eth.sent.length, ethSends + 1);
  });

  void it("ignores requests that fail the reader checks", async () => {
    const r = await rig();
    const target = await posted(r);
    // An id that is not the digest of the bytes, and a poster that is not
    // the taker the bytes name.
    request(r, target, { intentId: randomBytes32() });
    request(r, target, { poster: r.h.otherTaker.address });
    r.chain.mine();
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 0);
    assert.equal(r.reader.counts.refused, 2);
    await r.reader.poll();
    assert.equal(r.reader.counts.refused, 2, "each refusal is logged once");
    assert.equal(r.logs.filter((line) => line.includes("ignored")).length, 2);

    // A request that passes the reader checks but whose window has not
    // started yet is not live for the engine.
    request(r, target, { issuedAt: r.h.now + 200 });
    r.chain.mine();
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 1);
    await r.h.engine.tick();
    await r.publisher.pump();
    const after = order(r, target.id);
    assert.equal(after?.protocol?.registryIntent, undefined);
    assert.equal(after?.protocol?.fillProof, undefined);
    assert.equal(fillTxs(r, target.id), 0);
  });

  void it("takes the earliest valid request by block and log index, and only that one", async () => {
    const r = await rig();
    const target = await posted(r);
    // Block N: a refused request first, then the other taker's.
    r.h.advance(30);
    request(r, target, { intentId: randomBytes32() });
    const first = request(r, target, { who: "otherTaker" });
    r.chain.mine();
    // Block N+1: an earlier issuance does not move a request ahead.
    r.h.advance(10);
    const later = request(r, target, { issuedAt: r.h.now - 20 });
    r.chain.mine();
    await r.reader.poll();
    assert.deepEqual(
      r.reader.requestsFor(target.id).map((x) => x.intentDigest),
      [first.intentId, later.intentId],
    );
    await r.h.engine.tick();
    const chosen = order(r, target.id);
    assert.equal(
      chosen?.protocol?.registryIntent?.intentDigest,
      first.intentId,
    );
    assert.equal(chosen.takerQrlAccount, first.taker);
    await r.publisher.pump();
    await settle(r);
    assert.equal(fillTxs(r, target.id), 1);
    const filled = order(r, target.id);
    assert.ok(filled !== undefined);
    takerAccepts(r, filled, first.log);
    for (let i = 0; i < 3; i += 1) {
      r.h.advance(15);
      await r.reader.poll();
      await r.h.engine.tick();
      await r.publisher.pump();
    }
    assert.equal(fillTxs(r, target.id), 1, "the later request goes unanswered");
  });

  void it("never fills or locks twice across restarts", async () => {
    const r = await rig();
    const target = await posted(r);
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();

    // A crash between the two writes: the selection reached disk, its fill
    // did not. The restarted kit signs the fill from the same selection.
    const crashed = order(r, target.id);
    assert.ok(crashed?.protocol?.fillProof !== undefined);
    delete crashed.protocol.fillProof;
    r.h.state.upsert(crashed);
    r.restart();
    await r.reader.poll();
    await r.h.engine.tick();
    const resigned = order(r, target.id);
    assert.equal(
      resigned?.protocol?.registryIntent?.intentDigest,
      posted1.intentId,
    );
    assert.ok(resigned.protocol.fillProof !== undefined);
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);

    // A restart with the fill in flight sends it no second time.
    r.restart();
    await r.reader.poll();
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);
    r.chain.mine();
    await r.publisher.pump();
    r.h.advance(5);
    await r.h.engine.tick();
    const ethSends = r.h.makerSenders.eth.sent.length;
    assert.ok(order(r, target.id)?.lockSentAt !== null);

    // A restart after the lock locks nothing again.
    r.restart();
    for (let i = 0; i < 3; i += 1) {
      r.h.advance(15);
      r.chain.mine();
      await r.reader.poll();
      await r.h.engine.tick();
      await r.publisher.pump();
    }
    assert.equal(fillTxs(r, target.id), 1);
    assert.equal(r.h.makerSenders.eth.sent.length, ethSends);
  });

  void it("drops an order whose fill reverts, without a lock and without sending it again", async () => {
    const r = await rig();
    const target = await posted(r);
    request(r, target);
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);
    // The record turns final before the fill is mined (AlreadyFinal).
    const record = r.chain.statuses.get(`0x${target.id}`);
    assert.ok(record !== undefined);
    r.chain.statuses.set(`0x${target.id}`, {
      ...record,
      status: RegistryStatus.Filled,
    });
    r.chain.mine();
    await r.publisher.pump();
    assert.equal(r.publisher.fillState(target.id), "pending");
    const ethSends = r.h.makerSenders.eth.sent.length;
    r.h.advance(5);
    await r.h.engine.tick();
    assert.equal(order(r, target.id)?.lockSentAt, null);

    r.chain.advanceBlocks(3);
    await r.publisher.pump();
    assert.equal(r.publisher.fillState(target.id), "failed");
    r.h.advance(5);
    await r.h.engine.tick();
    assert.equal(order(r, target.id), undefined, "the order is dropped");
    assert.ok(r.h.logs.some((line) => line.includes("dropped without a lock")));
    for (let i = 0; i < 3; i += 1) {
      r.h.advance(15);
      r.chain.mine();
      await r.reader.poll();
      await r.h.engine.tick();
      await r.publisher.pump();
    }
    assert.equal(fillTxs(r, target.id), 1, "no second fill");
    assert.equal(r.h.makerSenders.eth.sent.length, ethSends, "no lock");
  });

  void it("cancels on chain the record of an order whose fill could not be sent", async () => {
    const r = await rig();
    const target = await posted(r);
    request(r, target);
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();
    assert.ok(order(r, target.id)?.protocol?.fillProof !== undefined);
    // The node refuses every send until the fill's deadline has passed.
    r.chain.refuseSends = 1_000;
    for (let i = 0; i < 20; i += 1) {
      if (r.publisher.fillState(target.id) === "failed") break;
      r.h.advance(15);
      await r.publisher.pump();
    }
    assert.equal(r.publisher.fillState(target.id), "failed");
    assert.equal(fillTxs(r, target.id), 0);
    r.chain.refuseSends = 0;
    r.h.advance(5);
    await r.h.engine.tick();
    assert.equal(order(r, target.id), undefined, "dropped without a lock");
    const record = r.chain.statuses.get(`0x${target.id}`);
    assert.ok(record !== undefined);
    assert.ok(record.expiresAt - BigInt(r.h.now) > 180n, "life left to cancel");

    // The record is withdrawn on chain once, through the lane, so takers
    // stop posting requests the maker would ignore.
    await r.publisher.pump();
    r.chain.mine();
    await r.publisher.pump();
    assert.equal(
      r.chain.statuses.get(`0x${target.id}`)?.status,
      RegistryStatus.Cancelled,
    );
    assert.throws(() => request(r, target), /refuses this intent/);
    r.restart();
    for (let i = 0; i < 3; i += 1) {
      r.h.advance(15);
      r.chain.mine();
      await r.publisher.pump();
    }
    assert.equal(registryTxs(r, target.id, "cancel"), 1);
    assert.equal(fillTxs(r, target.id), 0);
  });

  void it("withdraws the book listing once it answers a request posted on chain, without waiting on the book", async () => {
    const r = await rig();
    const target = await posted(r);
    assert.equal(r.h.book.orders.get(target.id)?.status, "open");
    // The book hangs on this order's signed cancellation.
    let release = (): void => undefined;
    r.h.book.cancelGates.set(
      target.id,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1, "the fill did not wait");
    assert.equal(r.h.book.orders.get(target.id)?.status, "open");
    release();
    await flush();
    assert.equal(r.h.book.orders.get(target.id)?.status, "cancelled");
    assert.ok(
      r.h.logs.some((line) => line.includes("withdrawn from the book")),
    );

    // The cancellation stays off the order's state and off the chain: the
    // fill lands, and the lock follows.
    const answered = order(r, target.id);
    assert.equal(answered?.protocol?.cancelProof, undefined);
    r.chain.mine();
    await r.publisher.pump();
    r.h.advance(5);
    await r.h.engine.tick();
    const locked = order(r, target.id);
    assert.ok(locked !== undefined);
    assert.notEqual(locked.lockSentAt, null);
    takerAccepts(r, locked, posted1.log);
    for (let i = 0; i < 3; i += 1) {
      r.h.advance(15);
      r.chain.mine();
      await r.publisher.pump();
    }
    assert.equal(registryTxs(r, target.id, "cancel"), 0);
  });

  void it("answers a request posted on chain while the book cannot list the quote's proposals", async () => {
    const r = await rig();
    const target = await posted(r);
    r.h.book.failIntents = true;
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();
    const selected = order(r, target.id);
    assert.equal(
      selected?.protocol?.registryIntent?.intentDigest,
      posted1.intentId,
    );
    assert.ok(selected.protocol.fillProof !== undefined);
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);
  });

  void it("serves a proposal on the book first, and then leaves the chain's requests alone", async () => {
    const r = await rig();
    const target = await posted(r);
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
    request(r, target, { who: "otherTaker" });
    r.chain.mine();
    await r.reader.poll();
    await r.h.engine.tick();
    const selected = order(r, target.id);
    assert.ok(selected?.protocol?.selectedIntent !== undefined);
    assert.equal(selected.protocol.registryIntent, undefined);
    assert.equal(selected.takerQrlAccount, r.h.taker.address);
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 1);
  });
});

void describe("the request reader", () => {
  void it("drops a request a reorg removed and resumes from its cursor after a restart", async () => {
    const r = await rig();
    const target = await posted(r);
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 1);
    r.chain.reorg(posted1.log.blockNumber);
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 0);

    const again = request(r, target);
    r.chain.mine();
    await r.reader.poll();
    r.restart();
    assert.deepEqual(
      r.reader.requestsFor(target.id).map((x) => x.intentDigest),
      [again.intentId],
      "held requests survive a restart",
    );
    // Past its window the request is no longer handed out.
    r.h.advance(121);
    assert.equal(r.reader.requestsFor(target.id).length, 0);
  });

  void it("reads a range in smaller parts when the node answers too many logs", async () => {
    const r = await rig();
    const target = await posted(r);
    const other = r.h.state.all().find((o) => o.direction === "qrl->eth");
    assert.ok(other !== undefined);
    const first = request(r, target);
    r.chain.mine();
    const second = request(r, other);
    r.chain.mine();
    // Two requests in one block, past what one read takes.
    request(r, target, { who: "otherTaker" });
    request(r, other, { who: "otherTaker" });
    r.chain.mine();
    r.chain.maxLogs = 1;
    await r.reader.poll();
    assert.deepEqual(
      r.reader.requestsFor(target.id).map((x) => x.intentDigest),
      [first.intentId],
    );
    assert.deepEqual(
      r.reader.requestsFor(other.id).map((x) => x.intentDigest),
      [second.intentId],
    );
    assert.ok(r.logs.some((line) => line.includes("skipped")));
  });
});

void describe("the registry side with the book down", () => {
  void it("keeps posting, cancelling and reposting registry orders while the book does not answer", async () => {
    const r = await rig();
    r.h.health.markRuntimeVerified();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    assert.equal(r.h.health.snapshot().bookUnavailable, false);
    r.h.book.unavailable = true;
    const bookCalls = (): number => r.h.book.calls.length;
    const statuses = new Set<string>();
    const openOnChain = (): string[] =>
      [...r.chain.statuses.entries()]
        .filter(
          ([, s]) =>
            s.status === RegistryStatus.Open && s.expiresAt > BigInt(r.h.now),
        )
        .map(([id]) => id);
    const startCalls = bookCalls();
    const readsPerTick: number[] = [];
    const minOpen: number[] = [];
    let maxQuotes = 0;
    const before = new Set(r.h.state.all().map((o) => o.id));
    let repriced: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      r.h.advance(15);
      if (i === 10) {
        // The mid moves: every quote is withdrawn and replaced.
        repriced = r.h.state
          .all()
          .filter((o) => o.protocol?.cancelProof === undefined)
          .map((o) => o.id);
        for (const o of r.h.state.all()) {
          o.quotedMidMilli = "1";
          r.h.state.upsert(o);
        }
      }
      const ticked = bookCalls();
      await r.h.engine.tick();
      readsPerTick.push(bookCalls() - ticked);
      const health = r.h.health.snapshot();
      assert.equal(health.bookUnavailable, true);
      statuses.add(health.status);
      await r.publisher.pump();
      if (i % 4 === 3) {
        r.chain.mine();
        await r.publisher.pump();
      }
      if (i >= 8) minOpen.push(openOnChain().length);
      maxQuotes = Math.max(maxQuotes, quotes(r).length);
    }
    const ids = new Set(
      r.chain.mined
        .filter((tx) => tx.kind === "post")
        .map((tx) => tx.data.slice(10, 74)),
    );
    const postedWhileDown = [...ids].filter((id) => !before.has(id));
    // 20 minutes at a 600-second life: the ladder is replaced on chain more
    // than once, every rung stays live on chain, and the reprice withdraws
    // the orders that still had over 3 minutes to live.
    assert.ok(postedWhileDown.length >= 8, `${postedWhileDown.length} posts`);
    assert.ok(
      Math.min(...minOpen) >= 4,
      `four rungs live on chain at every step: ${minOpen.join(",")}`,
    );
    assert.equal(maxQuotes, 4, "never more quotes than rungs");
    const cancelled = r.chain.mined
      .filter((tx) => tx.kind === "cancel")
      .map((tx) => tx.data.slice(10, 74));
    assert.equal(repriced.length, 4);
    assert.deepEqual(cancelled.sort(), [...repriced].sort(), "reprice cancels");
    assert.ok(bookCalls() > startCalls, "the book was asked");
    assert.deepEqual(
      [...new Set(readsPerTick)],
      [1],
      "one look at the book per tick, from the first tick of the outage",
    );
    assert.ok(
      r.h.logs.some((line) => line.includes("withdrawn without the book")),
    );
    // Degraded at every tick of the outage, the reprice tick included,
    // whose quotes all went on without the book and counted no error.
    assert.deepEqual([...statuses], ["degraded"]);

    // The book answers again: it lists the live quotes, and the quotes
    // withdrawn while it was down leave at their signed expiry.
    r.h.book.unavailable = false;
    for (let i = 0; i < 8; i += 1) {
      r.h.advance(15);
      await r.h.engine.tick();
      await r.publisher.pump();
    }
    const live = quotes(r);
    assert.equal(live.length, 4);
    for (const o of live) {
      assert.equal(r.h.book.orders.get(o.id)?.status, "open", o.id);
    }
    assert.equal(r.h.state.all().length, 4, "withdrawn quotes are gone");
    const recovered = r.h.health.snapshot();
    assert.equal(recovered.bookUnavailable, false);
    assert.equal(recovered.status, "ok");
  });

  void it("keeps one quote per rung while the book refuses new listings", async () => {
    const r = await rig();
    await r.h.engine.tick();
    await r.publisher.pump();
    await settle(r);
    // The book answers reads but takes no new listing, so every replacement
    // comes back to it as unknown.
    r.h.book.failCreate = true;
    for (let i = 0; i < 40; i += 1) {
      r.h.advance(15);
      if (i === 4) {
        for (const o of r.h.state.all()) {
          o.quotedMidMilli = "1";
          r.h.state.upsert(o);
        }
      }
      await r.h.engine.tick();
      await r.publisher.pump();
      if (i % 4 === 3) {
        r.chain.mine();
        await r.publisher.pump();
      }
      assert.ok(quotes(r).length <= 4, `step ${i}: ${quotes(r).length} quotes`);
    }
    const posts = r.chain.mined.filter((tx) => tx.kind === "post").length;
    assert.ok(posts >= 8, `${posts} posts`);
    r.h.book.failCreate = false;
    // The book gets them once its admission backoff (at most 300 s) lets
    // the kit try again.
    for (let i = 0; i < 22; i += 1) {
      r.h.advance(15);
      await r.h.engine.tick();
    }
    assert.equal(quotes(r).length, 4);
    for (const o of quotes(r)) {
      assert.equal(r.h.book.orders.get(o.id)?.status, "open", o.id);
    }
  });
});

void describe("last look at the price before answering a request posted on chain", () => {
  void it("withdraws the quote when the price moved past what the cached mid shows, with the book down", async () => {
    const market: UsdFeedControl = { ethUsd: 2_000, down: false, fetches: 0 };
    const r = await rig({ market });
    const target = await posted(r);
    assert.equal(target.quotedMidMilli, "2000000");
    r.h.book.unavailable = true;
    // The market moves 50% while the cached mid is 40 s old, inside the
    // 300 s refresh.
    r.h.advance(40);
    market.ethUsd = 3_000;
    request(r, target);
    r.chain.mine();
    await r.reader.poll();
    assert.equal(r.reader.requestsFor(target.id).length, 1);

    await r.h.engine.tick();
    assert.equal(market.fetches, 2, "the last look fetched the price");
    const withdrawn = order(r, target.id);
    assert.ok(withdrawn !== undefined);
    assert.equal(withdrawn.protocol?.fillProof, undefined, "no fill signed");
    assert.equal(withdrawn.protocol?.registryIntent, undefined);
    assert.ok(
      withdrawn.protocol?.cancelProof !== undefined,
      "withdrawn with a signed cancellation",
    );
    assert.ok(
      r.h.logs.some((l) =>
        l.includes(
          "withdrawn without the book (reprice at the last look, now 3000000)",
        ),
      ),
    );
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 0);
    assert.equal(registryTxs(r, target.id, "cancel"), 1, "cancelled on chain");
  });

  void it("cancels the book listing when a request posted on chain meets a moved price, with the book up", async () => {
    const market: UsdFeedControl = { ethUsd: 2_000, down: false, fetches: 0 };
    const r = await rig({ market });
    const target = await posted(r);
    r.h.advance(40);
    market.ethUsd = 3_000;
    request(r, target);
    r.chain.mine();
    await r.reader.poll();

    await r.h.engine.tick();
    assert.equal(market.fetches, 2);
    assert.equal(r.h.book.orders.get(target.id)?.status, "cancelled");
    assert.equal(order(r, target.id), undefined, "the order left the state");
    assert.ok(
      r.h.logs.some((l) =>
        l.includes("repriced off the book at the last look"),
      ),
    );
    await r.publisher.pump();
    assert.equal(fillTxs(r, target.id), 0);
    assert.equal(registryTxs(r, target.id, "cancel"), 1, "cancelled on chain");
  });

  void it("leaves a request unanswered while the feed is down and answers it once a fresh price comes", async () => {
    const market: UsdFeedControl = { ethUsd: 2_000, down: false, fetches: 0 };
    const r = await rig({ market });
    const target = await posted(r);
    r.h.book.unavailable = true;
    r.h.advance(40);
    market.down = true;
    const posted1 = request(r, target);
    r.chain.mine();
    await r.reader.poll();

    await r.h.engine.tick();
    assert.equal(market.fetches, 2, "one attempt");
    const held = order(r, target.id);
    assert.ok(held !== undefined);
    assert.equal(held.protocol?.fillProof, undefined, "no fill signed");
    assert.equal(held.protocol?.registryIntent, undefined);
    assert.equal(held.protocol?.cancelProof, undefined, "the quote stays");
    assert.ok(
      r.h.logs.some((l) =>
        l.includes(
          "leaves a request posted on chain for now: no fresh price (last fetched 40s ago)",
        ),
      ),
    );

    market.down = false;
    r.h.advance(15);
    await r.h.engine.tick();
    assert.equal(market.fetches, 3);
    const answered = order(r, target.id);
    assert.equal(
      answered?.protocol?.registryIntent?.intentDigest,
      posted1.intentId,
    );
    assert.ok(answered.protocol.fillProof !== undefined, "fill signed");
  });
});
