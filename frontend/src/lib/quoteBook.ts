// The quotes the Swap card trusts (contract section 6). A quote counts when its
// proof verifies locally, its signer is listed, it is unexpired by the maker's
// clock, and its `issuedAt` is not lower than the highest seen from that
// signer. The book's answer is only a transport.
//
// The maker clock: per signer, the highest `issuedAt` seen plus the seconds
// that passed since this page received it, measured on a monotonic clock. The
// device wall clock is never read here, so a wrong device clock cannot make a
// quote look expired or a request look stale.

import type { EthAssetSymbol, QuoteSigner } from "@/config";
import { isArray, isRecord } from "@/utils/guards";
import { verifyQuoteV2, type VerifiedQuoteV2 } from "@/lib/orderSigning";

const MAX_ENTRIES = 64;
const MAX_VERIFIED_CACHE = 64;

export interface TrustedQuote {
  signer: QuoteSigner;
  verified: VerifiedQuoteV2;
}

interface SignerClock {
  /** Highest `issuedAt` seen from this signer, over every valid quote. */
  highest: number;
  /** Monotonic milliseconds at which `highest` was first received. */
  receivedAtMs: number;
}

export class QuoteBook {
  private readonly signers: ReadonlyMap<string, QuoteSigner>;
  private readonly clocks = new Map<string, SignerClock>();
  /** Highest `issuedAt` seen per signer and asset: an older quote is a replay. */
  private readonly highestByPair = new Map<string, number>();
  private readonly cache = new Map<string, VerifiedQuoteV2>();
  private current = new Map<string, TrustedQuote>();

  constructor(signers: readonly QuoteSigner[]) {
    this.signers = new Map(signers.map((signer) => [signer.qrl, signer]));
  }

  /** The maker's clock for one signer, in seconds, or null before any quote. */
  makerNow(signerQrl: string, monoNowMs: number): number | null {
    const clock = this.clocks.get(signerQrl);
    if (clock === undefined) return null;
    return clock.highest + Math.max(0, Math.floor((monoNowMs - clock.receivedAtMs) / 1000));
  }

  /** Milliseconds since this signer's newest quote arrived, or null before any. */
  quoteAgeMs(signerQrl: string, monoNowMs: number): number | null {
    const clock = this.clocks.get(signerQrl);
    return clock === undefined ? null : Math.max(0, monoNowMs - clock.receivedAtMs);
  }

  /** Reads one answer of `GET /api/quotes`. The previous set is replaced. */
  ingest(raw: unknown, monoNowMs: number): void {
    const entries = isArray(raw) ? raw.slice(0, MAX_ENTRIES) : [];
    const next = new Map<string, TrustedQuote>();
    // Pairs for which this answer held a replayed (older) quote: a book that
    // keeps serving an old quote must not remove a newer one held already.
    const replayed = new Set<string>();
    for (const entry of entries) {
      const trusted = this.admit(entry, replayed);
      if (trusted === null) continue;
      const signerQrl = trusted.signer.qrl;
      const issuedAt = trusted.verified.auth.issuedAt;
      const clock = this.clocks.get(signerQrl);
      if (clock === undefined || issuedAt > clock.highest) {
        this.clocks.set(signerQrl, { highest: issuedAt, receivedAtMs: monoNowMs });
      }
      const key = `${signerQrl}|${trusted.verified.quote.asset}`;
      const seen = this.highestByPair.get(key);
      if (seen === undefined || issuedAt > seen) this.highestByPair.set(key, issuedAt);
      const held = next.get(key);
      if (held === undefined || issuedAt > held.verified.auth.issuedAt) next.set(key, trusted);
    }
    for (const key of replayed) {
      const held = this.current.get(key);
      if (held !== undefined && !next.has(key)) next.set(key, held);
    }
    this.current = next;
  }

  /** A 404 from the book: no quote counts any more. A failed read leaves the
   *  set alone, and each quote still lapses by its signer's clock. */
  clear(): void {
    this.current = new Map();
  }

  /** Valid quotes that are unexpired by their signer's clock. */
  live(monoNowMs: number): TrustedQuote[] {
    const live: TrustedQuote[] = [];
    for (const trusted of this.current.values()) {
      const now = this.makerNow(trusted.signer.qrl, monoNowMs);
      if (now === null || trusted.verified.auth.expiresAt <= now) continue;
      live.push(trusted);
    }
    return live;
  }

  private admit(entry: unknown, replayed: Set<string>): TrustedQuote | null {
    if (!isRecord(entry)) return null;
    const keys = Object.keys(entry);
    if (
      keys.length !== 3 ||
      !keys.includes("quote") ||
      !keys.includes("auth") ||
      !keys.includes("quoteDigest")
    ) {
      return null;
    }
    const rawQuote = entry.quote;
    if (!isRecord(rawQuote)) return null;
    const signerQrl = rawQuote.makerQrlAccount;
    if (typeof signerQrl !== "string") return null;
    const signer = this.signers.get(signerQrl);
    if (signer === undefined) return null;
    const rawAuth = entry.auth;
    if (!isRecord(rawAuth) || typeof rawAuth.issuedAt !== "number") return null;
    const issuedAt = rawAuth.issuedAt;
    const claimed = entry.quoteDigest;
    if (typeof claimed !== "string") return null;
    const cacheKey = JSON.stringify([rawQuote, rawAuth]);
    let verified = this.cache.get(cacheKey);
    if (verified === undefined) {
      try {
        // The signature and the shape are checked against the quote's own
        // issue time. Expiry is judged later, by the maker clock.
        verified = verifyQuoteV2(rawQuote, rawAuth, { now: issuedAt });
      } catch {
        return null;
      }
      if (this.cache.size >= MAX_VERIFIED_CACHE) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) this.cache.delete(oldest.value);
      }
      this.cache.set(cacheKey, verified);
    }
    if (verified.quoteDigest !== claimed) return null;
    const pair = `${signerQrl}|${verified.quote.asset}`;
    const highest = this.highestByPair.get(pair);
    if (highest !== undefined && verified.auth.issuedAt < highest) {
      replayed.add(pair);
      return null;
    }
    return { signer, verified };
  }
}

export function quoteFor(
  quotes: readonly TrustedQuote[],
  signerId: string,
  asset: EthAssetSymbol,
): TrustedQuote | null {
  return quotes.find((q) => q.signer.id === signerId && q.verified.quote.asset === asset) ?? null;
}
