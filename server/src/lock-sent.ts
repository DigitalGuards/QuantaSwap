// The maker's broadcast initiator lock, held for the swap page.
//
// A QRL slot is 60 seconds, so for up to a minute after the maker sends its
// lock the taker's page shows nothing of it. The maker reports the transaction
// hash as soon as its node holds the transaction, and the swap page links it
// as a pending transaction until the chain shows the lock. The hash is for
// display: the page still reads the chain before the taker may lock.
//
// Memory only. A report never reaches the orders file, the federation feed,
// /api/status or any order view, and a restart forgets it, which costs the
// link and nothing else. Time comes in as a function, so the table is
// exercised with a hand-moved clock.

import { ApiError } from "./errors.js";
import { isRecord } from "./guards.js";

export type LockLeg = "eth" | "qrl";

export interface LockSentEntry {
  leg: LockLeg;
  txHash: string;
  /** When this book took the report, in seconds on the book's clock. */
  sentAt: number;
}

/** How long a report is served. A lock is mined within minutes, so a report
 *  this old belongs to a lock that never landed. */
export const LOCK_SENT_TTL_S = 6 * 3600;
/** The most reports held at once. The oldest goes first. */
export const MAX_LOCK_SENT_ENTRIES = 512;

/** Lowercase hex only, so one transaction has one spelling. */
const TX_HASH_RE: Readonly<Record<LockLeg, RegExp>> = {
  // Ethereum: Keccak-256.
  eth: /^0x[0-9a-f]{64}$/,
  // QRL: 64 bytes on a network with Keccak-512 transaction hashes, 32 bytes
  // on one from before them.
  qrl: /^0x(?:[0-9a-f]{64}|[0-9a-f]{128})$/,
};

/** `token` is the maker capability, which may ride in the body. */
const REPORT_KEYS: ReadonlySet<string> = new Set(["leg", "txHash", "token"]);

/**
 * The leg and hash of a maker's report. The leg must be the order's initiator
 * leg, the one the maker locks first, and the hash must fit that leg. The
 * caller checks the maker capability. Anything else is a 400.
 */
export function parseLockSentReport(
  body: unknown,
  initiatorLeg: LockLeg,
): { leg: LockLeg; txHash: string } {
  if (!isRecord(body)) throw new ApiError(400, "body must be a JSON object");
  if (Object.keys(body).some((key) => !REPORT_KEYS.has(key))) {
    throw new ApiError(400, "request body has unexpected fields");
  }
  const leg = body.leg;
  if (leg !== "eth" && leg !== "qrl") {
    throw new ApiError(400, "leg must be eth or qrl");
  }
  if (leg !== initiatorLeg) {
    throw new ApiError(400, "leg is not the leg the maker locks first");
  }
  const txHash = body.txHash;
  if (typeof txHash !== "string" || !TX_HASH_RE[leg].test(txHash)) {
    throw new ApiError(
      400,
      "txHash must be a lowercase 0x transaction hash of the leg",
    );
  }
  return { leg, txHash };
}

/**
 * One report per order. A later report replaces the one before and counts as
 * the newest, the same report again keeps its first receive time, a report
 * expires after LOCK_SENT_TTL_S, and past `maxEntries` the oldest goes.
 */
export class LockSentTable {
  private readonly entries = new Map<string, LockSentEntry>();
  private readonly now: () => number;
  private readonly maxEntries: number;

  constructor(options: { now: () => number; maxEntries?: number }) {
    this.now = options.now;
    this.maxEntries = options.maxEntries ?? MAX_LOCK_SENT_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  record(orderId: string, leg: LockLeg, txHash: string): LockSentEntry {
    const now = this.now();
    this.prune(now);
    const held = this.entries.get(orderId);
    if (held?.leg === leg && held.txHash === txHash) {
      return { ...held };
    }
    // Delete first, so a replacement moves to the end of the insertion order.
    this.entries.delete(orderId);
    const entry: LockSentEntry = { leg, txHash, sentAt: now };
    this.entries.set(orderId, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break;
      this.entries.delete(oldest);
    }
    return { ...entry };
  }

  read(orderId: string): LockSentEntry | null {
    const entry = this.entries.get(orderId);
    if (entry === undefined) return null;
    if (this.expired(entry, this.now())) {
      this.entries.delete(orderId);
      return null;
    }
    return { ...entry };
  }

  /** Keep only the reports whose order still waits for its lock. */
  retain(keep: (orderId: string) => boolean): void {
    for (const orderId of this.entries.keys()) {
      if (!keep(orderId)) this.entries.delete(orderId);
    }
  }

  private expired(entry: LockSentEntry, now: number): boolean {
    return now - entry.sentAt >= LOCK_SENT_TTL_S;
  }

  private prune(now: number): void {
    for (const [orderId, entry] of this.entries) {
      if (this.expired(entry, now)) this.entries.delete(orderId);
    }
  }
}
