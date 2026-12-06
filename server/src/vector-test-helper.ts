// Test helper: reads config/protocol-v2-vectors.json with checked types, so
// the suites can use the shared made-to-size vectors without type assertions.

import { readFileSync } from "node:fs";
import { isKnownAsset, type AssetSymbol } from "./assets.js";
import { isArray, isRecord } from "./guards.js";

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} must be an object`);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`${what} must be a string`);
  return value;
}

function integer(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error(`${what} must be an integer`);
  return value;
}

export interface QuoteVector {
  body: Record<string, unknown>;
  auth: { issuedAt: number; expiresAt: number; nonce: string };
  quoteDigest: string;
}

export interface SwapRequestVector {
  request: Record<string, unknown>;
  canonical: string;
  requestDigest: string;
  orderNonce: string;
  shareToken: string;
  shareTokenCommitment: string;
  orderId: string;
}

export interface FitCase {
  name: string;
  asset: AssetSymbol;
  buyWeiPerUnit: string;
  sellWeiPerUnit: string;
  minAssetUnits: string;
  maxBuyAssetUnits: string;
  maxSellAssetUnits: string;
  direction: "eth->qrl" | "qrl->eth";
  fromAmount: string;
  toAmount: string;
  payout: "sponsored" | "self";
  sponsoredPayout: boolean;
  fits: boolean;
}

export interface MadeToSizeVectors {
  quote: QuoteVector;
  swapRequest: SwapRequestVector;
  fitCases: FitCase[];
}

export function loadMadeToSizeVectors(): MadeToSizeVectors {
  const raw = record(
    JSON.parse(
      readFileSync(
        new URL("../../config/protocol-v2-vectors.json", import.meta.url),
        "utf8",
      ),
    ),
    "vectors",
  );
  const quote = record(raw.quote, "quote");
  const auth = record(quote.auth, "quote.auth");
  const swap = record(raw.swapRequest, "swapRequest");
  const expected = record(swap.expected, "swapRequest.expected");
  const cases = raw.fitCases;
  if (!isArray(cases)) throw new Error("fitCases must be an array");
  return {
    quote: {
      body: record(quote.body, "quote.body"),
      auth: {
        issuedAt: integer(auth.issuedAt, "issuedAt"),
        expiresAt: integer(auth.expiresAt, "expiresAt"),
        nonce: text(auth.nonce, "nonce"),
      },
      quoteDigest: text(
        record(quote.expected, "quote.expected").quoteDigest,
        "quoteDigest",
      ),
    },
    swapRequest: {
      request: record(swap.request, "swapRequest.request"),
      canonical: text(expected.canonical, "canonical"),
      requestDigest: text(expected.requestDigest, "requestDigest"),
      orderNonce: text(expected.orderNonce, "orderNonce"),
      shareToken: text(expected.shareToken, "shareToken"),
      shareTokenCommitment: text(
        expected.shareTokenCommitment,
        "shareTokenCommitment",
      ),
      orderId: text(expected.orderId, "orderId"),
    },
    fitCases: cases.map((entry): FitCase => {
      const row = record(entry, "fit case");
      const q = record(row.quote, "fit case quote");
      const direction = row.direction;
      if (direction !== "eth->qrl" && direction !== "qrl->eth")
        throw new Error("fit case direction is invalid");
      const payout = row.payout;
      if (payout !== "sponsored" && payout !== "self")
        throw new Error("fit case payout is invalid");
      if (typeof q.sponsored !== "boolean")
        throw new Error("fit case quote needs a sponsored flag");
      if (typeof row.fits !== "boolean")
        throw new Error("fit case needs a boolean");
      const asset = text(q.asset, "asset");
      if (!isKnownAsset(asset)) throw new Error("fit case asset is unknown");
      return {
        name: text(row.name, "name"),
        asset,
        buyWeiPerUnit: text(q.buy, "buy"),
        sellWeiPerUnit: text(q.sell, "sell"),
        minAssetUnits: text(q.min, "min"),
        maxBuyAssetUnits: text(q.maxBuy, "maxBuy"),
        maxSellAssetUnits: text(q.maxSell, "maxSell"),
        direction,
        fromAmount: text(row.fromAmount, "fromAmount"),
        toAmount: text(row.toAmount, "toAmount"),
        payout,
        sponsoredPayout: q.sponsored,
        fits: row.fits,
      };
    }),
  };
}
