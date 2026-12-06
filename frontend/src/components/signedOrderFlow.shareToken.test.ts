// The real take helper against a fake book that refuses a proposal for a
// private order without its share token, as the real book does.

import { afterEach, describe, expect, it, vi } from "vitest";
import { computeMessageDigest } from "@qrlwallet/connect";
import { hexlify, getBytes } from "ethers";
import { takeSignedOrder } from "@/components/signedOrderFlow";
import {
  deriveSwapRequestIds,
  intentDigest,
  verifyQuoteV2,
  type SignedFillIntentV1,
} from "@/lib/orderSigning";
import { isSignedIntent } from "@/lib/wireGuards";
import { planSwap } from "@/lib/madeToSizePricing";
import {
  signMessageForTest,
  signedMadeToSizeOrder,
  signedQuote,
  testKey,
} from "@/lib/madeToSizeTestKit";
import { buildSwapRequest } from "@/lib/swapRequestFlow";

const NOW = 1_800_000_000;
const maker = testKey(7);
const taker = testKey(11);
const ETH = `0x${"2".repeat(40)}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup() {
  const entry = signedQuote({ key: maker, issuedAt: NOW });
  const quote = verifyQuoteV2(entry.quote, entry.auth, { now: NOW });
  const planResult = planSwap({
    quote: quote.quote,
    quoteDigest: quote.quoteDigest,
    give: "asset",
    typed: "pay",
    typedUnits: 10n ** 16n,
  });
  if (!planResult.ok) throw new Error("expected a plan");
  const request = buildSwapRequest({
    plan: planResult.plan,
    quote,
    taker: { takerEthAccount: ETH, takerQrlAccount: taker.account },
    payout: "self",
    issuedAt: NOW + 5,
    nonce: `0x${"47".repeat(32)}`,
  });
  const order = signedMadeToSizeOrder({ key: maker, request, entry });
  return { request, order, shareToken: deriveSwapRequestIds(request).shareToken };
}

const walletRequest = (args: { method: string; params?: unknown[] }) => {
  const params = args.params ?? [];
  const hexMessage = params[1];
  if (typeof hexMessage !== "string") throw new Error("message must be hex text");
  const message = getBytes(hexMessage);
  const proof = signMessageForTest(taker, message);
  return Promise.resolve({
    signer: taker.account,
    digest: hexlify(computeMessageDigest(message)),
    schemeVersion: "QRL-SIGN-MSG-v1",
    ...proof,
  });
};

function stubBook() {
  const seen: { token: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const token = headers.get("X-Share-Token");
      seen.push({ token });
      const json = (status: number, body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      if (token === null) return json(404, { error: "order not found" });
      const raw = init.body;
      if (typeof raw !== "string") throw new Error("body must be text");
      const parsed: unknown = JSON.parse(raw);
      if (!isSignedIntent(parsed)) throw new Error("body is not a signed intent");
      const signed: SignedFillIntentV1 = parsed;
      return json(201, {
        intent: {
          ...signed,
          intentDigest: intentDigest(signed.intent, signed.auth),
          receivedAt: NOW,
        },
      });
    }),
  );
  return seen;
}

describe("takeSignedOrder with a private made-to-size order", () => {
  it("gets through a book that wants the share token, and saves it", async () => {
    const { order, shareToken } = setup();
    const seen = stubBook();
    const recovered: unknown[] = [];
    const swap = await takeSignedOrder({
      order,
      asset: "ETH",
      taker: { takerEthAccount: ETH, takerQrlAccount: taker.account },
      signingScheme: "qrl-sign-message-v2",
      walletRdns: "com.qrlwallet.extension",
      request: walletRequest,
      shareToken,
      now: NOW + 6,
      onRecovery: (record) => recovered.push(record),
    });
    expect(seen).toEqual([{ token: shareToken }]);
    expect(swap.shareToken).toBe(shareToken);
    expect(recovered).toEqual([swap]);
  });

  it("the book refuses the same take without the token", async () => {
    const { order } = setup();
    stubBook();
    await expect(
      takeSignedOrder({
        order,
        asset: "ETH",
        taker: { takerEthAccount: ETH, takerQrlAccount: taker.account },
        signingScheme: "qrl-sign-message-v2",
        walletRdns: "com.qrlwallet.extension",
        request: walletRequest,
        now: NOW + 6,
        onRecovery: () => undefined,
      }),
    ).rejects.toThrow(/not found/);
  });
});
