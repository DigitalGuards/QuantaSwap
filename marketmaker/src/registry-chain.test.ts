// The registry's JSON-RPC client against a mock QRL node: what it signs, how
// it reads the node's answers and faults, and one publisher pass end to end
// through it. No transaction reaches a real chain.

import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { keccak_512 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isRecord } from "./guards.js";
import { MAKER_SEED, makerHarness } from "./maker-test-harness.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import { qrvmSelector } from "./qrvmHtlc.js";
import {
  encodeRegistryPost,
  encodeRegistryStatusOf,
  RegistryStatus,
} from "./registry-calls.js";
import {
  MAX_INTENT_LOGS,
  RegistryNonceError,
  RegistryRefusedError,
  RegistryRevertError,
  Web3RegistryChain,
} from "./registry-chain.js";
import {
  registryAccountTopic,
  registryEventTopic,
} from "./registry-payload.js";
import { QrlNonceLane } from "./registry-lane.js";
import { RegistryPublisher } from "./registry-publisher.js";

const REGISTRY = protocolV2Config.qrlHtlc;
const CHAIN_ID = BigInt(protocolV2Config.qrlChainId);

type Rlp = Buffer | Rlp[];

/** Decode one RLP item at `at`. */
function rlp(buf: Buffer, at: number): { item: Rlp; end: number } {
  const prefix = buf[at];
  assert.ok(prefix !== undefined, "RLP item in bounds");
  if (prefix <= 0x7f) return { item: buf.subarray(at, at + 1), end: at + 1 };
  const long = (base: number): { start: number; len: number } => {
    const size = prefix - base;
    const len = Number(
      BigInt(`0x${buf.subarray(at + 1, at + 1 + size).toString("hex")}`),
    );
    return { start: at + 1 + size, len };
  };
  if (prefix <= 0xb7) {
    const len = prefix - 0x80;
    return { item: buf.subarray(at + 1, at + 1 + len), end: at + 1 + len };
  }
  if (prefix <= 0xbf) {
    const { start, len } = long(0xb7);
    return { item: buf.subarray(start, start + len), end: start + len };
  }
  const { start, len } =
    prefix <= 0xf7 ? { start: at + 1, len: prefix - 0xc0 } : long(0xf7);
  const items: Rlp[] = [];
  let cursor = start;
  while (cursor < start + len) {
    const next = rlp(buf, cursor);
    items.push(next.item);
    cursor = next.end;
  }
  return { item: items, end: start + len };
}

interface DecodedTx {
  chainId: bigint;
  nonce: bigint;
  tip: bigint;
  maxFee: bigint;
  gas: bigint;
  to: string;
  value: bigint;
  data: string;
}

function field(items: Rlp[], index: number): Buffer {
  const item = items[index];
  assert.ok(Buffer.isBuffer(item), `field ${index} is a scalar`);
  return item;
}

function int(items: Rlp[], index: number): bigint {
  const bytes = field(items, index);
  return bytes.length === 0 ? 0n : BigInt(`0x${bytes.toString("hex")}`);
}

/** A signed type-2 transaction:
 *  0x02 || rlp([chainId, nonce, tip, maxFee, gas, to, value, data, ...]). */
function decodeTx(raw: string): DecodedTx {
  const buf = Buffer.from(raw.replace(/^0x/, ""), "hex");
  assert.equal(buf[0], 0x02, "type-2 transaction");
  const { item, end } = rlp(buf, 1);
  assert.equal(end, buf.length, "one RLP list after the type byte");
  assert.ok(Array.isArray(item));
  return {
    chainId: int(item, 0),
    nonce: int(item, 1),
    tip: int(item, 2),
    maxFee: int(item, 3),
    gas: int(item, 4),
    to: field(item, 5).toString("hex"),
    value: int(item, 6),
    data: `0x${field(item, 7).toString("hex")}`,
  };
}

const txHash = (raw: string): string =>
  `0x${bytesToHex(keccak_512(Buffer.from(raw.replace(/^0x/, ""), "hex")))}`;

const word = (n: bigint): string => n.toString(16).padStart(128, "0");

// The mock node. Tests set the answers and faults they need.
type Answer =
  { result: unknown } | { error: { code: number; message: string } };
let overrides: Partial<Record<string, Answer>> = {};
/** HTTP error statuses the route answers per method, as a proxy does. */
let httpStatus: Partial<Record<string, number>> = {};
let requests: { method: string; params: unknown[] }[] = [];
let sent: string[] = [];
let minedCount = 0n;
let head = 100n;
let mined = false;
let server: Server;
let url: string;

function answer(method: string, params: unknown[]): Answer {
  const override = overrides[method];
  if (override !== undefined) return override;
  switch (method) {
    case "qrl_chainId":
      return { result: `0x${CHAIN_ID.toString(16)}` };
    case "net_version":
      return { result: CHAIN_ID.toString() };
    case "qrl_blockNumber":
      return { result: `0x${head.toString(16)}` };
    case "qrl_getTransactionCount":
      return {
        result: `0x${(params[1] === "pending" ? BigInt(sent.length) : minedCount).toString(16)}`,
      };
    case "qrl_getBlockByNumber":
      return {
        result: { number: `0x${head.toString(16)}`, baseFeePerGas: "0x7" },
      };
    case "qrl_maxPriorityFeePerGas":
      return { result: "0x3b9aca00" };
    case "qrl_estimateGas":
      return { result: "0x15a0a" };
    case "qrl_call":
      return { result: `0x${word(0n)}${word(0n)}` };
    case "qrl_sendRawTransaction": {
      const raw = String(params[0]);
      sent.push(raw);
      return { result: txHash(raw) };
    }
    case "qrl_getTransactionByHash":
      return {
        result: sent.some((raw) => txHash(raw) === params[0])
          ? { hash: params[0] }
          : null,
      };
    case "qrl_getTransactionReceipt": {
      const known = sent.some((raw) => txHash(raw) === params[0]);
      if (!mined || !known) return { result: null };
      return {
        result: {
          transactionHash: params[0],
          blockNumber: "0x64",
          status: "0x1",
          gasUsed: "0x15a0a",
          effectiveGasPrice: "0x9502f907",
        },
      };
    }
    default:
      return { error: { code: -32601, message: `unexpected ${method}` } };
  }
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const parsed: unknown = JSON.parse(body);
      assert.ok(isRecord(parsed));
      const method = String(parsed.method);
      const params = Array.isArray(parsed.params) ? parsed.params : [];
      requests.push({ method, params });
      const status = httpStatus[method];
      if (status !== undefined) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Request refused" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          ...answer(method, params),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  url = `http://127.0.0.1:${address.port}`;
});

after(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    }),
);

beforeEach(() => {
  overrides = {};
  httpStatus = {};
  requests = [];
  sent = [];
  minedCount = 0n;
  head = 100n;
  mined = false;
});

function client(): Web3RegistryChain {
  return new Web3RegistryChain({
    rpcUrl: url,
    registry: REGISTRY,
    hexseed: MAKER_SEED,
    chainId: CHAIN_ID,
    timeoutMs: 2_000,
    warn: () => undefined,
  });
}

const fault = (code: number, message: string): Answer => ({
  error: { code, message },
});

void describe("registry RPC client", () => {
  void it("signs a type-2 call to the registry whose hash is the node's hash", async () => {
    const chain = client();
    const data = encodeRegistryPost(
      `0x${"ab".repeat(32)}`,
      1_900_000_000,
      new Uint8Array(1627).fill(7),
    );
    const signed = await chain.sign({
      data,
      nonce: 12n,
      gas: 106_303n,
      maxFeePerGas: 2_500_000_014n,
      maxPriorityFeePerGas: 2_500_000_000n,
    });
    assert.equal(signed.hash, txHash(signed.raw));
    const tx = decodeTx(signed.raw);
    assert.deepEqual(tx, {
      chainId: CHAIN_ID,
      nonce: 12n,
      tip: 2_500_000_000n,
      maxFee: 2_500_000_014n,
      gas: 106_303n,
      to: REGISTRY.slice(1).toLowerCase(),
      value: 0n,
      data,
    });
    await chain.sendRaw(signed.raw);
    assert.equal(sent[0], signed.raw);
  });

  void it("reads the node's refusals: known is sent, a taken nonce is a nonce error", async () => {
    const chain = client();
    overrides.qrl_sendRawTransaction = fault(-32000, "already known");
    await chain.sendRaw("0x02");
    overrides.qrl_sendRawTransaction = fault(-32000, "nonce too low: next 5");
    await assert.rejects(chain.sendRaw("0x02"), RegistryNonceError);
    overrides.qrl_sendRawTransaction = fault(
      -32000,
      "replacement transaction underpriced",
    );
    await assert.rejects(chain.sendRaw("0x02"), RegistryNonceError);
    overrides.qrl_sendRawTransaction = fault(-32000, "insufficient funds");
    await assert.rejects(chain.sendRaw("0x02"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof RegistryNonceError, false);
      return error.message.includes("insufficient funds");
    });
  });

  void it("counts a 413 or 429 answer of the route as a refused send and other HTTP errors as unknown", async () => {
    const chain = client();
    for (const status of [413, 429]) {
      httpStatus.qrl_sendRawTransaction = status;
      await assert.rejects(chain.sendRaw("0x02"), (error: unknown) => {
        assert.ok(error instanceof RegistryRefusedError);
        assert.equal(error instanceof RegistryNonceError, false);
        return error.message.includes(`HTTP ${status}`);
      });
    }
    // A provider may answer a node's error with a 400: it may hold the
    // transaction, so the send is followed.
    for (const status of [400, 502]) {
      httpStatus.qrl_sendRawTransaction = status;
      await assert.rejects(chain.sendRaw("0x02"), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error instanceof RegistryRefusedError, false);
        return error.message.includes(`HTTP ${status}`);
      });
    }
  });

  void it("tells a revert from an RPC failure when estimating", async () => {
    const chain = client();
    assert.equal(await chain.estimateGas("0x00"), 0x15a0an);
    const estimate = requests.find((r) => r.method === "qrl_estimateGas");
    const call = estimate?.params[0];
    assert.ok(isRecord(call));
    assert.equal(call.to, REGISTRY);
    assert.equal(call.from, chain.account);
    overrides.qrl_estimateGas = fault(3, "execution reverted");
    await assert.rejects(chain.estimateGas("0x00"), RegistryRevertError);
    overrides.qrl_estimateGas = fault(-32000, "execution reverted: Expired");
    await assert.rejects(chain.estimateGas("0x00"), RegistryRevertError);
    overrides.qrl_estimateGas = fault(-32603, "internal error");
    await assert.rejects(chain.estimateGas("0x00"), (error: unknown) => {
      assert.equal(error instanceof RegistryRevertError, false);
      return true;
    });
  });

  void it("reads statusOf for its own account, receipts, known hashes and fees", async () => {
    const chain = client();
    const orderId = `0x${"cd".repeat(32)}`;
    overrides.qrl_call = {
      result: `0x${word(BigInt(RegistryStatus.Open))}${word(1234n)}`,
    };
    assert.deepEqual(await chain.statusOf(orderId), {
      status: RegistryStatus.Open,
      expiresAt: 1234n,
    });
    const call = requests.find((r) => r.method === "qrl_call");
    assert.ok(call !== undefined && isRecord(call.params[0]));
    assert.equal(
      call.params[0].data,
      encodeRegistryStatusOf(chain.account, orderId),
    );
    assert.equal(call.params[0].to, REGISTRY);

    const hash = `0x${"ef".repeat(64)}`;
    assert.equal(await chain.receipt(hash), null);
    overrides.qrl_getTransactionReceipt = {
      result: { blockNumber: null, status: "0x1", gasUsed: "0x1" },
    };
    assert.equal(await chain.receipt(hash), null, "pending");
    overrides.qrl_getTransactionReceipt = {
      result: { blockNumber: "0x65", status: "0x0", gasUsed: "0x7130" },
    };
    assert.deepEqual(await chain.receipt(hash), {
      success: false,
      blockNumber: 0x65,
      gasUsed: 0x7130n,
      effectiveGasPrice: 0n,
    });
    overrides.qrl_getTransactionReceipt = {
      result: { blockNumber: "0x65", status: "yes", gasUsed: "0x7130" },
    };
    await assert.rejects(chain.receipt(hash), /malformed/);
    assert.equal(await chain.isKnown(hash), false);
    assert.equal(await chain.minedNonce(), 0n);
    const count = requests.find((r) => r.method === "qrl_getTransactionCount");
    assert.deepEqual(count?.params, [chain.account, "latest"]);
    assert.deepEqual(await chain.fees(), {
      baseFee: 7n,
      tip: 2_500_000_000n,
    });
    overrides.qrl_blockNumber = { result: "0x" };
    await assert.rejects(chain.blockNumber(), /malformed/);
  });

  void it("reads the requests naming its account as maker, and block hashes and times", async () => {
    const chain = client();
    const log = (extra: Record<string, unknown> = {}): unknown => ({
      address: REGISTRY.toLowerCase(),
      topics: [
        registryEventTopic("IntentPosted"),
        registryAccountTopic(chain.account),
        `0x${"ab".repeat(64)}`,
        `0x${"cd".repeat(64)}`,
      ],
      data: `0x${"00".repeat(64)}`,
      blockNumber: "0x65",
      blockHash: `0x${"EE".repeat(64)}`,
      logIndex: "0x2",
      transactionHash: `0x${"11".repeat(64)}`,
      ...extra,
    });
    overrides.qrl_getLogs = { result: [log(), log({ removed: true })] };
    const logs = await chain.intentLogs(0x60, 0x65);
    assert.equal(logs.length, 1, "a removed log is left out");
    assert.deepEqual(logs[0], {
      topics: [
        registryEventTopic("IntentPosted"),
        registryAccountTopic(chain.account),
        `0x${"ab".repeat(64)}`,
        `0x${"cd".repeat(64)}`,
      ],
      data: `0x${"00".repeat(64)}`,
      blockNumber: 0x65,
      blockHash: `0x${"ee".repeat(64)}`,
      logIndex: 2,
      transactionHash: `0x${"11".repeat(64)}`,
    });
    const query = requests.find((r) => r.method === "qrl_getLogs");
    assert.deepEqual(query?.params, [
      {
        address: REGISTRY,
        fromBlock: "0x60",
        toBlock: "0x65",
        topics: [
          registryEventTopic("IntentPosted"),
          registryAccountTopic(chain.account),
        ],
      },
    ]);
    overrides.qrl_getLogs = {
      result: [log({ address: `Q${"9".repeat(128)}` })],
    };
    await assert.rejects(chain.intentLogs(0x60, 0x65), /another contract/);
    overrides.qrl_getLogs = { result: [log({ topics: ["0x12"] })] };
    await assert.rejects(chain.intentLogs(0x60, 0x65), /topics/);
    overrides.qrl_getLogs = {
      result: Array.from({ length: MAX_INTENT_LOGS + 1 }, () => log()),
    };
    await assert.rejects(chain.intentLogs(0x60, 0x65), /more logs/);

    overrides.qrl_getBlockByNumber = {
      result: {
        number: "0x65",
        hash: `0x${"EE".repeat(64)}`,
        timestamp: "0x6553f100",
      },
    };
    assert.deepEqual(await chain.block(0x65), {
      number: 0x65,
      hash: `0x${"ee".repeat(64)}`,
      timestamp: 0x6553f100,
    });
    await assert.rejects(chain.block(0x64), /another block/);
    overrides.qrl_getBlockByNumber = { result: null };
    assert.equal(await chain.block(0x66), null);
  });

  void it("sends the ladder's posts through the client, follows them to their confirmations", async () => {
    const h = await makerHarness({ env: { MM_ORDER_LIFETIME_S: "600" } });
    try {
      const chain = client();
      assert.equal(chain.account.toLowerCase(), h.maker.address.toLowerCase());
      const lane = new QrlNonceLane(async () => {
        const raw = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "qrl_getTransactionCount",
            params: [chain.account, "pending"],
          }),
        }).then((res) => res.json());
        assert.ok(isRecord(raw) && typeof raw.result === "string");
        return BigInt(raw.result);
      });
      const publisher = new RegistryPublisher({
        cfg: {
          address: REGISTRY,
          post: true,
          fill: true,
          intents: false,
          maxGasPerHour: 20_000_000n,
          confirmations: 3,
          minPostLifeS: 480,
          batchMax: 1,
          batchMaxBytes: 16_384,
        },
        chain,
        lane,
        chainId: protocolV2Config.qrlChainId,
        journalFile: `${h.stateFile}.registry`,
        orders: () => h.state.all(),
        assertOwned: () => undefined,
        nowS: h.clock,
        log: () => undefined,
      });
      await h.engine.tick();
      const orders = h.state.all();
      await publisher.pump();
      assert.equal(sent.length, orders.length);
      const post = qrvmSelector("post(bytes32,uint64,bytes)");
      const txs = sent.map(decodeTx);
      assert.deepEqual(
        txs.map((tx) => tx.nonce),
        orders.map((_, i) => BigInt(i)),
      );
      for (const tx of txs) {
        assert.equal(tx.data.slice(0, 10), post);
        assert.equal(tx.chainId, CHAIN_ID);
        assert.equal(tx.tip, 2_500_000_000n);
        assert.ok(
          orders.some((o) => tx.data.slice(10, 74) === o.id),
          "one post per order",
        );
      }
      const journalled = publisher
        .snapshot()
        .flatMap((record) => record.post.hashes);
      assert.deepEqual(
        [...journalled].sort(),
        sent.map((raw) => txHash(raw)).sort(),
        "the journal follows the hashes the node holds",
      );
      mined = true;
      minedCount = BigInt(sent.length);
      head = 0x67n;
      await publisher.pump();
      assert.ok(
        publisher
          .snapshot()
          .every((record) => record.post.state === "confirmed"),
      );
      assert.equal(publisher.health().posted, orders.length);
    } finally {
      await h.close();
    }
  });
});
