import { describe, expect, it } from "vitest";
import { QRL_LEG, QRL_ORDER_REGISTRY } from "@/config";
import {
  EMPTY_CHAIN_BOOK,
  REGISTRY_WINDOW_BLOCKS,
  RegistryReader,
  bookOrderKey,
  foldRegistryLogs,
  formatFeeQuanta,
  mergeOrderSources,
  orderKey,
  type ChainBookState,
  type RegistryLogRecord,
} from "./chainBook";
import type { OrderView } from "./orderbook";
import { orderDigest } from "./orderSigning";
import { isArray, isRecord } from "@/utils/guards";
import { isQip55QrlAddress } from "./qip55";
import { registryEventTopic, sha256Hex } from "./registry-payload";
import fixture from "../../../server/src/registry-rc1-fixture.json";
import batchFixture from "../../../server/src/registry-rc1-batch-fixture.json";

const quantity = (value: string): number => Number(BigInt(value));

interface RecordedLog {
  address: string;
  blockNumber: string;
  blockHash: string;
  logIndex: string;
  transactionHash: string;
  topics: string[];
  data: string;
}
const recordLogs = (logs: RecordedLog[]): RegistryLogRecord[] =>
  logs.map((log) => ({
    address: log.address,
    blockNumber: quantity(log.blockNumber),
    blockHash: log.blockHash.toLowerCase(),
    logIndex: quantity(log.logIndex),
    transactionHash: log.transactionHash.toLowerCase(),
    topics: log.topics.map((topic) => topic.toLowerCase()),
    data: log.data,
  }));
const recordBlocks = (list: { number: string; hash: string; timestamp: string }[]) =>
  new Map(
    list.map((block) => [
      quantity(block.number),
      { hash: block.hash.toLowerCase(), timestamp: quantity(block.timestamp) },
    ]),
  );

const fixtureLogs = recordLogs(fixture.logs);
const blocks = recordBlocks(fixture.blocks);
const ts = (number: number): number => {
  const block = blocks.get(number);
  if (block === undefined) throw new Error(`no fixture block ${number}`);
  return block.timestamp;
};
const through = (number: number) => fixtureLogs.filter((log) => log.blockNumber <= number);
const MAKER =
  "Q6153d37fa4da7193e6219dcbd2bbe62fa12905b1799cdaa753386a8413d6fb6104b40db2ae6d2b832c656d86e84b2dbd82d2896fa1a2f3155aad9e7d10be3298";

describe("the pinned registry", () => {
  it("is the RC1 batch OrderRegistry of the recorded smoke run, in QIP-55 form", () => {
    expect(QRL_ORDER_REGISTRY).toBe(batchFixture.registry);
    expect(isQip55QrlAddress(QRL_ORDER_REGISTRY)).toBe(true);
    expect(batchFixture.chainId).toBe(QRL_LEG.chainIdHex);
  });

  it("reads a window that covers the longest order lifetime at 60 s slots", () => {
    expect(REGISTRY_WINDOW_BLOCKS * 60).toBeGreaterThanOrEqual(48 * 3600 + 300);
    expect(REGISTRY_WINDOW_BLOCKS).toBeLessThan(5000);
  });
});

describe("folding the recorded RC1 smoke run", () => {
  it("lists the first posted order while nothing closed it", () => {
    const folded = foldRegistryLogs(through(3683), (n) => blocks.get(n)?.timestamp, ts(3686) + 10);
    expect(folded.missing).toEqual([]);
    expect(folded.orders).toHaveLength(1);
    const [entry] = folded.orders;
    expect(entry?.blockNumber).toBe(3683);
    expect(entry?.view.makerQrlAccount).toBe(MAKER);
    expect(entry?.view.direction).toBe("eth->qrl");
    expect(entry?.view.asset).toBe("ETH");
    expect(entry?.view.makerEthAccount).toBe("0x1111111111111111111111111111111111111111");
    expect(entry?.view.id).toBe(entry?.order.orderId.slice(2));
    expect(entry?.view.orderDigest).toBe(sha256Hex(entry?.order.bytes ?? new Uint8Array()));
    expect(entry?.view.makerAuth).toBeUndefined();
  });

  it("drops the filled order and lists the second post, closing by topics", () => {
    const folded = foldRegistryLogs(through(3686), (n) => blocks.get(n)?.timestamp, ts(3686) + 10);
    expect(folded.orders.map((entry) => entry.blockNumber)).toEqual([3686]);
    expect(folded.closed.size).toBe(1);
    const filled = fixtureLogs.find((log) => log.topics[0] === registryEventTopic("OrderFilled"));
    expect(
      folded.closed.has(
        orderKey(`Q${filled?.topics[1]?.slice(2) ?? ""}`, filled?.topics[2]?.slice(0, 66) ?? ""),
      ),
    ).toBe(true);
  });

  it("lists nothing once the second order is cancelled", () => {
    const folded = foldRegistryLogs(fixtureLogs, (n) => blocks.get(n)?.timestamp, ts(3689) + 10);
    expect(folded.orders).toEqual([]);
    expect(folded.closed.size).toBe(2);
  });

  it("asks for the block time of a live post before it lists it", () => {
    const folded = foldRegistryLogs(through(3686), () => undefined, ts(3686) + 10);
    expect(folded.orders).toEqual([]);
    expect(folded.missing).toEqual([3686]);
  });

  it("leaves out an expired post without reading its block", () => {
    const folded = foldRegistryLogs(through(3683), () => undefined, 1_797_236_813);
    expect(folded.orders).toEqual([]);
    expect(folded.missing).toEqual([]);
  });

  it("refuses a post whose payload fails the reader checks", () => {
    const posted = through(3683).map((log) =>
      log.topics[0] === registryEventTopic("OrderPosted")
        ? { ...log, topics: [log.topics[0], `0x${"77".repeat(64)}`, log.topics[2] ?? ""] }
        : log,
    );
    const folded = foldRegistryLogs(posted, (n) => blocks.get(n)?.timestamp, ts(3686) + 10);
    expect(folded.orders).toEqual([]);
  });

  it("keeps only the first post of an id", () => {
    const first = through(3683);
    const repeat = first.map((log) => ({ ...log, blockNumber: 3686, logIndex: 9 }));
    const folded = foldRegistryLogs(
      [...repeat, ...first],
      (n) => blocks.get(n)?.timestamp,
      ts(3686) + 10,
    );
    expect(folded.orders.map((entry) => entry.blockNumber)).toEqual([3683]);
  });
});

describe("folding the recorded RC1 batch smoke run", () => {
  const batchLogs = recordLogs(batchFixture.logs);
  const batchBlocks = recordBlocks(batchFixture.blocks);
  const at = (number: number): number => batchBlocks.get(number)?.timestamp ?? 0;

  it("lists all 20 orders of one postMany, each from its own log", () => {
    const posted = batchLogs.filter((log) => log.blockNumber === 7415);
    expect(posted).toHaveLength(20);
    const folded = foldRegistryLogs(posted, (n) => batchBlocks.get(n)?.timestamp, at(7415) + 10);
    expect(folded.missing).toEqual([]);
    expect(folded.orders).toHaveLength(20);
    expect(new Set(folded.orders.map((entry) => entry.view.id)).size).toBe(20);
    for (const entry of folded.orders) {
      expect(entry.blockNumber).toBe(7415);
      expect(entry.view.orderDigest).toBe(sha256Hex(entry.order.bytes));
    }
  });

  it("lists nothing once one cancelMany withdraws all 20", () => {
    const folded = foldRegistryLogs(batchLogs, (n) => batchBlocks.get(n)?.timestamp, at(7416) + 10);
    expect(folded.orders).toEqual([]);
    expect(folded.closed.size).toBe(20);
  });
});

function view(overrides: Partial<OrderView> = {}): OrderView {
  return {
    id: "aa".repeat(32),
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "50000000000000000",
    toAmount: "100000000000000000000",
    makerEthAccount: "0x1111111111111111111111111111111111111111",
    makerQrlAccount: MAKER,
    status: "open",
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    createdAt: 1,
    updatedAt: 1,
    orderDigest: `0x${"01".repeat(32)}`,
    ...overrides,
  };
}

function chainState(views: OrderView[], closed: string[] = []): ChainBookState {
  const folded = foldRegistryLogs(through(3683), (n) => blocks.get(n)?.timestamp, ts(3686) + 10);
  const template = folded.orders[0];
  if (template === undefined) throw new Error("fixture order missing");
  return {
    orders: views.map((entry) => ({ ...template, view: entry })),
    closed: new Set(closed),
    ready: true,
  };
}

describe("one list from the book and the chain", () => {
  it("finds a signed book row of the same order under the chain's digest", () => {
    // The book digests a signed row from its body and proof; the chain from
    // the posted bytes. The same OrderV2 gives the same digest, so the row
    // is labelled as listed in both places.
    const folded = foldRegistryLogs(through(3683), (n) => blocks.get(n)?.timestamp, ts(3686) + 10);
    const entry = folded.orders[0];
    if (entry === undefined) throw new Error("fixture order missing");
    const { terms } = entry.order;
    const bookDigest = orderDigest(
      {
        direction: terms.direction,
        asset: "ETH",
        fromAmount: terms.fromAmount,
        toAmount: terms.toAmount,
        makerEthAccount: entry.view.makerEthAccount,
        makerQrlAccount: terms.makerQrlAccount,
        visibility: "public",
      },
      {
        issuedAt: terms.issuedAt,
        expiresAt: terms.expiresAt,
        nonce: terms.nonce,
        makerTokenCommitment: terms.makerTokenCommitment,
        shareTokenCommitment: terms.shareTokenCommitment,
      },
    );
    expect(bookDigest).toBe(entry.order.orderDigest);
    const bookRow = { ...entry.view, orderDigest: bookDigest };
    const merged = mergeOrderSources([bookRow], true, {
      orders: folded.orders,
      closed: new Set(),
      ready: true,
    });
    expect(merged.orders).toHaveLength(1);
    expect(merged.sources.get(bookRow.id)).toBe("both");
  });

  it("marks the same order in both places once, as both", () => {
    const same = view();
    const merged = mergeOrderSources([same], true, chainState([{ ...same }]));
    expect(merged.orders).toEqual([same]);
    expect(merged.sources.get(same.id)).toBe("both");
  });

  it("adds chain-only orders while the book answers", () => {
    const book = view();
    const chainOnly = view({ id: "bb".repeat(32), orderDigest: `0x${"02".repeat(32)}` });
    const merged = mergeOrderSources([book], true, chainState([chainOnly]));
    expect(merged.orders?.map((order) => order.id)).toEqual([book.id, chainOnly.id]);
    expect(merged.sources.get(book.id)).toBe("book");
    expect(merged.sources.get(chainOnly.id)).toBe("chain");
  });

  it("drops a book row the chain cancelled or filled", () => {
    const book = view();
    const merged = mergeOrderSources([book], true, chainState([], [bookOrderKey(book)]));
    expect(merged.orders).toEqual([]);
  });

  it("keeps the book's terms when the chain holds other terms under the same id", () => {
    const book = view();
    const other = view({ orderDigest: `0x${"03".repeat(32)}` });
    const merged = mergeOrderSources([book], true, chainState([other]));
    expect(merged.orders).toEqual([book]);
    expect(merged.sources.get(book.id)).toBe("book");
  });

  it("lists the chain's orders alone when no book answers", () => {
    const book = view();
    const chainOnly = view({ id: "bb".repeat(32), orderDigest: `0x${"02".repeat(32)}` });
    const merged = mergeOrderSources([book], false, chainState([{ ...book }, chainOnly]));
    expect(merged.orders?.map((order) => order.id)).toEqual([book.id, chainOnly.id]);
    expect(merged.sources.get(book.id)).toBe("chain");
  });

  it("stays loading until the book or the chain has something", () => {
    expect(mergeOrderSources(null, false, EMPTY_CHAIN_BOOK).orders).toBeNull();
    expect(mergeOrderSources([], false, EMPTY_CHAIN_BOOK).orders).toEqual([]);
  });
});

/** The one log filter of a qrl_getLogs call. */
function logFilter(params: unknown): { fromBlock: string; toBlock: string; address: unknown } {
  const filter = isArray(params) ? params[0] : undefined;
  if (!isRecord(filter)) throw new Error("no log filter");
  return {
    fromBlock: String(filter.fromBlock),
    toBlock: String(filter.toBlock),
    address: filter.address,
  };
}

/** Serves the recorded run as a node whose head can move. */
class FixtureRpc {
  head = 3686;
  calls: { method: string; params: unknown[] }[] = [];
  hashOverride = new Map<number, string>();

  readonly rpc = (method: string, params: unknown[]): Promise<unknown> => {
    this.calls.push({ method, params });
    if (method === "qrl_blockNumber") return Promise.resolve(`0x${this.head.toString(16)}`);
    if (method === "qrl_getBlockByNumber") {
      const number = quantity(String(params[0]));
      const block = blocks.get(number);
      if (block === undefined) return Promise.reject(new Error("unknown block"));
      return Promise.resolve({
        number: `0x${number.toString(16)}`,
        hash: this.hashOverride.get(number) ?? block.hash,
        timestamp: `0x${block.timestamp.toString(16)}`,
      });
    }
    if (method === "qrl_getLogs") {
      const filter = logFilter(params);
      expect(filter.address).toBe(QRL_ORDER_REGISTRY);
      const from = quantity(filter.fromBlock);
      const to = quantity(filter.toBlock);
      expect(to).toBeLessThanOrEqual(this.head);
      expect(to - from).toBeLessThan(5000);
      // The 14 Dec recording comes from the first RC1 instance. The reader
      // works the same for any instance, so this node serves those logs as
      // the pinned registry's.
      return Promise.resolve(
        fixture.logs
          .filter((log) => {
            const number = quantity(log.blockNumber);
            return (
              number >= from &&
              number <= to &&
              log.topics[0] !== registryEventTopic("IntentPosted") &&
              log.topics[0] !== registryEventTopic("MakerEndpoint")
            );
          })
          .map((log) => ({ ...log, address: QRL_ORDER_REGISTRY })),
      );
    }
    return Promise.reject(new Error(`unexpected ${method}`));
  };

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }
}

describe("the page's registry reader", () => {
  it("reads the window once, then only new blocks with a short overlap", async () => {
    const node = new FixtureRpc();
    let now = ts(3686) + 10;
    const reader = new RegistryReader(
      node.rpc,
      () => Promise.resolve(),
      () => now,
    );
    expect(await reader.poll()).toBe(true);
    expect(node.count("qrl_getLogs")).toBe(3);
    const first = node.calls.find((call) => call.method === "qrl_getLogs");
    expect(logFilter(first?.params).fromBlock).toBe(
      `0x${(3686 - REGISTRY_WINDOW_BLOCKS).toString(16)}`,
    );
    // One header, for the block holding the one live post.
    expect(node.count("qrl_getBlockByNumber")).toBe(1);
    expect(reader.getSnapshot().orders.map((entry) => entry.blockNumber)).toEqual([3686]);
    expect(reader.getSnapshot().ready).toBe(true);

    // No new block: one head read and nothing else.
    node.calls = [];
    expect(await reader.poll()).toBe(false);
    expect(node.calls.map((call) => call.method)).toEqual(["qrl_blockNumber"]);

    node.head = 3688;
    now = ts(3689) + 10;
    node.calls = [];
    expect(await reader.poll()).toBe(true);
    const logsCalls = node.calls.filter((call) => call.method === "qrl_getLogs");
    expect(logsCalls).toHaveLength(1);
    expect(logsCalls[0]?.params[0]).toMatchObject({ fromBlock: "0xe65", toBlock: "0xe68" });
    expect(reader.getSnapshot().orders).toEqual([]);
    expect(reader.getSnapshot().closed.size).toBe(2);
  });

  it("reads a block again when its hash changed since its logs were read", async () => {
    const node = new FixtureRpc();
    node.hashOverride.set(3686, `0x${"99".repeat(64)}`);
    const reader = new RegistryReader(
      node.rpc,
      () => Promise.resolve(),
      () => ts(3686) + 10,
    );
    await reader.poll();
    expect(reader.getSnapshot().orders).toEqual([]);
    node.hashOverride.clear();
    node.calls = [];
    await reader.poll();
    const logsCall = node.calls.find((call) => call.method === "qrl_getLogs");
    expect(logsCall?.params[0]).toMatchObject({ fromBlock: "0xe64", toBlock: "0xe66" });
    expect(reader.getSnapshot().orders.map((entry) => entry.blockNumber)).toEqual([3686]);
  });

  it("keeps the last good list through a failed read and still drops expired orders", async () => {
    const node = new FixtureRpc();
    let now = ts(3686) + 10;
    const reader = new RegistryReader(
      node.rpc,
      () => Promise.resolve(),
      () => now,
    );
    await reader.poll();
    expect(reader.getSnapshot().orders).toHaveLength(1);
    const failing = new RegistryReader(
      () => Promise.reject(new Error("down")),
      () => Promise.resolve(),
      () => now,
    );
    await failing.poll();
    expect(failing.getSnapshot()).toMatchObject({ orders: [], ready: false });
    node.head = 3686;
    now = 1_797_236_993;
    await reader.poll();
    expect(reader.getSnapshot().orders).toEqual([]);
  });

  it("does not list a log from another contract", async () => {
    const node = new FixtureRpc();
    const original = node.rpc;
    const reader = new RegistryReader(
      (method, params) =>
        method === "qrl_getLogs"
          ? original(method, params).then((logs) =>
              (isArray(logs) ? logs : []).map((log) => ({
                ...(isRecord(log) ? log : {}),
                address: `Q${"12".repeat(64)}`,
              })),
            )
          : original(method, params),
      () => Promise.resolve(),
      () => ts(3686) + 10,
    );
    await reader.poll();
    expect(reader.getSnapshot()).toMatchObject({ orders: [], ready: false });
  });
});

describe("formatFeeQuanta", () => {
  it("shows two significant digits without exponent notation", () => {
    // The recorded intent: 63,668 gas at 2.5 gwei.
    expect(formatFeeQuanta(63_668n * 2_500_000_007n)).toBe("0.00016");
    expect(formatFeeQuanta(10n ** 12n)).toBe("0.000001");
  });
});
