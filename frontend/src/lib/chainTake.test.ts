import { describe, expect, it, vi } from "vitest";
import { QRL_LEG, QRL_ORDER_REGISTRY } from "@/config";
import type { ActiveSwap } from "./activeSwap";
import { foldRegistryLogs, type ChainOrder, type RegistryLogRecord } from "./chainBook";
import {
  CHAIN_ANSWER_BACKSTOP_S,
  CHAIN_ANSWER_GRACE_S,
  CHAIN_INTENT_LIFETIME_S,
  CHAIN_NO_ANSWER,
  CHAIN_TAKE_MIN_ORDER_LIFE_S,
  CHAIN_TAKE_TOO_LATE,
  ChainAnswerReader,
  acceptChainFill,
  buildChainIntent,
  chainFillIssue,
  chainTakeIssue,
  takeChainOrder,
} from "./chainTake";
import type { LegSenderHandles } from "./legSender";
import {
  ORDER_V2_DEPLOYMENT,
  buildFillV1Payload,
  protocolMessageBytes,
  type FillV1Terms,
} from "./orderSigning";
import { encodeRegistryIntent } from "./registryCalls";
import {
  bytesToHex,
  decodeCanonicalPayload,
  decodeRegistryLog,
  hexToBytes,
  registryAccountTopic,
  registryBytes32Topic,
  registryEventTopic,
  sha256Hex,
  verifyIntentPosted,
} from "./registry-payload";
import { isArray, isRecord } from "@/utils/guards";
import fixture from "../../../server/src/registry-rc1-fixture.json";

const quantity = (value: string): number => Number(BigInt(value));
const fixtureLogs: RegistryLogRecord[] = fixture.logs.map((log) => ({
  address: log.address,
  blockNumber: quantity(log.blockNumber),
  blockHash: log.blockHash.toLowerCase(),
  logIndex: quantity(log.logIndex),
  transactionHash: log.transactionHash.toLowerCase(),
  topics: log.topics.map((topic) => topic.toLowerCase()),
  data: log.data,
}));
const timestamps = new Map(
  fixture.blocks.map((block) => [quantity(block.number), quantity(block.timestamp)]),
);

/** The second order of the recorded run, read at block 3686 plus 10 s. */
const NOW = (timestamps.get(3686) ?? 0) + 10;
const ORDER: ChainOrder = (() => {
  const folded = foldRegistryLogs(
    fixtureLogs.filter((log) => log.blockNumber <= 3686),
    (n) => timestamps.get(n),
    NOW,
  );
  const order = folded.orders[0];
  if (order === undefined) throw new Error("fixture order missing");
  return order;
})();

const TAKER_ETH = "0x2222222222222222222222222222222222222222";
// The recorded taker in its checksummed spelling; the protocol bytes carry
// the lowercase one.
const TAKER_QRL =
  "Qc1B1df9180b798534A67816dA90f072E976Bb4E4CeB084905D4f72Bc9Dee3EE23a77b07de2ca82a1422C09A9709795aCe6D3fa3c46041D96fC95c37d62919326";
const TAKER_LOWER = `Q${TAKER_QRL.slice(1).toLowerCase()}`;
const HASHLOCK = `0x${"a7".repeat(32)}`;
const SENT_HASH = `0x${"ef".repeat(64)}`;

function walletRequest(send: () => Promise<unknown>) {
  return vi.fn(({ method }: { method: string; params?: unknown[] }): Promise<unknown> => {
    if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
    if (method === "qrl_getBlockByNumber")
      return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
    if (method === "qrl_sendTransaction") return send();
    return Promise.reject(new Error(`unexpected wallet request ${method}`));
  });
}

function handlesFor(qrlRequest: LegSenderHandles["qrlRequest"]): LegSenderHandles {
  return {
    browserProvider: null,
    ensureSepolia: () => Promise.resolve(),
    qrlAccount: TAKER_QRL,
    qrlTransport: null,
    qrlRequest,
    ownAccounts: { qrl: TAKER_QRL },
    liveQrlAccount: () => TAKER_QRL,
  };
}

const headReader = {
  rpc: (method: string) =>
    method === "qrl_blockNumber"
      ? Promise.resolve("0xe66")
      : Promise.reject(new Error(`unexpected ${method}`)),
  ensureIdentity: () => Promise.resolve(),
};

async function takenSwap(): Promise<ActiveSwap> {
  return takeChainOrder({
    order: ORDER,
    asset: "ETH",
    taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
    handles: handlesFor(walletRequest(() => Promise.resolve(SENT_HASH))),
    reader: headReader,
    save: () => undefined,
    discard: () => undefined,
    nowS: () => NOW,
  });
}

describe("the chain request", () => {
  it("is the unsigned FillIntentV2 for 120 s that the maker's reader accepts", () => {
    const built = buildChainIntent({
      order: ORDER,
      taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
      releaseSecret: `0x${"5a".repeat(32)}`,
      now: NOW,
    });
    expect(built.expiresAt - built.issuedAt).toBe(CHAIN_INTENT_LIFETIME_S);
    expect(CHAIN_INTENT_LIFETIME_S).toBe(120);
    expect(built.intentId).toBe(sha256Hex(built.bytes));
    expect(built.intent.takerQrlAccount).toBe(TAKER_LOWER);
    const checked = verifyIntentPosted(
      {
        maker: ORDER.order.terms.makerQrlAccount,
        orderId: ORDER.order.orderId,
        taker: TAKER_LOWER,
        intentId: built.intentId,
        expiresAt: BigInt(built.expiresAt),
        payload: built.bytes,
      },
      ORDER.order,
      NOW + 60,
    );
    expect(checked.terms.orderDigest).toBe(ORDER.order.orderDigest);
    expect(built.data).toBe(
      encodeRegistryIntent({
        maker: ORDER.order.terms.makerQrlAccount,
        orderId: ORDER.order.orderId,
        intentId: built.intentId,
        expiresAt: built.expiresAt,
        payload: built.bytes,
      }),
    );
  });

  it("is saved right before the wallet prompt and goes to the pinned registry", async () => {
    const events: string[] = [];
    const saved: ActiveSwap[] = [];
    const qrlRequest = walletRequest(() => {
      events.push("wallet");
      return Promise.resolve(SENT_HASH);
    });
    const swap = await takeChainOrder({
      order: ORDER,
      asset: "ETH",
      taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
      handles: handlesFor(qrlRequest),
      reader: headReader,
      save: (entry) => {
        events.push(entry.chainTake?.txHash === undefined ? "save" : "save-hash");
        saved.push(entry);
      },
      discard: () => events.push("discard"),
      nowS: () => NOW,
    });
    expect(events).toEqual(["save", "wallet", "save-hash"]);
    const record = swap.chainTake;
    expect(record).toMatchObject({
      registry: QRL_ORDER_REGISTRY,
      maker: ORDER.order.terms.makerQrlAccount,
      orderId: ORDER.order.orderId,
      intentIssuedAt: NOW,
      intentExpiresAt: NOW + 120,
      fromBlock: 3684,
      txHash: SENT_HASH,
    });
    expect(swap).toMatchObject({
      role: "taker",
      termsBindingVersion: 1,
      orderId: ORDER.view.id,
      orderDigest: ORDER.order.orderDigest,
      intentDigest: record?.intentId,
      takerToken: null,
      hashlock: null,
      fromAmount: ORDER.order.terms.fromAmount,
      toAmount: ORDER.order.terms.toAmount,
      makerQrlAccount: ORDER.order.terms.makerQrlAccount,
    });
    const send = qrlRequest.mock.calls.find(([args]) => args.method === "qrl_sendTransaction");
    const tx = send?.[0].params?.[0];
    expect(tx).not.toHaveProperty("value");
    expect(tx).toMatchObject({
      to: QRL_ORDER_REGISTRY,
      from: TAKER_QRL,
      data: encodeRegistryIntent({
        maker: ORDER.order.terms.makerQrlAccount,
        orderId: ORDER.order.orderId,
        intentId: record?.intentId ?? "",
        expiresAt: NOW + 120,
        payload: hexToBytes(record?.intentBytes ?? "0x"),
      }),
    });
    expect(saved[0]?.chainTake?.intentBytes).toBe(record?.intentBytes);
  });

  it("discards the saved record when the wallet declines", async () => {
    const discard = vi.fn();
    const save = vi.fn();
    await expect(
      takeChainOrder({
        order: ORDER,
        asset: "ETH",
        taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
        handles: handlesFor(
          walletRequest(() => Promise.reject(Object.assign(new Error("no"), { code: 4001 }))),
        ),
        reader: headReader,
        save,
        discard,
        nowS: () => NOW,
      }),
    ).rejects.toMatchObject({ code: 4001 });
    expect(save).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("discards the saved record when the node refuses for want of fee money", async () => {
    const discard = vi.fn();
    await expect(
      takeChainOrder({
        order: ORDER,
        asset: "ETH",
        taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
        handles: handlesFor(
          walletRequest(() =>
            Promise.reject(new Error("insufficient funds for gas * price + value")),
          ),
        ),
        reader: headReader,
        save: () => undefined,
        discard,
        nowS: () => NOW,
      }),
    ).rejects.toThrow(/insufficient funds/);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("keeps the record when the wallet fails in a way that may have sent it", async () => {
    const discard = vi.fn();
    const swap = await takeChainOrder({
      order: ORDER,
      asset: "ETH",
      taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
      handles: handlesFor(walletRequest(() => Promise.reject(new Error("relay timed out")))),
      reader: headReader,
      save: () => undefined,
      discard,
      nowS: () => NOW,
    });
    expect(discard).not.toHaveBeenCalled();
    expect(swap.chainTake?.txHash).toBeUndefined();
  });

  it("refuses an order with too little life before anything is asked", async () => {
    // The recorded order is eth->qrl: its maker locks on Sepolia.
    expect(CHAIN_TAKE_MIN_ORDER_LIFE_S).toEqual({ eth: 300, qrl: 420 });
    const save = vi.fn();
    const qrlRequest = walletRequest(() => Promise.resolve(SENT_HASH));
    await expect(
      takeChainOrder({
        order: ORDER,
        asset: "ETH",
        taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
        handles: handlesFor(qrlRequest),
        reader: headReader,
        save,
        discard: () => undefined,
        nowS: () => ORDER.order.terms.expiresAt - 299,
      }),
    ).rejects.toThrow(CHAIN_TAKE_TOO_LATE);
    expect(qrlRequest).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("asks more life of an order whose maker locks on the QRL side", () => {
    const qrlSide: ChainOrder = {
      ...ORDER,
      order: { ...ORDER.order, terms: { ...ORDER.order.terms, direction: "qrl->eth" } },
    };
    const expiresAt = ORDER.order.terms.expiresAt;
    expect(chainTakeIssue(ORDER, expiresAt - 300)).toBeNull();
    expect(chainTakeIssue(ORDER, expiresAt - 299)).toBe(CHAIN_TAKE_TOO_LATE);
    expect(chainTakeIssue(qrlSide, expiresAt - 420)).toBeNull();
    expect(chainTakeIssue(qrlSide, expiresAt - 419)).toBe(CHAIN_TAKE_TOO_LATE);
  });

  it("refuses an order of another pair", async () => {
    await expect(
      takeChainOrder({
        order: ORDER,
        asset: "USDC",
        taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
        handles: handlesFor(walletRequest(() => Promise.resolve(SENT_HASH))),
        reader: headReader,
        save: () => undefined,
        discard: () => undefined,
        nowS: () => NOW,
      }),
    ).rejects.toThrow(/incomplete/);
  });
});

// --- the maker's answer -----------------------------------------------------------

function fillFor(swap: ActiveSwap, overrides: Partial<FillV1Terms> = {}) {
  const record = swap.chainTake;
  if (record === undefined) throw new Error("not a chain take");
  const intent = decodeCanonicalPayload("FillIntentV2", hexToBytes(record.intentBytes));
  const issuedAt = NOW + 5;
  const terms: FillV1Terms = {
    orderDigest: ORDER.order.orderDigest,
    orderNonce: ORDER.order.terms.nonce,
    intentDigest: record.intentId,
    fillNonce: `0x${"0f".repeat(32)}`,
    takerEthAccount: `eip155:${ORDER_V2_DEPLOYMENT.ethChainId}:${TAKER_ETH}`,
    takerQrlAccount: TAKER_LOWER,
    releaseCommitment: String(intent.releaseCommitment),
    hashlock: HASHLOCK,
    initiatorTimeout: String(issuedAt + 7200),
    responderTimeout: String(issuedAt + 3600),
    issuedAt: String(issuedAt),
    respondBy: String(issuedAt + 300),
    ...ORDER_V2_DEPLOYMENT,
    ...overrides,
  };
  const bytes = protocolMessageBytes(buildFillV1Payload(terms, "qrl-sign-message-v2"));
  return {
    terms,
    bytes,
    event: {
      maker: ORDER.order.terms.makerQrlAccount,
      orderId: ORDER.order.orderId,
      taker: TAKER_LOWER,
      intentId: record.intentId,
      hashlock: HASHLOCK,
      payload: bytes,
    },
  };
}

const FILL_LOG = {
  address: QRL_ORDER_REGISTRY,
  blockNumber: 3687,
  blockHash: `0x${"b1".repeat(64)}`,
  transactionHash: `0x${"c2".repeat(64)}`,
};

describe("the chain-proven fill path", () => {
  it("accepts the maker's fill of this request and hands over its terms", async () => {
    const swap = await takenSwap();
    const { event, bytes } = fillFor(swap);
    const ready = acceptChainFill({ swap, log: FILL_LOG, event, at: NOW + 60, now: NOW + 70 });
    expect(ready).toMatchObject({
      hashlock: HASHLOCK,
      initiatorTimeout: NOW + 5 + 7200,
      responderTimeout: NOW + 5 + 3600,
      fillDigest: sha256Hex(bytes),
    });
    expect(ready.chainTake?.fill).toEqual({
      bytes: bytesToHex(bytes),
      blockNumber: FILL_LOG.blockNumber,
      blockHash: FILL_LOG.blockHash,
      transactionHash: FILL_LOG.transactionHash,
    });
    // The signed-fill fields stay empty: this fill carries no signature.
    expect(ready.fill).toBeUndefined();
    expect(ready.intent).toBeUndefined();
  });

  const invalid = "The maker's match is invalid. Locking is blocked.";
  const other = "The maker selected a different taker request.";
  it.each([
    ["another contract", { log: { ...FILL_LOG, address: `Q${"12".repeat(64)}` } }, invalid],
    ["another maker", { event: { maker: TAKER_LOWER } }, invalid],
    ["another taker", { event: { taker: `Q${"3".repeat(128)}` } }, other],
    ["another intent", { event: { intentId: `0x${"4".repeat(64)}` } }, other],
    ["an event hashlock that differs", { event: { hashlock: `0x${"5".repeat(64)}` } }, invalid],
    [
      "another release commitment",
      { terms: { releaseCommitment: `0x${"6".repeat(64)}` } },
      invalid,
    ],
    ["another order digest", { terms: { orderDigest: `0x${"7".repeat(64)}` } }, invalid],
    [
      "another taker account",
      {
        terms: { takerEthAccount: `eip155:${ORDER_V2_DEPLOYMENT.ethChainId}:0x${"8".repeat(40)}` },
      },
      invalid,
    ],
    [
      "a fill issued after the request expired",
      { terms: { issuedAt: String(NOW + 120), respondBy: String(NOW + 420) } },
      invalid,
    ],
    [
      "a deadline past the order's expiry",
      {
        terms: {
          issuedAt: String(NOW + 5),
          respondBy: String(ORDER.order.terms.expiresAt + 1),
          responderTimeout: String(ORDER.order.terms.expiresAt + 3600),
          initiatorTimeout: String(ORDER.order.terms.expiresAt + 7200),
        },
      },
      invalid,
    ],
    ["a fill landed after its deadline", { at: NOW + 305 }, invalid],
  ] as const)("refuses %s", async (_name, change, reason) => {
    const swap = await takenSwap();
    const base = fillFor(swap, "terms" in change ? change.terms : {});
    const event = { ...base.event, ...("event" in change ? change.event : {}) };
    const log = "log" in change ? change.log : FILL_LOG;
    const at = "at" in change ? change.at : NOW + 60;
    expect(() => acceptChainFill({ swap, log, event, at, now: NOW + 70 })).toThrow(reason);
  });

  it("refuses a fill seen after its deadline, like a book fill", async () => {
    const swap = await takenSwap();
    const { event } = fillFor(swap);
    expect(() =>
      acceptChainFill({ swap, log: FILL_LOG, event, at: NOW + 60, now: NOW + 305 }),
    ).toThrow("The maker did not respond before the deadline. Request a fresh order.");
  });
});

describe("the lock gate of a chain fill", () => {
  it("lets the taker lock until the fill's deadline, like a book fill", async () => {
    const swap = await takenSwap();
    const { event } = fillFor(swap);
    const ready = acceptChainFill({ swap, log: FILL_LOG, event, at: NOW + 60, now: NOW + 70 });
    expect(chainFillIssue(ready, NOW + 70)).toBeNull();
    expect(chainFillIssue(ready, NOW + 5 + 299)).toBeNull();
    expect(chainFillIssue(ready, NOW + 5 + 300)).toBe(
      "The maker did not respond before the deadline. Request a fresh order.",
    );
  });

  it("blocks a saved fill that no longer binds the swap", async () => {
    const swap = await takenSwap();
    const { event } = fillFor(swap);
    const ready = acceptChainFill({ swap, log: FILL_LOG, event, at: NOW + 60, now: NOW + 70 });
    const invalid = "The maker's match is invalid. Locking is blocked.";
    expect(chainFillIssue({ ...ready, hashlock: `0x${"5".repeat(64)}` }, NOW + 70)).toBe(invalid);
    expect(chainFillIssue({ ...ready, responderTimeout: 1 }, NOW + 70)).toBe(invalid);
    expect(chainFillIssue({ ...ready, fillDigest: `0x${"6".repeat(64)}` }, NOW + 70)).toBe(invalid);
    expect(chainFillIssue(swap, NOW + 70)).toBe("The match is incomplete. Locking is blocked.");
    const { chainTake: _omit, ...bookSwap } = ready;
    expect(chainFillIssue(bookSwap, NOW + 70)).toBeNull();
  });
});

// --- reading the answer from the chain --------------------------------------------

const word = (hex: string): string => hex.slice(2).padEnd(128, "0");
const uint = (value: number): string => value.toString(16).padStart(128, "0");

function filledLog(
  event: ReturnType<typeof fillFor>["event"],
  blockNumber: number,
): Record<string, unknown> {
  const body = bytesToHex(event.payload).slice(2);
  const padded = Math.ceil(event.payload.length / 64) * 128;
  return {
    address: QRL_ORDER_REGISTRY,
    blockNumber: `0x${blockNumber.toString(16)}`,
    blockHash: `0x${blockNumber.toString(16).padStart(128, "0")}`,
    logIndex: "0x0",
    transactionHash: `0x${"c2".repeat(64)}`,
    removed: false,
    topics: [
      registryEventTopic("OrderFilled"),
      registryAccountTopic(event.maker),
      registryBytes32Topic(event.orderId),
      registryAccountTopic(event.taker),
    ],
    data: `0x${word(event.intentId)}${word(event.hashlock)}${uint(192)}${uint(event.payload.length)}${body.padEnd(padded, "0")}`,
  };
}

function cancelledLog(blockNumber: number): Record<string, unknown> {
  return {
    address: QRL_ORDER_REGISTRY,
    blockNumber: `0x${blockNumber.toString(16)}`,
    blockHash: `0x${blockNumber.toString(16).padStart(128, "0")}`,
    logIndex: "0x0",
    transactionHash: `0x${"c3".repeat(64)}`,
    removed: false,
    topics: [
      registryEventTopic("OrderCancelled"),
      registryAccountTopic(ORDER.order.terms.makerQrlAccount),
      registryBytes32Topic(ORDER.order.orderId),
    ],
    data: "0x",
  };
}

/** A node whose blocks are a slot apart, from block 3686 at NOW - 10. */
class AnswerNode {
  head = 3687;
  logs: Record<string, unknown>[] = [];
  calls: string[] = [];
  timestamp = (number: number): number => NOW - 10 + (number - 3686) * 60;

  readonly rpc = (method: string, params: unknown[]): Promise<unknown> => {
    this.calls.push(method);
    if (method === "qrl_blockNumber") return Promise.resolve(`0x${this.head.toString(16)}`);
    if (method === "qrl_getBlockByNumber") {
      const number = quantity(String(params[0]));
      return Promise.resolve({
        number: `0x${number.toString(16)}`,
        hash: `0x${number.toString(16).padStart(128, "0")}`,
        timestamp: `0x${this.timestamp(number).toString(16)}`,
      });
    }
    if (method === "qrl_getLogs") {
      const raw = isArray(params) ? params[0] : undefined;
      const filter = isRecord(raw) ? raw : {};
      expect(filter.topics).toEqual([
        [registryEventTopic("OrderFilled"), registryEventTopic("OrderCancelled")],
        registryAccountTopic(ORDER.order.terms.makerQrlAccount),
        registryBytes32Topic(ORDER.order.orderId),
      ]);
      const from = quantity(String(filter.fromBlock));
      const to = quantity(String(filter.toBlock));
      return Promise.resolve(
        this.logs.filter((log) => {
          const number = quantity(String(log.blockNumber));
          return number >= from && number <= to;
        }),
      );
    }
    return Promise.reject(new Error(`unexpected ${method}`));
  };
}

describe("waiting for the maker's answer on the chain", () => {
  const reader = (swap: ActiveSwap, node: AnswerNode, now: () => number) =>
    new ChainAnswerReader(swap, node.rpc, () => Promise.resolve(), now);

  it("waits while the request is live and nothing answered", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    expect(await reader(swap, node, () => NOW + 30).poll()).toEqual({ kind: "waiting" });
  });

  it("hands over the swap once the maker's fill is on chain", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    const { event } = fillFor(swap);
    node.logs.push(filledLog(event, 3687));
    const posted = node.logs[0];
    const topics = isArray(posted?.topics) ? posted.topics.map(String) : [];
    expect(decodeRegistryLog({ topics, data: String(posted?.data) }).kind).toBe("OrderFilled");
    const answer = await reader(swap, node, () => NOW + 70).poll();
    expect(answer.kind).toBe("ready");
    if (answer.kind === "ready") expect(answer.swap.hashlock).toBe(HASHLOCK);
  });

  it("ends when the maker cancels the order", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    node.logs.push(cancelledLog(3687));
    expect(await reader(swap, node, () => NOW + 30).poll()).toEqual({
      kind: "abort",
      reason: "The maker cancelled the order before locking. Nothing was at risk.",
    });
  });

  it("ends when the maker fills the order for someone else", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    const { event } = fillFor(swap);
    node.logs.push(filledLog({ ...event, taker: `Q${"3".repeat(128)}` }, 3687));
    expect(await reader(swap, node, () => NOW + 70).poll()).toEqual({
      kind: "abort",
      reason: "The maker selected a different taker request.",
    });
  });

  it("calls it no answer once a block a slot past the request's expiry shows no fill", async () => {
    const swap = await takenSwap();
    const expiry = swap.chainTake?.intentExpiresAt ?? 0;
    expect(CHAIN_ANSWER_GRACE_S).toBe(60);
    const node = new AnswerNode();
    // The newest block is dated only 50 s past expiry: keep waiting.
    node.head = 3689;
    expect(node.timestamp(3689)).toBe(expiry + 50);
    expect(await reader(swap, node, () => expiry + 70).poll()).toEqual({ kind: "waiting" });
    node.head = 3690;
    expect(await reader(swap, node, () => expiry + 70).poll()).toEqual({
      kind: "abort",
      reason: CHAIN_NO_ANSWER,
    });
  });

  it("gives up on the device clock when the chain stops", async () => {
    const swap = await takenSwap();
    const expiry = swap.chainTake?.intentExpiresAt ?? 0;
    expect(CHAIN_ANSWER_BACKSTOP_S).toBe(300);
    const node = new AnswerNode();
    expect(await reader(swap, node, () => expiry + 299).poll()).toEqual({ kind: "waiting" });
    expect(await reader(swap, node, () => expiry + 300).poll()).toEqual({
      kind: "abort",
      reason: CHAIN_NO_ANSWER,
    });
  });

  it("still takes a fill that landed just after the request expired", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    node.head = 3690;
    const { event } = fillFor(swap, {
      issuedAt: String(NOW + 115),
      respondBy: String(NOW + 415),
      responderTimeout: String(NOW + 115 + 3600),
      initiatorTimeout: String(NOW + 115 + 7200),
    });
    node.logs.push(filledLog(event, 3689));
    const answer = await reader(swap, node, () => NOW + 240).poll();
    expect(answer.kind).toBe("ready");
  });

  it("reads only new blocks after the first poll", async () => {
    const swap = await takenSwap();
    const node = new AnswerNode();
    const answers = reader(swap, node, () => NOW + 30);
    await answers.poll();
    node.calls = [];
    await answers.poll();
    expect(node.calls).toEqual(["qrl_blockNumber"]);
  });
});
