// Test helper: reads config/protocol-v2-vectors.json with checked types, so
// the suites can use the shared made-to-size vectors without type assertions.

import { readFileSync } from "node:fs";
import { isRecord } from "./guards.js";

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

export interface MadeToSizeVectors {
  quote: {
    body: Record<string, unknown>;
    auth: { issuedAt: number; expiresAt: number; nonce: string };
    quoteDigest: string;
  };
  swapRequest: {
    request: Record<string, unknown>;
    canonical: string;
    requestDigest: string;
    orderNonce: string;
    shareToken: string;
    shareTokenCommitment: string;
    orderId: string;
  };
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
  };
}
