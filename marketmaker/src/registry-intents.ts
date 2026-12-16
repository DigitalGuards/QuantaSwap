// Fill requests takers post on the OrderRegistry for this maker
// (MM_REGISTRY_INTENTS), so a swap can go ahead while the order book does
// not answer. The reader follows `IntentPosted` logs naming this account as
// maker, keeps the ones that pass the registry reader checks against the
// order bytes this maker posted, and hands them to the engine, which applies
// the acceptance checks of a book proposal before it answers one.
//
// Requests are read at the head of the chain. A FillIntentV2 lives at most
// 120 seconds and the fill must be issued inside that window, so waiting
// for confirmations would let every request expire unread (blocks are 60
// seconds). A request is only a proposal: what a reorg can cost is a lock of
// this maker for a request that then disappears, and that lock refunds at
// its own timeout.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hasErrorCode, isArray, isRecord } from "./guards.js";
import type { ManagedOrder, RegistryIntentV1 } from "./policy.js";
import {
  computeFillIntentDigest,
  verifyRegistryFillIntentV1,
} from "./protocol-signing.js";
import {
  isRegistryPublishable,
  kitRegistryPolicy,
  registryPostArgs,
  wireAccount,
} from "./registry-calls.js";
import {
  RegistryLogBoundError,
  type RegistryBlock,
  type RegistryChain,
  type RegistryIntentLog,
} from "./registry-chain.js";
import {
  decodeRegistryLog,
  registryOrderFromBytes,
  verifyIntentPosted,
  type RegistryEvent,
} from "./registry-payload.js";

/** How often the head is read for new requests. */
export const INTENT_POLL_MS = 5_000;
/** Blocks read again on every pass, so a log a node showed late, or one a
 *  short reorg moved, is seen. */
export const INTENT_OVERLAP_BLOCKS = 3;
/** How far back a request can still be live: it may be issued up to 300
 *  seconds ahead of its block and lives at most 120 seconds after that. */
export const INTENT_LOOKBACK_BLOCKS = 10;
/** Requests held per order and in all: the earliest by block and log index
 *  are kept, since only the earliest valid one is answered. */
const MAX_HELD_PER_ORDER = 16;
const MAX_HELD = 1024;
/** Refusals logged once each, up to this many remembered. */
const MAX_REFUSALS_REMEMBERED = 1024;
const BACKOFF_MAX_S = 60;

const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const HASH_RE = /^0x[0-9a-f]{128}$/;

export interface RegistryIntentReaderOptions {
  chain: Pick<
    RegistryChain,
    "account" | "blockNumber" | "intentLogs" | "block"
  >;
  chainId: string;
  registry: string;
  /** Where the read position and the live requests survive a restart. */
  cursorFile: string;
  /** The maker's managed orders; read only. */
  orders: () => readonly ManagedOrder[];
  /** The state lease check: a displaced process writes nothing. */
  assertOwned: () => void;
  nowS: () => number;
  log: (...args: unknown[]) => void;
  /** Called after a pass that found a request this reader had not held. */
  onRequest?: () => void;
  pollMs?: number;
}

interface CursorFile {
  version: 1;
  chainId: string;
  registry: string;
  account: string;
  /** The last block read. */
  block: number;
  /** The live requests held, so a restart resumes where it stopped. */
  requests: { orderId: string; request: RegistryIntentV1 }[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A request read back from the cursor file; null when anything is off. */
function parseHeld(
  raw: unknown,
): { orderId: string; request: RegistryIntentV1 } | null {
  if (!isRecord(raw) || typeof raw.orderId !== "string") return null;
  const request = raw.request;
  if (!isRecord(request) || !isRecord(request.intent)) return null;
  const terms = request.terms;
  if (
    !/^[0-9a-f]{64}$/.test(raw.orderId) ||
    typeof request.intentDigest !== "string" ||
    !BYTES32_RE.test(request.intentDigest) ||
    !isRecord(terms) ||
    !safeInt(request.block) ||
    !safeInt(request.logIndex) ||
    !safeInt(request.receivedAt) ||
    typeof request.txHash !== "string" ||
    !HASH_RE.test(request.txHash) ||
    !safeInt(terms.issuedAt) ||
    !safeInt(terms.expiresAt) ||
    typeof terms.nonce !== "string"
  ) {
    return null;
  }
  const intent = request.intent;
  const body = {
    orderDigest: intent.orderDigest,
    takerEthAccount: intent.takerEthAccount,
    takerQrlAccount: intent.takerQrlAccount,
    releaseCommitment: intent.releaseCommitment,
  };
  const window = {
    issuedAt: terms.issuedAt,
    expiresAt: terms.expiresAt,
    nonce: terms.nonce,
  };
  if (
    typeof body.orderDigest !== "string" ||
    typeof body.takerEthAccount !== "string" ||
    typeof body.takerQrlAccount !== "string" ||
    typeof body.releaseCommitment !== "string" ||
    !verifyRegistryFillIntentV1(intent, window, body.orderDigest, {
      now: window.issuedAt,
    })
  ) {
    return null;
  }
  const checked = {
    orderDigest: body.orderDigest,
    takerEthAccount: body.takerEthAccount,
    takerQrlAccount: body.takerQrlAccount,
    releaseCommitment: body.releaseCommitment,
  };
  if (computeFillIntentDigest(checked, window) !== request.intentDigest) {
    return null;
  }
  return {
    orderId: raw.orderId,
    request: {
      intentDigest: request.intentDigest,
      intent: checked,
      terms: window,
      block: request.block,
      logIndex: request.logIndex,
      txHash: request.txHash,
      receivedAt: request.receivedAt,
    },
  };
}

/** The ETH account of a FillIntentV2 is CAIP-10; the kit holds the bare
 *  address and adds the prefix back when it encodes the message. */
function bareEthAccount(caip: string): string {
  const parts = caip.split(":");
  const address = parts[2];
  if (parts.length !== 3 || address === undefined) {
    throw new Error("intent ETH account is not CAIP-10");
  }
  return address;
}

export class RegistryIntentReader {
  private cursor: number | null = null;
  /** Live requests by order id (64 hex, no prefix). */
  private readonly held = new Map<string, RegistryIntentV1[]>();
  private readonly refusals = new Set<string>();
  private readonly blocks = new Map<number, RegistryBlock>();
  private running = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private failureStreak = 0;
  private backoffUntil = 0;
  private written: string | undefined;
  readonly counts = { read: 0, refused: 0 };

  constructor(private readonly opts: RegistryIntentReaderOptions) {
    this.load();
  }

  // --- cursor file -------------------------------------------------------------

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.opts.cursorFile, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return;
      this.opts.log(
        `registry request cursor unreadable (${message(error)}); reading the last ${INTENT_LOOKBACK_BLOCKS} blocks`,
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.opts.log(
        `registry request cursor is not JSON; reading the last ${INTENT_LOOKBACK_BLOCKS} blocks`,
      );
      return;
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.chainId !== this.opts.chainId ||
      parsed.registry !== this.opts.registry ||
      parsed.account !== this.opts.chain.account ||
      !safeInt(parsed.block) ||
      !isArray(parsed.requests)
    ) {
      this.opts.log(
        "registry request cursor belongs to another registry, chain or account; starting a fresh one",
      );
      return;
    }
    this.cursor = parsed.block;
    const now = this.opts.nowS();
    for (const item of parsed.requests) {
      const entry = parseHeld(item);
      if (entry === null || entry.request.terms.expiresAt <= now) continue;
      this.hold(entry.orderId, entry.request);
    }
  }

  private persist(): void {
    this.opts.assertOwned();
    const file = this.opts.cursorFile;
    const directory = dirname(file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const content: CursorFile = {
      version: 1,
      chainId: this.opts.chainId,
      registry: this.opts.registry,
      account: this.opts.chain.account,
      block: this.cursor ?? 0,
      requests: [...this.held].flatMap(([orderId, list]) =>
        list.map((request) => ({ orderId, request })),
      ),
    };
    const text = JSON.stringify(content);
    // The head moves once a block: most passes have nothing new to write.
    if (text === this.written) return;
    const tmp = join(
      directory,
      `.registry-requests.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    this.written = text;
  }

  // --- lifecycle ---------------------------------------------------------------

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(
      () => void this.poll(),
      this.opts.pollMs ?? INTENT_POLL_MS,
    );
  }

  /** Stop the timer and wait, at most `waitMs`, for a pass in progress. */
  async stop(waitMs = 10_000): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    const deadline = Date.now() + waitMs;
    while (this.running && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }

  /** The requests held for this order, earliest first by block and log
   *  index. The engine applies every acceptance check again. */
  requestsFor(orderId: string): readonly RegistryIntentV1[] {
    const now = this.opts.nowS();
    return (this.held.get(orderId.toLowerCase()) ?? []).filter(
      (request) => request.terms.expiresAt > now,
    );
  }

  /** One pass over the newest blocks. Never throws. */
  async poll(): Promise<void> {
    if (this.running || this.stopped) return;
    const now = this.opts.nowS();
    if (now < this.backoffUntil) return;
    this.running = true;
    try {
      const found = await this.read(now);
      this.failureStreak = 0;
      if (found) this.opts.onRequest?.();
    } catch (error) {
      this.failureStreak += 1;
      const wait = Math.min(5 * 2 ** (this.failureStreak - 1), BACKOFF_MAX_S);
      this.backoffUntil = now + wait;
      if (this.failureStreak === 1 || this.failureStreak % 10 === 0) {
        this.opts.log(
          `registry requests not read (${this.failureStreak} in a row, next try in ${wait}s): ${message(error)}`,
        );
      }
    } finally {
      this.running = false;
    }
  }

  private async read(now: number): Promise<boolean> {
    const head = await this.opts.chain.blockNumber();
    const floor = Math.max(0, head - INTENT_LOOKBACK_BLOCKS + 1);
    let resume = this.cursor === null ? floor : this.cursor + 1;
    // Requests held from earlier passes are read again with their blocks.
    for (const list of this.held.values()) {
      for (const request of list) resume = Math.min(resume, request.block);
    }
    const from = Math.max(
      floor,
      Math.min(resume, head + 1) - INTENT_OVERLAP_BLOCKS,
    );
    const logs = await this.logsIn(from, head);
    const orders = new Map<string, ManagedOrder>();
    for (const managed of this.opts.orders()) {
      if (isRegistryPublishable(managed)) {
        orders.set(managed.id.toLowerCase(), managed);
      }
    }
    const previous = new Map<string, RegistryIntentV1>();
    for (const list of this.held.values()) {
      for (const request of list) {
        previous.set(`${request.txHash}:${request.logIndex}`, request);
      }
    }
    // What the chain shows now for the blocks just read replaces what was
    // held for them: a request a reorg removed is dropped here.
    for (const [orderId, list] of this.held) {
      const kept = list.filter(
        (request) => request.block < from && request.terms.expiresAt > now,
      );
      if (kept.length === 0) this.held.delete(orderId);
      else this.held.set(orderId, kept);
    }
    let found = false;
    for (const log of logs) {
      if (log.blockNumber < from || log.blockNumber > head) continue;
      const checked = await this.check(log, orders, now);
      if (checked === null) continue;
      const key = `${log.transactionHash}:${log.logIndex}`;
      const known = previous.get(key);
      if (known === undefined) {
        found = true;
        this.counts.read += 1;
        this.opts.log(
          `registry request for order ${checked.orderId.slice(0, 8)} read in block ${log.blockNumber} (expires in ${checked.request.terms.expiresAt - now}s)`,
        );
      }
      this.hold(checked.orderId, {
        ...checked.request,
        receivedAt: known?.receivedAt ?? checked.request.receivedAt,
      });
    }
    for (const number of this.blocks.keys()) {
      if (number < floor) this.blocks.delete(number);
    }
    this.cursor = head;
    this.persist();
    return found;
  }

  /** The logs of a range, read in halves when the node answers more than
   *  one read takes. A single block that does is skipped with a log line. */
  private async logsIn(from: number, to: number): Promise<RegistryIntentLog[]> {
    try {
      return await this.opts.chain.intentLogs(from, to);
    } catch (error) {
      if (!(error instanceof RegistryLogBoundError)) throw error;
      if (from >= to) {
        this.opts.log(
          `registry requests in block ${from} skipped: more than one read takes`,
        );
        return [];
      }
      const middle = Math.floor((from + to) / 2);
      return [
        ...(await this.logsIn(from, middle)),
        ...(await this.logsIn(middle + 1, to)),
      ];
    }
  }

  private hold(orderId: string, request: RegistryIntentV1): void {
    const list = this.held.get(orderId) ?? [];
    if (
      list.some(
        (r) => r.txHash === request.txHash && r.logIndex === request.logIndex,
      )
    ) {
      return;
    }
    let total = 0;
    for (const other of this.held.values()) total += other.length;
    if (total >= MAX_HELD) return;
    list.push(request);
    list.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    list.length = Math.min(list.length, MAX_HELD_PER_ORDER);
    this.held.set(orderId, list);
  }

  private async blockOf(log: RegistryIntentLog): Promise<RegistryBlock | null> {
    const cached = this.blocks.get(log.blockNumber);
    if (cached?.hash === log.blockHash) return cached;
    const block = await this.opts.chain.block(log.blockNumber);
    if (block === null) return null;
    this.blocks.set(block.number, block);
    return block;
  }

  /** The registry reader checks of one log against the order this maker
   *  posted: null for a log that is not a live request for one of its own
   *  orders, or that fails a check (logged once). */
  private async check(
    log: RegistryIntentLog,
    orders: ReadonlyMap<string, ManagedOrder>,
    now: number,
  ): Promise<{ orderId: string; request: RegistryIntentV1 } | null> {
    const key = `${log.transactionHash}:${log.logIndex}`;
    let event: RegistryEvent;
    try {
      event = decodeRegistryLog(log);
    } catch (error) {
      this.refuse(key, "?", error);
      return null;
    }
    if (
      event.kind !== "IntentPosted" ||
      event.maker !== wireAccount(this.opts.chain.account)
    ) {
      return null;
    }
    const orderId = event.orderId.slice(2);
    const managed = orders.get(orderId);
    // Not an order this maker holds, or one already withdrawn: nothing to
    // answer.
    if (managed === undefined) return null;
    if (event.expiresAt <= BigInt(now)) return null;
    const block = await this.blockOf(log);
    // The block changed since the node listed the log: the next pass reads
    // it again.
    if (block?.hash !== log.blockHash) return null;
    try {
      const held = registryOrderFromBytes(
        registryPostArgs(managed).order,
        kitRegistryPolicy,
      );
      const posted = verifyIntentPosted(event, held, block.timestamp);
      const intent = {
        orderDigest: posted.terms.orderDigest,
        takerEthAccount: bareEthAccount(posted.terms.takerEthAccount),
        takerQrlAccount: posted.terms.takerQrlAccount,
        releaseCommitment: posted.terms.releaseCommitment,
      };
      const terms = {
        issuedAt: posted.terms.issuedAt,
        expiresAt: posted.terms.expiresAt,
        nonce: posted.terms.requestNonce,
      };
      // The kit's own encoding of what it read must give back the posted
      // bytes, or its fill would name another intent than the taker's.
      if (computeFillIntentDigest(intent, terms) !== posted.intentId) {
        throw new Error("the kit does not re-encode this intent to its id");
      }
      return {
        orderId,
        request: {
          intentDigest: posted.intentId,
          intent,
          terms,
          block: log.blockNumber,
          logIndex: log.logIndex,
          txHash: log.transactionHash,
          receivedAt: now,
        },
      };
    } catch (error) {
      this.refuse(key, orderId, error);
      return null;
    }
  }

  private refuse(key: string, orderId: string, error: unknown): void {
    if (this.refusals.has(key)) return;
    if (this.refusals.size >= MAX_REFUSALS_REMEMBERED) this.refusals.clear();
    this.refusals.add(key);
    this.counts.refused += 1;
    this.opts.log(
      `registry request ${key.slice(0, 18)} for order ${orderId.slice(0, 8)} ignored: ${message(error)}`,
    );
  }
}
