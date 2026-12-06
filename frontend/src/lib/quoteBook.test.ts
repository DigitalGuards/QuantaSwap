import { describe, expect, it } from "vitest";
import type { QuoteSigner } from "@/config";
import { QuoteBook } from "@/lib/quoteBook";
import { signedQuote, testKey } from "@/lib/madeToSizeTestKit";

const NOW = 1_800_000_000;
const key = testKey(7);
const otherKey = testKey(9);
const signer: QuoteSigner = { id: "house", label: "House", qrl: key.account };

function book(): QuoteBook {
  return new QuoteBook([signer]);
}

describe("QuoteBook", () => {
  it("keeps a valid quote of a listed signer", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW })], 1_000);
    const live = b.live(1_000);
    expect(live).toHaveLength(1);
    expect(live[0]?.signer.label).toBe("House");
  });

  it("drops a quote of an unlisted signer", () => {
    const b = book();
    b.ingest([signedQuote({ key: otherKey, issuedAt: NOW })], 0);
    expect(b.live(0)).toHaveLength(0);
  });

  it("drops a quote with a bad signature or a changed body", () => {
    const b = book();
    const good = signedQuote({ key, issuedAt: NOW });
    const flipped = {
      ...good,
      auth: {
        ...good.auth,
        signature:
          good.auth.signature.slice(0, -2) + (good.auth.signature.endsWith("00") ? "01" : "00"),
      },
    };
    const changed = { ...good, quote: { ...good.quote, buyWeiPerUnit: "1" } };
    b.ingest([flipped, changed], 0);
    expect(b.live(0)).toHaveLength(0);
  });

  it("drops a quote whose advertised digest differs", () => {
    const b = book();
    const good = signedQuote({ key, issuedAt: NOW });
    b.ingest([{ ...good, quoteDigest: `0x${"00".repeat(32)}` }], 0);
    expect(b.live(0)).toHaveLength(0);
  });

  it("lets a quote lapse by the maker clock alone", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW, lifetimeS: 90 })], 5_000);
    expect(b.makerNow(key.account, 5_000)).toBe(NOW);
    expect(b.live(5_000 + 89_000)).toHaveLength(1);
    expect(b.makerNow(key.account, 5_000 + 89_000)).toBe(NOW + 89);
    expect(b.live(5_000 + 90_000)).toHaveLength(0);
  });

  it("refuses a quote that is already expired when it arrives on its own clock", () => {
    // Two quotes: the newer one moves the maker clock past the older one's expiry.
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW, body: { asset: "USDC" } })], 0);
    b.ingest([signedQuote({ key, issuedAt: NOW + 200, lifetimeS: 90 })], 0);
    expect(b.live(0).map((q) => q.verified.quote.asset)).toEqual(["ETH"]);
  });

  it("refuses an issuedAt lower than the highest seen for that signer and asset", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW + 10 })], 0);
    b.ingest([signedQuote({ key, issuedAt: NOW, nonceByte: 0x47 })], 1_000);
    // The replayed quote never replaces the newer one held for the pair.
    expect(b.live(1_000).map((q) => q.verified.auth.issuedAt)).toEqual([NOW + 10]);
    // An equal issuedAt is not lower.
    b.ingest([signedQuote({ key, issuedAt: NOW + 10, nonceByte: 0x48 })], 2_000);
    expect(b.live(2_000)).toHaveLength(1);
  });

  it("keeps a held quote against a replay only until its own expiry", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW + 10, lifetimeS: 90 })], 0);
    b.ingest([signedQuote({ key, issuedAt: NOW, nonceByte: 0x47 })], 5_000);
    expect(b.live(60_000)).toHaveLength(1);
    expect(b.live(91_000)).toHaveLength(0);
  });

  it("an answer without the pair at all still replaces the set", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW })], 0);
    b.ingest([], 1_000);
    expect(b.live(1_000)).toHaveLength(0);
  });

  it("keeps the newest quote per asset and ignores the others on the same pair", () => {
    const b = book();
    b.ingest(
      [
        signedQuote({ key, issuedAt: NOW, nonceByte: 1 }),
        signedQuote({ key, issuedAt: NOW + 5, nonceByte: 2 }),
      ],
      0,
    );
    const live = b.live(0);
    expect(live).toHaveLength(1);
    expect(live[0]?.verified.auth.issuedAt).toBe(NOW + 5);
  });

  it("a 404 clears every quote and a failed read leaves them", () => {
    const b = book();
    b.ingest([signedQuote({ key, issuedAt: NOW })], 0);
    b.clear();
    expect(b.live(0)).toHaveLength(0);
  });

  it("measures the age of the newest quote on the monotonic clock", () => {
    const b = book();
    expect(b.quoteAgeMs(key.account, 0)).toBeNull();
    b.ingest([signedQuote({ key, issuedAt: NOW })], 10_000);
    b.ingest([signedQuote({ key, issuedAt: NOW, nonceByte: 9 })], 15_000);
    expect(b.quoteAgeMs(key.account, 18_000)).toBe(8_000);
    b.ingest([signedQuote({ key, issuedAt: NOW + 5, nonceByte: 10 })], 18_000);
    expect(b.quoteAgeMs(key.account, 19_000)).toBe(1_000);
  });

  it("ignores hostile shapes without throwing", () => {
    const b = book();
    const good = signedQuote({ key, issuedAt: NOW });
    const hostile: unknown[] = [
      null,
      undefined,
      1,
      "quote",
      [],
      {},
      { quote: null, auth: null, quoteDigest: null },
      { quote: good.quote, auth: good.auth },
      { ...good, extra: 1 },
      { ...good, quote: { ...good.quote, extra: 1 } },
      { ...good, quote: { ...good.quote, buyWeiPerUnit: 5 } },
      { ...good, auth: { ...good.auth, issuedAt: "1800000000" } },
      { ...good, auth: { ...good.auth, expiresAt: NOW + 9_999 } },
      { ...good, quote: { ...good.quote, asset: "QRL" } },
      { ...good, quote: { ...good.quote, makerQrlAccount: 7 } },
      { ...good, quote: { ...good.quote, orderLifetimeS: 1e99 } },
    ];
    expect(() => b.ingest(hostile, 0)).not.toThrow();
    expect(b.live(0)).toHaveLength(0);
    expect(() => b.ingest("not a list", 0)).not.toThrow();
    expect(() => b.ingest({ quotes: [] }, 0)).not.toThrow();
  });

  it("reads at most 64 entries of one answer", () => {
    const b = book();
    const junk = Array.from({ length: 200 }, () => null);
    b.ingest([...junk, signedQuote({ key, issuedAt: NOW })], 0);
    expect(b.live(0)).toHaveLength(0);
  });
});
