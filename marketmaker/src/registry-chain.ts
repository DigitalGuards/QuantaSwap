// The QRL JSON-RPC calls and the signing the OrderRegistry publisher needs,
// behind an interface so tests can run the publisher against a fake chain.
// Reads are plain JSON-RPC with strict parsing. Signing uses @theqrl/web3 with
// the maker's own seed; the raw transaction is sent with qrl_sendRawTransaction
// so the publisher records the hash before the node sees the transaction.

import { Web3, type Transaction } from "@theqrl/web3";
import { suggestedQrlTip, txHashHex } from "./chains.js";
import { isArray, isRecord } from "./guards.js";
import { assertQrlRuntime, rpc, type LegRpc } from "./htlc.js";
import {
  decodeRegistryStatus,
  encodeRegistryStatusOf,
  KNOWN_REGISTRY_RUNTIME_SHA256,
  registryTakesBatches,
  runtimeDigest,
  type RegistryRecordStatus,
} from "./registry-calls.js";
import {
  registryAccountTopic,
  registryEventTopic,
} from "./registry-payload.js";

export interface RegistryReceipt {
  success: boolean;
  blockNumber: number;
  gasUsed: bigint;
  /** Wei paid per gas; 0 when the node omits it. */
  effectiveGasPrice: bigint;
}

export interface RegistryTxFields {
  data: string;
  nonce: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface SignedRegistryTx {
  raw: string;
  hash: string;
}

/** An `IntentPosted` log of the registry, with its place on chain. */
export interface RegistryIntentLog {
  topics: string[];
  data: string;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  transactionHash: string;
}

export interface RegistryBlock {
  number: number;
  hash: string;
  timestamp: number;
}

/** The most logs one read may return. The reader splits a range that
 *  answers more, down to single blocks. */
export const MAX_INTENT_LOGS = 2048;

/** The chain as the publisher sees it. Every method may throw on an RPC
 *  failure; estimateGas throws RegistryRevertError when the call reverts. */
export interface RegistryChain {
  /** The maker's QRL account, which sends every registry transaction. */
  readonly account: string;
  blockNumber(): Promise<number>;
  /** Transactions of the account mined so far (the next mined nonce). */
  minedNonce(): Promise<bigint>;
  receipt(hash: string): Promise<RegistryReceipt | null>;
  /** True while the node knows the transaction, mined or pending. */
  isKnown(hash: string): Promise<boolean>;
  estimateGas(data: string): Promise<bigint>;
  statusOf(orderId: string): Promise<RegistryRecordStatus>;
  /** The latest base fee and the tip to offer. */
  fees(): Promise<{ baseFee: bigint; tip: bigint }>;
  sign(tx: RegistryTxFields): Promise<SignedRegistryTx>;
  estimateClearGas(): Promise<bigint>;
  /** Sign a zero-value send to the account itself at `nonce`: it takes the
   *  place of a registry transaction stuck in the pool. */
  signClear(tx: {
    gas: bigint;
    nonce: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<SignedRegistryTx>;
  /** Broadcast a signed transaction. A node that already holds it counts
   *  as sent. RegistryRefusedError (and RegistryNonceError, a nonce the node
   *  refused) means the node answered and does not hold it, or the route
   *  in front of it refused the request as too large (413) or rate limited
   *  (429); any other error leaves the outcome unknown. */
  sendRaw(raw: string): Promise<void>;
  /** The registry's `IntentPosted` logs naming this account as maker, in
   *  blocks `from` to `to`. Logs the node marks removed are left out. */
  intentLogs(from: number, to: number): Promise<RegistryIntentLog[]>;
  /** A block's hash and timestamp; null when the node has no such block. */
  block(number: number): Promise<RegistryBlock | null>;
}

export class RegistryRevertError extends Error {
  override readonly name = "RegistryRevertError";
}

export class RegistryRefusedError extends Error {
  override readonly name: string = "RegistryRefusedError";
}

export class RegistryNonceError extends RegistryRefusedError {
  override readonly name = "RegistryNonceError";
}

/** A log read answered more logs than one read takes: read fewer blocks. */
export class RegistryLogBoundError extends Error {
  override readonly name = "RegistryLogBoundError";
}

const QUANTITY_RE = /^0x[0-9a-fA-F]{1,64}$/;
const HASH_RE = /^0x[0-9a-fA-F]{128}$/;

function quantity(raw: unknown, what: string): bigint {
  if (typeof raw !== "string" || !QUANTITY_RE.test(raw)) {
    throw new Error(`QRL RPC returned a malformed ${what}`);
  }
  return BigInt(raw);
}

function safeNumber(raw: unknown, what: string): number {
  const value = quantity(raw, what);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`QRL RPC returned an out-of-range ${what}`);
  }
  return Number(value);
}

function hash(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !HASH_RE.test(raw)) {
    throw new Error(`QRL RPC returned a malformed ${what}`);
  }
  return raw.toLowerCase();
}

const TOPIC_RE = /^0x[0-9a-fA-F]{128}$/;
const DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

/** One log of a `qrl_getLogs` answer, refused unless it is exactly a log of
 *  `registry`; null for a log the node marks removed. */
export function parseIntentLog(
  raw: unknown,
  registry: string,
): RegistryIntentLog | null {
  if (!isRecord(raw)) throw new Error("QRL RPC returned a malformed log");
  if (
    typeof raw.address !== "string" ||
    raw.address.toLowerCase() !== registry.toLowerCase()
  ) {
    throw new Error("QRL RPC returned a log of another contract");
  }
  const removed = raw.removed ?? false;
  if (typeof removed !== "boolean") {
    throw new Error("QRL RPC returned a malformed log removed flag");
  }
  const topics = raw.topics;
  if (
    !isArray(topics) ||
    topics.length > 4 ||
    !topics.every(
      (topic): topic is string =>
        typeof topic === "string" && TOPIC_RE.test(topic),
    )
  ) {
    throw new Error("QRL RPC returned malformed log topics");
  }
  if (typeof raw.data !== "string" || !DATA_RE.test(raw.data)) {
    throw new Error("QRL RPC returned malformed log data");
  }
  if (removed) return null;
  return {
    topics: topics.map((topic) => topic.toLowerCase()),
    data: raw.data.toLowerCase(),
    blockNumber: safeNumber(raw.blockNumber, "log block number"),
    blockHash: hash(raw.blockHash, "log block hash"),
    logIndex: safeNumber(raw.logIndex, "log index"),
    transactionHash: hash(raw.transactionHash, "log transaction hash"),
  };
}

class RpcFault extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
  }
}

/** The RPC route answered with an HTTP error status. */
class RpcHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class Web3RegistryChain implements RegistryChain {
  readonly account: string;
  private readonly web3: Web3;

  constructor(
    private readonly opts: {
      rpcUrl: string;
      registry: string;
      /** The maker's QRL extended seed; never logged. */
      hexseed: string;
      chainId: bigint;
      timeoutMs: number;
      warn: (message: string) => void;
    },
  ) {
    this.web3 = new Web3(new Web3.providers.HttpProvider(opts.rpcUrl));
    this.account = this.web3.qrl.accounts.seedToAccount(opts.hexseed).address;
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const res = await fetch(this.opts.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    if (!res.ok) {
      throw new RpcHttpError(
        `RPC ${method} failed: HTTP ${res.status}`,
        res.status,
      );
    }
    const body: unknown = await res.json();
    if (!isRecord(body)) throw new Error(`RPC ${method} answered malformed`);
    if (body.error !== undefined && body.error !== null) {
      const error = body.error;
      const message =
        isRecord(error) && typeof error.message === "string"
          ? error.message
          : `RPC ${method} error`;
      const code =
        isRecord(error) && typeof error.code === "number"
          ? error.code
          : undefined;
      throw new RpcFault(message, code);
    }
    if (!Object.hasOwn(body, "result")) {
      throw new Error(`RPC ${method} omitted its result`);
    }
    return body.result;
  }

  async blockNumber(): Promise<number> {
    return safeNumber(await this.call("qrl_blockNumber", []), "block number");
  }

  async minedNonce(): Promise<bigint> {
    return quantity(
      await this.call("qrl_getTransactionCount", [this.account, "latest"]),
      "nonce",
    );
  }

  async receipt(hash: string): Promise<RegistryReceipt | null> {
    const raw = await this.call("qrl_getTransactionReceipt", [hash]);
    if (raw === null) return null;
    if (!isRecord(raw)) throw new Error("QRL RPC returned a malformed receipt");
    if (raw.blockNumber === null || raw.blockNumber === undefined) return null;
    const status = quantity(raw.status, "receipt status");
    return {
      success: status === 1n,
      blockNumber: safeNumber(raw.blockNumber, "receipt block"),
      gasUsed: quantity(raw.gasUsed, "receipt gas"),
      effectiveGasPrice:
        raw.effectiveGasPrice === undefined || raw.effectiveGasPrice === null
          ? 0n
          : quantity(raw.effectiveGasPrice, "receipt gas price"),
    };
  }

  async isKnown(hash: string): Promise<boolean> {
    const raw = await this.call("qrl_getTransactionByHash", [hash]);
    if (raw === null) return false;
    if (!isRecord(raw)) throw new Error("QRL RPC returned a malformed tx");
    return true;
  }

  async estimateGas(data: string): Promise<bigint> {
    try {
      return quantity(
        await this.call("qrl_estimateGas", [
          { from: this.account, to: this.opts.registry, data },
        ]),
        "gas estimate",
      );
    } catch (error) {
      if (
        error instanceof RpcFault &&
        (error.code === 3 || /revert/i.test(error.message))
      ) {
        throw new RegistryRevertError(error.message);
      }
      throw error;
    }
  }

  async statusOf(orderId: string): Promise<RegistryRecordStatus> {
    return decodeRegistryStatus(
      await this.call("qrl_call", [
        {
          to: this.opts.registry,
          data: encodeRegistryStatusOf(this.account, orderId),
        },
        "latest",
      ]),
    );
  }

  async fees(): Promise<{ baseFee: bigint; tip: bigint }> {
    const block = await this.call("qrl_getBlockByNumber", ["latest", false]);
    if (!isRecord(block)) throw new Error("QRL RPC returned no latest block");
    const baseFee = quantity(block.baseFeePerGas, "base fee");
    const tip = await suggestedQrlTip(
      () => this.call("qrl_maxPriorityFeePerGas", []),
      this.opts.warn,
    );
    return { baseFee, tip };
  }

  async sign(tx: RegistryTxFields): Promise<SignedRegistryTx> {
    const fields: Transaction = {
      from: this.account,
      to: this.opts.registry,
      data: tx.data,
      nonce: tx.nonce,
      gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      chainId: this.opts.chainId,
      type: 2n,
    };
    const signed = await this.web3.qrl.accounts.signTransaction(
      fields,
      this.opts.hexseed,
    );
    const hash = txHashHex(signed.transactionHash);
    if (!HASH_RE.test(hash)) throw new Error("signed transaction lacks a hash");
    return { raw: signed.rawTransaction, hash: hash.toLowerCase() };
  }

  async estimateClearGas(): Promise<bigint> {
    return quantity(
      await this.call("qrl_estimateGas", [
        { from: this.account, to: this.account, value: "0x0" },
      ]),
      "gas estimate",
    );
  }

  async signClear(tx: {
    gas: bigint;
    nonce: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<SignedRegistryTx> {
    const signed = await this.web3.qrl.accounts.signTransaction(
      {
        from: this.account,
        to: this.account,
        value: 0n,
        nonce: tx.nonce,
        gas: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        chainId: this.opts.chainId,
        type: 2n,
      },
      this.opts.hexseed,
    );
    const hash = txHashHex(signed.transactionHash);
    if (!HASH_RE.test(hash)) throw new Error("signed transaction lacks a hash");
    return { raw: signed.rawTransaction, hash: hash.toLowerCase() };
  }

  async intentLogs(from: number, to: number): Promise<RegistryIntentLog[]> {
    const raw = await this.call("qrl_getLogs", [
      {
        address: this.opts.registry,
        fromBlock: `0x${from.toString(16)}`,
        toBlock: `0x${to.toString(16)}`,
        topics: [
          registryEventTopic("IntentPosted"),
          registryAccountTopic(this.account),
        ],
      },
    ]);
    if (!isArray(raw)) throw new Error("QRL RPC returned malformed logs");
    if (raw.length > MAX_INTENT_LOGS) {
      throw new RegistryLogBoundError(
        "QRL RPC returned more logs than one read takes",
      );
    }
    const logs: RegistryIntentLog[] = [];
    for (const item of raw) {
      const log = parseIntentLog(item, this.opts.registry);
      if (log !== null) logs.push(log);
    }
    return logs;
  }

  async block(number: number): Promise<RegistryBlock | null> {
    const raw = await this.call("qrl_getBlockByNumber", [
      `0x${number.toString(16)}`,
      false,
    ]);
    if (raw === null) return null;
    if (!isRecord(raw)) throw new Error("QRL RPC returned a malformed block");
    const block = {
      number: safeNumber(raw.number, "block number"),
      hash: hash(raw.hash, "block hash"),
      timestamp: safeNumber(raw.timestamp, "block timestamp"),
    };
    if (block.number !== number) {
      throw new Error("QRL RPC returned another block than the one asked for");
    }
    return block;
  }

  async sendRaw(raw: string): Promise<void> {
    try {
      await this.call("qrl_sendRawTransaction", [raw]);
    } catch (error) {
      // A body over the route's limit (413) or a rate limit (429) refuses
      // the request before a node reads it, so the transaction was not sent.
      // Other HTTP errors may carry a node's answer: the outcome stays
      // unknown.
      if (
        error instanceof RpcHttpError &&
        (error.status === 413 || error.status === 429)
      ) {
        throw new RegistryRefusedError(error.message);
      }
      if (!(error instanceof RpcFault)) throw error;
      if (/already known/i.test(error.message)) return;
      if (
        /nonce too low|replacement transaction underpriced/i.test(error.message)
      ) {
        throw new RegistryNonceError(error.message);
      }
      throw new RegistryRefusedError(error.message);
    }
  }
}

/**
 * The boot check: the QRL endpoint serves the pinned chain (chain id and
 * block 0), and the registry address holds the OrderRegistry runtime this kit
 * was built for. Anything else refuses to start. `batch` tells whether that
 * runtime takes postMany and cancelMany.
 */
export async function assertRegistryRuntime(
  leg: LegRpc,
  registry: string,
): Promise<{ batch: boolean }> {
  await assertQrlRuntime(leg);
  const code = await rpc(
    leg.url,
    "qrl_getCode",
    [registry, "latest"],
    leg.timeoutMs,
  );
  if (
    typeof code !== "string" ||
    !/^0x(?:[0-9a-fA-F]{2})*$/.test(code) ||
    code.length <= 2
  ) {
    throw new Error(
      "MM_REGISTRY_ADDRESS holds no contract on the pinned QRL chain",
    );
  }
  if (!KNOWN_REGISTRY_RUNTIME_SHA256.includes(runtimeDigest(code))) {
    throw new Error(
      "MM_REGISTRY_ADDRESS holds code that is not an OrderRegistry runtime this kit knows",
    );
  }
  return { batch: registryTakesBatches(code) };
}
