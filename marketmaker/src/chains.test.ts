// The QRL leg's fee inputs, checked on the transaction it actually signs.
// A local JSON-RPC server plays the node; it captures the raw transaction
// at broadcast and refuses it, so those tests need no receipt flow. The
// broadcast-hash tests let the node accept the transaction and mine it only
// once the leg has handed the hash to its caller.

import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { keccak_512 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { MLDSA87 } from "@theqrl/wallet.js";
import { Wallet, keccak256 } from "ethers";
import {
  EthLeg,
  MAX_QRL_TIP_WEI,
  MAX_SUGGESTED_QRL_TIP_WEI,
  MIN_QRL_TIP_WEI,
  QrlLeg,
  suggestedQrlTip,
} from "./chains.js";
import { isArray, isRecord } from "./guards.js";
import { isContractRejection } from "./htlc.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import { canonicalQip55QrlAddress } from "./qip55.js";
import { QrlNonceLane } from "./registry-lane.js";

const BASE_FEE = 7n;
const GWEI = 1_000_000_000n;

let tipAnswer: { result?: unknown; error?: { code: number; message: string } };
/** Node faults a test injects per method; cleared before each test. */
type NodeFault = "revert" | "http502" | "hang";
let faults: Partial<Record<string, NodeFault>> = {};
/** Answers held back by a "hang" fault, released by the test. */
let held: (() => void)[] = [];
let methods: string[] = [];
let rawTx: string | undefined;
/** Every raw transaction the node was handed, in order. */
let rawTxs: string[] = [];
let server: Server;
let url: string;
/** Whether the node takes the broadcast (answering with its hash) or
 *  refuses it after capturing it. */
let broadcast: "refuse" | "accept" = "refuse";
/** The node mines the transaction, and so serves its receipt, only once
 *  this is set. */
let mined = false;
let receiptsServed = 0;

/** A QRL 2.0 transaction hash: Keccak-512 of the raw transaction bytes. */
const qrlTxHash = (raw: string): string =>
  `0x${bytesToHex(keccak_512(Buffer.from(raw.replace(/^0x/, ""), "hex")))}`;

/** Wait until `done()` holds or `withinMs` has passed. */
async function until(done: () => boolean, withinMs: number): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      resolve(body);
    });
    req.on("error", reject);
  });
}

function answer(
  method: string,
  params: unknown[],
): {
  result?: unknown;
  error?: { code: number; message: string; data?: string };
} {
  if (faults[method] === "revert") {
    return {
      error: { code: 3, message: "execution reverted", data: "0xb5d5b5ba" },
    };
  }
  switch (method) {
    case "qrl_chainId":
      return {
        result: `0x${BigInt(protocolV2Config.qrlChainId).toString(16)}`,
      };
    case "net_version":
      return { result: protocolV2Config.qrlChainId };
    case "qrl_getBlockByNumber":
      return params[0] === "0x0"
        ? { result: { hash: protocolV2Config.qrlGenesisHash } }
        : {
            result: {
              number: "0x10",
              baseFeePerGas: `0x${BASE_FEE.toString(16)}`,
              gasLimit: "0x1c9c380",
            },
          };
    case "qrl_maxPriorityFeePerGas":
      return tipAnswer;
    case "qrl_getTransactionCount":
      return { result: "0x3" };
    case "qrl_estimateGas":
      return { result: "0x186a0" };
    case "qrl_blockNumber":
      return { result: "0x10" };
    case "qrl_call":
      return { result: "0x" };
    case "qrl_gasPrice":
      return { result: "0x9502f907" };
    case "qrl_sendRawTransaction":
      rawTx = String(params[0]);
      rawTxs.push(rawTx);
      return broadcast === "accept"
        ? { result: qrlTxHash(rawTx) }
        : { error: { code: -32000, message: "captured by test" } };
    case "qrl_getTransactionReceipt":
      if (!mined) return { result: null };
      receiptsServed += 1;
      return {
        result: {
          transactionHash: params[0],
          transactionIndex: "0x0",
          blockHash: `0x${"ab".repeat(64)}`,
          blockNumber: "0x11",
          cumulativeGasUsed: "0x186a0",
          gasUsed: "0x186a0",
          effectiveGasPrice: "0x9502f907",
          logs: [],
          logsBloom: `0x${"00".repeat(256)}`,
          status: "0x1",
          type: "0x2",
        },
      };
    default:
      return { error: { code: -32601, message: `unexpected ${method}` } };
  }
}

/** Read the head of a type-2 envelope:
 *  0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gas, ...]). */
function decodeType2Head(raw: string): {
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gas: bigint;
} {
  const buf = Buffer.from(raw.replace(/^0x/, ""), "hex");
  assert.equal(buf[0], 0x02, "type-2 transaction");
  let at = 1;
  const listPrefix = buf[at]!;
  at += listPrefix > 0xf7 ? 1 + (listPrefix - 0xf7) : 1;
  const items: bigint[] = [];
  while (items.length < 5) {
    const prefix = buf[at]!;
    if (prefix <= 0x7f) {
      items.push(BigInt(prefix));
      at += 1;
    } else if (prefix <= 0xb7) {
      const len = prefix - 0x80;
      const bytes = buf.subarray(at + 1, at + 1 + len);
      items.push(len === 0 ? 0n : BigInt(`0x${bytes.toString("hex")}`));
      at += 1 + len;
    } else {
      throw new Error("unexpected long scalar in transaction head");
    }
  }
  return {
    nonce: items[1] ?? -1n,
    maxPriorityFeePerGas: items[2]!,
    maxFeePerGas: items[3]!,
    gas: items[4]!,
  };
}

function newLeg(lane?: QrlNonceLane, netTimeoutMs = 5_000): QrlLeg {
  const signer = MLDSA87.newWallet();
  const htlc = MLDSA87.newWallet();
  try {
    return new QrlLeg(
      {
        qrlRpcUrl: url,
        qrlHexseed: signer.getHexExtendedSeed(),
        qrlHtlc: canonicalQip55QrlAddress(htlc.getAddressStr()),
        qrlChainId: protocolV2Config.qrlChainId,
        netTimeoutMs,
        txTimeoutMs: 5_000,
      },
      lane,
    );
  } finally {
    (signer as typeof signer & { zeroize(): void }).zeroize();
    (htlc as typeof htlc & { zeroize(): void }).zeroize();
  }
}

async function signedFees(): Promise<ReturnType<typeof decodeType2Head>> {
  await assert.rejects(
    newLeg().send("0x", 0n, undefined, { settlement: false }),
    /captured by test/,
  );
  assert.ok(rawTx, "the leg broadcast a signed transaction");
  return decodeType2Head(rawTx);
}

describe("QrlLeg fee inputs", () => {
  before(async () => {
    server = createServer((req, res) => {
      readBody(req)
        .then((body) => {
          const { id, method, params } = JSON.parse(body) as {
            id: unknown;
            method: string;
            params: unknown[];
          };
          methods.push(method);
          if (faults[method] === "http502") {
            res.writeHead(502, { "Content-Type": "text/html" });
            res.end("<html><body>Bad gateway</body></html>");
            return;
          }
          if (faults[method] === "hang") {
            held.push(() => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32000, message: "refused late" },
                }),
              );
            });
            return;
          }
          const reply = JSON.stringify({
            jsonrpc: "2.0",
            id,
            ...answer(method, params ?? []),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(reply);
        })
        .catch((err: unknown) => {
          res.writeHead(500);
          res.end(String(err));
        });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  beforeEach(() => {
    tipAnswer = { result: "0x9502f900" }; // 2.5 gwei
    faults = {};
    held = [];
    methods = [];
    rawTx = undefined;
    rawTxs = [];
    broadcast = "refuse";
    mined = false;
    receiptsServed = 0;
  });

  /** Send with an `onSent` that may throw. The node mines only once the
   *  hash came out, so a leg that reports late (or never) cannot finish. */
  async function sendReporting(throwInCallback: boolean): Promise<{
    reported: string[];
    hash: string;
    failure: unknown;
  }> {
    broadcast = "accept";
    const reported: string[] = [];
    let hash = "";
    let failure: unknown;
    try {
      hash = await newLeg().send("0x", 0n, undefined, {
        onSent: (sent) => {
          reported.push(sent);
          mined = true;
          if (throwInCallback) throw new Error("the book is down");
        },
      });
    } catch (err) {
      failure = err;
    } finally {
      // A send that never reported leaves the library polling for a
      // receipt; mining lets that poll end before the next test.
      mined = true;
      await until(() => receiptsServed > 0, 3_000);
    }
    return { reported, hash, failure };
  }

  void it("hands the broadcast hash to onSent before the receipt and returns the same hash", async () => {
    const { reported, hash, failure } = await sendReporting(false);
    assert.equal(reported.length, 1, `reported once (${String(failure)})`);
    assert.equal(failure, undefined);
    assert.deepEqual(reported, [hash], "the hash the send returns");
    assert.ok(rawTx !== undefined, "the leg broadcast a signed transaction");
    assert.equal(hash, qrlTxHash(rawTx), "the node's Keccak-512 hash");
    assert.match(hash, /^0x[0-9a-f]{128}$/);
  });

  void it("finishes the send when onSent throws", async () => {
    const { reported, hash, failure } = await sendReporting(true);
    assert.equal(reported.length, 1, `reported once (${String(failure)})`);
    assert.equal(failure, undefined, "the send is unaffected");
    assert.ok(rawTx !== undefined);
    assert.equal(hash, qrlTxHash(rawTx));
  });

  void it("sorts the installed web3's send failures the way the credit cap expects", async () => {
    // isContractRejection decides whether a failed credit withdrawal or push
    // counts towards giving up on that credit. Since @theqrl/web3 2.0.0 an
    // HTTP 5xx arrives as HttpStatusError (1.0.3 raised ResponseError) and
    // must stay transient, as must a broadcast the node refuses. A revert at
    // the estimate or at the pre-flight call must stay a contract refusal.
    const cases: [Partial<Record<string, NodeFault>>, boolean][] = [
      [{ qrl_estimateGas: "revert" }, true],
      [{ qrl_call: "revert" }, true],
      [{ qrl_estimateGas: "http502" }, false],
      [{ qrl_call: "http502" }, false],
      [{ qrl_sendRawTransaction: "http502" }, false],
      [{}, false],
    ];
    for (const [fault, rejection] of cases) {
      faults = fault;
      const failure: unknown = await newLeg()
        .send("0x", 0n, undefined, { settlement: true })
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      const label = JSON.stringify(fault);
      assert.ok(failure !== undefined, `the send failed under ${label}`);
      assert.equal(isContractRejection(failure), rejection, label);
    }
  });

  void it("lets the library pick the nonce when no registry shares the account", async () => {
    const fees = await signedFees();
    assert.equal(fees.nonce, 3n, "the node's transaction count");
    assert.ok(methods.includes("qrl_getTransactionCount"));
  });

  void it("takes every nonce from the shared lane when the registry shares the account", async () => {
    broadcast = "accept";
    mined = true;
    let pending = 7n;
    const lane = new QrlNonceLane(() => Promise.resolve(pending));
    const leg = newLeg(lane);
    const hashes = await Promise.all([
      leg.send("0x", 0n),
      leg.send("0x", 0n),
      leg.send("0x", 0n),
    ]);
    assert.equal(new Set(hashes).size, 3);
    assert.deepEqual(
      rawTxs.map((raw) => decodeType2Head(raw).nonce),
      [7n, 8n, 9n],
      "one nonce each, although the node still reports 7 pending",
    );
    assert.equal(
      methods.includes("qrl_getTransactionCount"),
      false,
      "the library never reads the mined count",
    );
    // A refused broadcast makes the lane ask the node again.
    broadcast = "refuse";
    await assert.rejects(leg.send("0x", 0n), /captured by test/);
    assert.equal(decodeType2Head(rawTx ?? "").nonce, 10n);
    pending = 10n;
    await assert.rejects(leg.send("0x", 0n), /captured by test/);
    assert.equal(decodeType2Head(rawTx ?? "").nonce, 10n);
  });

  void it("keeps a timed-out settlement nonce away from the registry until that send settles", async () => {
    const lane = new QrlNonceLane(() => Promise.resolve(7n));
    const leg = newLeg(lane, 300);
    faults.qrl_sendRawTransaction = "hang";
    await assert.rejects(leg.send("0x", 0n), /qrl broadcast timed out/);
    assert.equal(held.length, 1, "the library still waits on its broadcast");
    // The node does not count nonce 7 yet, and the send may still land.
    assert.equal(
      await lane.submit((nonce) => Promise.resolve(nonce)),
      8n,
      "the registry never gets the nonce a settlement send may still use",
    );
    // The late answer refuses it: nonce 7 is free again.
    for (const release of held) release();
    await until(() => false, 50);
    assert.equal(await lane.submit((nonce) => Promise.resolve(nonce)), 7n);
  });

  it("tips the node's suggestion with 2x base-fee headroom", async () => {
    tipAnswer = { result: `0x${(4n * GWEI).toString(16)}` };
    const fees = await signedFees();
    assert.equal(fees.maxPriorityFeePerGas, 4n * GWEI);
    assert.equal(fees.maxFeePerGas, 2n * BASE_FEE + 4n * GWEI);
    assert.equal(fees.gas, 130_000n, "the 1.3x buffered estimate");
    assert.ok(!methods.includes("qrl_gasPrice"), "no dead gasPrice read");
  });

  it("caps a hostile suggestion at MAX_SUGGESTED_QRL_TIP_WEI", async () => {
    tipAnswer = { result: `0x${(10_000n * GWEI).toString(16)}` };
    const fees = await signedFees();
    assert.equal(fees.maxPriorityFeePerGas, MAX_SUGGESTED_QRL_TIP_WEI);
    assert.equal(fees.maxFeePerGas, 2n * BASE_FEE + MAX_SUGGESTED_QRL_TIP_WEI);
  });

  it("falls back to the floor on a node without the method", async () => {
    tipAnswer = {
      error: { code: -32601, message: "the method does not exist" },
    };
    const fees = await signedFees();
    assert.equal(
      fees.maxPriorityFeePerGas,
      MIN_QRL_TIP_WEI,
      "the @theqrl/web3 default tip",
    );
    assert.equal(fees.maxFeePerGas, 2n * BASE_FEE + MIN_QRL_TIP_WEI);
  });

  it("never tips below the floor on a low suggestion", async () => {
    tipAnswer = { result: "0x0" };
    const fees = await signedFees();
    assert.equal(fees.maxPriorityFeePerGas, MIN_QRL_TIP_WEI);
  });
});

void describe("EthLeg broadcast report", () => {
  // A Sepolia node that mines the transaction only once the leg has handed
  // its hash to the caller. ethers batches calls made within a few
  // milliseconds, so the node answers single calls and arrays alike.
  const ETH_KEY = `0x${"42".repeat(32)}`;
  const HTLC = `0x${"0c".repeat(20)}`;
  let node: Server;
  let nodeUrl: string;
  let raw: string | undefined;
  let ethMined = false;

  function answerEth(
    method: string,
    params: unknown[],
  ): { result?: unknown; error?: { code: number; message: string } } {
    switch (method) {
      case "eth_chainId":
        return {
          result: `0x${BigInt(protocolV2Config.ethChainId).toString(16)}`,
        };
      case "eth_blockNumber":
        return { result: "0x10" };
      case "eth_getTransactionCount":
        return { result: "0x0" };
      case "eth_estimateGas":
        return { result: "0x5208" };
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return { result: "0x3b9aca00" };
      case "eth_getBlockByNumber":
        return {
          result: {
            hash: `0x${"aa".repeat(32)}`,
            parentHash: `0x${"bb".repeat(32)}`,
            number: "0x10",
            timestamp: "0x6553f100",
            nonce: "0x0000000000000000",
            difficulty: "0x0",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            miner: `0x${"00".repeat(20)}`,
            extraData: "0x",
            baseFeePerGas: "0x7",
            transactions: [],
          },
        };
      case "eth_sendRawTransaction":
        raw = String(params[0]);
        return { result: keccak256(raw) };
      case "eth_getTransactionByHash":
        return { result: null };
      case "eth_getTransactionReceipt":
        if (!ethMined) return { result: null };
        return {
          result: {
            transactionHash: params[0],
            transactionIndex: "0x0",
            blockHash: `0x${"cd".repeat(32)}`,
            blockNumber: "0x11",
            from: new Wallet(ETH_KEY).address.toLowerCase(),
            to: HTLC,
            contractAddress: null,
            cumulativeGasUsed: "0x5208",
            gasUsed: "0x5208",
            effectiveGasPrice: "0x3b9aca07",
            logs: [],
            logsBloom: `0x${"00".repeat(256)}`,
            status: "0x1",
            type: "0x2",
          },
        };
      default:
        return { error: { code: -32601, message: `unexpected ${method}` } };
    }
  }

  before(async () => {
    node = createServer((req, res) => {
      readBody(req)
        .then((body) => {
          const reply = (call: unknown): Record<string, unknown> => {
            if (!isRecord(call) || typeof call.method !== "string") {
              throw new Error("malformed JSON-RPC call");
            }
            return {
              jsonrpc: "2.0",
              id: call.id,
              ...answerEth(
                call.method,
                isArray(call.params) ? call.params : [],
              ),
            };
          };
          const parsed: unknown = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(isArray(parsed) ? parsed.map(reply) : reply(parsed)),
          );
        })
        .catch((err: unknown) => {
          res.writeHead(500);
          res.end(String(err));
        });
    });
    await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
    const address = node.address();
    if (address === null || typeof address === "string") {
      throw new Error("the fake node has no port");
    }
    nodeUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    node.closeAllConnections();
    return new Promise<void>((resolve) =>
      node.close(() => {
        resolve();
      }),
    );
  });

  beforeEach(() => {
    raw = undefined;
    ethMined = false;
  });

  const ethLeg = (): EthLeg =>
    new EthLeg({
      ethRpcUrl: nodeUrl,
      ethPrivateKey: ETH_KEY,
      ethHtlc: HTLC,
      ethChainId: protocolV2Config.ethChainId,
      netTimeoutMs: 5_000,
      txTimeoutMs: 3_000,
    });

  async function sendReporting(throwInCallback: boolean): Promise<{
    reported: string[];
    hash: string;
    failure: unknown;
  }> {
    const reported: string[] = [];
    let hash = "";
    let failure: unknown;
    try {
      hash = await ethLeg().send("0x", 1n, undefined, {
        onSent: (sent) => {
          reported.push(sent);
          ethMined = true; // the receipt exists only after the hash came out
          if (throwInCallback) throw new Error("the book is down");
        },
      });
    } catch (err) {
      failure = err;
    }
    return { reported, hash, failure };
  }

  void it("hands the broadcast hash to onSent before the receipt and returns the same hash", async () => {
    const { reported, hash, failure } = await sendReporting(false);
    assert.equal(reported.length, 1, `reported once (${String(failure)})`);
    assert.equal(failure, undefined);
    assert.deepEqual(reported, [hash], "the hash the send returns");
    assert.ok(raw !== undefined, "the leg broadcast a signed transaction");
    assert.equal(hash, keccak256(raw));
    assert.match(hash, /^0x[0-9a-f]{64}$/);
  });

  void it("finishes the send when onSent throws", async () => {
    const { reported, hash, failure } = await sendReporting(true);
    assert.equal(reported.length, 1, `reported once (${String(failure)})`);
    assert.equal(failure, undefined, "the send is unaffected");
    assert.ok(raw !== undefined);
    assert.equal(hash, keccak256(raw));
  });
});

describe("suggestedQrlTip", () => {
  const collect = (): { warn: (message: string) => void; lines: string[] } => {
    const lines: string[] = [];
    return { warn: (message) => lines.push(message), lines };
  };

  it("passes a suggestion inside the bounds through silently", async () => {
    const log = collect();
    assert.equal(
      await suggestedQrlTip(() => Promise.resolve(3n * GWEI), log.warn),
      3n * GWEI,
    );
    assert.equal(
      await suggestedQrlTip(() => Promise.resolve("0x9502f900"), log.warn),
      2_500_000_000n,
    );
    assert.deepEqual(log.lines, []);
  });

  it("raises a low suggestion to the floor", async () => {
    assert.equal(
      await suggestedQrlTip(() => Promise.resolve(0n)),
      MIN_QRL_TIP_WEI,
    );
    assert.equal(
      await suggestedQrlTip(() => Promise.resolve(GWEI)),
      MIN_QRL_TIP_WEI,
    );
    assert.equal(
      await suggestedQrlTip(() => Promise.resolve(-1n)),
      MIN_QRL_TIP_WEI,
    );
  });

  it("caps a high suggestion and logs it", async () => {
    const log = collect();
    assert.equal(
      await suggestedQrlTip(
        () => Promise.resolve(MAX_SUGGESTED_QRL_TIP_WEI + 1n),
        log.warn,
      ),
      MAX_SUGGESTED_QRL_TIP_WEI,
    );
    assert.equal(log.lines.length, 1);
    assert.match(log.lines[0]!, /capped/);
  });

  void it("leaves a capped suggestion room for five 25% raises", () => {
    let tip = MAX_SUGGESTED_QRL_TIP_WEI;
    for (let i = 0; i < 5; i += 1) tip = (tip * 5n) / 4n + 1n;
    assert.ok(tip <= MAX_QRL_TIP_WEI, `${tip}`);
  });

  it("falls back to the floor and logs on a failed read or an unusable answer", async () => {
    const log = collect();
    for (const read of [
      () =>
        Promise.reject(
          new Error("qrl maxPriorityFeePerGas timed out after 5000ms"),
        ),
      () => Promise.resolve("not a number"),
      () => Promise.resolve(1.5),
      () => Promise.resolve({}),
      () => Promise.resolve(null),
    ]) {
      assert.equal(await suggestedQrlTip(read, log.warn), MIN_QRL_TIP_WEI);
    }
    assert.equal(log.lines.length, 5);
    assert.match(log.lines[0]!, /timed out/);
  });
});
