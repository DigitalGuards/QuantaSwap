import { isRecord, InvalidInputError } from "@/utils/guards";
import { isActiveSwap, isMyOrderRef, isSignedOrderStage, isPrelockStage } from "./storageGuards";
// Local persistence for the in-flight swap. The preimage is safety-critical
// state: losing it after the counterparty locked means waiting out the
// refund path, so it stays in localStorage until the swap reaches a
// terminal state on both legs. The taker never holds the preimage.

import {
  DEPLOYMENT_STORAGE_PREFIX,
  PRELOCK_INITIATOR_TIMEOUT_S,
  PRIMARY_ORDERBOOK_ID,
  type LegKey,
} from "../config";
import type { EthAssetSymbol } from "./assetRegistry";
import type { CreateOrderBody, MakerOrderAuthV1 } from "./orderbook";
import type { FillIntentView } from "./orderbookClient";
import type { FillV1Body, SignedCancelV1, SignedFillIntentV1, SignedFillV1 } from "./orderSigning";

export type Direction = "eth->qrl" | "qrl->eth";
export type SwapRole = "maker" | "taker" | "sandbox";
export const TERMS_BINDING_VERSION = 1 as const;

/** Terms already visible on a pre-funded listing when the taker accepts.
 *  They are kept separately from the live swap hashlock so the UI still
 *  waits for the maker's locking announcement while retaining the exact
 *  immutable escrow anchor it approved. */
export interface AcceptedPrelockAnchor {
  hashlock: string;
  initiatorTimeout: number;
}

export interface ActiveSwap {
  role: SwapRole;
  /** Present on order-book swaps created after full local term binding.
   *  Older unmarked records remain readable for refund/release recovery
   *  but cannot start or advance a swap. Sandbox records are exempt. */
  termsBindingVersion?: typeof TERMS_BINDING_VERSION;
  /** Order book id; null in the sandbox. */
  orderId: string | null;
  /** Origin selected for every operation on this order. Records saved
   *  before federation omit it and hydrate to the same-origin primary. */
  bookId?: string;
  /** Portable OrderV1 identity and signed selection artifacts. These are
   *  retained so a refresh resumes the exact proposal and terminal fill. */
  orderDigest?: string;
  releaseSecret?: string;
  intent?: SignedFillIntentV1;
  intentDigest?: string;
  fill?: SignedFillV1;
  fillDigest?: string;
  /** Authorizes the taker's release (walk-away) on the order book; null
   *  for maker/sandbox roles and for swaps stored before it existed. */
  takerToken: string | null;
  /** Share token of a private order: both participants keep it so they
   *  can go on reading the listing (hashlock announce, status polls),
   *  which 404s without it. Absent/null for public orders. */
  shareToken?: string | null;
  /** Maker's perspective: the maker escrows `fromAmount` on the from-chain. */
  direction: Direction;
  /** The asset escrowed on the Ethereum leg. Agreed at take time and
   *  persisted here; counterparty locks are verified against THIS value's
   *  registry address, never against anything book-provided. Swaps stored
   *  before it existed hydrate to "ETH". */
  ethAsset: EthAssetSymbol;
  /** Base units of the initiator (maker) leg's asset, decimal string
   *  (QRL wei for the qrl leg; the ETH-leg asset's base units otherwise). */
  fromAmount: string;
  /** Base units of the responder (taker) leg's asset, decimal string. */
  toAmount: string;
  makerEthAccount: string;
  makerQrlAccount: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  /** Maker/sandbox only. */
  preimage: string | null;
  /** Null on the taker side until the maker announces it. */
  hashlock: string | null;
  initiatorTimeout: number | null;
  responderTimeout: number | null;
  /** The initiator leg was pre-funded with an open-recipient lock at post
   *  time: the maker's match step is assign() instead of a lock, and the
   *  escrow is releasable on demand until then. Absent means classic. */
  prelocked?: boolean;
  /** Taker-side copy of the pre-funded listing's immutable H/T1 terms.
   *  Null/absent for classic swaps and maker records. */
  acceptedPrelock?: AcceptedPrelockAnchor | null;
  /** Present when the take went to the OrderRegistry on the QRL chain. Such
   *  a swap stays on the chain path: it reads the maker's answer from the
   *  chain and never asks the order book about this order. */
  chainTake?: ChainTakeRecord;
  createdAt: number;
}

/** A fill request sent as intent() to the OrderRegistry, saved before the
 *  wallet is asked so a reload goes on waiting for the maker's answer.
 *  Accounts are `Q` plus lowercase hex; hashes and bytes are lowercase 0x
 *  hex. */
export interface ChainTakeRecord {
  /** The registry the request went to. */
  registry: string;
  /** The order as its maker posted it on the chain. */
  maker: string;
  orderId: string;
  orderBytes: string;
  /** The FillIntentV2 bytes this browser built, and their SHA-256. */
  intentBytes: string;
  intentId: string;
  intentIssuedAt: number;
  intentExpiresAt: number;
  /** The secret behind the request's release commitment. */
  releaseSecret: string;
  /** The first block that can hold the maker's answer. */
  fromBlock: number;
  /** The intent() transaction, once the wallet reported its hash. */
  txHash?: string;
  /** The maker's answer once this browser accepted it. */
  fill?: ChainFillRecord;
}

export interface ChainFillRecord {
  bytes: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
}

export const SWAP_STORAGE_KEY = `${DEPLOYMENT_STORAGE_PREFIX}.swap`;
const KEY = SWAP_STORAGE_KEY;
const BOOK_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function persistedBookId(value: unknown): string {
  if (value === undefined) return PRIMARY_ORDERBOOK_ID;
  if (typeof value !== "string" || !BOOK_ID_RE.test(value)) {
    throw new InvalidInputError("Invalid persisted order book identity");
  }
  return value;
}

export const initiatorLeg = (direction: Direction): LegKey =>
  direction === "eth->qrl" ? "eth" : "qrl";
export const responderLeg = (direction: Direction): LegKey =>
  direction === "eth->qrl" ? "qrl" : "eth";

export function hasLegacySwapState(): boolean {
  try {
    return [
      "quantaswap.demo.v1",
      "quantaswap.swap.v2",
      "quantaswap.myorder.v1",
      "quantaswap.signedorderstage.v1",
      "quantaswap.prelockstage.v1",
    ].some((key) => localStorage.getItem(key) !== null);
  } catch {
    return false;
  }
}

export function loadActiveSwap(): ActiveSwap | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const swap: unknown = JSON.parse(raw);
      if (!isRecord(swap)) return null;
      swap.bookId = persistedBookId(swap.bookId);
      // Swaps stored before the taker token existed.
      swap.takerToken ??= null;
      // Swaps stored before the ETH-leg asset existed mean native ETH.
      if (swap.ethAsset === undefined) swap.ethAsset = "ETH";
      return isActiveSwap(swap) ? swap : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveActiveSwap(swap: ActiveSwap): void {
  localStorage.setItem(KEY, JSON.stringify({ ...swap, bookId: persistedBookId(swap.bookId) }));
}

export const hasCurrentTermBinding = (swap: ActiveSwap): boolean =>
  swap.role === "sandbox" || swap.termsBindingVersion === TERMS_BINDING_VERSION;

export function clearActiveSwap(): void {
  localStorage.removeItem(KEY);
}

/** A pre-funded order's escrow anchors, persisted BEFORE the lock
 *  transaction is broadcast: losing the preimage after funds are on-chain
 *  would strand them until T1's permissionless refund. */
export interface PrelockRef {
  hashlock: string;
  preimage: string;
  /** The open lock's fixed on-chain T1 (unix seconds). */
  initiatorTimeout: number;
  /** The leg the escrow sits on (the order's initiator leg). */
  leg: LegKey;
}

/**
 * When a pre-funded escrow's stage was written (unix seconds). The stage
 * fixes T1 as its own time plus PRELOCK_INITIATOR_TIMEOUT_S before the
 * escrow transaction, and T1 travels with every later handle, so every
 * handle can name that time, with or without an order proof. Nothing can
 * credit the escrow earlier, which makes it the bound for a credit log scan.
 *
 * PRELOCK_INITIATOR_TIMEOUT_S has been 48 hours for as long as pre-funded
 * orders have existed. Raising it would move this time later, by the
 * difference, for handles written before the change.
 */
export const prelockStageS = (ref: { initiatorTimeout: number }): number =>
  ref.initiatorTimeout - PRELOCK_INITIATOR_TIMEOUT_S;

/**
 * The earliest time anything could have credited this swap (unix seconds),
 * which bounds its credit log scan. A credit comes from a claim, refund or
 * release made after the swap's record exists. A pre-funded maker record is
 * the exception: it is written at match time, after the escrow, so the
 * escrow's own stage time is used when that is earlier.
 */
export const swapCreditScanSinceS = (
  swap: Pick<ActiveSwap, "createdAt" | "prelocked" | "initiatorTimeout">,
): number =>
  swap.prelocked === true && swap.initiatorTimeout !== null
    ? Math.min(swap.createdAt, prelockStageS({ initiatorTimeout: swap.initiatorTimeout }))
    : swap.createdAt;

/** The maker's open-order handle; the token authorizes cancel + hashlock.
 *  The asset AND both amounts are anchored locally at post time (like the
 *  maker's payout addresses) so a hostile book cannot re-label or resize
 *  the maker's own order at match time. */
export interface MyOrderRef {
  id: string;
  /** Origin that accepted this order. Legacy handles hydrate to primary. */
  bookId?: string;
  /** Portable proof and exact terminal-selection artifacts. A maker saves
   *  the draft before requesting a wallet signature, then saves the signed
   *  fill before submitting it to its selected origin. */
  orderAuth?: MakerOrderAuthV1;
  orderDigest?: string;
  selectedIntent?: FillIntentView;
  fillPreimage?: string;
  fillDraft?: FillV1Body;
  fillRespondBy?: number;
  fill?: SignedFillV1;
  fillDigest?: string;
  cancel?: SignedCancelV1;
  cancelDigest?: string;
  token: string;
  /** Maker-authored direction, anchored locally at post time. Null only
   *  for legacy handles, which may be cancelled/released but must never
   *  start a swap from the order book's copy of the terms. */
  direction: Direction | null;
  asset: EthAssetSymbol;
  /** Base units the maker escrows, decimal string; null only on legacy
   *  handles, which fail closed at matching time. */
  fromAmount: string | null;
  /** Base units the maker expects, decimal string; null only on legacy. */
  toAmount: string | null;
  /** Share token when the order is private (null for public orders):
   *  builds the /o/<id> link and authorizes the maker's own reads. */
  shareToken: string | null;
  /** Pre-funded escrow anchors; null for classic (unfunded) listings. At
   *  match the stored secret and T1 are reused verbatim, never
   *  regenerated (the on-chain lock is immutable). */
  prelock: PrelockRef | null;
}

export const ORDER_STORAGE_KEY = `${DEPLOYMENT_STORAGE_PREFIX}.order`;
const ORDER_KEY = ORDER_STORAGE_KEY;

export function loadMyOrder(): MyOrderRef | null {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    if (!raw) return null;
    const ref: unknown = JSON.parse(raw);
    if (!isRecord(ref)) return null;
    ref.bookId = persistedBookId(ref.bookId);
    // Handles stored before semantic term binding existed may still be
    // used to cancel or release an escrow, but matching fails closed.
    if (ref.direction === undefined) ref.direction = null;
    // Handles stored before the ETH-leg asset existed mean native ETH.
    if (ref.asset === undefined) ref.asset = "ETH";
    // Handles stored before amount anchoring / private orders existed.
    ref.fromAmount ??= null;
    ref.toAmount ??= null;
    ref.shareToken ??= null;
    // Handles stored before pre-funded orders existed.
    ref.prelock ??= null;
    return isMyOrderRef(ref) ? ref : null;
  } catch {
    return null;
  }
}

export function saveMyOrder(ref: MyOrderRef): void {
  localStorage.setItem(ORDER_KEY, JSON.stringify({ ...ref, bookId: persistedBookId(ref.bookId) }));
}

export function clearMyOrder(): void {
  localStorage.removeItem(ORDER_KEY);
}

/** Exact portable create envelope retained until its origin returns the
 *  same authenticated OrderV1. Raw capabilities stay local and are never
 *  exposed by imported public proofs. */
export interface SignedOrderStage {
  order: CreateOrderBody;
  auth: MakerOrderAuthV1;
  makerToken: string;
  shareToken?: string;
  orderDigest: string;
  bookId: string;
  createdAt: number;
}

const SIGNED_ORDER_STAGE_KEY = `${DEPLOYMENT_STORAGE_PREFIX}.signedorderstage`;

export function loadSignedOrderStage(): SignedOrderStage | null {
  try {
    const raw = localStorage.getItem(SIGNED_ORDER_STAGE_KEY);
    if (!raw) return null;
    const stage: unknown = JSON.parse(raw);
    if (!isRecord(stage)) return null;
    stage.bookId = persistedBookId(stage.bookId);
    return isSignedOrderStage(stage) ? stage : null;
  } catch {
    return null;
  }
}

/** Stage once before transport. An exact replay is idempotent; a different
 *  create cannot replace unresolved capabilities from an earlier attempt. */
export function saveSignedOrderStage(stage: SignedOrderStage): void {
  const canonical = JSON.stringify({ ...stage, bookId: persistedBookId(stage.bookId) });
  const existing = localStorage.getItem(SIGNED_ORDER_STAGE_KEY);
  if (existing !== null) {
    if (existing === canonical) return;
    throw new Error("An earlier signed order is still awaiting publication recovery");
  }
  localStorage.setItem(SIGNED_ORDER_STAGE_KEY, canonical);
}

export function clearSignedOrderStage(): void {
  localStorage.removeItem(SIGNED_ORDER_STAGE_KEY);
}

/** Staging record for an in-flight pre-funded post: written before the
 *  escrow transaction, deleted only once the order exists and the handle
 *  above holds the anchors. A crash in between leaves this record + an
 *  on-chain open lock and no order id; the reconcile UI offers finishing
 *  the post or releasing the escrow. Carries the full order terms so a
 *  resumed post is byte-identical to the interrupted one. */
export interface PrelockStage extends PrelockRef {
  direction: Direction;
  asset: EthAssetSymbol;
  fromAmount: string;
  toAmount: string;
  visibility: "public" | "private";
  allowedTakerEth: string | null;
  allowedTakerQrl: string | null;
  createdAt: number;
}

export const PRELOCK_STORAGE_KEY = `${DEPLOYMENT_STORAGE_PREFIX}.prelockstage`;
const STAGE_KEY = PRELOCK_STORAGE_KEY;

export function loadPrelockStage(): PrelockStage | null {
  try {
    const raw = localStorage.getItem(STAGE_KEY);
    if (!raw) return null;
    const stage: unknown = JSON.parse(raw);
    return isPrelockStage(stage) ? stage : null;
  } catch {
    return null;
  }
}

export function savePrelockStage(stage: PrelockStage): void {
  localStorage.setItem(STAGE_KEY, JSON.stringify(stage));
}

export function clearPrelockStage(): void {
  localStorage.removeItem(STAGE_KEY);
}
