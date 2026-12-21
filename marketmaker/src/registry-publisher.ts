// Publishes the ladder's public orders to the on-chain OrderRegistry: a post
// per order the maker lists, a cancel when it withdraws one before its expiry,
// and (with MM_REGISTRY_FILL) a fill when it accepts a taker. The registry is
// a second transport next to the order book. It never blocks the book flow:
// the publisher reads the maker's durable state on its own timer, derives what
// should be on chain, and sends from there. Any failure is logged, counted and
// retried later; quoting and settlement do not wait for it.
//
// What it posted (order id, transaction hashes, nonce, block, status) lives in
// a journal beside the state file, so a restart neither posts an order twice
// nor forgets to cancel one. The journal is written before every broadcast.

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
import { MAX_QRL_TIP_WEI } from "./chains.js";
import { REGISTRY_SLOT_S, type RegistryConfig } from "./config.js";
import { hasErrorCode, isArray, isRecord } from "./guards.js";
import type { ManagedOrder } from "./policy.js";
import {
  checkOwnFill,
  checkOwnPost,
  decodeRegistryPost,
  encodeRegistryCancel,
  encodeRegistryCancelMany,
  encodeRegistryFill,
  encodeRegistryPost,
  encodeRegistryPostMany,
  isRegistryPublishable,
  REGISTRY_MAX_BATCH,
  registryCancelManyBytes,
  registryFillArgs,
  registryIntentOf,
  registryPostArgs,
  registryPostManyBytes,
  RegistryStatus,
  type RegistryPostItem,
} from "./registry-calls.js";
import {
  RegistryNonceError,
  RegistryRefusedError,
  RegistryRevertError,
  type RegistryChain,
} from "./registry-chain.js";
import type { RegistryHealth } from "./registry-health.js";
import type { QrlNonceLane } from "./registry-lane.js";

/** A registry action can reserve at most 0.025 Quanta. A recovery send
 *  can reserve at most 0.01 Quanta. Both share the account tip ceiling. */
export const MAX_REGISTRY_FEE_WEI = 100_000_000_000n;
export const MAX_REGISTRY_GAS = 250_000n;
export const MAX_CLEAR_GAS = 100_000n;
/** What each order past the first adds to a batch's gas cap: a typical
 *  post takes about 68,000 gas inside a batch, plus the 20% estimate
 *  margin. A full batch of 32 can reserve at most about 0.3 Quanta. */
export const MAX_BATCH_ENTRY_GAS = 90_000n;
export const batchGasCap = (entries: number): bigint =>
  MAX_REGISTRY_GAS + BigInt(Math.max(entries - 1, 0)) * MAX_BATCH_ENTRY_GAS;
function withinBudget(
  gas: bigint,
  tip: bigint,
  fee: bigint,
  gasCap: bigint,
): boolean {
  return (
    gas > 0n &&
    gas <= gasCap &&
    tip >= 0n &&
    tip <= MAX_QRL_TIP_WEI &&
    fee >= tip &&
    fee <= MAX_REGISTRY_FEE_WEI
  );
}

class ObsoleteAction extends Error {}
/** A cancel goes out only while the order has more life left than this.
 *  Closer to its expiry the expiry retires it with no transaction. */
export const CANCEL_MIN_LIFE_S = 3 * REGISTRY_SLOT_S;
/** Transactions sent and not yet mined, at most. The account's settlement
 *  sends queue behind them, so the lane stays short. */
export const MAX_IN_FLIGHT = 8;
/** A sent transaction without a receipt for this long is looked up. */
export const STALE_SENT_S = 3 * REGISTRY_SLOT_S;
/** A transaction still pending this long after its last broadcast is
 *  replaced with a 25% higher fee, at most MAX_FEE_BUMPS times. */
export const REPLACE_AFTER_S = 5 * REGISTRY_SLOT_S;
export const MAX_FEE_BUMPS = 4;
/** Failed sends of one action before it is given up. */
export const MAX_SEND_ATTEMPTS = 5;
/** A post's or fill's deadline is its last send time and budgets two slots
 *  for inclusion: a broadcast transaction gets those slots, never past its
 *  order's expiry, before it is replaced as late. */
export const INCLUSION_ALLOWANCE_S = 2 * REGISTRY_SLOT_S;
/** A recovery whose nonce was taken with no receipt for either side is
 *  given up this long after that was first seen, or once its record is past
 *  retention, so the account's later sends are not held behind it. */
export const RECEIPT_MISSING_GIVE_UP_S = 10 * REGISTRY_SLOT_S;
/** Backoff after a failed pump or send: 15 s, doubling, at most 5 minutes. */
/** A post or cancel joins a batch only with this much time left before its
 *  deadline, so one nearly late order cannot hold back or revert the rest. */
export const BATCH_MIN_LIFE_S = INCLUSION_ALLOWANCE_S + REPLACE_AFTER_S;
const BACKOFF_BASE_S = 15;
const BACKOFF_MAX_S = 300;
/** A record stays this long past its order's expiry once nothing is open. */
const RETAIN_AFTER_EXPIRY_S = 600;
/** Hard cap on journal records. */
const MAX_RECORDS = 512;
const HOUR_S = 3600;
const DEFAULT_PUMP_MS = 5_000;

export type RegistryOpKind = "post" | "cancel" | "fill";
/** Where an order's registry fill stands, as the engine reads it: none
 *  planned yet, on its way, on chain (mined with success, or seen there), or
 *  never going to land. */
export type RegistryFillState = "none" | "pending" | "on-chain" | "failed";
export type RegistryOpState =
  "queued" | "sent" | "mined" | "observed" | "confirmed" | "failed" | "skipped";

/** One registry transaction the maker wants on chain. */
export interface RegistryOp {
  kind: RegistryOpKind;
  state: RegistryOpState;
  /** Calldata; dropped once the action is final. */
  data?: string;
  /** Unix seconds after which the action is not (re)sent. */
  deadline: number;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  /** Every hash broadcast for this action, newest last. */
  hashes: string[];
  nonce?: string;
  sentAt?: number;
  gasLimit?: string;
  tip?: string;
  maxFee?: string;
  bumps: number;
  block?: number;
  minedHash?: string;
  gasUsed?: string;
  /** Reason code of a failed or skipped action. */
  reason?: string;
  /** A zero-value send to the account that replaces this action's stuck
   *  transaction at its nonce, until that nonce is mined. */
  clear?: RegistryClear;
  /** The batch this action travels in while that batch is pending. The
   *  batch holds the nonce, hashes and fees; the action holds none. */
  batch?: string;
  /** The action went out inside a broadcast batch, so it may be on chain
   *  through it. It is never batched again. */
  viaBatch?: true;
}

/** One postMany or cancelMany transaction: the fields of one action, with
 *  the orders it carries in calldata order. */
export interface RegistryBatch extends RegistryOp {
  id: string;
  members: string[];
}

export interface RegistryClear {
  hashes: string[];
  tip: string;
  maxFee: string;
  sentAt: number;
}

export interface RegistryJournalRecord {
  orderId: string;
  expiresAt: number;
  /** The maker signed a fill for this order: it is never cancelled, unless
   *  that fill answered a request posted on chain and can no longer land. */
  sawFill: boolean;
  /** The fill answers a request posted on chain (MM_REGISTRY_INTENTS). */
  chainIntent?: boolean;
  post: RegistryOp;
  cancel?: RegistryOp;
  fill?: RegistryOp;
}

interface SpendEntry {
  at: number;
  hash: string;
  gas: string;
  wei: string;
}

interface Journal {
  version: 1;
  chainId: string;
  registry: string;
  account: string;
  records: RegistryJournalRecord[];
  spend: SpendEntry[];
  /** Pending and final batches; absent in journals of earlier kits. */
  batches?: RegistryBatch[];
}

/** A transaction the publisher follows to its end: one action, or one
 *  batch of them. */
interface Followed {
  op: RegistryOp;
  key: string;
  label: string;
  /** The give-up bound of an unexplained used nonce. */
  retainUntil: number;
  gasCap: bigint;
  late(): number;
  obsolete(): string | undefined;
  /** Reads what the outcome needs, then returns the change that applies it,
   *  so a failed read leaves the journal as it was. */
  settle(outcome: Outcome, now: number): Promise<() => void>;
}
type Outcome = "confirmed" | "reverted" | "cleared" | "nonce-used" | "dropped";

interface Entry {
  record: RegistryJournalRecord;
  op: RegistryOp;
}
/** A fresh action picked for a batch; a post with its decoded arguments. */
interface BatchEntry {
  entry: Entry;
  item: RegistryPostItem | null;
  /** The post's payload size, for the batch size limit. */
  bytes: number;
}
interface SendContext {
  inFlight: number;
  fees?: { baseFee: bigint; tip: bigint };
}

export interface RegistryPublisherOptions {
  cfg: RegistryConfig;
  chain: RegistryChain;
  lane: QrlNonceLane;
  chainId: string;
  journalFile: string;
  /** The maker's managed orders; read only. */
  orders: () => readonly ManagedOrder[];
  /** The state lease check: a displaced process writes nothing. */
  assertOwned: () => void;
  nowS: () => number;
  log: (...args: unknown[]) => void;
  onHealth?: (health: RegistryHealth) => void;
  pumpMs?: number;
  /** The registry runtime takes postMany and cancelMany (the boot check's
   *  answer). Batches also need cfg.batchMax above 1. */
  batchRegistry?: boolean;
}

const OP_STATES: readonly RegistryOpState[] = [
  "queued",
  "sent",
  "mined",
  "observed",
  "confirmed",
  "failed",
  "skipped",
];
const isOpKind = (value: unknown): value is RegistryOpKind =>
  value === "post" || value === "cancel" || value === "fill";
const isOpState = (value: unknown): value is RegistryOpState =>
  OP_STATES.some((state) => state === value);
/** Fills go first, then cancels, then posts. */
const SEND_ORDER: readonly RegistryOpKind[] = ["fill", "cancel", "post"];
const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const BATCH_ID_RE = /^(?:post|cancel)-[0-9]{1,20}-[0-9]{1,15}$/;
const HASH_RE = /^0x[0-9a-f]{128}$/;
const UINT_RE = /^[0-9]{1,78}$/;

const isOpen = (op: RegistryOp | undefined): boolean =>
  op !== undefined &&
  (op.state === "queued" || op.state === "sent" || op.state === "mined");
const onChain = (op: RegistryOp): boolean =>
  (op.state === "mined" &&
    op.clear === undefined &&
    op.reason !== "reverted") ||
  op.state === "observed" ||
  op.state === "confirmed";
/** The action was broadcast at least once, so it may be on chain. */
const everSent = (op: RegistryOp): boolean =>
  op.hashes.length > 0 || op.viaBatch === true || onChain(op);
/** A fill answering a request posted on chain that can no longer land. The
 *  maker drops such an order without a lock, so its record is withdrawn on
 *  chain like any other withdrawn order's. */
const chainFillFailed = (record: RegistryJournalRecord): boolean =>
  record.chainIntent === true &&
  (record.fill?.state === "failed" || record.fill?.state === "skipped");
const short = (id: string): string => id.slice(2, 10);
/** When an action is too late: at its deadline while it waits to be sent,
 *  and an inclusion allowance later once it is broadcast at a nonce. */
const lateAt = (record: RegistryJournalRecord, op: RegistryOp): number =>
  lateBy(record, op.deadline, op.state === "sent");
const lateBy = (
  record: RegistryJournalRecord,
  deadline: number,
  sent: boolean,
): number =>
  sent
    ? Math.max(
        deadline,
        Math.min(deadline + INCLUSION_ALLOWANCE_S, record.expiresAt),
      )
    : deadline;
/** The node replaces a pending transaction only for 10% more tip and fee. */
const replaces = (next: bigint, prev: bigint): boolean =>
  next * 10n >= prev * 11n;
/** A 25% raise over `prev`, held at `ceiling` when the ceiling still
 *  replaces `prev`; above the ceiling otherwise, which fails the budget. */
function raise(prev: bigint, ceiling: bigint): bigint {
  const bumped = (prev * 5n) / 4n + 1n;
  return bumped > ceiling && replaces(ceiling, prev) ? ceiling : bumped;
}

function safeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function optionalUint(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "string" && UINT_RE.test(value))
  );
}

function newClear(op: RegistryOp): RegistryClear {
  return {
    hashes: [],
    tip: op.tip ?? "0",
    maxFee: op.maxFee ?? "0",
    sentAt: 0,
  };
}

function parseOp(raw: unknown): RegistryOp | null {
  if (!isRecord(raw)) return null;
  const { kind, state, data, deadline, createdAt, attempts, nextAttemptAt } =
    raw;
  const hashes = raw.hashes;
  if (
    !isOpKind(kind) ||
    !isOpState(state) ||
    (data !== undefined &&
      (typeof data !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(data))) ||
    !safeInt(deadline) ||
    !safeInt(createdAt) ||
    !safeInt(attempts) ||
    !safeInt(nextAttemptAt) ||
    !isArray(hashes) ||
    !hashes.every((h) => typeof h === "string" && HASH_RE.test(h)) ||
    !safeInt(raw.bumps) ||
    !optionalUint(raw.nonce) ||
    !optionalUint(raw.gasLimit) ||
    !optionalUint(raw.tip) ||
    !optionalUint(raw.maxFee) ||
    !optionalUint(raw.gasUsed) ||
    (raw.sentAt !== undefined && !safeInt(raw.sentAt)) ||
    (raw.block !== undefined && !safeInt(raw.block)) ||
    (raw.reason !== undefined && typeof raw.reason !== "string") ||
    (raw.batch !== undefined &&
      (typeof raw.batch !== "string" || !BATCH_ID_RE.test(raw.batch))) ||
    (raw.viaBatch !== undefined && raw.viaBatch !== true)
  ) {
    return null;
  }
  // Every field was checked above; the object is rebuilt from them.
  const op: RegistryOp = {
    kind,
    state,
    deadline,
    createdAt,
    attempts,
    nextAttemptAt,
    hashes: hashes.map(String),
    bumps: raw.bumps,
  };
  if (typeof data === "string") op.data = data;
  for (const key of [
    "nonce",
    "gasLimit",
    "tip",
    "maxFee",
    "gasUsed",
  ] as const) {
    const value = raw[key];
    if (typeof value === "string") op[key] = value;
  }
  if (safeInt(raw.sentAt)) op.sentAt = raw.sentAt;
  if (safeInt(raw.block)) op.block = raw.block;
  if (raw.minedHash !== undefined) {
    if (typeof raw.minedHash !== "string" || !HASH_RE.test(raw.minedHash))
      return null;
    op.minedHash = raw.minedHash;
  }
  if (typeof raw.reason === "string") op.reason = raw.reason;
  if (typeof raw.batch === "string") op.batch = raw.batch;
  if (raw.viaBatch === true) op.viaBatch = true;
  if (raw.clear !== undefined) {
    const clear = raw.clear;
    if (
      !isRecord(clear) ||
      !isArray(clear.hashes) ||
      !clear.hashes.every((h) => typeof h === "string" && HASH_RE.test(h)) ||
      typeof clear.tip !== "string" ||
      !UINT_RE.test(clear.tip) ||
      typeof clear.maxFee !== "string" ||
      !UINT_RE.test(clear.maxFee) ||
      !safeInt(clear.sentAt) ||
      op.nonce === undefined
    ) {
      return null;
    }
    op.clear = {
      hashes: clear.hashes.map(String),
      tip: clear.tip,
      maxFee: clear.maxFee,
      sentAt: clear.sentAt,
    };
  }
  // Earlier journals marked the action failed before preparing recovery.
  // Resume even if the process stopped before the first empty send.
  if (
    op.state === "failed" &&
    op.nonce !== undefined &&
    (op.reason === "stuck" || op.clear !== undefined)
  ) {
    op.state = "sent";
    op.clear ??= newClear(op);
  }
  if (op.state === "confirmed" && op.reason === "on-chain")
    op.state = "observed";
  if (isOpen(op) && op.data === undefined && op.clear === undefined)
    return null;
  if (
    (op.state === "sent" || op.state === "mined") &&
    op.nonce === undefined &&
    op.batch === undefined
  ) {
    return null;
  }
  return op;
}

function parseBatch(raw: unknown): RegistryBatch | null {
  if (!isRecord(raw)) return null;
  const op = parseOp(raw);
  const { id, members } = raw;
  if (
    op === null ||
    (op.kind !== "post" && op.kind !== "cancel") ||
    op.batch !== undefined ||
    op.viaBatch !== undefined ||
    op.nonce === undefined ||
    typeof id !== "string" ||
    !BATCH_ID_RE.test(id) ||
    !id.startsWith(`${op.kind}-`) ||
    !isArray(members) ||
    members.length < 1 ||
    members.length > REGISTRY_MAX_BATCH ||
    !members.every((m) => typeof m === "string" && BYTES32_RE.test(m)) ||
    new Set(members).size !== members.length
  ) {
    return null;
  }
  return { ...op, id, members: members.map(String) };
}

function parseRecord(raw: unknown): RegistryJournalRecord | null {
  if (!isRecord(raw)) return null;
  const { orderId, expiresAt, sawFill, chainIntent } = raw;
  if (
    typeof orderId !== "string" ||
    !BYTES32_RE.test(orderId) ||
    !safeInt(expiresAt) ||
    typeof sawFill !== "boolean" ||
    (chainIntent !== undefined && typeof chainIntent !== "boolean")
  ) {
    return null;
  }
  const post = parseOp(raw.post);
  if (post?.kind !== "post") return null;
  const record: RegistryJournalRecord = { orderId, expiresAt, sawFill, post };
  if (chainIntent === true) record.chainIntent = true;
  for (const key of ["cancel", "fill"] as const) {
    if (raw[key] === undefined) continue;
    const op = parseOp(raw[key]);
    if (op?.kind !== key) return null;
    record[key] = op;
  }
  return record;
}

function parseSpend(raw: unknown): SpendEntry | null {
  if (!isRecord(raw)) return null;
  const { at, hash, gas, wei } = raw;
  if (
    !safeInt(at) ||
    typeof hash !== "string" ||
    !HASH_RE.test(hash) ||
    typeof gas !== "string" ||
    !UINT_RE.test(gas) ||
    typeof wei !== "string" ||
    !UINT_RE.test(wei)
  ) {
    return null;
  }
  return { at, hash, gas, wei };
}

/** A short reason code for the health block: never a raw message. */
function errorCode(error: unknown): string {
  if (error instanceof RegistryRevertError) return "revert";
  if (error instanceof RegistryNonceError) return "nonce";
  if (error instanceof Error && /timed? ?out|abort/i.test(error.message)) {
    return "timeout";
  }
  return "rpc";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RegistryPublisher {
  private readonly records = new Map<string, RegistryJournalRecord>();
  private readonly batches = new Map<string, RegistryBatch>();
  private spend: SpendEntry[] = [];
  private dirty = false;
  private running = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private backoffUntil = 0;
  private failureStreak = 0;
  private guardTripped = false;
  /** Batches whose actions went out one by one after a refused estimate. */
  private batchFallbacks = 0;
  private readonly counts = {
    posted: 0,
    cancelled: 0,
    filled: 0,
    failures: 0,
    cleared: 0,
    observed: 0,
  };
  private lastError: { code: string; at: number } | null = null;
  /** When each recovery was first seen with its nonce taken and no receipt.
   *  In memory: a restart starts the wait again, the expiry bound holds. */
  private readonly receiptMissingSince = new Map<string, number>();

  constructor(private readonly opts: RegistryPublisherOptions) {
    this.load();
  }

  // --- journal ---------------------------------------------------------------

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.opts.journalFile, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return;
      this.opts.log(
        `registry journal unreadable (${message(error)}); starting a fresh one. Orders it named expire on their own`,
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.opts.log(
        "registry journal is not JSON; starting a fresh one. Orders it named expire on their own",
      );
      return;
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.chainId !== this.opts.chainId ||
      parsed.registry !== this.opts.cfg.address ||
      parsed.account !== this.opts.chain.account ||
      !isArray(parsed.records) ||
      !isArray(parsed.spend)
    ) {
      this.opts.log(
        "registry journal belongs to another registry, chain or account; starting a fresh one",
      );
      return;
    }
    let dropped = 0;
    for (const item of parsed.records) {
      const record = parseRecord(item);
      if (record === null) dropped += 1;
      else {
        // Apply the active timing policy to queued posts from older runs.
        record.post.deadline = Math.min(
          record.post.deadline,
          record.expiresAt - this.opts.cfg.minPostLifeS,
        );
        this.records.set(record.orderId, record);
      }
    }
    for (const item of parsed.spend) {
      const entry = parseSpend(item);
      if (entry !== null) this.spend.push(entry);
    }
    for (const item of isArray(parsed.batches) ? parsed.batches : []) {
      const batch = parseBatch(item);
      if (batch === null) dropped += 1;
      else this.batches.set(batch.id, batch);
    }
    // An action whose batch is gone or already final goes out on its own.
    // It may be on chain through that batch; its status decides later.
    let unbatched = 0;
    for (const { record, op } of this.ops()) {
      if (op.batch === undefined) continue;
      const batch = this.batches.get(op.batch);
      if (
        batch !== undefined &&
        isOpen(batch) &&
        batch.kind === op.kind &&
        batch.members.includes(record.orderId)
      ) {
        continue;
      }
      delete op.batch;
      op.viaBatch = true;
      if (op.state === "sent" || op.state === "mined") {
        op.state = "queued";
        op.attempts += 1;
        op.nextAttemptAt = 0;
      }
      unbatched += 1;
    }
    if (unbatched > 0) {
      this.opts.log(
        `registry journal: ${unbatched} action(s) of a lost batch go out on their own`,
      );
    }
    if (dropped > 0) {
      this.opts.log(
        `registry journal: ${dropped} unreadable record(s) dropped`,
      );
    }
  }

  private persist(): void {
    this.opts.assertOwned();
    const file = this.opts.journalFile;
    const directory = dirname(file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const journal: Journal = {
      version: 1,
      chainId: this.opts.chainId,
      registry: this.opts.cfg.address,
      account: this.opts.chain.account,
      records: [...this.records.values()],
      spend: this.spend,
      batches: [...this.batches.values()],
    };
    const tmp = join(
      directory,
      `.registry.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(journal), "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    this.dirty = false;
  }

  private persistIfDirty(): void {
    if (this.dirty) this.persist();
  }

  // --- lifecycle ---------------------------------------------------------------

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(
      () => void this.pump(),
      this.opts.pumpMs ?? DEFAULT_PUMP_MS,
    );
    void this.pump();
  }

  /** Stop the timer and wait, at most `waitMs`, for a pump in progress. */
  async stop(waitMs = 10_000): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    const deadline = Date.now() + waitMs;
    while (this.running && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }

  /** One pass: derive wanted actions from the maker's state, follow sent
   *  transactions, send what is due. Never throws. */
  async pump(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const now = this.opts.nowS();
    try {
      this.reconcile(now);
      if (now >= this.backoffUntil && this.hasWork()) {
        await this.refresh(now);
        await this.submit(now);
      }
      this.prune(now);
      this.persistIfDirty();
      this.failureStreak = 0;
    } catch (error) {
      this.failureStreak += 1;
      this.noteFailure(errorCode(error), now);
      const wait = Math.min(
        BACKOFF_BASE_S * 2 ** (this.failureStreak - 1),
        BACKOFF_MAX_S,
      );
      this.backoffUntil = now + wait;
      if (this.failureStreak === 1 || this.failureStreak % 10 === 0) {
        this.opts.log(
          `registry publisher paused ${wait}s after a failure (${this.failureStreak} in a row): ${message(error)}; quoting and settlement continue`,
        );
      }
      try {
        this.persistIfDirty();
      } catch {
        // Retried by the next pump; the in-memory journal stays ahead.
      }
    } finally {
      this.running = false;
      this.opts.onHealth?.(this.health());
    }
  }

  // --- deriving actions from the maker's state -------------------------------

  private newOp(
    kind: RegistryOpKind,
    data: string,
    deadline: number,
    now: number,
  ): RegistryOp {
    return {
      kind,
      state: "queued",
      data,
      deadline,
      createdAt: now,
      attempts: 0,
      nextAttemptAt: now,
      hashes: [],
      bumps: 0,
    };
  }

  private finish(
    op: RegistryOp,
    state: RegistryOpState,
    reason?: string,
  ): void {
    op.state = state;
    if (reason !== undefined) op.reason = reason;
    else delete op.reason;
    if (state === "observed") this.counts.observed += 1;
    if (state !== "queued" && state !== "sent" && state !== "mined") {
      delete op.data;
    }
    this.dirty = true;
  }

  private reconcile(now: number): void {
    let orders: readonly ManagedOrder[];
    try {
      orders = this.opts.orders();
    } catch {
      return; // the state is unreadable right now: derive nothing from it
    }
    const live = new Map<string, ManagedOrder>();
    for (const managed of orders) {
      if (isRegistryPublishable(managed)) {
        live.set(`0x${managed.id.toLowerCase()}`, managed);
      }
    }
    if (this.opts.cfg.post) {
      for (const [orderId, managed] of live) {
        if (!this.records.has(orderId)) this.planPost(orderId, managed, now);
      }
    }
    for (const record of this.records.values()) {
      const managed = live.get(record.orderId);
      if (managed?.protocol?.fillProof !== undefined) {
        if (!record.sawFill) {
          record.sawFill = true;
          this.dirty = true;
        }
        this.planFill(record, managed, now);
        continue;
      }
      if (record.cancel !== undefined) continue;
      if (record.sawFill && !chainFillFailed(record)) continue;
      const withdrawn =
        managed === undefined || managed.protocol?.cancelProof !== undefined;
      if (!withdrawn) continue;
      if (record.post.state === "queued") {
        this.finish(record.post, "skipped", "withdrawn");
      }
      // A post broadcast even once may be on chain: plan its cancel. The
      // cancel waits for, or checks, the post's on-chain status.
      if (!isOpen(record.post) && !everSent(record.post)) continue;
      if (record.expiresAt - now <= CANCEL_MIN_LIFE_S) continue;
      record.cancel = this.newOp(
        "cancel",
        encodeRegistryCancel(record.orderId),
        record.expiresAt - REGISTRY_SLOT_S,
        now,
      );
      this.dirty = true;
    }
  }

  private planPost(orderId: string, managed: ManagedOrder, now: number): void {
    const protocol = managed.protocol;
    if (protocol === undefined) return;
    // An order already withdrawn or taken is not worth publishing.
    if (
      protocol.cancelProof !== undefined ||
      protocol.fillProof !== undefined
    ) {
      return;
    }
    const expiresAt = protocol.orderAuth.expiresAt;
    const deadline = expiresAt - this.opts.cfg.minPostLifeS;
    if (now >= deadline) return;
    const record: RegistryJournalRecord = {
      orderId,
      expiresAt,
      sawFill: false,
      post: this.newOp("post", "0x00", deadline, now),
    };
    try {
      const args = registryPostArgs(managed);
      checkOwnPost(this.opts.chain.account, args, now + 2 * REGISTRY_SLOT_S);
      record.post.data = encodeRegistryPost(
        args.orderId,
        args.expiresAt,
        args.order,
      );
    } catch (error) {
      this.finish(record.post, "skipped", "check");
      this.noteFailure("check", now);
      this.opts.log(
        `registry: order ${short(orderId)} not posted, its payload fails the reader checks: ${message(error)}`,
      );
    }
    this.records.set(orderId, record);
    this.dirty = true;
  }

  private planFill(
    record: RegistryJournalRecord,
    managed: ManagedOrder,
    now: number,
  ): void {
    if (!this.opts.cfg.fill || record.fill !== undefined) return;
    if (record.post.state === "queued") {
      // Taken before the post went out: nothing new goes on chain.
      this.finish(record.post, "skipped", "taken");
    }
    if (!isOpen(record.post) && !everSent(record.post)) return;
    if (managed.protocol?.registryIntent !== undefined) {
      record.chainIntent = true;
    }
    let args;
    try {
      args = registryFillArgs(managed);
    } catch (error) {
      this.noteFailure("check", now);
      this.opts.log(
        `registry: fill of order ${short(record.orderId)} not built: ${message(error)}`,
      );
      record.fill = this.newOp("fill", "0x00", now, now);
      this.finish(record.fill, "skipped", "check");
      return;
    }
    const deadline =
      Math.min(args.respondBy, record.expiresAt) - 2 * REGISTRY_SLOT_S;
    const fill = this.newOp("fill", "0x00", deadline, now);
    record.fill = fill;
    this.dirty = true;
    if (now >= deadline) {
      this.finish(fill, "skipped", "late");
      return;
    }
    try {
      const order = registryPostArgs(managed).order;
      // A fill that answers a request posted on chain is also checked
      // against that request, as its taker reads it.
      checkOwnFill(
        this.opts.chain.account,
        order,
        args,
        now + 2 * REGISTRY_SLOT_S,
        registryIntentOf(this.opts.chain.account, managed),
      );
      fill.data = encodeRegistryFill(args);
    } catch (error) {
      this.finish(fill, "skipped", "check");
      this.noteFailure("check", now);
      this.opts.log(
        `registry: fill of order ${short(record.orderId)} not recorded, it fails the reader checks: ${message(error)}`,
      );
    }
  }

  // --- following sent transactions -------------------------------------------

  private *ops(): Generator<{ record: RegistryJournalRecord; op: RegistryOp }> {
    for (const record of this.records.values()) {
      yield { record, op: record.post };
      if (record.cancel !== undefined) yield { record, op: record.cancel };
      if (record.fill !== undefined) yield { record, op: record.fill };
    }
  }

  private hasWork(): boolean {
    for (const { op } of this.ops()) {
      if (isOpen(op) || op.clear !== undefined) return true;
    }
    for (const batch of this.batches.values()) {
      if (isOpen(batch) || batch.clear !== undefined) return true;
    }
    return false;
  }

  /** Recheck after slow RPC and lane waits, including on replacement. */
  private obsolete(
    record: RegistryJournalRecord,
    op: RegistryOp,
  ): string | undefined {
    if (this.opts.nowS() >= lateAt(record, op)) return "late";
    return this.unwanted(record, op);
  }

  /** Whether the order no longer wants this action: taken or withdrawn. */
  private unwanted(
    record: RegistryJournalRecord,
    op: RegistryOp,
  ): string | undefined {
    const current = this.opts
      .orders()
      .find((order) => `0x${order.id.toLowerCase()}` === record.orderId);
    const taken =
      (record.sawFill && !chainFillFailed(record)) ||
      current?.protocol?.fillProof !== undefined;
    if (op.kind === "cancel" && taken) return "taken";
    if (op.kind !== "post") return undefined;
    if (taken) return "taken";
    if (
      record.cancel !== undefined ||
      current === undefined ||
      !isRegistryPublishable(current) ||
      current.protocol?.cancelProof !== undefined
    )
      return "withdrawn";
    return undefined;
  }

  private async refresh(now: number): Promise<void> {
    const watched: Followed[] = [];
    for (const { record, op } of this.ops()) {
      // A batch member is followed through its batch.
      if (op.batch !== undefined) continue;
      if (op.state === "sent" || op.state === "mined") {
        watched.push(this.single(record, op));
      }
    }
    const batches = [...this.batches.values()].filter(
      (batch) => batch.state === "sent" || batch.state === "mined",
    );
    if (watched.length === 0 && batches.length === 0) return;
    const head = await this.opts.chain.blockNumber();
    const nonce: { mined?: bigint } = {};
    for (const t of watched) await this.follow(t, head, now, nonce);
    for (const batch of batches) {
      await this.follow(this.batchFollowed(batch), head, now, nonce);
      this.syncMembers(batch);
    }
  }

  /** The members of a batch that still travel in it. */
  private membersOf(batch: RegistryBatch): Entry[] {
    const entries: Entry[] = [];
    for (const orderId of batch.members) {
      const record = this.records.get(orderId);
      if (record === undefined) continue;
      const op = batch.kind === "post" ? record.post : record.cancel;
      if (op?.batch === batch.id) entries.push({ record, op });
    }
    return entries;
  }

  /** Members show their batch's progress: mined only while the batch is on
   *  chain, so a reverted or cleared batch never lets a cancel or fill of
   *  a member go out. */
  private syncMembers(batch: RegistryBatch): void {
    if (!isOpen(batch)) return;
    const state = onChain(batch) ? "mined" : "sent";
    for (const { op } of this.membersOf(batch)) {
      if (op.state !== state) {
        op.state = state;
        this.dirty = true;
      }
    }
  }

  /** A batch is late when its first member is. */
  private batchLate(batch: RegistryBatch): number {
    let late = Infinity;
    for (const { record, op } of this.membersOf(batch)) {
      late = Math.min(
        late,
        lateBy(record, op.deadline, batch.state === "sent"),
      );
    }
    return late === Infinity ? batch.deadline : late;
  }

  /** One postMany or cancelMany transaction. Its outcome settles every
   *  member: confirmed together, or each by its own record on chain. */
  private batchFollowed(batch: RegistryBatch): Followed {
    const label = `${batch.kind} batch of ${batch.members.length} orders`;
    let retainUntil = 0;
    for (const { record } of this.membersOf(batch)) {
      retainUntil = Math.max(retainUntil, record.expiresAt);
    }
    return {
      op: batch,
      key: batch.id,
      label,
      retainUntil: retainUntil + RETAIN_AFTER_EXPIRY_S,
      gasCap: batchGasCap(batch.members.length),
      late: () => this.batchLate(batch),
      // Replaced only when it is late or no member is wanted any more. A
      // member withdrawn meanwhile lands with the rest; its cancel follows.
      obsolete: () => {
        if (this.opts.nowS() >= this.batchLate(batch)) return "late";
        let reason: string | undefined;
        for (const { record, op } of this.membersOf(batch)) {
          const unwanted = this.unwanted(record, op);
          if (unwanted === undefined) return undefined;
          reason ??= unwanted;
        }
        return reason ?? "withdrawn";
      },
      settle: async (outcome, now) => {
        const entries = this.membersOf(batch);
        if (outcome === "confirmed") {
          return () => {
            for (const { op } of entries) {
              delete op.batch;
              this.finish(op, "confirmed");
              this.count(op.kind);
            }
            this.finish(batch, "confirmed");
            this.opts.log(
              `registry ${label} confirmed in block ${batch.block}`,
            );
          };
        }
        // Nothing landed through this batch. Each member's record on chain
        // tells whether the action is there anyway.
        const statuses: { status: number; expiresAt: bigint }[] = [];
        for (const { record } of entries) {
          statuses.push(await this.opts.chain.statusOf(record.orderId));
        }
        return () => {
          this.finish(batch, "failed", outcome);
          if (outcome === "reverted") this.noteFailure("reverted", now);
          if (outcome === "cleared") {
            this.counts.cleared += 1;
            this.opts.log(`registry nonce ${batch.nonce} cleared`);
          }
          if (outcome === "dropped") {
            this.opts.lane.forget();
            this.noteFailure("dropped", now);
            this.opts.log(`registry ${label} was dropped by the node`);
          }
          entries.forEach(({ record, op }, index) => {
            const status = statuses[index];
            if (status !== undefined) {
              this.dissolve(record, op, status, outcome, now);
            }
          });
        };
      },
    };
  }

  /** A member of a batch that did not land: done when its record on chain
   *  shows the action, else queued to go out on its own. */
  private dissolve(
    record: RegistryJournalRecord,
    op: RegistryOp,
    status: { status: number; expiresAt: bigint },
    outcome: Outcome,
    now: number,
  ): void {
    delete op.batch;
    op.viaBatch = true;
    this.dirty = true;
    if (
      op.kind === "post" &&
      status.status !== RegistryStatus.None &&
      status.expiresAt === BigInt(record.expiresAt)
    ) {
      this.finish(op, "observed", "on-chain");
      return;
    }
    if (op.kind === "cancel" && status.status === RegistryStatus.Cancelled) {
      this.finish(op, "observed", "on-chain");
      return;
    }
    if (op.kind === "cancel" && status.status === RegistryStatus.Filled) {
      this.finish(op, "skipped", "final");
      return;
    }
    op.attempts += 1;
    if (now >= op.deadline) {
      this.finish(op, "skipped", "late");
    } else if (op.attempts >= MAX_SEND_ATTEMPTS) {
      this.finish(op, "failed", outcome);
    } else {
      op.state = "queued";
      op.nextAttemptAt = now;
    }
  }

  /** One action sent in its own transaction. */
  private single(record: RegistryJournalRecord, op: RegistryOp): Followed {
    const label = `${op.kind} of order ${short(record.orderId)}`;
    return {
      op,
      key: `${record.orderId}:${op.kind}`,
      label,
      retainUntil: record.expiresAt + RETAIN_AFTER_EXPIRY_S,
      gasCap: MAX_REGISTRY_GAS,
      late: () => lateAt(record, op),
      obsolete: () => this.obsolete(record, op),
      settle: async (outcome, now) => {
        if (outcome === "dropped" && op.kind === "post") {
          const status = await this.opts.chain.statusOf(record.orderId);
          if (
            status.status !== RegistryStatus.None &&
            status.expiresAt === BigInt(record.expiresAt)
          ) {
            return () => {
              this.finish(op, "observed", "on-chain");
            };
          }
        }
        return () => {
          switch (outcome) {
            case "confirmed":
              this.finish(op, "confirmed");
              this.count(op.kind);
              this.opts.log(`registry ${label} confirmed in block ${op.block}`);
              return;
            case "reverted":
              this.finish(op, "failed", "reverted");
              this.noteFailure("reverted", now);
              return;
            case "cleared":
              this.finish(op, "failed", "cleared");
              this.counts.cleared += 1;
              this.opts.log(`registry nonce ${op.nonce} cleared`);
              return;
            case "nonce-used":
              this.finish(op, "failed", "nonce-used");
              return;
            case "dropped":
              // Another transaction of this account took the nonce: this
              // one can never land. Send the action again if it is still
              // worth it. Its hashes stay, so it still counts as broadcast.
              this.opts.lane.forget();
              this.noteFailure("dropped", now);
              delete op.nonce;
              delete op.sentAt;
              delete op.gasLimit;
              op.bumps = 0;
              op.attempts += 1;
              if (now < op.deadline && op.attempts < MAX_SEND_ATTEMPTS) {
                op.state = "queued";
                op.nextAttemptAt = now;
                this.dirty = true;
              } else {
                this.finish(op, "skipped", "dropped");
              }
              this.opts.log(`registry ${label} was dropped by the node`);
              return;
          }
        };
      },
    };
  }

  /** One step of following a sent transaction: its receipt and
   *  confirmations, a nonce another transaction took, a lost or stuck
   *  transaction, and the recovery send at its nonce. */
  private async follow(
    t: Followed,
    head: number,
    now: number,
    nonce: { mined?: bigint },
  ): Promise<void> {
    const op = t.op;
    // Only a receipt identifies the winner at a shared nonce. Check both
    // sets of hashes even after preparing or broadcasting a recovery.
    const candidates = [...op.hashes, ...(op.clear?.hashes ?? [])].reverse();
    let receipt = null;
    let hash = "";
    for (const candidate of candidates) {
      receipt = await this.opts.chain.receipt(candidate);
      if (receipt !== null) {
        hash = candidate;
        break;
      }
    }
    if (op.minedHash !== undefined && op.minedHash !== hash) {
      this.spend = this.spend.filter((entry) => entry.hash !== op.minedHash);
      delete op.minedHash;
      delete op.gasUsed;
      this.dirty = true;
    }
    if (receipt !== null) {
      this.receiptMissingSince.delete(t.key);
      if (op.minedHash !== hash || op.block !== receipt.blockNumber) {
        op.state = "mined";
        op.minedHash = hash;
        op.block = receipt.blockNumber;
        op.gasUsed = receipt.gasUsed.toString();
        if (!receipt.success) op.reason = "reverted";
        this.recordSpend(hash, receipt.gasUsed, receipt.effectiveGasPrice, now);
        this.dirty = true;
      }
      if (head - receipt.blockNumber < this.opts.cfg.confirmations) return;
      const cleared = op.clear?.hashes.includes(hash) === true;
      const apply = await t.settle(
        !receipt.success ? "reverted" : cleared ? "cleared" : "confirmed",
        now,
      );
      delete op.clear;
      apply();
      return;
    }
    if (op.state === "mined") {
      op.state = "sent";
      delete op.block;
      if (op.reason === "reverted") delete op.reason;
      this.dirty = true;
    }
    if (
      op.clear === undefined &&
      now < t.late() &&
      now - (op.sentAt ?? now) < STALE_SENT_S
    )
      return;
    nonce.mined ??= await this.opts.chain.minedNonce();
    if (nonce.mined > BigInt(op.nonce ?? "0")) {
      // The transaction may have landed between the two RPC reads.
      for (const candidate of candidates) {
        if ((await this.opts.chain.receipt(candidate)) !== null) return;
      }
      if (op.clear !== undefined) {
        // The previous journal format dropped mined recovery hashes.
        // An already consumed legacy nonce cannot be replaced again.
        if (op.data === undefined && op.clear.hashes.length === 0) {
          const apply = await t.settle("nonce-used", now);
          delete op.clear;
          apply();
          return;
        }
        // A competing transaction or a lagging receipt endpoint. Never
        // attribute the nonce to a successful clear without its receipt.
        // Past the wait the nonce is given up as used by another send.
        const since = this.receiptMissingSince.get(t.key) ?? now;
        this.receiptMissingSince.set(t.key, since);
        if (now - since >= RECEIPT_MISSING_GIVE_UP_S || now > t.retainUntil) {
          const apply = await t.settle("nonce-used", now);
          this.receiptMissingSince.delete(t.key);
          delete op.clear;
          apply();
          this.opts.lane.forget();
          this.opts.log(
            `ATTENTION registry nonce ${op.nonce} used by a transaction with no receipt found; ${t.label} given up`,
          );
          return;
        }
        if (op.reason !== "receipt-missing") {
          op.reason = "receipt-missing";
          this.noteFailure(op.reason, now);
          this.dirty = true;
        }
        return;
      }
      (await t.settle("dropped", now))();
      return;
    }
    if (op.clear !== undefined) {
      if (
        op.clear.hashes.length === 0 ||
        now - op.clear.sentAt >= REPLACE_AFTER_S
      ) {
        await this.sendClear(op, now);
      }
      return;
    }
    const reason = t.obsolete();
    if (
      reason !== undefined ||
      (op.bumps >= MAX_FEE_BUMPS && now - (op.sentAt ?? now) >= REPLACE_AFTER_S)
    ) {
      await this.beginClear(op, reason ?? "stuck", now);
      return;
    }
    const lastHash = op.hashes[op.hashes.length - 1];
    const known =
      lastHash !== undefined && (await this.opts.chain.isKnown(lastHash));
    if (!known) {
      await this.resend(t, false, now);
    } else if (now - (op.sentAt ?? now) >= REPLACE_AFTER_S) {
      await this.resend(t, true, now);
    }
  }

  /** Sign the action again with its own nonce: unchanged fees for a
   *  transaction the node lost, 25% more for one that is stuck. */
  private async resend(t: Followed, bump: boolean, now: number): Promise<void> {
    const op = t.op;
    if (
      op.data === undefined ||
      op.nonce === undefined ||
      op.gasLimit === undefined
    ) {
      return;
    }
    const fees = await this.opts.chain.fees();
    const oldTip = BigInt(op.tip ?? "0");
    const oldMaxFee = BigInt(op.maxFee ?? "0");
    let tip = fees.tip > oldTip ? fees.tip : oldTip;
    let maxFee = 2n * fees.baseFee + tip;
    if (bump) {
      const bumpedTip = (oldTip * 5n) / 4n + 1n;
      const bumpedFee = (oldMaxFee * 5n) / 4n + 1n;
      if (op.bumps >= MAX_FEE_BUMPS || bumpedTip > MAX_QRL_TIP_WEI) {
        await this.beginClear(op, "stuck", now);
        return;
      }
      if (bumpedTip > tip) tip = bumpedTip;
      maxFee = 2n * fees.baseFee + tip;
      if (bumpedFee > maxFee) maxFee = bumpedFee;
    }
    if (maxFee < oldMaxFee) maxFee = oldMaxFee;
    const data = op.data;
    const nonce = BigInt(op.nonce);
    const gas = BigInt(op.gasLimit);
    if (!withinBudget(gas, tip, maxFee, t.gasCap)) {
      await this.beginClear(op, "fee-limit", now);
      return;
    }
    const obsolete = await this.opts.lane.exclusive(async () => {
      if (this.stopped) return undefined;
      const reason = t.obsolete();
      if (reason !== undefined) return reason;
      const signed = await this.opts.chain.sign({
        data,
        nonce,
        gas,
        maxFeePerGas: maxFee,
        maxPriorityFeePerGas: tip,
      });
      const afterSign = t.obsolete();
      if (afterSign !== undefined) return afterSign;
      if (!op.hashes.includes(signed.hash)) op.hashes.push(signed.hash);
      op.sentAt = this.opts.nowS();
      op.tip = tip.toString();
      op.maxFee = maxFee.toString();
      if (bump) op.bumps += 1;
      this.persist();
      try {
        await this.opts.chain.sendRaw(signed.raw);
      } catch (error) {
        // A replacement the node refused leaves the earlier one in place.
        this.noteFailure(errorCode(error), now);
        this.opts.log(`registry ${t.label} re-send refused: ${message(error)}`);
      }
      return undefined;
    });
    if (obsolete !== undefined) await this.beginClear(op, obsolete, now);
  }

  private async beginClear(
    op: RegistryOp,
    reason: string,
    now: number,
  ): Promise<void> {
    op.reason = reason;
    op.clear = newClear(op);
    this.dirty = true;
    this.noteFailure(reason, now);
    // Persist the nonce and original hashes before any fee lookup, gas
    // estimate or signature. An empty hash list means preparation is due.
    this.persist();
    this.opts.log(
      `registry ${op.kind} pending at nonce ${op.nonce} (${reason}), preparing recovery`,
    );
    await this.sendClear(op, now);
  }

  private async sendClear(op: RegistryOp, now: number): Promise<void> {
    const clear = op.clear;
    if (clear === undefined || op.nonce === undefined) return;
    if (op.nextAttemptAt > now) return;
    const fees = await this.opts.chain.fees();
    // Each retry starts from the current fees. The raise over the copy in
    // the pool stops at the ceilings while that still replaces it.
    const bumpedTip = raise(BigInt(clear.tip), MAX_QRL_TIP_WEI);
    const tip = fees.tip > bumpedTip ? fees.tip : bumpedTip;
    const bumpedFee = raise(BigInt(clear.maxFee), MAX_REGISTRY_FEE_WEI);
    const target = 2n * fees.baseFee + tip;
    const maxFee = target > bumpedFee ? target : bumpedFee;
    const gas = await this.opts.chain.estimateClearGas();
    if (!withinBudget(gas, tip, maxFee, MAX_CLEAR_GAS)) {
      if (op.reason !== "recovery-limit") {
        this.noteFailure("recovery-limit", now);
        this.opts.log(
          `ATTENTION registry nonce ${op.nonce} unresolved at recovery limit`,
        );
      }
      op.reason = "recovery-limit";
      op.nextAttemptAt = now + REPLACE_AFTER_S;
      this.dirty = true;
      return;
    }
    const nonce = BigInt(op.nonce);
    await this.opts.lane.exclusive(async () => {
      if (this.stopped) return;
      const signed = await this.opts.chain.signClear({
        gas,
        nonce,
        maxFeePerGas: maxFee,
        maxPriorityFeePerGas: tip,
      });
      op.clear = {
        hashes: [...clear.hashes, signed.hash],
        tip: tip.toString(),
        maxFee: maxFee.toString(),
        sentAt: this.opts.nowS(),
      };
      try {
        this.persist();
      } catch (error) {
        op.clear = clear;
        this.dirty = true;
        throw error;
      }
      if (op.reason === "recovery-limit" || op.reason === "receipt-missing") {
        op.reason = "recovering";
        this.dirty = true;
      }
      try {
        await this.opts.chain.sendRaw(signed.raw);
      } catch (error) {
        this.noteFailure(errorCode(error), now);
        this.opts.log(
          `registry empty send at nonce ${op.nonce} refused, retried later: ${message(error)}`,
        );
      }
    });
  }

  /** Whether a cancel or fill may go out given its post: "go" once the post
   *  is on chain, "wait" while it may still land, "skip" when it never did. */
  private async postGate(
    record: RegistryJournalRecord,
  ): Promise<"go" | "wait" | "skip"> {
    const post = record.post;
    if (onChain(post)) return "go";
    if (isOpen(post) || post.clear !== undefined) return "wait";
    if (!everSent(post)) return "skip";
    const status = await this.opts.chain.statusOf(record.orderId);
    return status.status === RegistryStatus.None ? "skip" : "go";
  }

  // --- sending -------------------------------------------------------------------

  private batching(): boolean {
    return this.opts.batchRegistry === true && this.opts.cfg.batchMax > 1;
  }

  /** Queued actions of one kind, oldest first. */
  private queuedOf(kind: RegistryOpKind): Entry[] {
    return [...this.ops()]
      .filter(
        ({ op }) =>
          op.kind === kind && op.state === "queued" && op.batch === undefined,
      )
      .sort((a, b) => a.op.createdAt - b.op.createdAt);
  }

  private async submit(now: number): Promise<void> {
    const ctx: SendContext = { inFlight: 0 };
    for (const { op } of this.ops()) {
      // A batch member is counted, and recovered, through its batch.
      if (op.batch !== undefined) continue;
      if (op.clear !== undefined && op.state === "sent") return;
      if (op.state === "sent") ctx.inFlight += 1;
    }
    for (const batch of this.batches.values()) {
      if (batch.clear !== undefined && batch.state === "sent") return;
      if (batch.state === "sent") ctx.inFlight += 1;
    }
    for (const kind of SEND_ORDER) {
      // Within a kind, fresh actions go together first; the rest go out
      // one by one.
      if (kind !== "fill" && this.batching()) {
        await this.sendBatches(kind, ctx, now);
      }
      for (const entry of this.queuedOf(kind)) {
        // A shutdown sends nothing more; the queue waits in the journal.
        if (ctx.inFlight >= MAX_IN_FLIGHT || this.stopped) return;
        await this.sendSingle(entry, ctx, now);
      }
    }
  }

  private async sendSingle(
    { record, op }: Entry,
    ctx: SendContext,
    now: number,
  ): Promise<void> {
    if (now >= op.deadline) {
      this.finish(op, "skipped", "late");
      return;
    }
    if (op.nextAttemptAt > now || op.data === undefined) return;
    // A post sent again after the node dropped it is not worth sending
    // once the order was withdrawn or taken meanwhile.
    if (op.kind === "post" && (record.cancel !== undefined || record.sawFill)) {
      if (record.cancel !== undefined && !everSent(op)) {
        this.finish(record.cancel, "skipped", "unposted");
      }
      this.finish(op, "skipped", record.sawFill ? "taken" : "withdrawn");
      return;
    }
    // A cancel or fill waits until its post is on chain: both calls also
    // accept an id never posted, which would put a record there for
    // nothing.
    if (op.kind === "cancel" || op.kind === "fill") {
      const gate = await this.postGate(record);
      if (gate === "wait") return;
      if (gate === "skip") {
        this.finish(op, "skipped", "unposted");
        return;
      }
    }
    let estimate: bigint;
    try {
      estimate = await this.opts.chain.estimateGas(op.data);
    } catch (error) {
      if (!(error instanceof RegistryRevertError)) throw error;
      await this.settleRevert(record, op, now);
      return;
    }
    const gasLimit = (estimate * 12n) / 10n;
    if (op.kind === "post") {
      if (
        this.spentLastHour(now).gas + gasLimit >
        this.opts.cfg.maxGasPerHour
      ) {
        // Wait for the hour's window to free room; a post whose order
        // expires first is dropped.
        const freesAt = this.guardFreesAt(now, gasLimit);
        if (freesAt >= op.deadline) {
          this.finish(op, "skipped", "guard");
        } else {
          op.reason = "guard";
          op.nextAttemptAt = freesAt;
          this.dirty = true;
        }
        if (!this.guardTripped) {
          this.guardTripped = true;
          this.opts.log(
            `registry spend guard reached (${this.opts.cfg.maxGasPerHour} gas per hour): posts wait; cancels and fills continue`,
          );
        }
        return;
      }
      if (this.guardTripped) {
        this.guardTripped = false;
        this.opts.log("registry spend guard clear: posts resume");
      }
    }
    ctx.fees ??= await this.opts.chain.fees();
    const tip = ctx.fees.tip;
    const maxFee = 2n * ctx.fees.baseFee + tip;
    if (!withinBudget(gasLimit, tip, maxFee, MAX_REGISTRY_GAS)) {
      this.noteFailure("fee-limit", now);
      op.nextAttemptAt = now + BACKOFF_BASE_S;
      this.dirty = true;
      return;
    }
    const data = op.data;
    const checkCurrent = (): void => {
      const reason = this.obsolete(record, op);
      if (reason !== undefined) throw new ObsoleteAction(reason);
    };
    try {
      await this.opts.lane.submit(async (nonce) => {
        checkCurrent();
        const signed = await this.opts.chain.sign({
          data,
          nonce,
          gas: gasLimit,
          maxFeePerGas: maxFee,
          maxPriorityFeePerGas: tip,
        });
        checkCurrent();
        op.state = "sent";
        op.hashes.push(signed.hash);
        op.nonce = nonce.toString();
        op.sentAt = this.opts.nowS();
        op.gasLimit = gasLimit.toString();
        op.tip = tip.toString();
        op.maxFee = maxFee.toString();
        op.bumps = 0;
        const unsent = (): void => {
          op.state = "queued";
          op.hashes.pop();
          delete op.nonce;
          delete op.sentAt;
          delete op.gasLimit;
          this.dirty = true;
        };
        try {
          // On disk before the node sees it, so a restart follows this
          // hash and never sends the action a second time.
          this.persist();
        } catch (error) {
          unsent();
          throw error;
        }
        try {
          await this.opts.chain.sendRaw(signed.raw);
        } catch (error) {
          if (error instanceof RegistryRefusedError) {
            unsent();
            throw error;
          }
          // The node may hold it (a timeout, a lost answer): keep it as
          // sent, with its hash and nonce, and follow it like any other.
          this.noteFailure(errorCode(error), now);
          this.opts.log(
            `registry ${op.kind} of order ${short(record.orderId)}: broadcast outcome unknown (${message(error)}); following it`,
          );
        }
      });
      ctx.inFlight += 1;
    } catch (error) {
      if (error instanceof ObsoleteAction) {
        this.finish(op, "skipped", error.message);
        return;
      }
      op.attempts += 1;
      const retryIn =
        error instanceof RegistryNonceError
          ? 5
          : Math.min(BACKOFF_BASE_S * 2 ** (op.attempts - 1), BACKOFF_MAX_S);
      op.nextAttemptAt = now + retryIn;
      this.dirty = true;
      this.noteFailure(
        error instanceof RegistryNonceError ? "nonce" : "send",
        now,
      );
      this.opts.log(
        `registry ${op.kind} of order ${short(record.orderId)} not sent (attempt ${op.attempts}): ${message(error)}`,
      );
      if (op.attempts >= MAX_SEND_ATTEMPTS) this.finish(op, "failed", "send");
    }
  }

  /** A post or cancel never broadcast, with time to spare, that its order
   *  still wants; a cancel only once its post is on chain. */
  private batchable({ record, op }: Entry, now: number): boolean {
    return (
      op.attempts === 0 &&
      op.hashes.length === 0 &&
      op.viaBatch !== true &&
      op.data !== undefined &&
      op.nextAttemptAt <= now &&
      op.deadline - now > BATCH_MIN_LIFE_S &&
      (op.kind === "post"
        ? record.cancel === undefined && !record.sawFill
        : op.kind === "cancel" && onChain(record.post)) &&
      this.obsolete(record, op) === undefined
    );
  }

  /** Fresh posts or cancels go out together in postMany or cancelMany
   *  chunks of two or more. What stays queued goes out on its own. */
  private async sendBatches(
    kind: "post" | "cancel",
    ctx: SendContext,
    now: number,
  ): Promise<void> {
    const fresh: BatchEntry[] = [];
    for (const entry of this.queuedOf(kind)) {
      if (!this.batchable(entry, now)) continue;
      if (kind === "cancel") {
        fresh.push({ entry, item: null, bytes: 0 });
        continue;
      }
      try {
        const item = decodeRegistryPost(entry.op.data ?? "");
        fresh.push({ entry, item, bytes: item.order.length });
      } catch {
        // Calldata this kit did not build goes out on its own.
      }
    }
    for (const chunk of this.chunks(kind, fresh)) {
      if (ctx.inFlight >= MAX_IN_FLIGHT || this.stopped) return;
      await this.sendBatch(kind, chunk, ctx, now);
    }
  }

  /** Chunks in queue order within the batch limits; one action alone is
   *  no batch. */
  private chunks(
    kind: "post" | "cancel",
    fresh: readonly BatchEntry[],
  ): BatchEntry[][] {
    const { batchMax, batchMaxBytes } = this.opts.cfg;
    const size = (chunk: readonly BatchEntry[]): number =>
      kind === "post"
        ? registryPostManyBytes(chunk.map((member) => member.bytes))
        : registryCancelManyBytes(chunk.length);
    const chunks: BatchEntry[][] = [];
    let chunk: BatchEntry[] = [];
    for (const member of fresh) {
      const next = [...chunk, member];
      if (next.length <= batchMax && size(next) <= batchMaxBytes) {
        chunk = next;
        continue;
      }
      if (chunk.length >= 2) chunks.push(chunk);
      chunk = size([member]) <= batchMaxBytes ? [member] : [];
    }
    if (chunk.length >= 2) chunks.push(chunk);
    return chunks;
  }

  private batchData(
    kind: "post" | "cancel",
    members: readonly BatchEntry[],
  ): string {
    return kind === "post"
      ? encodeRegistryPostMany(
          members.flatMap((member) =>
            member.item === null ? [] : [member.item],
          ),
        )
      : encodeRegistryCancelMany(
          members.map((member) => member.entry.record.orderId),
        );
  }

  /** The gas limit of a batch, or null when its actions go out one by one:
   *  the estimate reverts (each action then meets its own check) or the
   *  endpoint refuses it. */
  private async batchGas(
    label: string,
    data: string,
    now: number,
  ): Promise<bigint | null> {
    try {
      return ((await this.opts.chain.estimateGas(data)) * 12n) / 10n;
    } catch (error) {
      this.batchFallbacks += 1;
      if (!(error instanceof RegistryRevertError)) {
        this.noteFailure("batch", now);
      }
      if (this.batchFallbacks === 1 || this.batchFallbacks % 10 === 0) {
        this.opts.log(
          `registry ${label} not sent (${message(error)}); its orders go out one by one (${this.batchFallbacks} so far)`,
        );
      }
      return null;
    }
  }

  private async sendBatch(
    kind: "post" | "cancel",
    chunk: readonly BatchEntry[],
    ctx: SendContext,
    now: number,
  ): Promise<void> {
    let members = chunk;
    let data = this.batchData(kind, members);
    let gasLimit = await this.batchGas(
      `${kind} batch of ${members.length} orders`,
      data,
      now,
    );
    if (gasLimit === null) return;
    if (kind === "post") {
      const room = this.opts.cfg.maxGasPerHour - this.spentLastHour(now).gas;
      if (gasLimit > room) {
        // As many as the hour's room holds go together. The rest wait on
        // their own, under the same guard.
        const fit =
          room > 0n ? Number((BigInt(members.length) * room) / gasLimit) : 0;
        if (fit < 2) return;
        members = members.slice(0, fit);
        data = this.batchData(kind, members);
        gasLimit = await this.batchGas(
          `${kind} batch of ${members.length} orders`,
          data,
          now,
        );
        if (gasLimit === null || gasLimit > room) return;
      }
      if (this.guardTripped) {
        this.guardTripped = false;
        this.opts.log("registry spend guard clear: posts resume");
      }
    }
    ctx.fees ??= await this.opts.chain.fees();
    const tip = ctx.fees.tip;
    const maxFee = 2n * ctx.fees.baseFee + tip;
    if (!withinBudget(gasLimit, tip, maxFee, batchGasCap(members.length))) {
      // Each action meets its own limit on its own.
      this.noteFailure("fee-limit", now);
      return;
    }
    const entries = members.map((member) => member.entry);
    const label = `${kind} batch of ${entries.length} orders`;
    const gas = gasLimit;
    const calldata = data;
    const checkCurrent = (): void => {
      for (const { record, op } of entries) {
        const reason = this.obsolete(record, op);
        if (reason !== undefined) throw new ObsoleteAction(reason);
      }
    };
    try {
      await this.opts.lane.submit(async (nonce) => {
        checkCurrent();
        const signed = await this.opts.chain.sign({
          data: calldata,
          nonce,
          gas,
          maxFeePerGas: maxFee,
          maxPriorityFeePerGas: tip,
        });
        checkCurrent();
        const sentAt = this.opts.nowS();
        const batch: RegistryBatch = {
          kind,
          state: "sent",
          data: calldata,
          deadline: Math.min(...entries.map(({ op }) => op.deadline)),
          createdAt: now,
          attempts: 0,
          nextAttemptAt: now,
          hashes: [signed.hash],
          bumps: 0,
          nonce: nonce.toString(),
          sentAt,
          gasLimit: gas.toString(),
          tip: tip.toString(),
          maxFee: maxFee.toString(),
          id: `${kind}-${nonce}-${sentAt}`,
          members: entries.map(({ record }) => record.orderId),
        };
        if (this.batches.has(batch.id)) {
          throw new Error(`registry batch ${batch.id} already exists`);
        }
        this.batches.set(batch.id, batch);
        for (const { op } of entries) {
          op.state = "sent";
          op.batch = batch.id;
          op.viaBatch = true;
        }
        const unsent = (): void => {
          this.batches.delete(batch.id);
          for (const { op } of entries) {
            op.state = "queued";
            delete op.batch;
            delete op.viaBatch;
          }
          this.dirty = true;
        };
        try {
          // On disk before the node sees it, as for a single action.
          this.persist();
        } catch (error) {
          unsent();
          throw error;
        }
        try {
          await this.opts.chain.sendRaw(signed.raw);
        } catch (error) {
          if (error instanceof RegistryRefusedError) {
            unsent();
            throw error;
          }
          this.noteFailure(errorCode(error), now);
          this.opts.log(
            `registry ${label}: broadcast outcome unknown (${message(error)}); following it`,
          );
        }
      });
      ctx.inFlight += 1;
    } catch (error) {
      // An order changed meanwhile: each action is judged on its own.
      if (error instanceof ObsoleteAction) return;
      const nonceError = error instanceof RegistryNonceError;
      for (const { op } of entries) {
        op.attempts += 1;
        op.nextAttemptAt =
          now +
          (nonceError
            ? 5
            : Math.min(BACKOFF_BASE_S * 2 ** (op.attempts - 1), BACKOFF_MAX_S));
      }
      this.dirty = true;
      this.noteFailure(nonceError ? "nonce" : "send", now);
      this.opts.log(
        `registry ${label} not sent: ${message(error)}; its orders go out one by one`,
      );
    }
  }

  /** The estimate reverted. The record's on-chain status tells whether the
   *  action already happened (an earlier send landed) or cannot happen. */
  private async settleRevert(
    record: RegistryJournalRecord,
    op: RegistryOp,
    now: number,
  ): Promise<void> {
    const status = await this.opts.chain.statusOf(record.orderId);
    const done =
      (op.kind === "post" &&
        status.status === RegistryStatus.Open &&
        status.expiresAt === BigInt(record.expiresAt)) ||
      (op.kind === "cancel" && status.status === RegistryStatus.Cancelled) ||
      (op.kind === "fill" && status.status === RegistryStatus.Filled);
    if (done) {
      this.finish(op, "observed", "on-chain");
      return;
    }
    if (op.kind === "cancel" && status.status === RegistryStatus.Filled) {
      this.finish(op, "skipped", "final");
      return;
    }
    this.finish(op, "failed", "revert");
    this.noteFailure("revert", now);
    this.opts.log(
      `registry ${op.kind} of order ${short(record.orderId)} would revert (record status ${status.status}); not sent`,
    );
  }

  // --- spend guard, pruning, health ------------------------------------------

  private recordSpend(
    hash: string,
    gas: bigint,
    price: bigint,
    now: number,
  ): void {
    if (this.spend.some((entry) => entry.hash === hash)) return;
    this.spend.push({
      at: now,
      hash,
      gas: gas.toString(),
      wei: (gas * price).toString(),
    });
  }

  /** Gas mined in the last hour plus the limits of transactions in flight. */
  private spentLastHour(now: number): {
    gas: bigint;
    minedGas: bigint;
    wei: bigint;
  } {
    let minedGas = 0n;
    let wei = 0n;
    for (const entry of this.spend) {
      if (entry.at > now - HOUR_S) {
        minedGas += BigInt(entry.gas);
        wei += BigInt(entry.wei);
      }
    }
    let reserved = 0n;
    // A batch member reserves nothing itself: its batch holds the gas limit.
    for (const op of [
      ...[...this.ops()].map((entry) => entry.op),
      ...this.batches.values(),
    ]) {
      if (op.state !== "sent") continue;
      // Only one transaction can win each nonce.
      const original = BigInt(op.gasLimit ?? "0");
      reserved +=
        op.clear !== undefined && original < MAX_CLEAR_GAS
          ? MAX_CLEAR_GAS
          : original;
    }
    return { gas: minedGas + reserved, minedGas, wei };
  }

  /** When the hour's window has room for `need` more gas. */
  private guardFreesAt(now: number, need: bigint): number {
    let excess =
      this.spentLastHour(now).gas + need - this.opts.cfg.maxGasPerHour;
    const entries = this.spend
      .filter((entry) => entry.at > now - HOUR_S)
      .sort((a, b) => a.at - b.at);
    for (const entry of entries) {
      excess -= BigInt(entry.gas);
      if (excess <= 0n) return entry.at + HOUR_S + 1;
    }
    // Only transactions in flight fill the window: look again a slot later.
    return now + REGISTRY_SLOT_S;
  }

  private prune(now: number): void {
    for (const { op } of this.ops()) {
      // A stalled recovery or a long RPC outage can keep submit off the
      // queue. Retire only actions that have no pending nonce.
      if (op.state === "queued" && now >= op.deadline)
        this.finish(op, "skipped", "late");
    }
    const before = this.spend.length;
    this.spend = this.spend.filter((entry) => entry.at > now - HOUR_S);
    if (this.spend.length !== before) this.dirty = true;
    // A final batch has handed its outcome to its members.
    for (const [id, batch] of this.batches) {
      if (!isOpen(batch) && batch.clear === undefined) {
        this.batches.delete(id);
        this.dirty = true;
      }
    }
    for (const [orderId, record] of this.records) {
      const open =
        isOpen(record.post) ||
        isOpen(record.cancel) ||
        isOpen(record.fill) ||
        [record.post, record.cancel, record.fill].some(
          (op) => op?.clear !== undefined,
        );
      if (!open && now > record.expiresAt + RETAIN_AFTER_EXPIRY_S) {
        this.records.delete(orderId);
        this.dirty = true;
      }
    }
    if (this.records.size > MAX_RECORDS) {
      const closed = [...this.records.values()]
        .filter(
          (r) =>
            ![r.post, r.cancel, r.fill].some(
              (op) => isOpen(op) || op?.clear !== undefined,
            ),
        )
        .sort((a, b) => a.expiresAt - b.expiresAt);
      for (const record of closed) {
        if (this.records.size <= MAX_RECORDS) break;
        this.records.delete(record.orderId);
        this.dirty = true;
      }
    }
  }

  private count(kind: RegistryOpKind): void {
    if (kind === "post") this.counts.posted += 1;
    else if (kind === "cancel") this.counts.cancelled += 1;
    else this.counts.filled += 1;
  }

  private noteFailure(code: string, now: number): void {
    this.counts.failures += 1;
    this.lastError = { code, at: now };
  }

  health(): RegistryHealth {
    const now = this.opts.nowS();
    let queued = 0;
    let pending = 0;
    let recovering = 0;
    let recoveryLimited = 0;
    let oldest: bigint | null = null;
    for (const { op } of this.ops()) {
      if (op.state === "queued") queued += 1;
      if (op.state === "sent" || op.state === "mined") pending += 1;
    }
    for (const op of [
      ...[...this.ops()].map((entry) => entry.op),
      ...this.batches.values(),
    ]) {
      if (op.state === "sent" || op.state === "mined") {
        if (op.clear !== undefined) {
          recovering += 1;
          if (op.reason === "recovery-limit") recoveryLimited += 1;
        }
        if (
          op.nonce !== undefined &&
          (oldest === null || BigInt(op.nonce) < oldest)
        )
          oldest = BigInt(op.nonce);
      }
    }
    const spent = this.spentLastHour(now);
    return {
      enabled: true,
      posting: this.opts.cfg.post,
      recordingFills: this.opts.cfg.fill,
      ...this.counts,
      queued,
      pending,
      recovering,
      recoveryLimited,
      oldestUnresolvedNonce: oldest?.toString() ?? null,
      gasReserved: Number(spent.gas - spent.minedGas),
      gasSpentLastHour: Number(spent.minedGas),
      weiSpentLastHour: spent.wei.toString(),
      gasLimitPerHour: Number(this.opts.cfg.maxGasPerHour),
      guardTripped: this.guardTripped,
      lastError: this.lastError?.code ?? null,
      lastErrorAt:
        this.lastError === null
          ? null
          : new Date(this.lastError.at * 1000).toISOString(),
    };
  }

  /** Where the fill of this order stands. The engine locks after a fill
   *  that answers a request posted on chain only once it is on chain, and
   *  drops the order without a lock when it failed. */
  fillState(orderId: string): RegistryFillState {
    const fill = this.records.get(`0x${orderId.toLowerCase()}`)?.fill;
    if (fill === undefined) return "none";
    if (onChain(fill)) return "on-chain";
    if (fill.state === "failed" || fill.state === "skipped") return "failed";
    return "pending";
  }

  /** Whether this publisher can still record a fill of the order: fills are
   *  on, its post went out, and neither a cancel nor a fill is planned. */
  canRecordFill(orderId: string): boolean {
    const record = this.records.get(`0x${orderId.toLowerCase()}`);
    return (
      this.opts.cfg.fill &&
      record !== undefined &&
      record.cancel === undefined &&
      record.fill === undefined &&
      everSent(record.post)
    );
  }

  /** The journal records, for tests and the operator's own checks. */
  snapshot(): RegistryJournalRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  /** The batches in the journal, for tests and the operator's own checks. */
  batchSnapshot(): RegistryBatch[] {
    return [...this.batches.values()].map((batch) => structuredClone(batch));
  }
}
