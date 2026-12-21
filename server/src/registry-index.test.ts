import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isArray, isRecord } from "./guards.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  RegistryIndex,
  bookRegistryPolicy,
  fillMatchesOrder,
  type RegistryIndexOptions,
} from "./registry-index.js";
import { sha256Hex } from "./registry-payload.js";
import {
  RegistryRpcBoundError,
  RegistryRpcError,
  parseBlock,
  parseLog,
  type RegistryBlock,
  type RegistryRpc,
  type RegistryRpcLog,
} from "./registry-rpc.js";
import {
  FakeChain,
  MAKER,
  OTHER_MAKER,
  REGISTRY,
  T0,
  bytes32,
  fillBytes,
  fillTerms,
  intentBytes,
  intentPostedLog,
  intentTerms,
  makerEndpointLog,
  orderBytes,
  orderCancelledLog,
  orderFilledLog,
  orderIdOf,
  orderPostedLog,
  orderTerms,
} from "./registry-test-helper.js";

const GENESIS = protocolV2Config.qrlGenesisHash.toLowerCase();
const CHAIN_ID = BigInt(protocolV2Config.qrlChainId);
const directories: string[] = [];

after(() => {
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "registry-index-"));
  directories.push(directory);
  return join(directory, "orders.json.registry");
}

function makeIndex(
  endpoints: RegistryRpc[],
  clock: { now: number },
  options: Partial<RegistryIndexOptions> = {},
): RegistryIndex {
  return new RegistryIndex({
    address: REGISTRY,
    endpoints,
    expectedChainId: CHAIN_ID,
    expectedGenesisHash: GENESIS,
    confirmations: 3,
    startBlock: 0,
    policy: bookRegistryPolicy,
    now: () => clock.now,
    ...options,
  });
}

function postOrder(overrides = {}) {
  const terms = orderTerms(overrides);
  return {
    terms,
    log: orderPostedLog(
      terms.makerQrlAccount,
      orderIdOf(terms),
      BigInt(terms.expiresAt),
      orderBytes(terms),
    ),
  };
}

function statusRecords(index: RegistryIndex): Record<string, unknown> {
  const records = index.status().records;
  assert.ok(isRecord(records));
  return records;
}

// --- real RC1 logs -------------------------------------------------------------

const fixtureUrl = new URL(
  "./registry-rc1-fixture.json",
  import.meta.url.replace("/dist/", "/src/"),
);

/** Serves the recorded RC1 answers through the same parsers as live RPC. */
class FixtureRpc implements RegistryRpc {
  head: number;
  readonly registry: string;
  private readonly blocks = new Map<number, RegistryBlock>();
  private readonly logs: RegistryRpcLog[];

  constructor(raw: unknown, head: number) {
    assert.ok(isRecord(raw));
    const blocks = raw.blocks;
    const logs = raw.logs;
    const registry = raw.registry;
    assert.ok(isArray(blocks) && isArray(logs) && typeof registry === "string");
    for (const block of blocks) {
      const parsed = parseBlock(block);
      assert.ok(parsed !== null);
      this.blocks.set(parsed.number, parsed);
    }
    this.logs = logs.map(parseLog);
    this.registry = registry;
    this.head = head;
  }

  chainId(): Promise<bigint> {
    return Promise.resolve(CHAIN_ID);
  }

  blockNumber(): Promise<number> {
    return Promise.resolve(this.head);
  }

  getBlock(number: number): Promise<RegistryBlock | null> {
    if (number === 0) {
      return Promise.resolve({ number: 0, hash: GENESIS, timestamp: 0 });
    }
    return Promise.resolve(this.blocks.get(number) ?? null);
  }

  getLogs(filter: {
    address: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<RegistryRpcLog[]> {
    return Promise.resolve(
      this.logs.filter(
        (log) =>
          log.address === filter.address &&
          log.blockNumber >= filter.fromBlock &&
          log.blockNumber <= filter.toBlock,
      ),
    );
  }

  timestamp(number: number): number {
    const block = this.blocks.get(number);
    assert.ok(block !== undefined);
    return block.timestamp;
  }
}

void describe(
  "registry index on the recorded RC1 smoke run (blocks 3682 to 3689)",
  { skip: !existsSync(fixtureUrl) },
  () => {
    const raw: unknown = existsSync(fixtureUrl)
      ? JSON.parse(readFileSync(fixtureUrl, "utf8"))
      : null;

    void it("lists the posted order once confirmed, then drops it when it is filled", async () => {
      const rpc = new FixtureRpc(raw, 3686);
      const clock = { now: rpc.timestamp(3686) + 10 };
      const index = makeIndex([rpc], clock, {
        address: rpc.registry,
        startBlock: 3682,
      });
      await index.poll();
      assert.equal(index.status().lastError, null);
      // Confirmed head 3683: the first OrderPosted only.
      const orders = index.listOrders();
      assert.equal(orders.length, 1);
      const [order] = orders;
      assert.ok(order !== undefined);
      assert.equal(order.source.blockNumber, 3683);
      assert.equal(order.source.confirmations, 3);
      assert.equal(order.maker.slice(0, 11), "Q6153d37fa4");
      assert.equal(order.order.direction, "eth->qrl");
      assert.equal(
        sha256Hex(Buffer.from(order.payload.slice(2), "hex")),
        order.orderDigest,
      );

      rpc.head = 3692;
      clock.now = rpc.timestamp(3689) + 10;
      await index.poll();
      assert.equal(index.status().lastError, null);
      assert.deepEqual(index.listOrders(), []);
      const status = index.status();
      // The smoke's intent ran 600 s against the protocol's 120 s cap, so the
      // reader refuses it; the fill still verifies against the held order.
      assert.equal(status.refused, 1);
      assert.equal(status.unverifiedFills, 0);
      assert.deepEqual(statusRecords(index), {
        orders: 2,
        openOrders: 0,
        intents: 0,
        terminals: 0,
        makers: 1,
      });
      const makers = index.listMakers();
      assert.equal(makers.length, 1);
      assert.equal(makers[0]?.endpoint, "https://maker.example/api/quotes");
      assert.equal(makers[0].source.blockNumber, 3688);
      assert.deepEqual(
        index
          .withdrawals()
          .map((withdrawal) => [
            withdrawal.kind,
            withdrawal.source.blockNumber,
          ]),
        [
          ["filled", 3685],
          ["cancelled", 3687],
        ],
      );
    });
  },
);

const batchFixtureUrl = new URL(
  "./registry-rc1-batch-fixture.json",
  import.meta.url.replace("/dist/", "/src/"),
);

void describe(
  "registry index on the recorded RC1 batch smoke run (blocks 7415 and 7416)",
  { skip: !existsSync(batchFixtureUrl) },
  () => {
    const raw: unknown = existsSync(batchFixtureUrl)
      ? JSON.parse(readFileSync(batchFixtureUrl, "utf8"))
      : null;

    void it("lists the 20 orders of one postMany, keyed by log index, then withdraws all 20 with one cancelMany", async () => {
      assert.ok(isRecord(raw) && isRecord(raw.transactions));
      const postMany = raw.transactions.postMany;
      const cancelMany = raw.transactions.cancelMany;
      assert.ok(isRecord(postMany) && isRecord(cancelMany));
      const rpc = new FixtureRpc(raw, 7418);
      const clock = { now: rpc.timestamp(7415) + 10 };
      const index = makeIndex([rpc], clock, {
        address: rpc.registry,
        startBlock: 7415,
      });
      await index.poll();
      assert.equal(index.status().lastError, null);
      const orders = index.listOrders();
      assert.equal(orders.length, 20);
      // Newest first: one transaction, its logs in reverse order.
      assert.deepEqual(
        orders.map((order) => order.source.logIndex),
        Array.from({ length: 20 }, (_, i) => 19 - i),
      );
      for (const order of orders) {
        assert.equal(order.source.blockNumber, 7415);
        assert.equal(order.source.transactionHash, postMany.hash);
        assert.equal(
          sha256Hex(Buffer.from(order.payload.slice(2), "hex")),
          order.orderDigest,
        );
      }
      assert.equal(new Set(orders.map((order) => order.orderId)).size, 20);

      rpc.head = 7419;
      clock.now = rpc.timestamp(7416) + 10;
      await index.poll();
      assert.equal(index.status().lastError, null);
      assert.deepEqual(index.listOrders(), []);
      const withdrawals = index.withdrawals();
      assert.equal(withdrawals.length, 20);
      for (const withdrawal of withdrawals) {
        assert.equal(withdrawal.kind, "cancelled");
        assert.equal(withdrawal.source.blockNumber, 7416);
        assert.equal(withdrawal.source.transactionHash, cancelMany.hash);
      }
      assert.equal(
        new Set(withdrawals.map((withdrawal) => withdrawal.source.logIndex))
          .size,
        20,
      );
    });
  },
);

// --- in-memory chain -----------------------------------------------------------

void describe("registry index", () => {
  void it("lists an open order, keeps its provenance and skips unconfirmed blocks", async () => {
    const chain = new FakeChain(10);
    const { terms, log } = postOrder();
    chain.append([log]); // block 10, dated T0
    chain.append([]);
    chain.append([]);
    const clock = { now: T0 + 30 };
    const index = makeIndex([chain], clock);
    await index.poll();
    assert.deepEqual(index.listOrders(), []);
    chain.append([]);
    await index.poll();
    const [order] = index.listOrders();
    assert.ok(order !== undefined);
    assert.equal(order.orderId, orderIdOf(terms));
    assert.equal(order.source.blockNumber, 10);
    assert.equal(order.source.confirmations, 3);
    assert.equal(order.source.blockTimestamp, T0);
    clock.now = Number(terms.expiresAt);
    assert.deepEqual(index.listOrders(), []);
  });

  void it("closes a held order on a fill even when the fill payload fails a check", async () => {
    const chain = new FakeChain(10);
    const posted = postOrder();
    const intent = intentTerms(posted.terms);
    const fill = fillTerms(posted.terms, intent);
    chain.append([posted.log]);
    // The event's hashlock disagrees with the payload's.
    chain.append([
      orderFilledLog(
        MAKER,
        orderIdOf(posted.terms),
        fill.takerQrlAccount,
        fill.intentDigest,
        bytes32(0x99),
        fillBytes(fill),
      ),
    ]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex([chain], { now: T0 + 200 });
    await index.poll();
    assert.deepEqual(index.listOrders(), []);
    assert.equal(index.status().unverifiedFills, 1);
    const [withdrawal] = index.withdrawals();
    assert.equal(withdrawal?.kind, "filled");
    assert.ok(withdrawal.fill !== undefined, "the event goes to the book");
    assert.equal(withdrawal.fillVerified, false);
    assert.equal(
      fillMatchesOrder(withdrawal, orderBytes(posted.terms)),
      false,
      "an unverified fill does not authorize withdrawal by itself",
    );
  });

  void it("passes a fill that fails against the registry copy to the book, whose own signed order decides", async () => {
    const chain = new FakeChain(10);
    const posted = postOrder();
    // The book holds the same order id with other terms, so the maker's
    // FillV2 names the book's digest and fails against the registry copy.
    const book = orderTerms({ expiresAt: String(T0 + 3600) });
    assert.equal(orderIdOf(book), orderIdOf(posted.terms));
    const fill = fillTerms(book, intentTerms(book));
    chain.append([posted.log]); // T0
    chain.append([]);
    chain.append([]);
    chain.append([
      orderFilledLog(
        MAKER,
        orderIdOf(posted.terms),
        fill.takerQrlAccount,
        fill.intentDigest,
        fill.hashlock,
        fillBytes(fill),
      ),
    ]); // T0 + 180
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex([chain], { now: T0 + 400 });
    await index.poll();
    assert.deepEqual(index.listOrders(), []);
    assert.equal(index.status().unverifiedFills, 1);
    const [withdrawal] = index.withdrawals();
    assert.equal(withdrawal?.kind, "filled");
    assert.ok(withdrawal.fill !== undefined);
    assert.equal(withdrawal.fillVerified, false);
    assert.equal(fillMatchesOrder(withdrawal, orderBytes(book)), true);
    assert.equal(fillMatchesOrder(withdrawal, orderBytes(posted.terms)), false);
  });

  void it("verifies a fill against the held order and intent", async () => {
    const chain = new FakeChain(10);
    const posted = postOrder();
    const intent = intentTerms(posted.terms);
    const fill = fillTerms(posted.terms, intent);
    const payload = intentBytes(intent);
    chain.append([posted.log]); // T0
    chain.append([]);
    chain.append([
      intentPostedLog(
        MAKER,
        orderIdOf(posted.terms),
        intent.takerQrlAccount,
        sha256Hex(payload),
        BigInt(intent.expiresAt),
        payload,
      ),
    ]); // T0 + 120
    chain.append([
      orderFilledLog(
        MAKER,
        orderIdOf(posted.terms),
        fill.takerQrlAccount,
        fill.intentDigest,
        fill.hashlock,
        fillBytes(fill),
      ),
    ]); // T0 + 180
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 400 };
    const index = makeIndex([chain], clock);
    await index.poll();
    assert.equal(index.status().unverifiedFills, 0);
    assert.equal(index.status().refused, 0);
    assert.deepEqual(index.listOrders(), []);
    const [withdrawal] = index.withdrawals();
    assert.equal(withdrawal?.intent?.intentId, sha256Hex(payload));
    assert.equal(withdrawal.fillVerified, true);
    clock.now = T0 + 2 * 3600;
    chain.append(
      [makerEndpointLog(OTHER_MAKER, clock.now + 60, "")],
      clock.now,
    );
    for (let j = 0; j < 3; j += 1) chain.append([], clock.now);
    await index.poll();
    assert.equal(index.withdrawals()[0]?.intent?.intentId, sha256Hex(payload));
  });

  void it("keeps a cancel for an order it never held, for the signed-book effect", async () => {
    const chain = new FakeChain(10);
    chain.append([orderCancelledLog(OTHER_MAKER, bytes32(0x12))]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex([chain], { now: T0 + 60 });
    await index.poll();
    assert.deepEqual(
      index.withdrawals().map((w) => [w.kind, w.maker, w.orderId]),
      [["cancelled", OTHER_MAKER, bytes32(0x12)]],
    );
  });

  void it("caps retained orders per maker", async () => {
    const chain = new FakeChain(10);
    chain.append([postOrder().log, postOrder({ nonce: bytes32(0x43) }).log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex(
      [chain],
      { now: T0 + 60 },
      {
        limits: { maxOrdersPerMaker: 1 },
      },
    );
    await index.poll();
    assert.equal(index.listOrders().length, 1);
    assert.equal(index.status().capped, 1);
    assert.equal(index.status().liveCapped, 1);
    assert.equal(index.status().lastLiveCapAt, (T0 + 60) * 1000);
  });

  void it("keeps all 28 current orders through repeated ten-minute rotations and replay", async () => {
    const chain = new FakeChain(10);
    const clock = { now: T0 };
    const index = makeIndex([chain], clock);
    for (let cycle = 0; cycle < 16; cycle += 1) {
      const start = T0 + cycle * 600;
      const expected: string[] = [];
      for (let minute = 0; minute < 10; minute += 1) {
        const batch = [];
        if (minute < 4) {
          for (let slot = 0; slot < 7; slot += 1) {
            const serial = cycle * 28 + minute * 7 + slot + 1;
            const posted = postOrder({
              nonce: `0x${serial.toString(16).padStart(64, "0")}`,
              issuedAt: String(start),
              expiresAt: String(start + 600),
            });
            batch.push(posted.log);
            expected.push(orderIdOf(posted.terms));
          }
        }
        chain.append(batch);
        clock.now = start + minute * 60;
        if (minute === 6) {
          await index.poll();
          assert.equal(index.status().lastError, null);
          assert.deepEqual(
            index.listOrders().map((row) => row.orderId),
            expected.reverse(),
          );
          assert.ok(Number(statusRecords(index).orders) <= 64);
          assert.equal(index.status().liveCapped, 0);
          assert.equal(index.status().lastLiveCapAt, null);
          if (cycle === 2) assert.ok(Number(index.status().historyCapped) > 0);
        }
      }
    }
    const clean = makeIndex([chain], clock);
    await clean.poll();
    await index.poll();
    assert.deepEqual(clean.listOrders(), index.listOrders());
  });

  void it("releases a live slot on closure and restores the original post on reorg", async () => {
    const chain = new FakeChain(10);
    const first = postOrder();
    const second = postOrder({ nonce: bytes32(0x52) });
    chain.append([first.log]);
    for (let j = 0; j < 3; j += 1) chain.append([]);
    const index = makeIndex(
      [chain],
      { now: T0 + 300 },
      { limits: { maxOrders: 1, maxOrdersPerMaker: 1 } },
    );
    await index.poll();
    chain.append([
      orderCancelledLog(MAKER, orderIdOf(first.terms)),
      second.log,
    ]);
    for (let j = 0; j < 3; j += 1) chain.append([]);
    await index.poll();
    assert.equal(index.listOrders()[0]?.orderId, orderIdOf(second.terms));
    assert.equal(index.withdrawals().length, 1);
    chain.reorgFrom(14);
    for (let j = 0; j < 4; j += 1) chain.append([]);
    await index.poll();
    assert.equal(index.listOrders()[0]?.orderId, orderIdOf(first.terms));
    assert.deepEqual(index.withdrawals(), []);
  });

  void it("restores the original post on reorg even when the history budget is full", async () => {
    const chain = new FakeChain(10);
    const old = postOrder({ nonce: bytes32(0x50) });
    const first = postOrder();
    const second = postOrder({ nonce: bytes32(0x52) });
    const third = postOrder({ nonce: bytes32(0x53) });
    // An earlier closed post fills the history budget of one.
    chain.append([old.log, orderCancelledLog(MAKER, orderIdOf(old.terms))]);
    chain.append([first.log]);
    for (let j = 0; j < 3; j += 1) chain.append([]);
    const index = makeIndex(
      [chain],
      { now: T0 + 600 },
      { limits: { maxOrders: 1, maxOrdersPerMaker: 1 } },
    );
    await index.poll();
    assert.equal(index.listOrders()[0]?.orderId, orderIdOf(first.terms));
    chain.append([
      orderCancelledLog(MAKER, orderIdOf(first.terms)),
      second.log,
      third.log,
      orderCancelledLog(MAKER, orderIdOf(third.terms)),
    ]); // block 15
    for (let j = 0; j < 3; j += 1) chain.append([]);
    await index.poll();
    assert.equal(index.listOrders()[0]?.orderId, orderIdOf(second.terms));
    // The kept post has its own bound: a second closed post past it is
    // capped as history.
    assert.equal(index.status().historyCapped, 1);
    assert.equal(index.status().liveCapped, 0);
    chain.reorgFrom(15);
    for (let j = 0; j < 4; j += 1) chain.append([]);
    await index.poll();
    assert.deepEqual(
      index.listOrders().map((order) => order.orderId),
      [orderIdOf(first.terms)],
    );
    assert.deepEqual(
      index.withdrawals().map((w) => w.orderId),
      [orderIdOf(old.terms)],
    );
  });

  void it("serves each maker's newest announcement, which may withdraw it", async () => {
    const chain = new FakeChain(10);
    chain.append([makerEndpointLog(MAKER, T0 + 3600, "https://a.example/q")]);
    chain.append([
      makerEndpointLog(OTHER_MAKER, T0 + 3600, "https://b.example/q"),
    ]);
    chain.append([makerEndpointLog(OTHER_MAKER, T0, "https://b.example/q")]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 300 };
    const index = makeIndex([chain], clock);
    await index.poll();
    const makers = index.listMakers();
    assert.deepEqual(
      makers.map((maker) => [maker.maker, maker.endpoint]),
      [[MAKER, "https://a.example/q"]],
    );
    // Past the three-hour lookback, measured from the block timestamp.
    clock.now = T0 + 3 * 3600 + 1;
    assert.deepEqual(index.listMakers(), []);
  });

  void it("drops records of blocks that a reorg removed and reads the new fork", async () => {
    const chain = new FakeChain(9);
    const kept = postOrder({ nonce: bytes32(0x45) });
    const moved = postOrder({ nonce: bytes32(0x46) });
    const dropped = postOrder({ nonce: bytes32(0x47) });
    chain.append([kept.log]); // 9
    chain.append([]); // 10
    chain.append([moved.log, dropped.log]); // 11
    chain.append([]); // 12
    const clock = { now: T0 + 60 };
    const index = makeIndex([chain], clock);
    for (let head = 12; head <= 15; head += 1) {
      if (chain.head < head) chain.append([]);
      await index.poll();
    }
    const ids = () =>
      index
        .listOrders()
        .map((order) => order.orderId)
        .sort();
    assert.deepEqual(
      ids(),
      [kept, moved, dropped].map((order) => orderIdOf(order.terms)).sort(),
    );
    // Blocks 11 on are replaced: `moved` lands one block later, `dropped`
    // never comes back.
    chain.reorgFrom(11);
    chain.append([]); // 11
    chain.append([moved.log]); // 12
    for (let i = 0; i < 4; i += 1) chain.append([]);
    await index.poll();
    assert.equal(index.status().lastError, null);
    assert.equal(index.status().reorgs, 1);
    assert.deepEqual(
      ids(),
      [kept, moved].map((order) => orderIdOf(order.terms)).sort(),
    );
    const movedView = index
      .listOrders()
      .find((order) => order.orderId === orderIdOf(moved.terms));
    assert.equal(movedView?.source.blockNumber, 12);
    assert.equal(movedView.source.blockHash, chain.blocks[12]?.hash);
  });

  void it("resyncs from its first block when a reorg is deeper than every remembered block", async () => {
    const chain = new FakeChain(9);
    const kept = postOrder({ nonce: bytes32(0x48) });
    chain.append([kept.log]); // 9
    for (let i = 0; i < 4; i += 1) chain.append([]);
    const index = makeIndex([chain], { now: T0 + 60 }, { startBlock: 5 });
    await index.poll();
    assert.equal(index.listOrders().length, 1);
    chain.reorgFrom(6);
    for (let i = 0; i < 8; i += 1) chain.append([]);
    await index.poll();
    assert.equal(index.status().resyncs, 1);
    assert.deepEqual(index.listOrders(), []);
  });

  void it("re-reads the overlap, so a log the node indexed late is still found", async () => {
    const chain = new FakeChain(10);
    const late = postOrder();
    chain.append([]); // 10: the log is added after the first read
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex([chain], { now: T0 + 60 });
    await index.poll();
    assert.deepEqual(index.listOrders(), []);
    const block = chain.blocks[10];
    assert.ok(block !== undefined);
    block.logs.push(late.log);
    chain.append([]);
    await index.poll();
    assert.equal(index.listOrders().length, 1);
  });

  void it("survives RPC failures, moves to the next endpoint and refuses another chain", async () => {
    const good = new FakeChain(10);
    good.append([postOrder().log]);
    for (let i = 0; i < 3; i += 1) good.append([]);
    const failing = new FakeChain(14);
    failing.failNext = 100;
    const wrongChain = new FakeChain(14);
    wrongChain.chain = CHAIN_ID + 1n;
    const logs: string[] = [];
    const index = makeIndex(
      [failing, wrongChain, good],
      { now: T0 + 60 },
      {
        log: (message) => logs.push(message),
      },
    );
    await index.poll();
    const firstError = index.status().lastError;
    assert.ok(isRecord(firstError));
    assert.match(String(firstError.message), /^endpoint 1: unexpected error/);
    await index.poll();
    const secondError = index.status().lastError;
    assert.ok(isRecord(secondError));
    assert.match(String(secondError.message), /^endpoint 2: chain id differs/);
    await index.poll();
    assert.equal(index.status().lastError, null);
    assert.equal(index.listOrders().length, 1);
    assert.equal(logs.length, 2);
  });

  void it("prunes expired records and keeps memory bounded", async () => {
    const chain = new FakeChain(10);
    const posted = postOrder({ expiresAt: String(T0 + 600) });
    chain.append([posted.log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 60 };
    const index = makeIndex([chain], clock);
    await index.poll();
    assert.equal(statusRecords(index).orders, 1);
    clock.now = T0 + 600 + 3600;
    chain.append([]);
    await index.poll();
    assert.equal(statusRecords(index).orders, 0);
  });
});

void describe("registry index persistence", () => {
  void it("gates withdrawals on a fresh successful poll and the current confirmation depth", async () => {
    const file = tempFile();
    const chain = new FakeChain(10);
    chain.append([orderCancelledLog(MAKER, bytes32(0x12))]);
    chain.append([]);
    const clock = { now: T0 + 100 };
    const shallow = makeIndex([chain], clock, {
      dataFile: file,
      confirmations: 1,
    });
    await shallow.poll();
    assert.equal(shallow.withdrawals().length, 1);
    const resumed = makeIndex([chain], clock, {
      dataFile: file,
      confirmations: 1,
    });
    assert.deepEqual(resumed.withdrawals(), []);
    chain.failNext = 1;
    assert.equal(await resumed.poll(), false);
    assert.deepEqual(resumed.withdrawals(), []);
    assert.equal(await resumed.poll(), true);
    assert.equal(resumed.withdrawals().length, 1);
    chain.failNext = 1;
    await resumed.poll();
    assert.deepEqual(resumed.withdrawals(), []);
    const deeper = makeIndex([chain], clock, {
      dataFile: file,
      confirmations: 3,
    });
    assert.deepEqual(deeper.withdrawals(), []);
    await deeper.poll();
    assert.deepEqual(deeper.withdrawals(), []);
    chain.append([]);
    chain.append([]);
    await deeper.poll();
    assert.equal(deeper.withdrawals().length, 1);
    const fork = makeIndex([chain], clock, {
      dataFile: file,
      confirmations: 3,
    });
    chain.reorgFrom(10);
    for (let j = 0; j < 4; j += 1) chain.append([]);
    await fork.poll();
    assert.deepEqual(fork.withdrawals(), []);
  });

  void it("persists its cursor and records and resumes from them", async () => {
    const file = tempFile();
    const chain = new FakeChain(10);
    const posted = postOrder();
    chain.append([posted.log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 60 };
    const first = makeIndex([chain], clock, { dataFile: file });
    await first.poll();
    assert.ok(existsSync(file));
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(isRecord(saved));
    assert.deepEqual(saved.cursor, {
      number: 10,
      hash: chain.blocks[10]?.hash,
    });

    const ranges: [number, number][] = [];
    const spy: RegistryRpc = {
      chainId: () => chain.chainId(),
      blockNumber: () => chain.blockNumber(),
      getBlock: (number) => chain.getBlock(number),
      getLogs: (filter) => {
        ranges.push([filter.fromBlock, filter.toBlock]);
        return chain.getLogs(filter);
      },
    };
    const second = makeIndex([spy], clock, { dataFile: file });
    // Served from the snapshot before any poll.
    assert.equal(second.listOrders()[0]?.orderId, orderIdOf(posted.terms));
    chain.append([]);
    await second.poll();
    // Resumes at the cursor, re-reading the three-block overlap.
    assert.deepEqual(ranges, [[8, 11]]);
    assert.equal(second.listOrders().length, 1);
  });

  void it("rebuilds from the chain when the snapshot is corrupt or for another registry", async () => {
    const file = tempFile();
    writeFileSync(file, "{not json");
    const chain = new FakeChain(10);
    chain.append([postOrder().log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 60 };
    const corrupt = makeIndex([chain], clock, { dataFile: file });
    assert.deepEqual(corrupt.listOrders(), []);
    await corrupt.poll();
    assert.equal(corrupt.listOrders().length, 1);

    const other = makeIndex([chain], clock, {
      dataFile: file,
      address: `Q${"ef".repeat(64)}`,
    });
    assert.deepEqual(other.listOrders(), []);
  });

  void it("re-checks every persisted log on load", async () => {
    const file = tempFile();
    const chain = new FakeChain(10);
    chain.append([postOrder().log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const clock = { now: T0 + 60 };
    await makeIndex([chain], clock, { dataFile: file }).poll();
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(isRecord(saved) && isArray(saved.logs));
    const [log] = saved.logs;
    assert.ok(isRecord(log) && typeof log.data === "string");
    // Flip one payload byte: the order no longer re-encodes canonically.
    const data = log.data;
    log.data = `${data.slice(0, 700)}${data[700] === "0" ? "1" : "0"}${data.slice(701)}`;
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = makeIndex([chain], clock, { dataFile: file });
    assert.deepEqual(reloaded.listOrders(), []);
    assert.equal(reloaded.status().refused, 1);
  });

  void it("skips the snapshot write when ownership is not verifiable", async () => {
    const file = tempFile();
    const chain = new FakeChain(10);
    chain.append([postOrder().log]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const index = makeIndex(
      [chain],
      { now: T0 + 60 },
      {
        dataFile: file,
        canWrite: () => false,
      },
    );
    await index.poll();
    assert.equal(existsSync(file), false);
    assert.match(String(index.status().lastSaveError), /not verifiable/);
    assert.equal(index.listOrders().length, 1);
  });
});

/** Delegates to a chain; `onLogs` may refuse a getLogs call. */
function wrapChain(
  chain: FakeChain,
  onLogs: (fromBlock: number, toBlock: number) => void,
): RegistryRpc {
  return {
    chainId: () => chain.chainId(),
    blockNumber: () => chain.blockNumber(),
    getBlock: (number) => chain.getBlock(number),
    getLogs: (filter) => {
      onLogs(filter.fromBlock, filter.toBlock);
      return chain.getLogs(filter);
    },
  };
}

void describe("registry index review fixes", () => {
  void it("halves a getLogs range over the bound and still advances", async () => {
    const chain = new FakeChain(15);
    const posted = postOrder();
    chain.append([posted.log]); // 15
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const wide = wrapChain(chain, (fromBlock, toBlock) => {
      if (toBlock - fromBlock + 1 > 4) {
        throw new RegistryRpcBoundError("getLogs answer exceeds the log bound");
      }
    });
    const index = makeIndex([wide], { now: T0 + 400 });
    await index.poll();
    assert.equal(index.status().lastError, null);
    assert.deepEqual(index.status().cursor, {
      number: 15,
      hash: chain.blocks[15]?.hash,
    });
    assert.equal(index.listOrders()[0]?.orderId, orderIdOf(posted.terms));

    // One block over the bound still fails the poll.
    const never = wrapChain(chain, () => {
      throw new RegistryRpcBoundError("getLogs answer exceeds the log bound");
    });
    const stuck = makeIndex([never], { now: T0 + 400 });
    await stuck.poll();
    const error = stuck.status().lastError;
    assert.ok(isRecord(error));
    assert.match(String(error.message), /exceeds the log bound/);
  });

  void it("takes a lagging failover endpoint for a failure and changes nothing", async () => {
    const good = new FakeChain(10);
    good.append([postOrder().log]); // 10
    for (let i = 0; i < 9; i += 1) good.append([]); // head 19
    const lagging = new FakeChain(12); // the same blocks, head 11
    const index = makeIndex([good, lagging], { now: T0 + 400 });
    await index.poll();
    const cursor = index.status().cursor;
    assert.deepEqual(cursor, { number: 16, hash: good.blocks[16]?.hash });
    good.failNext = 1;
    await index.poll(); // fails on the good node, rotates
    await index.poll(); // the lagging node
    const error = index.status().lastError;
    assert.ok(isRecord(error));
    assert.match(String(error.message), /^endpoint 2: endpoint is behind/);
    assert.equal(index.status().reorgs, 0);
    assert.equal(index.status().resyncs, 0);
    assert.deepEqual(index.status().cursor, cursor);
    assert.equal(index.listOrders().length, 1);
  });

  void it("keeps its state through a resync whose reads fail, then matches a clean resync", async () => {
    const file = tempFile();
    const chain = new FakeChain(9);
    chain.append([postOrder({ nonce: bytes32(0x51) }).log]); // 9
    for (let i = 0; i < 4; i += 1) chain.append([]);
    let failLogs = 0;
    const flaky = wrapChain(chain, () => {
      if (failLogs > 0) {
        failLogs -= 1;
        throw new RegistryRpcError("getLogs request failed or timed out");
      }
    });
    const clock = { now: T0 + 60 };
    const index = makeIndex([flaky], clock, { startBlock: 5, dataFile: file });
    await index.poll();
    assert.equal(index.listOrders().length, 1);
    const before = readFileSync(file, "utf8");

    // A reorg below every remembered block, with a new order and a cancel.
    chain.reorgFrom(6);
    chain.append([
      postOrder({ nonce: bytes32(0x52) }).log,
      orderCancelledLog(OTHER_MAKER, bytes32(0x13)),
    ]); // 6
    for (let i = 0; i < 8; i += 1) chain.append([]);
    failLogs = 1;
    await index.poll();
    assert.ok(index.status().lastError !== null);
    assert.equal(index.status().resyncs, 0);
    assert.equal(index.listOrders().length, 1);
    assert.equal(readFileSync(file, "utf8"), before);

    await index.poll();
    assert.equal(index.status().lastError, null);
    assert.equal(index.status().resyncs, 1);
    const clean = makeIndex([chain], clock, { startBlock: 5 });
    await clean.poll();
    assert.deepEqual(index.listOrders(), clean.listOrders());
    assert.deepEqual(index.withdrawals(), clean.withdrawals());
    assert.equal(index.listOrders().length, 1);
    assert.equal(index.withdrawals().length, 1);
    assert.deepEqual(index.status().cursor, clean.status().cursor);

    // The snapshot on disk holds the same records (confirmations are live).
    const records = (target: RegistryIndex) => ({
      orders: target.listOrders().map((order) => ({
        ...order,
        source: { ...order.source, confirmations: 0 },
      })),
      withdrawals: target.withdrawals(),
      cursor: target.status().cursor,
    });
    const reloaded = makeIndex([chain], clock, {
      startBlock: 5,
      dataFile: file,
    });
    assert.deepEqual(reloaded.withdrawals(), []);
    await reloaded.poll();
    assert.deepEqual(records(reloaded), records(index));
  });
});
