// Made-to-size quotes and swap requests, held in memory only.
//
// Nothing here reaches the orders file, the federation feed or /api/status: a
// quote lives for at most 120 seconds and a request for 30, so a restart loses
// nothing a maker does not republish within a tick. Time comes in as a
// function, so the tables are exercised with a hand-moved clock.

import { QRL_BOUNDS, requireAsset } from "./assets.js";
import { ApiError } from "./errors.js";
import {
  deriveSwapRequestIds,
  parseSwapRequestV1,
  verifyQuoteV2,
  type ProtocolAuthV1,
  type QuoteV2Body,
  type SwapRequestIds,
  type SwapRequestV1,
} from "./order-signing.js";

/** Distinct signer accounts the quote table holds, reserved ones aside. */
export const MAX_QUOTE_SIGNERS = 16;
/** Distinct signer accounts one source may hold in the quote table. */
export const MAX_QUOTE_SIGNERS_PER_SOURCE = 2;
/** Pending requests the book holds at once. */
export const MAX_PENDING_REQUESTS = 32;
/** A request must be issued this close to the book's clock, in seconds. */
export const REQUEST_CLOCK_SKEW_S = 30;
export const REQUEST_LIMIT_PENDING_PER_SOURCE = 1;
export const REQUEST_LIMIT_PER_10_MINUTES = 6;
export const REQUEST_LIMIT_PER_DAY = 20;
const TEN_MINUTES_S = 600;
const DAY_S = 86_400;
const MAX_TRACKED_SOURCES = 10_000;

export interface QuoteEntry {
  quote: QuoteV2Body;
  auth: ProtocolAuthV1;
  quoteDigest: string;
}

interface StoredQuote extends QuoteEntry {
  expiresAt: number;
}

/** A replaced quote, kept for request matching only, without its proof. */
interface SupersededQuote {
  quote: QuoteV2Body;
  quoteDigest: string;
  expiresAt: number;
}

/** Superseded quotes kept per (signer, asset); the oldest is dropped first. */
export const MAX_SUPERSEDED_PER_ASSET = 24;

interface SignerRecord {
  source: string;
  assets: Map<string, StoredQuote>;
  superseded: Map<string, SupersededQuote[]>;
}

export type QuoteSubmitResult = "stored" | "unchanged";

export interface QuoteTableOptions {
  /** Whole seconds, the book's own clock. */
  now: () => number;
  /** Signer accounts whose quotes bypass the signer bound. */
  reserved?: readonly string[];
}

/** Signed quotes by (signer, asset); the newest issuance wins. */
export class QuoteTable {
  private readonly signers = new Map<string, SignerRecord>();
  /**
   * Highest issuance seen per (signer, asset), kept while any quote of the pair
   * is retained plus 120 s, so a replaced quote cannot be replayed as current.
   */
  private readonly highest = new Map<
    string,
    { issuedAt: number; until: number }
  >();
  private readonly reserved: ReadonlySet<string>;
  private readonly now: () => number;

  constructor(options: QuoteTableOptions) {
    this.now = options.now;
    this.reserved = new Set(options.reserved ?? []);
  }

  private sweep(now: number): void {
    for (const [key, seen] of this.highest) {
      if (seen.until <= now) this.highest.delete(key);
    }
    for (const [signer, record] of this.signers) {
      for (const [asset, stored] of record.assets) {
        if (stored.expiresAt <= now) record.assets.delete(asset);
      }
      for (const [asset, list] of record.superseded) {
        const live = list.filter((entry) => entry.expiresAt > now);
        if (live.length === 0) record.superseded.delete(asset);
        else record.superseded.set(asset, live);
      }
      if (record.assets.size === 0 && record.superseded.size === 0)
        this.signers.delete(signer);
    }
  }

  /**
   * Verifies and stores one quote. The caller names the source it came from so
   * the per-source bound can count signers.
   */
  submit(
    rawQuote: unknown,
    rawAuth: unknown,
    source: string,
  ): QuoteSubmitResult {
    const now = this.now();
    this.sweep(now);
    const verified = verifyQuoteV2(rawQuote, rawAuth, { now });
    const signer = verified.quote.makerQrlAccount;
    const record = this.signers.get(signer);
    const current = record?.assets.get(verified.quote.asset);
    const seenKey = `${signer}|${verified.quote.asset}`;
    if (
      current !== undefined &&
      verified.auth.issuedAt === current.auth.issuedAt &&
      verified.quoteDigest === current.quoteDigest
    ) {
      return "unchanged";
    }
    const seen = this.highest.get(seenKey);
    if (seen !== undefined && verified.auth.issuedAt <= seen.issuedAt) {
      throw new ApiError(409, "a newer quote is already stored");
    }
    if (
      current !== undefined &&
      verified.auth.issuedAt <= current.auth.issuedAt
    ) {
      throw new ApiError(409, "a newer quote is already stored");
    }
    if (record === undefined) {
      let unreservedSigners = 0;
      let fromSource = 0;
      for (const [other, otherRecord] of this.signers) {
        if (!this.reserved.has(other)) unreservedSigners += 1;
        if (otherRecord.source === source) fromSource += 1;
      }
      // A reserved signer skips the table bound only; the per-source bound
      // holds for every signer.
      if (
        !this.reserved.has(signer) &&
        unreservedSigners >= MAX_QUOTE_SIGNERS
      ) {
        throw new ApiError(503, "the quote table is full");
      }
      if (fromSource >= MAX_QUOTE_SIGNERS_PER_SOURCE) {
        throw new ApiError(429, "this source holds too many quote signers");
      }
    }
    const target: SignerRecord = record ?? {
      source,
      assets: new Map<string, StoredQuote>(),
      superseded: new Map<string, SupersededQuote[]>(),
    };
    if (current !== undefined) {
      const kept = target.superseded.get(verified.quote.asset) ?? [];
      kept.push({
        quote: current.quote,
        quoteDigest: current.quoteDigest,
        expiresAt: current.expiresAt,
      });
      while (kept.length > MAX_SUPERSEDED_PER_ASSET) kept.shift();
      target.superseded.set(verified.quote.asset, kept);
    }
    target.assets.set(verified.quote.asset, {
      quote: verified.quote,
      auth: verified.auth,
      quoteDigest: verified.quoteDigest,
      expiresAt: verified.auth.expiresAt,
    });
    this.signers.set(signer, target);
    this.highest.set(seenKey, {
      issuedAt: verified.auth.issuedAt,
      until: Math.max(seen?.until ?? 0, verified.auth.expiresAt + 120),
    });
    return "stored";
  }

  /** Unexpired quotes in a stable order. */
  list(): QuoteEntry[] {
    this.sweep(this.now());
    const entries: QuoteEntry[] = [];
    for (const signer of [...this.signers.keys()].sort()) {
      const record = this.signers.get(signer);
      if (record === undefined) continue;
      for (const asset of [...record.assets.keys()].sort()) {
        const stored = record.assets.get(asset);
        if (stored === undefined) continue;
        entries.push({
          quote: stored.quote,
          auth: stored.auth,
          quoteDigest: stored.quoteDigest,
        });
      }
    }
    return entries;
  }

  /**
   * The live quote of this signer with this digest, if the book holds it. A
   * quote that a newer one replaced still matches until its own expiry.
   */
  find(
    signer: string,
    quoteDigest: string,
  ): { quote: QuoteV2Body; quoteDigest: string } | undefined {
    this.sweep(this.now());
    const record = this.signers.get(signer);
    if (record === undefined) return undefined;
    for (const stored of record.assets.values()) {
      if (stored.quoteDigest === quoteDigest) return stored;
    }
    for (const list of record.superseded.values()) {
      const match = list.find((entry) => entry.quoteDigest === quoteDigest);
      if (match !== undefined) return match;
    }
    return undefined;
  }

  /** Superseded quotes held for one signer and asset (for tests). */
  supersededCount(signer: string, asset: string): number {
    this.sweep(this.now());
    return this.signers.get(signer)?.superseded.get(asset)?.length ?? 0;
  }

  get signerCount(): number {
    this.sweep(this.now());
    return this.signers.size;
  }
}

/**
 * Why a request does not fit its quote, or null when it fits. Exact integer
 * arithmetic with the asset's own decimals; there is no tolerance. The maker
 * refuses the same protocol bounds and the same fit, so a request that passes
 * here is one the maker's policy can sign.
 */
export function requestMisfit(
  request: SwapRequestV1,
  quote: QuoteV2Body,
): string | null {
  if (request.asset !== quote.asset)
    return "request asset differs from the quote";
  const scale = 10n ** BigInt(requireAsset(quote.asset).decimals);
  const from = BigInt(request.fromAmount);
  const to = BigInt(request.toAmount);
  if (request.payout === "sponsored" && !quote.sponsoredPayout)
    return "the quote does not sponsor payouts";
  if (from === 0n || to === 0n) return "amounts must be positive";
  // Protocol amount bounds on both sides, the QRL side included, as the book
  // applies them to orders. They run before the fit check.
  const assetBounds = requireAsset(quote.asset);
  const [fromBounds, toBounds] =
    request.direction === "qrl->eth"
      ? [QRL_BOUNDS, assetBounds]
      : [assetBounds, QRL_BOUNDS];
  if (from < fromBounds.minBaseUnits || from > fromBounds.maxBaseUnits)
    return "amount is outside the protocol bounds";
  if (to < toBounds.minBaseUnits || to > toBounds.maxBaseUnits)
    return "amount is outside the protocol bounds";
  const min = BigInt(quote.minAssetUnits);
  if (request.direction === "qrl->eth") {
    // The user gives the asset (the maker's toAmount) and receives QRL.
    const buy = BigInt(quote.buyWeiPerUnit);
    if (buy === 0n) return "the quote does not buy this asset";
    if (to < min || to > BigInt(quote.maxBuyAssetUnits))
      return "amount is outside the quote's size limits";
    if (from * scale > to * buy) return "amounts exceed the quoted price";
    return null;
  }
  // The user gives QRL and receives the asset (the maker's fromAmount).
  const sell = BigInt(quote.sellWeiPerUnit);
  if (sell === 0n) return "the quote does not sell this asset";
  if (from < min || from > BigInt(quote.maxSellAssetUnits))
    return "amount is outside the quote's size limits";
  if (to * scale < from * sell) return "amounts fall below the quoted price";
  return null;
}

export interface PendingRequest {
  request: SwapRequestV1;
  requestDigest: string;
}

interface StoredRequest extends PendingRequest {
  ids: SwapRequestIds;
  source: string;
}

export interface RequestTableOptions {
  now: () => number;
  quotes: QuoteTable;
  /** Sources whose request history is tracked; defaults to 10,000. */
  maxTrackedSources?: number;
}

export interface RequestSubmitResult {
  requestDigest: string;
  orderId: string;
  /** True when an identical request was already pending; nothing was spent. */
  duplicate: boolean;
}

/** Unsigned swap requests waiting for their maker; each lives 30 seconds. */
export class RequestTable {
  private readonly pending = new Map<string, StoredRequest>();
  private readonly accepted = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly quotes: QuoteTable;
  private readonly maxTrackedSources: number;

  constructor(options: RequestTableOptions) {
    this.maxTrackedSources = options.maxTrackedSources ?? MAX_TRACKED_SOURCES;
    this.now = options.now;
    this.quotes = options.quotes;
  }

  private sweep(now: number): void {
    for (const [digest, stored] of this.pending) {
      if (stored.request.expiresAt <= now) this.pending.delete(digest);
    }
  }

  private acceptedWithin(source: string, now: number, window: number): number {
    const times = this.accepted.get(source);
    if (times === undefined) return 0;
    return times.filter((time) => time > now - window).length;
  }

  /**
   * Makes room in the per-source history. Entries with no request in the last
   * 24 hours go first. If that is not enough, the sources with the fewest
   * recent requests go next, oldest first, down to 90% of the bound, so a
   * source near its daily limit keeps its record.
   */
  private trimTracker(now: number): void {
    const live: { source: string; times: number[] }[] = [];
    for (const [source, times] of this.accepted) {
      const recent = times.filter((time) => time > now - DAY_S);
      if (recent.length === 0) this.accepted.delete(source);
      else live.push({ source, times: recent });
    }
    const target = Math.floor(this.maxTrackedSources * 0.9);
    if (this.accepted.size <= target) return;
    live.sort(
      (a, b) =>
        a.times.length - b.times.length ||
        (a.times.at(-1) ?? 0) - (b.times.at(-1) ?? 0),
    );
    for (const entry of live) {
      if (this.accepted.size <= target) break;
      this.accepted.delete(entry.source);
    }
  }

  submit(raw: unknown, source: string): RequestSubmitResult {
    const now = this.now();
    this.sweep(now);
    const request = parseSwapRequestV1(raw);
    if (Math.abs(request.issuedAt - now) > REQUEST_CLOCK_SKEW_S) {
      throw new ApiError(
        400,
        "request issuance is too far from the book clock",
      );
    }
    if (request.expiresAt <= now) throw new ApiError(400, "request is expired");
    const ids = deriveSwapRequestIds(request);
    if (this.pending.has(ids.requestDigest)) {
      return {
        requestDigest: ids.requestDigest,
        orderId: ids.orderId,
        duplicate: true,
      };
    }
    const entry = this.quotes.find(
      request.makerQrlAccount,
      request.quoteDigest,
    );
    if (entry === undefined) {
      throw new ApiError(409, "no live quote matches this request");
    }
    const misfit = requestMisfit(request, entry.quote);
    if (misfit !== null) throw new ApiError(400, misfit);

    let pendingFromSource = 0;
    for (const stored of this.pending.values()) {
      if (stored.source === source) pendingFromSource += 1;
    }
    if (pendingFromSource >= REQUEST_LIMIT_PENDING_PER_SOURCE) {
      throw new ApiError(429, "this source already has a pending request");
    }
    if (
      this.acceptedWithin(source, now, TEN_MINUTES_S) >=
        REQUEST_LIMIT_PER_10_MINUTES ||
      this.acceptedWithin(source, now, DAY_S) >= REQUEST_LIMIT_PER_DAY
    ) {
      throw new ApiError(429, "too many swap requests from this source");
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new ApiError(503, "too many pending swap requests, retry shortly");
    }

    // Everything above refused without spending anything.
    if (this.accepted.size >= this.maxTrackedSources) this.trimTracker(now);
    const times = (this.accepted.get(source) ?? []).filter(
      (time) => time > now - DAY_S,
    );
    times.push(now);
    this.accepted.set(source, times);
    this.pending.set(ids.requestDigest, {
      request,
      requestDigest: ids.requestDigest,
      ids,
      source,
    });
    return {
      requestDigest: ids.requestDigest,
      orderId: ids.orderId,
      duplicate: false,
    };
  }

  /** Pending requests addressed to this maker, oldest first. */
  pendingFor(maker: string): PendingRequest[] {
    this.sweep(this.now());
    const result: PendingRequest[] = [];
    for (const stored of this.pending.values()) {
      if (stored.request.makerQrlAccount !== maker) continue;
      result.push({
        request: stored.request,
        requestDigest: stored.requestDigest,
      });
    }
    return result.sort((a, b) => a.request.issuedAt - b.request.issuedAt);
  }

  get size(): number {
    this.sweep(this.now());
    return this.pending.size;
  }
}
