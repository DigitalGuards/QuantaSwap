import { isRecord, isArray, hasErrorCode, hasStringFields } from "./guards.js";
// Persistence for managed orders. Preimages live here until their swap
// settles, so the file is written 0600 and atomically. Losing a preimage
// after our lock confirms would strand funds until the refund window.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isAssetSymbol, type AssetSymbol } from "./assets.js";
import {
  orderRetentionUntil,
  parseAdmissionRecords,
  type AdmissionRecord,
} from "./admission.js";
import {
  parseDeploymentIdentity,
  sameDeployment,
  type DeploymentIdentity,
} from "./deployment.js";
import type {
  FillIntentAuthV1,
  ManagedOrder,
  ManagedProtocolV1,
  ManagedRequestV1,
  RegistryIntentV1,
  SelectedFillIntentV1,
} from "./policy.js";
import {
  buildCancelV1Payload,
  buildFillV1Payload,
  buildOrderV1Payload,
  capabilityCommitment,
  computeCancelDigest,
  computeFillDigest,
  computeFillIntentDigest,
  computeOrderDigest,
  deriveOrderV1Id,
  EMPTY_CAPABILITY_COMMITMENT,
  MAKER_CAPABILITY_DOMAIN,
  SHARE_CAPABILITY_DOMAIN,
  isRestricted,
  verifyFillIntentV1,
  verifyOfficialV1Proof,
  verifyRegistryFillIntentV1,
  type CanonicalOrderV1Body,
  type FillIntentV1Body,
  type FillIntentWindowV1,
  type MakerOrderAuthV1,
  type ProtocolAuthV1,
  type SignedCancelV1,
  type SignedFillV1,
} from "./protocol-signing.js";

interface StateEnvelope {
  version: 2;
  deployment: DeploymentIdentity;
  orders: ManagedOrder[];
  admissions: AdmissionRecord[];
  /** Credits this maker gave up moving. They outlive the order that created
   *  them, because the order is retired precisely so it stops holding a
   *  listing slot, and the money is still in the contract. */
  strandedCredits?: StrandedCredit[];
  /** "request" on a request maker's file. Absent on a ladder maker's file,
   *  so neither kind of process opens the other's state. */
  mode?: StateMode;
  /** Fills of the last 24 hours, kept for the hour and day budgets. They
   *  outlive the orders that created them. Written in the same commit as the
   *  fill proof. */
  fills?: FillRecord[];
  /** Taker QRL accounts that must wait before a new request is answered. */
  cooldown?: CooldownRecord[];
  /** Ladder listings a taker took that come back at the paced rate, one
   *  per pair and direction per tick (MM_REFILL_BATCH). Written in the same
   *  commit as the fill proof and as the listing that replaces it; absent
   *  while empty, so a build without the setting reads the file unchanged. */
  relistAfterFill?: RelistMark[];
}

/** A ladder listing vacated by a fill, held until a new listing takes its
 *  place on the same rung. */
export interface RelistMark {
  /** The taken order. */
  orderId: string;
  asset: AssetSymbol;
  direction: "eth->qrl" | "qrl->eth";
  level: number;
}
const MAX_RELIST_MARKS = 256;

export type StateMode = "ladder" | "request";

export interface FillRecord {
  orderId: string;
  asset: AssetSymbol;
  /** Seconds. When the fill proof was persisted. */
  at: number;
  /** The order's size in the asset's base units, decimal string. */
  assetUnits: string;
}

export interface CooldownRecord {
  /** Lower-case QRL account. */
  account: string;
  /** Seconds. The account is refused until then. */
  until: number;
}

/** A fill stays in the log for a day: the longest budget window. */
export const FILL_LOG_WINDOW_S = 24 * 3600;
const MAX_FILL_RECORDS = 1024;
const MAX_COOLDOWN_RECORDS = 1024;

/**
 * One payout the contract refused to move often enough, over long enough, that
 * the maker stopped trying. Everything an operator needs to collect it by hand
 * is here, and nothing secret is: the ledger key, the swap it came from, what
 * it was worth when it was parked, and when that happened.
 */
export interface StrandedCredit {
  orderId: string;
  leg: "eth" | "qrl";
  token: string;
  account: string;
  hashlock: string;
  /** Base units, as a decimal string, at the moment of parking. */
  amount: string;
  parkedAt: number;
  /**
   * Whose payout this is. The distinction decides whether an operator can ever
   * clear it: a maker-owned credit is this maker's own revenue and only it can
   * redirect it, so it is collectable and it gates the drain. A
   * counterparty-owned one is a courtesy push to an address that refused the
   * payout, and if that address can never receive, no action by anyone clears
   * it. Gating the drain on that would let one hostile take block the cutover
   * procedure forever. Records written before this field existed are treated
   * as maker-owned, which is the conservative reading.
   */
  owner: "maker" | "counterparty";
}

const STRANDED_KEY = (entry: {
  leg: string;
  token: string;
  account: string;
}): string =>
  `${entry.leg}:${entry.token.toLowerCase()}:${entry.account.toLowerCase()}`;

/**
 * Parse the parked-credit list. A malformed row is dropped, because refusing to
 * start over a reporting record would be worse than losing it, and the next
 * persist erases it. So the drop is described: these rows point at money in the
 * contract, and an operator who never hears about one has no way back to it.
 */
function parseStrandedCredits(raw: unknown): {
  entries: StrandedCredit[];
  dropped: string[];
} {
  if (!isArray(raw)) return { entries: [], dropped: [] };
  const entries: StrandedCredit[] = [];
  const dropped: string[] = [];
  const describe = (row: unknown, reason: string): string => {
    if (!isRecord(row)) return `${reason}, unreadable shape`;
    const fields = row;
    const part = (key: string): string =>
      typeof fields[key] === "string" ? fields[key] : "?";
    return `${reason}, leg ${part("leg")} account ${part("account")} hashlock ${part("hashlock")}`;
  };
  for (const entry of raw) {
    if (!isRecord(entry)) {
      dropped.push(describe(entry, "malformed row"));
      continue;
    }
    const row = entry;
    const leg = row["leg"];
    if (leg !== "eth" && leg !== "qrl") {
      dropped.push(describe(row, "unknown leg"));
      continue;
    }
    const strings = [
      "orderId",
      "token",
      "account",
      "hashlock",
      "amount",
    ] as const;
    if (!hasStringFields(row, strings)) {
      const missing = strings.find((key) => typeof row[key] !== "string");
      dropped.push(describe(row, `missing ${missing}`));
      continue;
    }
    if (
      typeof row["parkedAt"] !== "number" ||
      !Number.isSafeInteger(row["parkedAt"])
    ) {
      dropped.push(describe(row, "invalid parkedAt"));
      continue;
    }
    if (!AMOUNT_RE.test(row["amount"])) {
      dropped.push(describe(row, "invalid amount"));
      continue;
    }
    const owner = row["owner"];
    entries.push({
      orderId: row["orderId"],
      leg,
      token: row["token"],
      account: row["account"],
      hashlock: row["hashlock"],
      amount: row["amount"],
      parkedAt: row["parkedAt"],
      // Records written before the field existed are maker-owned: the
      // conservative reading, since that is the one that gates the drain.
      owner: owner === "counterparty" ? "counterparty" : "maker",
    });
  }
  return { entries, dropped };
}

function parseRelistMarks(raw: unknown): {
  entries: RelistMark[];
  dropped: number;
} {
  if (!isArray(raw)) return { entries: [], dropped: 0 };
  const entries: RelistMark[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of raw.slice(0, MAX_RELIST_MARKS)) {
    if (
      !isRecord(item) ||
      Object.keys(item).length !== 4 ||
      typeof item.orderId !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.orderId) ||
      seen.has(item.orderId) ||
      typeof item.asset !== "string" ||
      !isAssetSymbol(item.asset) ||
      (item.direction !== "eth->qrl" && item.direction !== "qrl->eth") ||
      typeof item.level !== "number" ||
      !Number.isSafeInteger(item.level) ||
      item.level < 0
    ) {
      dropped += 1;
      continue;
    }
    seen.add(item.orderId);
    entries.push({
      orderId: item.orderId,
      asset: item.asset,
      direction: item.direction,
      level: item.level,
    });
  }
  return {
    entries,
    dropped: dropped + Math.max(raw.length - MAX_RELIST_MARKS, 0),
  };
}

type PersistedOrder = Omit<
  ManagedOrder,
  | "level"
  | "quotedMidMilli"
  | "announcedAt"
  | "sponsorSentAt"
  | "withdrawSentAt"
  | "pushSentAt"
  | "withdrawAttempts"
  | "pushAttempts"
  | "asset"
  | "deployment"
  | "protocol"
  | "request"
> & {
  level?: number;
  quotedMidMilli?: string | null;
  announcedAt?: number | null;
  sponsorSentAt?: number | null;
  withdrawSentAt?: number | null;
  pushSentAt?: number | null;
  withdrawAttempts?: number;
  pushAttempts?: number;
  asset?: string;
  deployment?: unknown;
  protocol?: unknown;
  request?: unknown;
};

function isPersistedOrder(value: unknown): value is PersistedOrder {
  if (
    !isRecord(value) ||
    !hasStringFields(value, ["id", "fromAmount", "toAmount"])
  )
    return false;
  const nullableStrings = [
    "token",
    "preimage",
    "hashlock",
    "takerEthAccount",
    "takerQrlAccount",
  ];
  const nullableNumbers = [
    "initiatorTimeout",
    "responderTimeout",
    "lockSentAt",
    "claimSentAt",
    "refundSentAt",
  ];
  const optionalNumbers = ["level", "withdrawAttempts", "pushAttempts"];
  const optionalNullableNumbers = [
    "announcedAt",
    "sponsorSentAt",
    "withdrawSentAt",
    "pushSentAt",
    "withdrawFirstRejectedAt",
    "pushFirstRejectedAt",
  ];
  const isTime = (item: unknown): boolean =>
    typeof item === "number" && Number.isSafeInteger(item) && item >= 0;
  return (
    (value.direction === "eth->qrl" || value.direction === "qrl->eth") &&
    isTime(value.createdAt) &&
    nullableStrings.every(
      (key) => value[key] === null || typeof value[key] === "string",
    ) &&
    nullableNumbers.every((key) => value[key] === null || isTime(value[key])) &&
    optionalNumbers.every(
      (key) => !Object.hasOwn(value, key) || isTime(value[key]),
    ) &&
    optionalNullableNumbers.every(
      (key) =>
        !Object.hasOwn(value, key) || value[key] === null || isTime(value[key]),
    ) &&
    (!Object.hasOwn(value, "asset") || typeof value.asset === "string") &&
    (!Object.hasOwn(value, "quotedMidMilli") ||
      value.quotedMidMilli === null ||
      typeof value.quotedMidMilli === "string")
  );
}

const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const ETH_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
// V2 persistence binds the full QIP-55 identity; legacy proof state fails closed.
const QRL_ADDRESS_RE = /^Q[0-9a-f]{128}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const HEX_RE = /^0x[0-9a-f]+$/;
const DESCRIPTOR_RE = /^0x[0-9a-f]{6}$/;

interface LeaseRecord {
  /** 2 records carry pidNamespace. 1 records predate container awareness. */
  version: 1 | 2;
  pid: number;
  processStart: string;
  bootId: string;
  /** Absent in v1 records, so its absence means "assume our own namespace". */
  pidNamespace?: string;
  identityDigest: string;
  leaseId: string;
}

export interface StateLeaseIdentity {
  deploymentFingerprint: string;
  ethAccount: string;
  qrlAccount: string;
}

/**
 * How long a lease written from another PID namespace stays live after its
 * last heartbeat. PID and process start time are meaningless across
 * namespaces, so a peer container is judged by heartbeat freshness alone. A
 * container that dies without releasing blocks its replacement for at most
 * this long.
 */
export const LEASE_TTL_MS = 90_000;

/** Heartbeat period. Well under LEASE_TTL_MS so a slow tick cannot expire us. */
export const LEASE_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Tolerated clock skew on a heartbeat. A timestamp further ahead than this
 * came from a stepped-back clock here or a fast clock there, so the record is
 * treated as stale. Trusting it would hold the lease for another whole TTL.
 */
export const LEASE_CLOCK_SKEW_MS = 30_000;

/**
 * Staleness threshold for a recovery guard from another PID namespace, which
 * is the one case where no process id can be inspected. A guard is held for a
 * few file operations and is never refreshed, so any age beyond this is a dead
 * creator with an enormous margin. The threshold is far longer than the lease
 * lifetime on purpose: the rename that installs a taken-over lease and the
 * read that confirms it are two operations, so two starters that both judged
 * one guard dead could in principle both confirm their own record. This margin
 * puts that precondition, a starter stalled inside the guard window for this
 * long, at the level of a machine fault, which the write fence and the
 * heartbeat then contain. A shorter threshold would invite it at ordinary
 * scheduling latency.
 */
export const GUARD_STALE_MS = 600_000;

/** Recorded when this process cannot read its own PID namespace. */
export const UNKNOWN_PID_NAMESPACE = "unknown";

export interface StateLeaseAcquireOptions {
  /** Test and embedding seam for deterministic acquisition interleavings. */
  afterStaleObservation?: () => void;
  /** Test seam: runs between writing the lease record and confirming it. */
  afterLeaseWritten?: () => void;
  /** Test seam: observe the lease as a process in this PID namespace. */
  pidNamespace?: string | null;
  /** Test seam: clock used for foreign-namespace heartbeat freshness. */
  now?: () => number;
  /** Test seam: foreign-namespace heartbeat lifetime in milliseconds. */
  ttlMs?: number;
}

export class StateFilePoisonedError extends Error {}

/** Raised once the lease file provably stopped carrying our lease id. */
export class StateLeaseLostError extends Error {}

/**
 * Raised when ownership can neither be confirmed nor disproved, which a
 * transient read failure causes. The write is refused, so the chain or book
 * send behind it is never attempted, and the lease is still held: only the
 * heartbeat's run of consecutive failures turns this into a real loss.
 */
export class StateLeaseUnverifiableError extends Error {}

function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const suffix = stat
      .slice(stat.lastIndexOf(") ") + 2)
      .trim()
      .split(/\s+/);
    return suffix[19] ?? null;
  } catch {
    return null;
  }
}

function bootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

/**
 * This process's PID namespace, as `pid:[4026531836]`. Two containers on one
 * state volume differ here, and each one's PIDs are invisible to the other.
 * An unreadable namespace is recorded as UNKNOWN_PID_NAMESPACE, which never
 * matches anything, so such a record is judged by its heartbeat.
 */
function currentPidNamespace(): string {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return UNKNOWN_PID_NAMESPACE;
  }
}

function parseLease(raw: string): LeaseRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    if (
      (value.version !== 1 && value.version !== 2) ||
      typeof value.pid !== "number" ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.processStart !== "string" ||
      typeof value.bootId !== "string" ||
      (value.pidNamespace !== undefined &&
        typeof value.pidNamespace !== "string") ||
      typeof value.identityDigest !== "string" ||
      typeof value.leaseId !== "string"
    ) {
      return null;
    }
    return {
      version: value.version,
      pid: value.pid,
      processStart: value.processStart,
      bootId: value.bootId,
      ...(value.pidNamespace === undefined
        ? {}
        : { pidNamespace: value.pidNamespace }),
      identityDigest: value.identityDigest,
      leaseId: value.leaseId,
    };
  } catch {
    return null;
  }
}

export function fsyncDirectory(directory: string): void {
  const directoryDescriptor = openSync(directory, "r");
  try {
    fsyncSync(directoryDescriptor);
  } finally {
    closeSync(directoryDescriptor);
  }
}

const leaseContentionWait = new Int32Array(new SharedArrayBuffer(4));

function waitForLeaseRecovery(): void {
  Atomics.wait(leaseContentionWait, 0, 0, 10);
}

/** A lease file as observed on disk: its parsed record plus its heartbeat. */
interface ObservedLease {
  /** null when the file exists but holds no usable record. */
  record: LeaseRecord | null;
  mtimeMs: number;
}

type LiveObservedLease = ObservedLease & { record: LeaseRecord };

interface LeaseLiveness {
  bootId: string;
  pidNamespace: string;
  now: () => number;
  ttlMs: number;
}

/** True when the record's PID and process start time are readable from here. */
function usesPidSemantics(
  record: LeaseRecord,
  liveness: LeaseLiveness,
): boolean {
  // An unknown namespace proves nothing about PID visibility, so the
  // heartbeat decides. Checked for this process first: without our own
  // namespace, every record is foreign, including a v1 one.
  if (liveness.pidNamespace === UNKNOWN_PID_NAMESPACE) return false;
  // A v1 record carries no namespace. Single-host deployments from before
  // this format write those, so they keep the original PID semantics and
  // upgrade themselves on their next restart.
  if (record.pidNamespace === undefined) return true;
  if (record.pidNamespace === UNKNOWN_PID_NAMESPACE) return false;
  return (
    record.pidNamespace === liveness.pidNamespace &&
    record.bootId === liveness.bootId
  );
}

/** Milliseconds since the observed heartbeat. Negative when it is ahead. */
function heartbeatAgeMs(
  observed: ObservedLease,
  liveness: LeaseLiveness,
): number {
  return liveness.now() - observed.mtimeMs;
}

function isLiveLease(
  observed: ObservedLease | undefined,
  liveness: LeaseLiveness,
): observed is LiveObservedLease {
  if (observed === undefined || observed.record === null) return false;
  const record = observed.record;
  if (usesPidSemantics(record, liveness)) {
    return (
      record.bootId === liveness.bootId &&
      processStart(record.pid) === record.processStart
    );
  }
  // Another PID namespace or another boot, so another container or host. The
  // recorded PID tells us nothing here: the number is either absent or owned
  // by an unrelated process. Only the heartbeat on the lease file can say
  // whether that maker still runs.
  const age = heartbeatAgeMs(observed, liveness);
  // A timestamp from the future is untrustworthy in both directions, so it
  // expires the lease at once.
  if (age < -LEASE_CLOCK_SKEW_MS) return false;
  return age < liveness.ttlMs;
}

/**
 * Liveness of a recovery guard. Its creator's process id decides inside our own
 * namespace and boot, exactly as for the lease. From any other namespace the
 * heartbeat rule applies with GUARD_STALE_MS, so taking a guard over stays
 * conservative where no process id can be read.
 */
function isLiveGuard(
  observed: ObservedLease | undefined,
  liveness: LeaseLiveness,
): observed is LiveObservedLease {
  if (observed === undefined || observed.record === null) return false;
  const record = observed.record;
  if (usesPidSemantics(record, liveness)) {
    return (
      record.bootId === liveness.bootId &&
      processStart(record.pid) === record.processStart
    );
  }
  const age = heartbeatAgeMs(observed, liveness);
  if (age < -LEASE_CLOCK_SKEW_MS) return false;
  return age < GUARD_STALE_MS;
}

function readLease(path: string): ObservedLease | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    // Contents and heartbeat come from one descriptor, so a concurrent
    // replacement cannot pair one holder's record with another's timestamp.
    const raw = readFileSync(descriptor, "utf8");
    return { record: parseLease(raw), mtimeMs: fstatSync(descriptor).mtimeMs };
  } finally {
    closeSync(descriptor);
  }
}

function tryCreateLeaseFile(
  path: string,
  record: LeaseRecord,
  directory: string,
): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) return false;
    throw error;
  }
  try {
    fchmodSync(descriptor, 0o600);
    writeFileSync(descriptor, JSON.stringify(record), "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  fsyncDirectory(directory);
  return true;
}

function replaceStaleLeaseFile(
  path: string,
  record: LeaseRecord,
  directory: string,
): void {
  const stagedPath = `${path}.next.${process.pid}.${randomBytes(8).toString("hex")}`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(stagedPath, "wx", 0o600);
    fchmodSync(descriptor, 0o600);
    writeFileSync(descriptor, JSON.stringify(record), "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(stagedPath, path);
    fsyncDirectory(directory);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the replacement failure.
      }
    }
    try {
      unlinkSync(stagedPath);
    } catch {
      // A successful rename already consumed the staged path.
    }
    throw error;
  }
}

/**
 * Manual step for the one refusal that still needs an operator. The refusal
 * names the guard path just before this text, and this text says to keep the
 * lease file, so nobody removes the lease a live holder owns.
 */
const LEASE_MANUAL_RECOVERY =
  `confirm no market maker process runs on this state volume, then remove that guard file by hand and ` +
  `leave the lease file itself in place (see "Single active process" in marketmaker/README.md)`;

/**
 * Drop staging files a crashed starter left behind between creating and
 * renaming a lease replacement. Only entries older than the heartbeat
 * lifetime are removed, so a live starter's staged file is never touched.
 * Called while the recovery guard is held.
 */
function sweepStagedLeaseFiles(
  path: string,
  directory: string,
  liveness: LeaseLiveness,
): void {
  const prefix = `${basename(path)}.next.`;
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    // Housekeeping only. A directory this process cannot list still fails
    // loudly on the writes that matter.
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const staged = join(directory, entry);
    try {
      if (liveness.now() - statSync(staged).mtimeMs < liveness.ttlMs) continue;
      unlinkSync(staged);
    } catch {
      // Another starter may have consumed or removed it already.
    }
  }
}

function releaseOwnedLeaseFile(
  path: string,
  leaseId: string,
  directory: string,
): void {
  const current = readLease(path);
  if (current === undefined || current.record?.leaseId !== leaseId) return;
  unlinkSync(path);
  fsyncDirectory(directory);
}

function heldLeaseMessage(
  path: string,
  observed: LiveObservedLease,
  liveness: LeaseLiveness,
): string {
  const refusal = "refusing a second market maker instance";
  if (usesPidSemantics(observed.record, liveness)) {
    return `state lease ${path} is held by live process ${observed.record.pid}; ${refusal}`;
  }
  // Printed signed and unrounded in direction: a negative age means the
  // holder's timestamp is ahead of this clock, which is worth seeing.
  const ageS = (heartbeatAgeMs(observed, liveness) / 1000).toFixed(1);
  return (
    `state lease ${path} is held by a maker in another PID namespace or another host boot, which ` +
    `means another container on this state volume, so its PID cannot be inspected from here. Its ` +
    `heartbeat is the liveness signal: last refreshed ${ageS} s ago (a negative age means its ` +
    `clock runs ahead of this one), and live for ${Math.round(liveness.ttlMs / 1000)} s after each ` +
    `refresh. Stop that maker first, or wait for its heartbeat to expire if it already crashed; ` +
    refusal
  );
}

/** Why a lease stopped being ours, named in the shutdown log and refusals. */
const LEASE_LOSS_REPLACED =
  "the lease file now carries another holder's lease id";
const LEASE_LOSS_REMOVED = "the lease file was removed";

/** Exclusive process lease for one state file and operator-key identity. */
export class StateProcessLease {
  private closed = false;
  private lost = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private onLost: ((reason: string) => void) | undefined;
  private lostReason = LEASE_LOSS_REPLACED;
  private failedBeats = 0;
  private failureBudget = 1;

  private constructor(
    readonly path: string,
    private readonly leaseId: string,
    /** Heartbeat lifetime this lease was acquired under. */
    private readonly ttlMs: number,
  ) {}

  static acquire(
    stateFile: string,
    identity: StateLeaseIdentity,
    options: StateLeaseAcquireOptions = {},
  ): StateProcessLease {
    const path = `${stateFile}.lock`;
    const recoveryPath = `${path}.recovery`;
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const identityDigest = createHash("sha256")
      .update(JSON.stringify(identity))
      .digest("hex");
    // Fails closed on an unreadable /proc, so this process never writes a
    // record at all. The order book's port of this file instead records the
    // unknown PID namespace there and falls back to heartbeat liveness, which
    // is the one intentional behavior difference between the two copies.
    const currentStart = processStart(process.pid);
    if (currentStart === null)
      throw new Error("cannot determine market maker process identity");
    const currentNamespace =
      options.pidNamespace === undefined
        ? currentPidNamespace()
        : (options.pidNamespace ?? UNKNOWN_PID_NAMESPACE);
    const liveness: LeaseLiveness = {
      bootId: bootId(),
      pidNamespace: currentNamespace,
      now: options.now ?? Date.now,
      ttlMs: options.ttlMs ?? LEASE_TTL_MS,
    };
    const makeRecord = (leaseId: string): LeaseRecord => ({
      version: 2,
      pid: process.pid,
      processStart: currentStart,
      bootId: liveness.bootId,
      pidNamespace: currentNamespace,
      identityDigest,
      leaseId,
    });
    let staleObservationNotified = false;

    for (let attempt = 0; attempt < 500; attempt += 1) {
      const observed = readLease(path);
      if (isLiveLease(observed, liveness)) {
        throw new Error(heldLeaseMessage(path, observed, liveness));
      }
      if (observed !== undefined && !staleObservationNotified) {
        staleObservationNotified = true;
        options.afterStaleObservation?.();
      }

      const recoveryLeaseId = randomBytes(32).toString("hex");
      const recoveryRecord = makeRecord(recoveryLeaseId);
      if (!tryCreateLeaseFile(recoveryPath, recoveryRecord, directory)) {
        const recoveryOwner = readLease(recoveryPath);
        if (
          recoveryOwner === undefined ||
          recoveryOwner.record === null ||
          isLiveGuard(recoveryOwner, liveness)
        ) {
          // A live guard, a guard that vanished between the failed create and
          // this read, or a half-written one whose owner may still be running.
          // All three are retried.
          waitForLeaseRecovery();
          continue;
        }
        // The starter that created this guard is gone: its process is dead in
        // this namespace, or the guard is older than GUARD_STALE_MS, which is
        // ten minutes for a window that lasts a few file operations and is
        // never refreshed. A guard left behind by a
        // kill between its creation and its release would otherwise block
        // every later start forever, which is a restart loop no operator can
        // resolve without deleting files. Taking it over is safe on its own:
        // exclusion is decided by the checks on the lease path below, and the
        // confirmation read after the write catches a second starter that took
        // the same guard over concurrently.
        replaceStaleLeaseFile(recoveryPath, recoveryRecord, directory);
      }

      try {
        sweepStagedLeaseFiles(path, directory, liveness);
        // The first stale read is only a hint. Ownership of the recovery
        // guard is the point where the active path may be checked and either
        // created or replaced. The replacement is atomic, so the main lease
        // never has an absent window where another starter can slip in.
        const current = readLease(path);
        if (isLiveLease(current, liveness)) {
          throw new Error(heldLeaseMessage(path, current, liveness));
        }
        const leaseId = randomBytes(32).toString("hex");
        const record = makeRecord(leaseId);
        if (current === undefined) {
          if (!tryCreateLeaseFile(path, record, directory)) continue;
        } else {
          replaceStaleLeaseFile(path, record, directory);
        }
        options.afterLeaseWritten?.();
        // Confirm the record at the path is the one just written. A guard
        // taken over from a dead starter can in principle be held twice, and
        // this is where the loser of that race finds out before it believes it
        // owns anything. The next attempt then sees the winner's live lease
        // and refuses with the ordinary message.
        const confirmed = readLease(path);
        if (confirmed?.record?.leaseId !== leaseId) continue;
        return new StateProcessLease(path, leaseId, liveness.ttlMs);
      } finally {
        releaseOwnedLeaseFile(recoveryPath, recoveryLeaseId, directory);
      }
    }
    throw new Error(
      `state lease ${path} remained contended during stale-lock recovery: another starter keeps ` +
        `holding the recovery guard ${recoveryPath}. If this repeats, ` +
        LEASE_MANUAL_RECOVERY,
    );
  }

  /**
   * Keep the lease file's heartbeat fresh so peers in other PID namespaces
   * can see that this maker still runs, and detect the moment the lease stops
   * being ours. onLost fires at most once and stops the timer with it.
   */
  startHeartbeat(
    onLost: (reason: string) => void,
    intervalMs: number = LEASE_HEARTBEAT_INTERVAL_MS,
  ): void {
    if (intervalMs * 3 > this.ttlMs) {
      throw new Error(
        `state lease heartbeat interval ${intervalMs} ms leaves no detection margin under a ` +
          `${this.ttlMs} ms lease lifetime; a peer would take the lease over before this process ` +
          `could notice. Use an interval of at most ${Math.floor(this.ttlMs / 3)} ms`,
      );
    }
    if (this.heartbeat !== undefined || this.closed || this.lost) return;
    this.onLost = onLost;
    // A beat that cannot read or stamp the file is a silent failure: our
    // heartbeat stops advancing while a peer counts down to the TTL. Declaring
    // loss after this many consecutive failures keeps our own detection two
    // beats ahead of that peer's takeover.
    this.failureBudget = Math.max(
      1,
      Math.floor((this.ttlMs - 2 * intervalMs) / intervalMs),
    );
    this.heartbeat = setInterval(() => {
      this.beat();
    }, intervalMs);
    // The maker's own work keeps the loop alive. A heartbeat must never be
    // the reason the process stays up.
    this.heartbeat.unref();
  }

  /**
   * Confirms the lease file still carries our lease id, and throws when it
   * does not. Every state write runs through this, so it re-reads the file:
   * the record is tiny, a write happens once per state change, and the send
   * that follows a write must never outlive our ownership.
   */
  assertOwned(): void {
    if (this.lost) {
      throw new StateLeaseLostError(
        `state lease ${this.path} is no longer held by this process (${this.lostReason}); refusing to write state a displaced maker no longer owns`,
      );
    }
    if (this.closed) {
      throw new StateLeaseLostError(
        `state lease ${this.path} was released by this process; refusing to write state after shutdown`,
      );
    }
    let observed: ObservedLease | undefined;
    try {
      observed = readLease(this.path);
    } catch (error) {
      // Unreadable proves nothing. The write is refused so the send behind it
      // is never attempted, and the lease is still held. Persistent
      // unreadability reaches the heartbeat's failure budget on its own.
      throw new StateLeaseUnverifiableError(
        `state lease ${this.path} cannot be read right now, so this write cannot be proven safe; refusing it and retrying on the next tick`,
        { cause: error },
      );
    }
    if (observed === undefined) {
      this.markLost(LEASE_LOSS_REMOVED);
      throw new StateLeaseLostError(
        `state lease ${this.path} is gone, so this process no longer holds it; refusing the write`,
      );
    }
    if (observed.record === null) {
      throw new StateLeaseUnverifiableError(
        `state lease ${this.path} holds no readable record, so this write cannot be proven safe; refusing it and retrying on the next tick`,
      );
    }
    if (observed.record.leaseId !== this.leaseId) {
      this.markLost(LEASE_LOSS_REPLACED);
      throw new StateLeaseLostError(
        `state lease ${this.path} now carries another holder's lease id; refusing to write state this process no longer owns`,
      );
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    // A lease already known to be lost is never touched again. Whatever sits
    // at that path now belongs to the process that took it over.
    if (this.lost) return;
    let current: ObservedLease | undefined;
    try {
      current = readLease(this.path);
    } catch {
      // Release can only remove what it can prove is its own. An unreadable
      // lease file is left for whichever holder can read it, and shutdown
      // continues either way.
      return;
    }
    if (current === undefined || current.record?.leaseId !== this.leaseId)
      return;
    unlinkSync(this.path);
    fsyncDirectory(dirname(this.path));
  }

  private beat(): void {
    if (this.closed || this.lost) return;
    let observed: ObservedLease | undefined;
    try {
      observed = readLease(this.path);
    } catch {
      this.countFailedBeat();
      return;
    }
    if (observed === undefined) {
      this.markLost(LEASE_LOSS_REMOVED);
      return;
    }
    if (observed.record === null) {
      this.countFailedBeat();
      return;
    }
    if (observed.record.leaseId !== this.leaseId) {
      this.markLost(LEASE_LOSS_REPLACED);
      return;
    }
    try {
      const stamp = new Date();
      utimesSync(this.path, stamp, stamp);
    } catch {
      this.countFailedBeat();
      return;
    }
    this.failedBeats = 0;
  }

  /**
   * A single failed beat proves nothing, so the beat is retried. Once the run
   * of failures covers the heartbeat lifetime minus two beats, this process
   * can no longer show a peer that it is alive, so it treats the lease as
   * lost before that peer can take it over.
   */
  private countFailedBeat(): void {
    this.failedBeats += 1;
    if (this.failedBeats < this.failureBudget) return;
    this.markLost(
      `the lease file stayed unverifiable for ${this.failedBeats} consecutive heartbeats`,
    );
  }

  private markLost(reason: string): void {
    if (this.lost) return;
    this.lost = true;
    this.lostReason = reason;
    this.stopHeartbeat();
    const notify = this.onLost;
    this.onLost = undefined;
    if (notify === undefined) return;
    // Dispatched off the current stack so the write that detected this
    // unwinds and throws before shutdown starts tearing the maker down.
    setImmediate(() => {
      notify(reason);
    });
  }

  private stopHeartbeat(): void {
    if (this.heartbeat === undefined) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }
}

function proofObject(raw: unknown, field: string): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error(`${field} is malformed`);
  }
  return raw;
}

function exactProofKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  field: string,
): void {
  const expected = new Set(keys);
  if (
    Object.keys(value).length !== expected.size ||
    Object.keys(value).some((key) => !expected.has(key))
  ) {
    throw new Error(`${field} has unsupported or missing fields`);
  }
}

function proofString(raw: unknown, pattern: RegExp, field: string): string {
  if (typeof raw !== "string" || !pattern.test(raw)) {
    throw new Error(`${field} is malformed`);
  }
  return raw;
}

function proofInteger(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new Error(`${field} is malformed`);
  }
  return raw;
}

function parseIntentAuth(
  raw: unknown,
  field: string,
  maxLifetimeS = 120,
): FillIntentAuthV1 {
  const auth = proofObject(raw, field);
  exactProofKeys(
    auth,
    [
      "version",
      "scheme",
      "issuedAt",
      "expiresAt",
      "nonce",
      "signature",
      "publicKey",
      "descriptor",
    ],
    field,
  );
  if (auth["version"] !== "2") throw new Error(`${field}.version is malformed`);
  const scheme = auth["scheme"];
  if (scheme !== "qrl-sign-message-v2") {
    throw new Error(`${field}.scheme is malformed`);
  }
  const issuedAt = proofInteger(auth["issuedAt"], `${field}.issuedAt`);
  const expiresAt = proofInteger(auth["expiresAt"], `${field}.expiresAt`);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > maxLifetimeS) {
    throw new Error(`${field} lifetime is malformed`);
  }
  return {
    version: "2",
    scheme,
    issuedAt,
    expiresAt,
    nonce: proofString(auth["nonce"], BYTES32_RE, `${field}.nonce`),
    signature: proofString(auth["signature"], HEX_RE, `${field}.signature`),
    publicKey: proofString(auth["publicKey"], HEX_RE, `${field}.publicKey`),
    descriptor: proofString(
      auth["descriptor"],
      DESCRIPTOR_RE,
      `${field}.descriptor`,
    ),
  };
}

function parseMakerAuth(raw: unknown, field: string): MakerOrderAuthV1 {
  const value = proofObject(raw, field);
  exactProofKeys(
    value,
    [
      "version",
      "scheme",
      "issuedAt",
      "expiresAt",
      "nonce",
      "makerTokenCommitment",
      "shareTokenCommitment",
      "signature",
      "publicKey",
      "descriptor",
    ],
    field,
  );
  const auth = parseIntentAuth(
    {
      version: value["version"],
      scheme: value["scheme"],
      issuedAt: value["issuedAt"],
      expiresAt: value["expiresAt"],
      nonce: value["nonce"],
      signature: value["signature"],
      publicKey: value["publicKey"],
      descriptor: value["descriptor"],
    },
    field,
    48 * 3600,
  );
  if (auth.scheme !== "qrl-sign-message-v2" || auth.descriptor !== "0x010000") {
    throw new Error(`${field} is not a headless maker proof`);
  }
  return {
    ...auth,
    scheme: "qrl-sign-message-v2",
    descriptor: "0x010000",
    makerTokenCommitment: proofString(
      value["makerTokenCommitment"],
      BYTES32_RE,
      `${field}.makerTokenCommitment`,
    ),
    shareTokenCommitment: proofString(
      value["shareTokenCommitment"],
      BYTES32_RE,
      `${field}.shareTokenCommitment`,
    ),
  };
}

function verifyMakerProof(
  signer: string,
  auth: ProtocolAuthV1,
  payload: ReturnType<typeof buildOrderV1Payload>,
  field: string,
): void {
  if (!verifyOfficialV1Proof(signer, auth, payload)) {
    throw new Error(`${field} signature is malformed`);
  }
}

function parseTerminalMakerAuth(raw: unknown, field: string): ProtocolAuthV1 {
  const auth = parseIntentAuth(raw, field, 48 * 3600);
  if (auth.scheme !== "qrl-sign-message-v2" || auth.descriptor !== "0x010000") {
    throw new Error(`${field} is not a headless maker proof`);
  }
  return auth;
}

function parseCanonicalOrder(
  raw: unknown,
  field: string,
): CanonicalOrderV1Body {
  const order = proofObject(raw, field);
  const allowed = new Set([
    "direction",
    "asset",
    "fromAmount",
    "toAmount",
    "makerEthAccount",
    "makerQrlAccount",
    "visibility",
    "allowedTakerEth",
    "allowedTakerQrl",
    "prelock",
  ]);
  if (Object.keys(order).some((key) => !allowed.has(key))) {
    throw new Error(`${field} has unsupported fields`);
  }
  const direction = order["direction"];
  if (direction !== "eth->qrl" && direction !== "qrl->eth") {
    throw new Error(`${field}.direction is malformed`);
  }
  const asset = order["asset"];
  if (typeof asset !== "string" || !isAssetSymbol(asset)) {
    throw new Error(`${field}.asset is malformed`);
  }
  const visibility = order["visibility"];
  if (visibility !== "public" && visibility !== "private") {
    throw new Error(`${field}.visibility is malformed`);
  }
  const allowedTakerEth = order["allowedTakerEth"];
  const allowedTakerQrl = order["allowedTakerQrl"];
  if (
    visibility === "public" &&
    (allowedTakerEth !== undefined || allowedTakerQrl !== undefined)
  ) {
    throw new Error(`${field} public order cannot restrict the taker`);
  }
  let prelock: CanonicalOrderV1Body["prelock"];
  if (order["prelock"] !== undefined) {
    const rawPrelock = proofObject(order["prelock"], `${field}.prelock`);
    exactProofKeys(
      rawPrelock,
      ["hashlock", "initiatorTimeout"],
      `${field}.prelock`,
    );
    prelock = {
      hashlock: proofString(
        rawPrelock["hashlock"],
        BYTES32_RE,
        `${field}.prelock.hashlock`,
      ),
      initiatorTimeout: proofInteger(
        rawPrelock["initiatorTimeout"],
        `${field}.prelock.initiatorTimeout`,
      ),
    };
  }
  return {
    direction,
    asset,
    fromAmount: proofString(
      order["fromAmount"],
      AMOUNT_RE,
      `${field}.fromAmount`,
    ),
    toAmount: proofString(order["toAmount"], AMOUNT_RE, `${field}.toAmount`),
    makerEthAccount: proofString(
      order["makerEthAccount"],
      ETH_ADDRESS_RE,
      `${field}.makerEthAccount`,
    ),
    makerQrlAccount: proofString(
      order["makerQrlAccount"],
      QRL_ADDRESS_RE,
      `${field}.makerQrlAccount`,
    ),
    visibility,
    ...(allowedTakerEth === undefined
      ? {}
      : {
          allowedTakerEth: proofString(
            allowedTakerEth,
            ETH_ADDRESS_RE,
            `${field}.allowedTakerEth`,
          ),
        }),
    ...(allowedTakerQrl === undefined
      ? {}
      : {
          allowedTakerQrl: proofString(
            allowedTakerQrl,
            QRL_ADDRESS_RE,
            `${field}.allowedTakerQrl`,
          ),
        }),
    ...(prelock === undefined ? {} : { prelock }),
  };
}

function parseIntentBody(raw: unknown, field: string): FillIntentV1Body {
  const intent = proofObject(raw, field);
  exactProofKeys(
    intent,
    ["orderDigest", "takerEthAccount", "takerQrlAccount", "releaseCommitment"],
    field,
  );
  return {
    orderDigest: proofString(
      intent["orderDigest"],
      BYTES32_RE,
      `${field}.orderDigest`,
    ),
    takerEthAccount: proofString(
      intent["takerEthAccount"],
      ETH_ADDRESS_RE,
      `${field}.takerEthAccount`,
    ),
    takerQrlAccount: proofString(
      intent["takerQrlAccount"],
      QRL_ADDRESS_RE,
      `${field}.takerQrlAccount`,
    ),
    releaseCommitment: proofString(
      intent["releaseCommitment"],
      BYTES32_RE,
      `${field}.releaseCommitment`,
    ),
  };
}

function parseSelectedIntent(
  raw: unknown,
  field: string,
  orderDigest: string,
  orderAuth: MakerOrderAuthV1,
): SelectedFillIntentV1 {
  const selected = proofObject(raw, field);
  exactProofKeys(
    selected,
    ["intentDigest", "intent", "auth", "receivedAt"],
    field,
  );
  const intent = parseIntentBody(selected["intent"], `${field}.intent`);
  const auth = parseIntentAuth(selected["auth"], `${field}.auth`);
  const intentDigest = proofString(
    selected["intentDigest"],
    BYTES32_RE,
    `${field}.intentDigest`,
  );
  if (intent.orderDigest !== orderDigest)
    throw new Error(`${field} references another order`);
  if (computeFillIntentDigest(intent, auth) !== intentDigest) {
    throw new Error(`${field} digest is malformed`);
  }
  if (
    !verifyFillIntentV1(intent, auth, orderDigest, {
      now: auth.issuedAt,
      orderIssuedAt: orderAuth.issuedAt,
      orderExpiresAt: orderAuth.expiresAt,
    })
  ) {
    throw new Error(`${field} signature is malformed`);
  }
  return {
    intentDigest,
    intent,
    auth,
    receivedAt: proofInteger(selected["receivedAt"], `${field}.receivedAt`),
  };
}

const TX_HASH_RE = /^0x[0-9a-f]{128}$/;

function parseIntentWindow(raw: unknown, field: string): FillIntentWindowV1 {
  const terms = proofObject(raw, field);
  exactProofKeys(terms, ["issuedAt", "expiresAt", "nonce"], field);
  const { issuedAt: rawIssuedAt, expiresAt: rawExpiresAt, nonce } = terms;
  const issuedAt = proofInteger(rawIssuedAt, `${field}.issuedAt`);
  const expiresAt = proofInteger(rawExpiresAt, `${field}.expiresAt`);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 120) {
    throw new Error(`${field} lifetime is malformed`);
  }
  return {
    issuedAt,
    expiresAt,
    nonce: proofString(nonce, BYTES32_RE, `${field}.nonce`),
  };
}

/** A request read from the OrderRegistry and selected for this order. It is
 *  re-checked on every load with the rules applied when it was selected. */
function parseRegistryIntent(
  raw: unknown,
  field: string,
  orderDigest: string,
  orderAuth: MakerOrderAuthV1,
): RegistryIntentV1 {
  const selected = proofObject(raw, field);
  exactProofKeys(
    selected,
    [
      "intentDigest",
      "intent",
      "terms",
      "block",
      "logIndex",
      "txHash",
      "receivedAt",
    ],
    field,
  );
  const {
    intent: rawIntent,
    terms: rawTerms,
    intentDigest: rawDigest,
    block,
    logIndex,
    txHash,
    receivedAt,
  } = selected;
  const intent = parseIntentBody(rawIntent, `${field}.intent`);
  const terms = parseIntentWindow(rawTerms, `${field}.terms`);
  const intentDigest = proofString(
    rawDigest,
    BYTES32_RE,
    `${field}.intentDigest`,
  );
  if (intent.orderDigest !== orderDigest)
    throw new Error(`${field} references another order`);
  if (computeFillIntentDigest(intent, terms) !== intentDigest) {
    throw new Error(`${field} digest is malformed`);
  }
  if (
    !verifyRegistryFillIntentV1(intent, terms, orderDigest, {
      now: terms.issuedAt,
      orderIssuedAt: orderAuth.issuedAt,
      orderExpiresAt: orderAuth.expiresAt,
    })
  ) {
    throw new Error(`${field} is malformed`);
  }
  return {
    intentDigest,
    intent,
    terms,
    block: proofInteger(block, `${field}.block`),
    logIndex: proofInteger(logIndex, `${field}.logIndex`),
    txHash: proofString(txHash, TX_HASH_RE, `${field}.txHash`),
    receivedAt: proofInteger(receivedAt, `${field}.receivedAt`),
  };
}

/** The proposal a fill answers, from the book or from the OrderRegistry. */
interface AnsweredIntent {
  intentDigest: string;
  intent: FillIntentV1Body;
  window: { issuedAt: number; expiresAt: number };
}

function parseFillProof(
  raw: unknown,
  field: string,
  order: CanonicalOrderV1Body,
  orderAuth: MakerOrderAuthV1,
  selected: AnsweredIntent,
  makerQrlAccount: string,
): SignedFillV1 {
  const wrapper = proofObject(raw, field);
  exactProofKeys(wrapper, ["fill", "auth"], field);
  const fillRow = proofObject(wrapper["fill"], `${field}.fill`);
  exactProofKeys(
    fillRow,
    [
      "orderDigest",
      "intentDigest",
      "takerEthAccount",
      "takerQrlAccount",
      "releaseCommitment",
      "hashlock",
      "initiatorTimeout",
      "responderTimeout",
    ],
    `${field}.fill`,
  );
  const fill = {
    orderDigest: proofString(
      fillRow["orderDigest"],
      BYTES32_RE,
      `${field}.fill.orderDigest`,
    ),
    intentDigest: proofString(
      fillRow["intentDigest"],
      BYTES32_RE,
      `${field}.fill.intentDigest`,
    ),
    takerEthAccount: proofString(
      fillRow["takerEthAccount"],
      ETH_ADDRESS_RE,
      `${field}.fill.takerEthAccount`,
    ),
    takerQrlAccount: proofString(
      fillRow["takerQrlAccount"],
      QRL_ADDRESS_RE,
      `${field}.fill.takerQrlAccount`,
    ),
    releaseCommitment: proofString(
      fillRow["releaseCommitment"],
      BYTES32_RE,
      `${field}.fill.releaseCommitment`,
    ),
    hashlock: proofString(
      fillRow["hashlock"],
      BYTES32_RE,
      `${field}.fill.hashlock`,
    ),
    initiatorTimeout: proofInteger(
      fillRow["initiatorTimeout"],
      `${field}.fill.initiatorTimeout`,
    ),
    responderTimeout: proofInteger(
      fillRow["responderTimeout"],
      `${field}.fill.responderTimeout`,
    ),
  };
  const auth = parseTerminalMakerAuth(wrapper["auth"], `${field}.auth`);
  computeFillDigest(fill, orderAuth, auth);
  verifyMakerProof(
    makerQrlAccount,
    auth,
    buildFillV1Payload(fill, orderAuth, auth),
    `${field}.auth`,
  );
  if (
    fill.orderDigest !== selected.intent.orderDigest ||
    fill.intentDigest !== selected.intentDigest ||
    fill.takerEthAccount !== selected.intent.takerEthAccount ||
    fill.takerQrlAccount !== selected.intent.takerQrlAccount ||
    fill.releaseCommitment !== selected.intent.releaseCommitment
  ) {
    throw new Error(`${field} does not select the persisted intent`);
  }
  if (fill.hashlock === `0x${"00".repeat(32)}`) {
    throw new Error(`${field} hashlock is zero`);
  }
  if (
    auth.scheme !== orderAuth.scheme ||
    auth.publicKey !== orderAuth.publicKey ||
    auth.descriptor !== orderAuth.descriptor ||
    auth.issuedAt < selected.window.issuedAt ||
    auth.issuedAt >= selected.window.expiresAt ||
    auth.expiresAt > orderAuth.expiresAt ||
    auth.expiresAt - auth.issuedAt < 60 ||
    auth.expiresAt - auth.issuedAt > 900 ||
    fill.responderTimeout - auth.expiresAt <= 600
  ) {
    throw new Error(`${field} maker authorization is malformed`);
  }
  const initiatorWindow = fill.initiatorTimeout - auth.issuedAt;
  const responderWindow = fill.responderTimeout - auth.issuedAt;
  if (
    responderWindow <= 0 ||
    initiatorWindow < responderWindow ||
    responderWindow > Math.floor(initiatorWindow / 2) ||
    responderWindow > 2 * 60 * 60 ||
    (order.prelock === undefined && initiatorWindow > 4 * 60 * 60)
  ) {
    throw new Error(`${field} timeout window is malformed`);
  }
  if (
    order.prelock !== undefined &&
    (fill.hashlock !== order.prelock.hashlock ||
      fill.initiatorTimeout !== order.prelock.initiatorTimeout)
  ) {
    throw new Error(`${field} does not match the signed prelock`);
  }
  return { fill, auth };
}

function parseCancelProof(
  raw: unknown,
  field: string,
  orderDigest: string,
  orderAuth: MakerOrderAuthV1,
  makerQrlAccount: string,
): SignedCancelV1 {
  const wrapper = proofObject(raw, field);
  exactProofKeys(wrapper, ["cancel", "auth"], field);
  const cancelRow = proofObject(wrapper["cancel"], `${field}.cancel`);
  exactProofKeys(cancelRow, ["orderDigest", "reasonCode"], `${field}.cancel`);
  const reasonCode = proofInteger(
    cancelRow["reasonCode"],
    `${field}.cancel.reasonCode`,
  );
  if (reasonCode > 255)
    throw new Error(`${field}.cancel.reasonCode is malformed`);
  const cancel = {
    orderDigest: proofString(
      cancelRow["orderDigest"],
      BYTES32_RE,
      `${field}.cancel.orderDigest`,
    ),
    reasonCode,
  };
  const auth = parseTerminalMakerAuth(wrapper["auth"], `${field}.auth`);
  computeCancelDigest(cancel, orderAuth, auth);
  verifyMakerProof(
    makerQrlAccount,
    auth,
    buildCancelV1Payload(cancel, orderAuth, auth),
    `${field}.auth`,
  );
  if (
    cancel.orderDigest !== orderDigest ||
    auth.scheme !== orderAuth.scheme ||
    auth.publicKey !== orderAuth.publicKey ||
    auth.descriptor !== orderAuth.descriptor ||
    auth.expiresAt !== orderAuth.expiresAt
  ) {
    throw new Error(`${field} maker authorization is malformed`);
  }
  return { cancel, auth };
}

function parseRequestInfo(
  raw: unknown,
  field: string,
): ManagedRequestV1 | undefined {
  if (raw === undefined || raw === null) return undefined;
  const info = proofObject(raw, field);
  const { releaseSeenAt, ...fixed } = info;
  exactProofKeys(
    fixed,
    [
      "version",
      "requestDigest",
      "shareToken",
      "quoteDigest",
      "sponsored",
      "assetUnits",
    ],
    field,
  );
  if (
    releaseSeenAt !== undefined &&
    (typeof releaseSeenAt !== "number" ||
      !Number.isSafeInteger(releaseSeenAt) ||
      releaseSeenAt < 0)
  ) {
    throw new Error(`${field}.releaseSeenAt is malformed`);
  }
  if (info.version !== 1) throw new Error(`${field}.version is malformed`);
  if (typeof info.sponsored !== "boolean") {
    throw new Error(`${field}.sponsored is malformed`);
  }
  return {
    version: 1,
    requestDigest: proofString(
      info.requestDigest,
      BYTES32_RE,
      `${field}.requestDigest`,
    ),
    shareToken: proofString(
      info.shareToken,
      /^[0-9a-f]{64}$/,
      `${field}.shareToken`,
    ),
    quoteDigest: proofString(
      info.quoteDigest,
      BYTES32_RE,
      `${field}.quoteDigest`,
    ),
    sponsored: info.sponsored,
    assetUnits: proofString(info.assetUnits, AMOUNT_RE, `${field}.assetUnits`),
    ...(releaseSeenAt === undefined ? {} : { releaseSeenAt }),
  };
}

function parseProtocol(
  raw: unknown,
  order: PersistedOrder,
  mode: StateMode,
  request: ManagedRequestV1 | undefined,
): ManagedProtocolV1 | undefined {
  if (raw === undefined || raw === null) {
    if (request !== undefined) {
      throw new Error(`order ${order.id} request state has no protocol state`);
    }
    return undefined;
  }
  const field = `order ${order.id} protocol state`;
  const protocol = proofObject(raw, field);
  const allowed = new Set([
    "version",
    "orderDigest",
    "order",
    "orderAuth",
    "fillAcknowledged",
    "releaseObserved",
    "selectedIntent",
    "registryIntent",
    "fillProof",
    "cancelProof",
  ]);
  if (Object.keys(protocol).some((key) => !allowed.has(key))) {
    throw new Error(`${field} has unsupported fields`);
  }
  if (protocol["version"] !== 2)
    throw new Error(`${field}.version is malformed`);
  if (
    protocol["fillAcknowledged"] !== undefined &&
    typeof protocol["fillAcknowledged"] !== "boolean"
  ) {
    throw new Error(`${field}.fillAcknowledged is malformed`);
  }
  if (
    protocol["releaseObserved"] !== undefined &&
    typeof protocol["releaseObserved"] !== "boolean"
  ) {
    throw new Error(`${field}.releaseObserved is malformed`);
  }
  const fillAcknowledged = protocol["fillAcknowledged"] === true;
  const releaseObserved = protocol["releaseObserved"] === true;
  const orderBody = parseCanonicalOrder(protocol["order"], `${field}.order`);
  const restricted = mode === "request";
  if (restricted) {
    // A request maker's file holds only the private, taker-restricted orders
    // it signed for a swap request.
    if (!isRestricted(orderBody) || request === undefined) {
      throw new Error(
        `${field} is not a request order and does not belong in a request maker's state`,
      );
    }
  } else if (orderBody.visibility !== "public" || request !== undefined) {
    throw new Error(
      `${field} is private and unsupported by the headless market maker`,
    );
  }
  const orderAuth = parseMakerAuth(protocol["orderAuth"], `${field}.orderAuth`);
  if (
    orderAuth.makerTokenCommitment === EMPTY_CAPABILITY_COMMITMENT ||
    (request === undefined
      ? orderAuth.shareTokenCommitment !== EMPTY_CAPABILITY_COMMITMENT
      : orderAuth.shareTokenCommitment !==
        capabilityCommitment(SHARE_CAPABILITY_DOMAIN, request.shareToken))
  ) {
    throw new Error(`${field} capability commitments are malformed`);
  }
  if (
    typeof order.token !== "string" ||
    !/^[0-9a-f]{64}$/.test(order.token) ||
    capabilityCommitment(MAKER_CAPABILITY_DOMAIN, order.token) !==
      orderAuth.makerTokenCommitment
  ) {
    throw new Error(
      `${field} maker capability does not match its signed commitment`,
    );
  }
  if (orderBody.prelock !== undefined) {
    const prelockWindow =
      orderBody.prelock.initiatorTimeout - orderAuth.issuedAt;
    if (
      prelockWindow < 3 * 60 * 60 ||
      prelockWindow > 72 * 60 * 60 ||
      orderAuth.expiresAt > orderBody.prelock.initiatorTimeout
    ) {
      throw new Error(`${field} prelock window is malformed`);
    }
  }
  const orderDigest = proofString(
    protocol["orderDigest"],
    BYTES32_RE,
    `${field}.orderDigest`,
  );
  if (computeOrderDigest(orderBody, orderAuth) !== orderDigest) {
    throw new Error(`${field}.orderDigest is malformed`);
  }
  verifyMakerProof(
    orderBody.makerQrlAccount,
    orderAuth,
    buildOrderV1Payload(orderBody, orderAuth),
    `${field}.orderAuth`,
  );
  if (
    order.id !== deriveOrderV1Id(orderBody.makerQrlAccount, orderAuth.nonce)
  ) {
    throw new Error(`${field} order id is malformed`);
  }
  if (
    order.direction !== orderBody.direction ||
    order.asset !== orderBody.asset ||
    order.fromAmount !== orderBody.fromAmount ||
    order.toAmount !== orderBody.toAmount
  ) {
    throw new Error(`${field} economic projection is malformed`);
  }

  const selectedIntent =
    protocol["selectedIntent"] === undefined ||
    protocol["selectedIntent"] === null
      ? undefined
      : parseSelectedIntent(
          protocol["selectedIntent"],
          `${field}.selectedIntent`,
          orderDigest,
          orderAuth,
        );
  if (
    selectedIntent !== undefined &&
    request !== undefined &&
    (selectedIntent.intent.takerEthAccount !== orderBody.allowedTakerEth ||
      selectedIntent.intent.takerQrlAccount !== orderBody.allowedTakerQrl)
  ) {
    throw new Error(`${field}.selectedIntent is not from an allowed taker`);
  }
  const { registryIntent: rawRegistryIntent } = protocol;
  const registryIntent =
    rawRegistryIntent === undefined || rawRegistryIntent === null
      ? undefined
      : parseRegistryIntent(
          rawRegistryIntent,
          `${field}.registryIntent`,
          orderDigest,
          orderAuth,
        );
  if (
    registryIntent !== undefined &&
    (selectedIntent !== undefined || request !== undefined)
  ) {
    throw new Error(
      `${field}.registryIntent conflicts with a book selection or a request order`,
    );
  }
  const answered: AnsweredIntent | undefined =
    selectedIntent !== undefined
      ? {
          intentDigest: selectedIntent.intentDigest,
          intent: selectedIntent.intent,
          window: selectedIntent.auth,
        }
      : registryIntent !== undefined
        ? {
            intentDigest: registryIntent.intentDigest,
            intent: registryIntent.intent,
            window: registryIntent.terms,
          }
        : undefined;
  const fillProof =
    protocol["fillProof"] === undefined || protocol["fillProof"] === null
      ? undefined
      : answered === undefined
        ? (() => {
            throw new Error(`${field}.fillProof has no selected intent`);
          })()
        : parseFillProof(
            protocol["fillProof"],
            `${field}.fillProof`,
            orderBody,
            orderAuth,
            answered,
            orderBody.makerQrlAccount,
          );
  const cancelProof =
    protocol["cancelProof"] === undefined || protocol["cancelProof"] === null
      ? undefined
      : parseCancelProof(
          protocol["cancelProof"],
          `${field}.cancelProof`,
          orderDigest,
          orderAuth,
          orderBody.makerQrlAccount,
        );
  if (fillProof !== undefined && cancelProof !== undefined) {
    throw new Error(`${field} contains conflicting terminal proofs`);
  }
  if (fillAcknowledged && fillProof === undefined) {
    throw new Error(`${field}.fillAcknowledged has no fill proof`);
  }
  if (releaseObserved && (!fillAcknowledged || fillProof === undefined)) {
    throw new Error(`${field}.releaseObserved has no acknowledged fill proof`);
  }
  if (answered !== undefined) {
    if (
      order.preimage === null ||
      order.hashlock === null ||
      order.initiatorTimeout === null ||
      order.responderTimeout === null ||
      order.takerEthAccount !== answered.intent.takerEthAccount ||
      order.takerQrlAccount !== answered.intent.takerQrlAccount
    ) {
      throw new Error(`${field} selected intent projection is malformed`);
    }
    const preimage = proofString(
      order.preimage,
      BYTES32_RE,
      `${field} preimage`,
    );
    const derivedHashlock = `0x${createHash("sha256")
      .update(Buffer.from(preimage.slice(2), "hex"))
      .digest("hex")}`;
    if (derivedHashlock !== order.hashlock)
      throw new Error(`${field} hashlock is malformed`);
  }
  if (
    fillProof !== undefined &&
    (fillProof.fill.hashlock !== order.hashlock ||
      fillProof.fill.initiatorTimeout !== order.initiatorTimeout ||
      fillProof.fill.responderTimeout !== order.responderTimeout)
  ) {
    throw new Error(`${field} fill projection is malformed`);
  }
  if (cancelProof !== undefined && answered !== undefined) {
    throw new Error(`${field} cancellation follows an intent selection`);
  }
  return {
    version: 2,
    orderDigest,
    order: orderBody,
    orderAuth,
    fillAcknowledged,
    releaseObserved,
    ...(selectedIntent === undefined ? {} : { selectedIntent }),
    ...(registryIntent === undefined ? {} : { registryIntent }),
    ...(fillProof === undefined ? {} : { fillProof }),
    ...(cancelProof === undefined ? {} : { cancelProof }),
  };
}

function parseFillLog(raw: unknown): FillRecord[] {
  if (raw === undefined) return [];
  if (!isArray(raw) || raw.length > MAX_FILL_RECORDS) {
    throw new Error("fill log is malformed");
  }
  return raw.map((item: unknown) => {
    if (
      !isRecord(item) ||
      Object.keys(item).length !== 4 ||
      typeof item.orderId !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.orderId) ||
      typeof item.asset !== "string" ||
      !isAssetSymbol(item.asset) ||
      typeof item.at !== "number" ||
      !Number.isSafeInteger(item.at) ||
      item.at <= 0 ||
      typeof item.assetUnits !== "string" ||
      !AMOUNT_RE.test(item.assetUnits)
    ) {
      throw new Error("fill record is malformed");
    }
    return {
      orderId: item.orderId,
      asset: item.asset,
      at: item.at,
      assetUnits: item.assetUnits,
    };
  });
}

function parseCooldowns(raw: unknown): CooldownRecord[] {
  if (raw === undefined) return [];
  if (!isArray(raw) || raw.length > MAX_COOLDOWN_RECORDS) {
    throw new Error("cooldown list is malformed");
  }
  const seen = new Set<string>();
  return raw.map((item: unknown) => {
    if (
      !isRecord(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.account !== "string" ||
      !/^q[0-9a-f]{128}$/.test(item.account) ||
      seen.has(item.account) ||
      typeof item.until !== "number" ||
      !Number.isSafeInteger(item.until) ||
      item.until <= 0
    ) {
      throw new Error("cooldown record is malformed");
    }
    seen.add(item.account);
    return { account: item.account, until: item.until };
  });
}

const recoveryError = (file: string, reason: string): Error =>
  new Error(
    `state file ${file}: ${reason}; refusing to run or re-lock. The file was left untouched. ` +
      "Use the original chain/HTLC configuration to settle or manually refund its orders",
  );

export class StateFile {
  private orders = new Map<string, ManagedOrder>();
  private admissions = new Map<string, number>();
  private stranded = new Map<string, StrandedCredit>();
  private fillLog: FillRecord[] = [];
  private cooldowns = new Map<string, number>();
  private relistMarks = new Map<string, RelistMark>();
  /** Anything hydration could not read, for the operator. Reported, never
   *  fatal: refusing to start over a reporting record would be worse. */
  readonly warnings: string[] = [];
  private poisoned: Error | null = null;

  constructor(
    private readonly file: string,
    private readonly deployment: DeploymentIdentity,
    private readonly syncDirectory: (
      directory: string,
    ) => void = fsyncDirectory,
    /**
     * Ownership gate for every write. The process lease passes its
     * assertOwned here, so a maker displaced by another container stops
     * writing the state file the new holder now owns.
     */
    private readonly assertOwned: () => void = () => {},
    /** "request" for a request maker. The file then holds only request
     *  orders, and a ladder maker refuses to open it. */
    private readonly mode: StateMode = "ladder",
    /** Seconds; injected so tests can drive the clock. */
    private readonly clock: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    let raw: string | null = null;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      // Only a missing file is a first boot. Any other read failure on a
      // preimage-holding file must not silently start empty: the next
      // persist() would overwrite whatever is on disk.
      if (!hasErrorCode(err, "ENOENT")) throw err;
    }
    if (raw === null) return;

    // The pre-deployment-identity format was a bare order array. An empty
    // array contains no recovery material and can be safely bound in place.
    // A non-empty one may contain locks on any prior HTLC, so never guess.
    const parsed: unknown = JSON.parse(raw);
    if (isArray(parsed)) {
      if (parsed.length > 0) {
        throw recoveryError(
          this.file,
          "non-empty legacy state has no deployment identity",
        );
      }
      this.persist();
      return;
    }
    if (!isRecord(parsed)) {
      throw recoveryError(this.file, "state envelope is malformed");
    }
    const envelope = parsed;
    if (
      (envelope.version !== 1 && envelope.version !== 2) ||
      !isArray(envelope.orders)
    ) {
      throw recoveryError(
        this.file,
        "state envelope version or order list is malformed",
      );
    }
    if (envelope.mode !== undefined && envelope.mode !== "request") {
      throw recoveryError(this.file, "state mode is malformed");
    }
    const fileMode: StateMode =
      envelope.mode === "request" ? "request" : "ladder";
    if (
      fileMode !== this.mode &&
      !(
        fileMode === "ladder" &&
        envelope.orders.length === 0 &&
        (!isArray(envelope.admissions) || envelope.admissions.length === 0) &&
        (!isArray(envelope.strandedCredits) ||
          envelope.strandedCredits.length === 0)
      )
    ) {
      throw recoveryError(
        this.file,
        `state belongs to a ${fileMode} maker and cannot be opened by a ${this.mode} maker`,
      );
    }
    let fileDeployment: DeploymentIdentity;
    try {
      fileDeployment = parseDeploymentIdentity(
        envelope.deployment,
        `state file ${this.file} deployment identity`,
      );
    } catch (err) {
      throw recoveryError(
        this.file,
        err instanceof Error ? err.message : "deployment identity is malformed",
      );
    }
    if (!sameDeployment(fileDeployment, this.deployment)) {
      throw recoveryError(
        this.file,
        `deployment fingerprint ${fileDeployment.configFingerprint} does not match configured ${this.deployment.configFingerprint}`,
      );
    }
    if (envelope.version === 2 || envelope.admissions !== undefined) {
      for (const entry of parseAdmissionRecords(envelope.admissions)) {
        this.admissions.set(entry.id, entry.retainUntil);
      }
    }
    this.fillLog = parseFillLog(envelope.fills);
    for (const entry of parseCooldowns(envelope.cooldown)) {
      this.cooldowns.set(entry.account, entry.until);
    }
    if (this.mode === "ladder") {
      const marks = parseRelistMarks(envelope.relistAfterFill);
      for (const mark of marks.entries)
        this.relistMarks.set(mark.orderId, mark);
      if (marks.dropped > 0) {
        this.warnings.push(
          `dropped ${marks.dropped} unreadable relist-after-fill record(s); those rungs refill with the round`,
        );
      }
    }
    const parsedStranded = parseStrandedCredits(envelope.strandedCredits);
    for (const entry of parsedStranded.entries) {
      this.stranded.set(STRANDED_KEY(entry), entry);
    }
    this.warnings.push(
      ...parsedStranded.dropped.map(
        (reason) => `dropped an unreadable parked-credit record: ${reason}`,
      ),
    );

    // Records carry live preimages, so a state file this build cannot
    // interpret must stop the daemon loudly. Skipping or relabeling one
    // could strand its swap, and a later persist would erase it.
    for (const value of envelope.orders) {
      if (!isRecord(value)) {
        throw recoveryError(this.file, "an order record is malformed");
      }
      if (!isPersistedOrder(value))
        throw recoveryError(this.file, "an order record has malformed fields");
      const order = value;
      if (typeof order.id !== "string" || order.id.length === 0) {
        throw recoveryError(this.file, "an order has no valid id");
      }
      const asset = order.asset ?? "ETH";
      if (!isAssetSymbol(asset)) {
        throw recoveryError(
          this.file,
          `order ${order.id} has unknown asset ${JSON.stringify(order.asset)}`,
        );
      }
      let orderDeployment: DeploymentIdentity;
      try {
        orderDeployment = parseDeploymentIdentity(
          order.deployment,
          `state file ${this.file} order ${order.id} deployment identity`,
        );
      } catch (err) {
        throw recoveryError(
          this.file,
          err instanceof Error
            ? err.message
            : `order ${order.id} deployment identity is malformed`,
        );
      }
      if (
        !sameDeployment(orderDeployment, fileDeployment) ||
        !sameDeployment(orderDeployment, this.deployment)
      ) {
        throw recoveryError(
          this.file,
          `order ${order.id} belongs to another deployment`,
        );
      }
      if (order.token !== null && typeof order.token !== "string") {
        throw recoveryError(
          this.file,
          `order ${order.id} has a malformed maker token`,
        );
      }
      let protocol: ManagedProtocolV1 | undefined;
      let request: ManagedRequestV1 | undefined;
      try {
        request = parseRequestInfo(
          order.request,
          `order ${order.id} request state`,
        );
        protocol = parseProtocol(
          order.protocol,
          { ...order, asset },
          this.mode,
          request,
        );
      } catch (err) {
        throw recoveryError(
          this.file,
          err instanceof Error
            ? err.message
            : `order ${order.id} protocol state is malformed`,
        );
      }
      if (protocol === undefined && order.token === null) {
        throw recoveryError(
          this.file,
          `legacy order ${order.id} has no maker token`,
        );
      }
      // These fields arrived before deployment binding. They remain
      // defaultable inside a correctly bound envelope so in-flight swaps
      // from that same deployment continue settling after an upgrade.
      const {
        protocol: _rawProtocol,
        request: _rawRequest,
        ...persisted
      } = order;
      const managed: ManagedOrder = {
        ...persisted,
        level: order.level ?? 0,
        quotedMidMilli: order.quotedMidMilli ?? null,
        announcedAt: order.announcedAt ?? null,
        sponsorSentAt: order.sponsorSentAt ?? null,
        // HTLCv3 credit markers. Records written before payout credits
        // existed default to "never attempted", which is correct: they were
        // created against a contract that could not defer a payout.
        withdrawSentAt: order.withdrawSentAt ?? null,
        pushSentAt: order.pushSentAt ?? null,
        withdrawAttempts: order.withdrawAttempts ?? 0,
        pushAttempts: order.pushAttempts ?? 0,
        asset,
        deployment: orderDeployment,
        ...(protocol === undefined ? {} : { protocol }),
        ...(request === undefined ? {} : { request }),
      };
      this.orders.set(order.id, managed);
      this.rememberAdmission(managed);
    }
  }

  all(): ManagedOrder[] {
    this.assertHealthy();
    return [...this.orders.values()].map((order) => structuredClone(order));
  }

  retainedAdmissionCount(now: number): number {
    this.assertHealthy();
    return [...this.admissions.values()].filter((until) => until > now).length;
  }

  /**
   * Remember a credit the maker stopped trying to move. Keyed on the ledger
   * entry, so two orders that park the same (leg, token, account) balance are
   * one entry: that balance is one thing an operator collects once.
   */
  recordStrandedCredit(entry: StrandedCredit): void {
    this.assertHealthy();
    const key = STRANDED_KEY(entry);
    if (this.stranded.has(key)) return;
    this.stranded.set(key, entry);
    this.persist();
  }

  /** Every credit still parked, of either owner. Survives the retirement of
   *  the order that created it, which is the whole point: the order goes so it
   *  stops holding a listing slot, and the money stays in the contract. */
  strandedCredits(): StrandedCredit[] {
    this.assertHealthy();
    return [...this.stranded.values()].map((entry) => ({ ...entry }));
  }

  /** Parked credits this maker owns. Collectable, so these gate a drain. */
  ownStrandedCredits(): StrandedCredit[] {
    return this.strandedCredits().filter((entry) => entry.owner === "maker");
  }

  /** Parked courtesy pushes to a counterparty. If that address can never
   *  receive, no action by anyone clears one, so these are reported and never
   *  gate a drain; an operator dismisses them. */
  counterpartyStrandedCredits(): StrandedCredit[] {
    return this.strandedCredits().filter(
      (entry) => entry.owner === "counterparty",
    );
  }

  /**
   * Forget a counterparty-owned parked credit on an operator's say-so. Only
   * that kind: a maker-owned credit is this maker's own money and dismissing
   * it would erase the only record of where it is, so it has to be collected.
   * Returns the entry that was removed, for the caller to log.
   */
  dismissCounterpartyCredit(key: string): StrandedCredit | null {
    this.assertHealthy();
    const entry = this.stranded.get(key);
    if (entry === undefined || entry.owner !== "counterparty") return null;
    this.stranded.delete(key);
    this.persist();
    return { ...entry };
  }

  /** The key an entry is stored under, which is the ledger entry it moves. */
  static strandedKey(entry: {
    leg: string;
    token: string;
    account: string;
  }): string {
    return STRANDED_KEY(entry);
  }

  /** Drop a parked entry once its ledger balance reads zero, whether the
   *  operator collected it by hand or the token started cooperating. */
  clearStrandedCredit(entry: {
    leg: string;
    token: string;
    account: string;
  }): boolean {
    this.assertHealthy();
    const key = STRANDED_KEY(entry);
    if (!this.stranded.delete(key)) return false;
    this.persist();
    return true;
  }

  private rememberAdmission(order: ManagedOrder): void {
    const now = this.clock();
    for (const [id, until] of this.admissions) {
      if (until <= now) this.admissions.delete(id);
    }
    const until = orderRetentionUntil(order, now);
    if (until !== null) {
      this.admissions.set(
        order.id,
        Math.max(this.admissions.get(order.id) ?? 0, until),
      );
    }
  }

  /** True while the id names a stored order or one the admission history
   *  still retains. A request whose derived id is known is never answered
   *  again, so one id never carries two signed bodies. */
  knows(id: string, now: number): boolean {
    this.assertHealthy();
    return this.orders.has(id) || (this.admissions.get(id) ?? 0) > now;
  }

  /** The fills still inside the budget window, oldest first. */
  fills(): FillRecord[] {
    this.assertHealthy();
    return this.liveFills();
  }

  /** Taker accounts under cooldown right now. */
  cooldownAccounts(now: number): Set<string> {
    this.assertHealthy();
    return new Set(
      [...this.cooldowns.entries()]
        .filter(([, until]) => until > now)
        .map(([account]) => account),
    );
  }

  /** Refuse a taker account until `until`. Bounded: the entry that expires
   *  first leaves when the list is full. */
  addCooldown(account: string, until: number): void {
    this.assertHealthy();
    const key = account.toLowerCase();
    const previous = this.cooldowns.get(key);
    this.cooldowns.set(key, Math.max(previous ?? 0, until));
    this.trimCooldowns();
    try {
      this.persist();
    } catch (err) {
      if (this.poisoned === null) {
        if (previous === undefined) this.cooldowns.delete(key);
        else this.cooldowns.set(key, previous);
      }
      throw err;
    }
  }

  /** A taker released a filled take before this maker locked: refuse the
   *  account until `until` and drop that order's fill from the budget log, in
   *  ONE commit. */
  addEarlyReleaseCooldown(
    account: string,
    until: number,
    orderId: string,
  ): void {
    this.assertHealthy();
    const key = account.toLowerCase();
    const previous = this.cooldowns.get(key);
    const previousLog = this.fillLog;
    this.cooldowns.set(key, Math.max(previous ?? 0, until));
    this.fillLog = this.fillLog.filter((entry) => entry.orderId !== orderId);
    this.trimCooldowns();
    try {
      this.persist();
    } catch (err) {
      if (this.poisoned === null) {
        if (previous === undefined) this.cooldowns.delete(key);
        else this.cooldowns.set(key, previous);
        this.fillLog = previousLog;
      }
      throw err;
    }
  }

  /** Store the order together with its fill in ONE commit, so the budgets
   *  never lag the proof that spends them. */
  upsertFilled(order: ManagedOrder, fill: FillRecord): void {
    this.assertHealthy();
    const previousLog = this.fillLog;
    this.fillLog = [
      ...this.fillLog.filter((entry) => entry.orderId !== fill.orderId),
      fill,
    ];
    try {
      this.upsert(order);
    } catch (err) {
      if (this.poisoned === null) this.fillLog = previousLog;
      throw err;
    }
  }

  /** Ladder listings vacated by a fill and not yet replaced. */
  relistAfterFill(): RelistMark[] {
    this.assertHealthy();
    return [...this.relistMarks.values()].map((mark) => ({ ...mark }));
  }

  /** Persist an order's fill proof together with the mark that brings its
   *  rung back at the paced rate: one write, so a restart sees both or
   *  neither. */
  upsertTaken(order: ManagedOrder, mark: RelistMark): void {
    this.assertHealthy();
    const had = this.relistMarks.get(mark.orderId);
    if (had === undefined && this.relistMarks.size >= MAX_RELIST_MARKS) {
      // Bounded: past the cap a rung refills with the round.
      this.upsert(order);
      return;
    }
    this.relistMarks.set(mark.orderId, { ...mark });
    try {
      this.upsert(order);
    } catch (err) {
      if (this.poisoned === null) {
        if (had === undefined) this.relistMarks.delete(mark.orderId);
        else this.relistMarks.set(mark.orderId, had);
      }
      throw err;
    }
  }

  /** Persist the listing that replaces a taken one together with the
   *  removal of that one's mark. */
  upsertRelisted(order: ManagedOrder, markOrderId: string): void {
    this.assertHealthy();
    const had = this.relistMarks.get(markOrderId);
    this.relistMarks.delete(markOrderId);
    try {
      this.upsert(order);
    } catch (err) {
      if (this.poisoned === null && had !== undefined) {
        this.relistMarks.set(markOrderId, had);
      }
      throw err;
    }
  }

  /** Forget marks whose rung no longer waits for them. */
  dropRelistMarks(orderIds: readonly string[]): void {
    this.assertHealthy();
    const removed: RelistMark[] = [];
    for (const id of orderIds) {
      const mark = this.relistMarks.get(id);
      if (mark === undefined) continue;
      removed.push(mark);
      this.relistMarks.delete(id);
    }
    if (removed.length === 0) return;
    try {
      this.persist();
    } catch (err) {
      if (this.poisoned === null) {
        for (const mark of removed) this.relistMarks.set(mark.orderId, mark);
      }
      throw err;
    }
  }

  private liveFills(): FillRecord[] {
    const floor = this.clock() - FILL_LOG_WINDOW_S;
    return this.fillLog
      .filter((entry) => entry.at > floor)
      .slice(-MAX_FILL_RECORDS);
  }

  private liveCooldowns(): CooldownRecord[] {
    const now = this.clock();
    return [...this.cooldowns.entries()]
      .filter(([, until]) => until > now)
      .map(([account, until]) => ({ account, until }));
  }

  private trimCooldowns(): void {
    const now = this.clock();
    for (const [account, until] of this.cooldowns) {
      if (until <= now) this.cooldowns.delete(account);
    }
    while (this.cooldowns.size > MAX_COOLDOWN_RECORDS) {
      let oldest: string | undefined;
      for (const [account, until] of this.cooldowns) {
        if (oldest === undefined || until < (this.cooldowns.get(oldest) ?? 0))
          oldest = account;
      }
      if (oldest === undefined) break;
      this.cooldowns.delete(oldest);
    }
  }

  upsert(order: ManagedOrder): void {
    this.assertHealthy();
    if (!sameDeployment(order.deployment, this.deployment)) {
      throw recoveryError(
        this.file,
        `order ${order.id} belongs to another deployment`,
      );
    }
    const previous = this.orders.get(order.id);
    const previousAdmission = this.admissions.get(order.id);
    this.orders.set(order.id, structuredClone(order));
    this.rememberAdmission(order);
    try {
      this.persist();
    } catch (err) {
      if (this.poisoned === null) {
        if (previous === undefined) this.orders.delete(order.id);
        else this.orders.set(order.id, previous);
        if (previousAdmission === undefined) this.admissions.delete(order.id);
        else this.admissions.set(order.id, previousAdmission);
      }
      throw err;
    }
  }

  delete(id: string): void {
    this.assertHealthy();
    const previous = this.orders.get(id);
    this.orders.delete(id);
    try {
      this.persist();
    } catch (err) {
      if (this.poisoned === null && previous !== undefined)
        this.orders.set(id, previous);
      throw err;
    }
  }

  private assertHealthy(): void {
    if (this.poisoned !== null) throw this.poisoned;
  }

  private persist(): void {
    // This is the only path that touches the state file, so one check here
    // blocks every write a displaced process could still attempt.
    this.assertOwned();
    const directory = dirname(this.file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const tmp = join(
      directory,
      `.state.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const envelope: StateEnvelope = {
      version: 2,
      deployment: this.deployment,
      orders: this.all(),
      admissions: [...this.admissions.entries()]
        .filter(([, until]) => until > this.clock())
        .map(([id, retainUntil]) => ({ id, retainUntil })),
      strandedCredits: [...this.stranded.values()],
      ...(this.mode === "request"
        ? {
            mode: "request" as const,
            fills: this.liveFills(),
            cooldown: this.liveCooldowns(),
          }
        : {}),
      ...(this.relistMarks.size > 0
        ? { relistAfterFill: [...this.relistMarks.values()] }
        : {}),
    };
    let fileDescriptor: number | undefined;
    let renamed = false;
    try {
      fileDescriptor = openSync(tmp, "wx", 0o600);
      fchmodSync(fileDescriptor, 0o600);
      writeFileSync(fileDescriptor, JSON.stringify(envelope), "utf8");
      fsyncSync(fileDescriptor);
      closeSync(fileDescriptor);
      fileDescriptor = undefined;
      renameSync(tmp, this.file);
      renamed = true;
      this.syncDirectory(directory);
    } catch (error) {
      if (fileDescriptor !== undefined) {
        try {
          closeSync(fileDescriptor);
        } catch {
          // Preserve the original persistence failure.
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // The rename may already have consumed the temporary file.
      }
      if (renamed) {
        this.poisoned = new StateFilePoisonedError(
          `state file ${this.file} reached disk but its directory sync failed; refusing every further state operation until process restart`,
          { cause: error },
        );
        throw this.poisoned;
      }
      throw error;
    }
  }
}
