// A QRL node and an OrderRegistry in memory, for the registry publisher and
// intent tests. Test-only; nothing here ships in the daemon.

import { createHash } from "node:crypto";
import { qrvmSelector } from "./qrvmHtlc.js";
import { RegistryStatus } from "./registry-calls.js";
import {
  RegistryLogBoundError,
  RegistryNonceError,
  RegistryRefusedError,
  RegistryRevertError,
  type RegistryBlock,
  type RegistryChain,
  type RegistryIntentLog,
  type RegistryReceipt,
  type RegistryTxFields,
  type SignedRegistryTx,
} from "./registry-chain.js";
import {
  bytesToHex,
  registryAccountTopic,
  registryBytes32Topic,
  registryEventTopic,
  sha256Hex,
} from "./registry-payload.js";

export const GAS: Record<string, bigint> = {
  post: 88_586n,
  cancel: 28_992n,
  fill: 74_627n,
  clear: 21_000n,
};
/** Gas of a batch: the transaction base once, then each entry. Fitted to
 *  the RC1 smoke run of the batch registry: postMany of 20 typical orders
 *  used 1,375,263 gas, cancelMany of 20 used 177,230. */
export const BATCH_GAS = {
  base: 24_000n,
  post: 67_560n,
  cancel: 7_660n,
};
export const SELECTORS: Record<string, string> = {
  [qrvmSelector("post(bytes32,uint64,bytes)")]: "post",
  [qrvmSelector("postMany(bytes32[],uint64[],bytes[])")]: "postMany",
  [qrvmSelector("cancel(bytes32)")]: "cancel",
  [qrvmSelector("cancelMany(bytes32[])")]: "cancelMany",
  [qrvmSelector("fill(bytes32,bytes32,address,bytes32,bytes)")]: "fill",
};

/** The entries of postMany or cancelMany calldata, read as the contract's
 *  ABI decoder would for well-formed input: ids, and for posts the expiries. */
export function batchEntries(
  data: string,
): { orderId: string; expiresAt?: bigint }[] {
  const body = data.slice(10);
  const word = (at: number): string => body.slice(at * 2, at * 2 + 128);
  const uint = (at: number): number => Number(BigInt(`0x${word(at)}`));
  const kind = SELECTORS[data.slice(0, 10)];
  const ids = (at: number): string[] =>
    Array.from(
      { length: uint(at) },
      (_, i) => `0x${word(at + 64 * (i + 1)).slice(0, 64)}`,
    );
  if (kind === "cancelMany") {
    return ids(uint(0)).map((orderId) => ({ orderId }));
  }
  const orderIds = ids(uint(0));
  const expiriesAt = uint(64);
  return orderIds.map((orderId, i) => ({
    orderId,
    expiresAt: BigInt(`0x${word(expiriesAt + 64 * (i + 1))}`),
  }));
}
export const TIP = 2_500_000_000n;
export const BASE_FEE = 7n;

export interface FakeTx extends RegistryTxFields {
  hash: string;
  kind: string;
}

/** A QRL node and an OrderRegistry in memory. Transactions wait in a pool,
 *  one per nonce, until `mine()` puts every consecutive one into a block. */
export class FakeRegistryChain implements RegistryChain {
  head = 100;
  minedCount = 0n;
  readonly pool = new Map<bigint, FakeTx>();
  readonly receipts = new Map<string, RegistryReceipt>();
  readonly mined: FakeTx[] = [];
  readonly statuses = new Map<string, { status: number; expiresAt: bigint }>();
  private readonly signed = new Map<string, FakeTx>();
  down = false;
  interrupt: string | null = null;
  refuseSends = 0;
  /** Broadcasts the node takes while the answer is lost (a timeout). */
  loseAnswers = 0;
  calls: string[] = [];
  private counter = 0;
  /** Block timestamps, set as blocks are made. */
  readonly blockTimes = new Map<number, number>();
  /** `intent` calls of takers, in the block they were mined in (or the next
   *  one, until it is mined). */
  readonly intentPosts: RegistryIntentLog[] = [];
  /** Bumped per height by a reorg: the block there gets a new hash. */
  private readonly forks = new Map<number, number>();
  /** The most logs one `intentLogs` answer may hold, as the client bounds it. */
  maxLogs = Infinity;

  constructor(
    readonly account: string,
    private readonly clock: () => number,
  ) {}

  private use(method: string): void {
    this.calls.push(method);
    if (this.interrupt === method) {
      this.interrupt = null;
      throw new Error("temporary " + method + " failure");
    }
    if (this.down) throw new Error("connect ECONNREFUSED");
  }

  pendingCount(): bigint {
    let next = this.minedCount;
    while (this.pool.has(next)) next += 1n;
    return next;
  }

  blockNumber(): Promise<number> {
    this.use("blockNumber");
    return Promise.resolve(this.head);
  }

  minedNonce(): Promise<bigint> {
    this.use("minedNonce");
    return Promise.resolve(this.minedCount);
  }

  receipt(hash: string): Promise<RegistryReceipt | null> {
    this.use("receipt");
    return Promise.resolve(this.receipts.get(hash) ?? null);
  }

  isKnown(hash: string): Promise<boolean> {
    this.use("isKnown");
    return Promise.resolve(
      this.receipts.has(hash) ||
        [...this.pool.values()].some((tx) => tx.hash === hash),
    );
  }

  estimateGas(data: string): Promise<bigint> {
    this.use("estimateGas");
    const kind = this.apply(data, true);
    if (kind === null) {
      return Promise.reject(new RegistryRevertError("execution reverted"));
    }
    return Promise.resolve(gasOf(kind, data));
  }

  statusOf(orderId: string): Promise<{ status: number; expiresAt: bigint }> {
    this.use("statusOf");
    return Promise.resolve(
      this.statuses.get(orderId) ?? { status: 0, expiresAt: 0n },
    );
  }

  fees(): Promise<{ baseFee: bigint; tip: bigint }> {
    this.use("fees");
    return Promise.resolve({ baseFee: BASE_FEE, tip: TIP });
  }

  sign(tx: RegistryTxFields): Promise<SignedRegistryTx> {
    this.use("sign");
    this.counter += 1;
    const hash = `0x${createHash("sha512")
      .update(
        `${tx.data}:${tx.nonce}:${tx.maxPriorityFeePerGas}:${this.counter}`,
      )
      .digest("hex")}`;
    const raw = `0x${Buffer.from(`raw:${hash}`).toString("hex")}`;
    this.signed.set(raw, {
      ...tx,
      hash,
      kind: SELECTORS[tx.data.slice(0, 10)] ?? "unknown",
    });
    return Promise.resolve({ raw, hash });
  }

  estimateClearGas(): Promise<bigint> {
    this.use("estimateClearGas");
    return Promise.resolve(21_000n);
  }

  signClear(tx: {
    gas: bigint;
    nonce: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<SignedRegistryTx> {
    this.use("signClear");
    this.counter += 1;
    const hash = `0x${createHash("sha512")
      .update(`clear:${tx.nonce}:${tx.maxPriorityFeePerGas}:${this.counter}`)
      .digest("hex")}`;
    const raw = `0x${Buffer.from(`raw:${hash}`).toString("hex")}`;
    this.signed.set(raw, {
      ...tx,
      data: "0x",
      hash,
      kind: "clear",
    });
    return Promise.resolve({ raw, hash });
  }

  sendRaw(raw: string): Promise<void> {
    this.use("sendRaw");
    if (this.refuseSends > 0) {
      this.refuseSends -= 1;
      return Promise.reject(new RegistryRefusedError("insufficient funds"));
    }
    const tx = this.signed.get(raw);
    if (tx === undefined) return Promise.reject(new Error("unknown raw"));
    const lost = this.loseAnswers > 0;
    if (lost) this.loseAnswers -= 1;
    if (tx.nonce < this.minedCount) {
      return Promise.reject(new RegistryNonceError("nonce too low"));
    }
    const existing = this.pool.get(tx.nonce);
    if (existing !== undefined && existing.hash !== tx.hash) {
      if (tx.maxPriorityFeePerGas * 10n < existing.maxPriorityFeePerGas * 11n) {
        return Promise.reject(
          new RegistryNonceError("replacement transaction underpriced"),
        );
      }
    }
    this.pool.set(tx.nonce, tx);
    if (lost) {
      return Promise.reject(new Error("qrl_sendRawTransaction timed out"));
    }
    return Promise.resolve();
  }

  /** The contract's effect of `data`, or null when it reverts. A batch
   *  applies every entry or none. */
  private apply(data: string, dry: boolean): string | null {
    if (data === "0x") return "clear";
    const kind = SELECTORS[data.slice(0, 10)];
    if (kind === "postMany" || kind === "cancelMany") {
      const entries = batchEntries(data);
      if (entries.length === 0 || entries.length > 32) return null;
      const staged = new Map(this.statuses);
      for (const entry of entries) {
        const next = this.step(
          kind === "postMany" ? "post" : "cancel",
          entry.orderId,
          entry.expiresAt ?? 0n,
          staged,
        );
        if (next === null) return null;
        staged.set(entry.orderId, next);
      }
      if (!dry) {
        for (const entry of entries) {
          const next = staged.get(entry.orderId);
          if (next !== undefined) this.statuses.set(entry.orderId, next);
        }
      }
      return kind;
    }
    if (kind === undefined) return null;
    const orderId = `0x${data.slice(10, 74)}`;
    const next = this.step(
      kind,
      orderId,
      kind === "post" ? BigInt(`0x${data.slice(138, 266)}`) : 0n,
      this.statuses,
    );
    if (next === null) return null;
    if (!dry) this.statuses.set(orderId, next);
    return kind;
  }

  /** One post, cancel or fill against `statuses`: the new record, or null
   *  when the contract refuses it. */
  private step(
    kind: string,
    orderId: string,
    expiresAt: bigint,
    statuses: ReadonlyMap<string, { status: number; expiresAt: bigint }>,
  ): { status: number; expiresAt: bigint } | null {
    const record = statuses.get(orderId) ?? { status: 0, expiresAt: 0n };
    const now = BigInt(this.clock());
    if (kind === "post") {
      if (record.status !== RegistryStatus.None || expiresAt <= now)
        return null;
      return { status: RegistryStatus.Open, expiresAt };
    }
    if (kind === "cancel") {
      if (record.status >= RegistryStatus.Cancelled) return null;
      return { ...record, status: RegistryStatus.Cancelled };
    }
    if (kind === "fill") {
      if (record.status >= RegistryStatus.Cancelled) return null;
      if (record.status === RegistryStatus.Open && record.expiresAt <= now) {
        return null;
      }
      return { ...record, status: RegistryStatus.Filled };
    }
    return null;
  }

  intentLogs(from: number, to: number): Promise<RegistryIntentLog[]> {
    this.use("intentLogs");
    const logs = this.intentPosts
      .filter((log) => log.blockNumber >= from && log.blockNumber <= to)
      .map((log) => ({ ...log, topics: [...log.topics] }));
    if (logs.length > this.maxLogs) {
      return Promise.reject(new RegistryLogBoundError("too many logs"));
    }
    return Promise.resolve(logs);
  }

  block(number: number): Promise<RegistryBlock | null> {
    this.use("block");
    if (number > this.head) return Promise.resolve(null);
    return Promise.resolve({
      number,
      hash: this.blockHash(number),
      timestamp: this.blockTimes.get(number) ?? this.clock(),
    });
  }

  blockHash(number: number): string {
    return `0x${createHash("sha512")
      .update(`block:${number}:${this.forks.get(number) ?? 0}`)
      .digest("hex")}`;
  }

  /**
   * A taker's `intent(maker, orderId, intentId, expiresAt, intentData)`, as
   * the contract runs it: the order must be open on chain and unexpired. Its
   * log lands in the next block `mine()` makes.
   */
  postIntent(input: {
    maker: string;
    taker: string;
    orderId: string;
    payload: Uint8Array;
    expiresAt: number;
    /** A different id than the SHA-256 of the bytes, for a hostile poster. */
    intentId?: string;
  }): RegistryIntentLog {
    const record = this.statuses.get(input.orderId);
    const now = BigInt(this.clock());
    if (
      record?.status !== RegistryStatus.Open ||
      record.expiresAt <= now ||
      BigInt(input.expiresAt) <= now
    ) {
      throw new Error("the registry refuses this intent");
    }
    const blockNumber = this.head + 1;
    const word = (value: bigint): string =>
      value.toString(16).padStart(128, "0");
    const body = bytesToHex(input.payload).slice(2);
    const padded = body.padEnd(Math.ceil(body.length / 128) * 128, "0");
    const intentId = input.intentId ?? sha256Hex(input.payload);
    const log: RegistryIntentLog = {
      topics: [
        registryEventTopic("IntentPosted"),
        registryAccountTopic(input.maker),
        registryBytes32Topic(input.orderId),
        registryAccountTopic(input.taker),
      ],
      data: `0x${intentId.slice(2)}${"0".repeat(64)}${word(BigInt(input.expiresAt))}${word(3n * 64n)}${word(BigInt(input.payload.length))}${padded}`,
      blockNumber,
      blockHash: this.blockHash(blockNumber),
      logIndex: this.intentPosts.filter((l) => l.blockNumber === blockNumber)
        .length,
      transactionHash: `0x${createHash("sha512")
        .update(`intent:${blockNumber}:${this.intentPosts.length}`)
        .digest("hex")}`,
    };
    this.intentPosts.push(log);
    return log;
  }

  /** The blocks from `height` on are replaced: their hashes change, and the
   *  intents in them are gone. */
  reorg(height: number): void {
    for (let n = height; n <= this.head + 1; n += 1) {
      this.forks.set(n, (this.forks.get(n) ?? 0) + 1);
    }
    for (let i = this.intentPosts.length - 1; i >= 0; i -= 1) {
      const log = this.intentPosts[i];
      if (log !== undefined && log.blockNumber >= height) {
        this.intentPosts.splice(i, 1);
      }
    }
  }

  /** One block with every transaction that can run in nonce order. */
  mine(): void {
    this.head += 1;
    this.blockTimes.set(this.head, this.clock());
    for (;;) {
      const tx = this.pool.get(this.minedCount);
      if (tx === undefined) break;
      this.pool.delete(this.minedCount);
      const kind = this.apply(tx.data, false);
      this.receipts.set(tx.hash, {
        success: kind !== null,
        blockNumber: this.head,
        gasUsed: gasOf(tx.kind, tx.data),
        effectiveGasPrice: BASE_FEE + tx.maxPriorityFeePerGas,
      });
      this.mined.push(tx);
      this.minedCount += 1n;
    }
  }

  /** Blocks with nothing of ours in them. */
  advanceBlocks(count: number): void {
    for (let i = 0; i < count; i += 1) {
      this.head += 1;
      this.blockTimes.set(this.head, this.clock());
    }
  }

  /** Another transaction of the account used the next nonces. */
  takeNonces(count: number): void {
    for (let i = 0; i < count; i += 1) {
      this.pool.delete(this.minedCount);
      this.minedCount += 1n;
    }
  }

  kinds(txs: Iterable<FakeTx>): string[] {
    return [...txs].map((tx) => tx.kind);
  }
}

/** Gas a transaction of `kind` uses: a batch pays its base once. */
export function gasOf(kind: string, data: string): bigint {
  if (kind === "postMany" || kind === "cancelMany") {
    const entries = BigInt(batchEntries(data).length);
    return (
      BATCH_GAS.base +
      entries * (kind === "postMany" ? BATCH_GAS.post : BATCH_GAS.cancel)
    );
  }
  return GAS[kind] ?? 21_000n;
}
