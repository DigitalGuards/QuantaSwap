// Made-to-size quotes and swap requests, held in memory only.
//
// Nothing here reaches the orders file, the federation feed or /api/status: a
// quote lives for at most 120 seconds and a request for 30, so a restart loses
// nothing a maker does not republish within a tick. Time comes in as a
// function, so the tables are exercised with a hand-moved clock.

import { requireAsset } from "./assets.js";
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

interface SignerRecord {
  source: string;
  assets: Map<string, StoredQuote>;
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
  private readonly reserved: ReadonlySet<string>;
  private readonly now: () => number;

  constructor(options: QuoteTableOptions) {
    this.now = options.now;
    this.reserved = new Set(options.reserved ?? []);
  }

  private sweep(now: number): void {
    for (const [signer, record] of this.signers) {
      for (const [asset, stored] of record.assets) {
        if (stored.expiresAt <= now) record.assets.delete(asset);
      }
      if (record.assets.size === 0) this.signers.delete(signer);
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
    if (current !== undefined) {
      if (verified.auth.issuedAt < current.auth.issuedAt) {
        throw new ApiError(409, "a newer quote is already stored");
      }
      if (verified.auth.issuedAt === current.auth.issuedAt) {
        if (verified.quoteDigest === current.quoteDigest) return "unchanged";
        throw new ApiError(
          409,
          "a different quote with this issuance is stored",
        );
      }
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
    };
    target.source = source;
    target.assets.set(verified.quote.asset, {
      quote: verified.quote,
      auth: verified.auth,
      quoteDigest: verified.quoteDigest,
      expiresAt: verified.auth.expiresAt,
    });
    this.signers.set(signer, target);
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

  /** The live quote of this signer with this digest, if the book holds it. */
  find(signer: string, quoteDigest: string): QuoteEntry | undefined {
    this.sweep(this.now());
    const record = this.signers.get(signer);
    if (record === undefined) return undefined;
    for (const stored of record.assets.values()) {
      if (stored.quoteDigest === quoteDigest) return stored;
    }
    return undefined;
  }

  get signerCount(): number {
    this.sweep(this.now());
    return this.signers.size;
  }
}

/**
 * Why a request does not fit its quote, or null when it fits. Exact integer
 * arithmetic with the asset's own decimals; there is no tolerance. The maker
 * mirrors these rules, so a request the book admits is one the maker signs.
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
  if (from === 0n || to === 0n) return "amounts must be positive";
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

  constructor(options: RequestTableOptions) {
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
    if (this.accepted.size >= MAX_TRACKED_SOURCES) this.accepted.clear();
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
