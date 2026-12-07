import { describe, expect, it, vi } from "vitest";
import { computeMessageDigest } from "@qrlwallet/connect";
import { getBytes, hexlify } from "ethers";
import type { OrderView } from "@/lib/orderbook";
import { intentDigest, verifyQuoteV2, type SignedFillIntentV1 } from "@/lib/orderSigning";
import { planSwap } from "@/lib/madeToSizePricing";
import {
  signMessageForTest,
  signedMadeToSizeOrder,
  signedQuote,
  testKey,
} from "@/lib/madeToSizeTestKit";
import { buildSwapRequest } from "@/lib/swapRequestFlow";
import { deriveSwapRequestIds } from "@/lib/orderSigning";
import type { FillIntentView } from "@/lib/orderbookClient";
import {
  selectEarliestFillIntent,
  takeSignedOrder,
  verifyTakerFill,
  withOrderSelectionLock,
} from "./signedOrderFlow";

const submitFillIntent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return { ...actual, submitFillIntent };
});

const order = {
  id: "11".repeat(32),
  status: "open",
} as OrderView;

const candidate = (receivedAt: number, digest: string, issuedAt = receivedAt): FillIntentView =>
  ({
    intent: { orderDigest: digest },
    auth: { issuedAt },
    receivedAt,
    intentDigest: digest,
  }) as FillIntentView;

describe("signed order UI flow", () => {
  const select = (candidates: FillIntentView[], now: number) =>
    selectEarliestFillIntent(order, candidates, {
      now,
      verify: () => true,
      digest: (intent: { orderDigest: string }) => intent.orderDigest,
    });

  it("selects the proposal that reached the book first", () => {
    const first = candidate(12, "0x03", 11);
    const second = candidate(20, "0x01", 19);
    const future = candidate(0, "0x00", 31);
    expect(select([second, future, first], 30)).toBe(first);
  });

  it("gives a backdated issuance no priority over an earlier arrival", () => {
    const honest = candidate(10, "0x02", 8);
    const backdated = candidate(25, "0x01", -90);
    expect(select([backdated, honest], 30)).toBe(honest);
  });

  it("falls back to issuance when a book under-reports arrival", () => {
    const early = candidate(0, "0x02", 10);
    const late = candidate(0, "0x01", 20);
    expect(select([late, early], 30)).toBe(early);
  });

  it("breaks full ties by the semantic digest", () => {
    const high = candidate(10, "0x02", 10);
    const low = candidate(10, "0x01", 10);
    expect(select([high, low], 30)).toBe(low);
  });

  it("blocks funding after respondBy", () => {
    const recovery = {
      orderDigest: "0x01",
      intentDigest: "0x02",
      intent: { intent: {}, auth: {} },
    } as never;
    const filled = {
      ...order,
      status: "locking",
      orderDigest: "0x01",
      makerAuth: {},
      fill: {},
      fillAuth: { expiresAt: 50 },
      selectedIntent: { ...candidate(1, "0x02") },
    } as OrderView;
    expect(() => verifyTakerFill(filled, recovery, { now: 50 })).toThrow(
      "did not respond before the deadline",
    );
  });

  it("uses a stable per-order Web Lock name", async () => {
    const callback = vi.fn(async () => "selected");
    const request = vi.fn(async (_name: string, run: () => Promise<string>) => run());
    await expect(
      withOrderSelectionLock("abc", callback, { request: request as never }),
    ).resolves.toBe("selected");
    expect(request).toHaveBeenCalledWith("quantaswap-fill-abc", callback);
  });

  it("fails closed when cross-tab selection locking is unavailable", async () => {
    const callback = vi.fn(async () => "unsafe");
    await expect(withOrderSelectionLock("abc", callback, null)).rejects.toThrow(
      /Web Locks are unavailable/,
    );
    expect(callback).not.toHaveBeenCalled();
  });
});

describe("takeSignedOrder", () => {
  const NOW = 1_800_000_000;
  const maker = testKey(7);
  const taker = testKey(11);
  const ETH = `0x${"2".repeat(40)}`;
  const entry = signedQuote({ key: maker, issuedAt: NOW });
  const quote = verifyQuoteV2(entry.quote, entry.auth, { now: NOW });
  const planned = planSwap({
    quote: quote.quote,
    quoteDigest: quote.quoteDigest,
    give: "asset",
    typed: "pay",
    typedUnits: 10n ** 16n,
  });
  if (!planned.ok) throw new Error("expected a plan");
  const request = buildSwapRequest({
    plan: planned.plan,
    quote,
    taker: { takerEthAccount: ETH, takerQrlAccount: taker.account },
    payout: "self",
    issuedAt: NOW + 5,
    nonce: `0x${"47".repeat(32)}`,
  });
  const madeOrder = signedMadeToSizeOrder({ key: maker, request, entry });
  const shareToken = deriveSwapRequestIds(request).shareToken;

  const wallet = (args: { method: string; params?: unknown[] }) => {
    const hexMessage = args.params?.[1];
    if (typeof hexMessage !== "string") throw new Error("message must be hex text");
    const message = getBytes(hexMessage);
    return Promise.resolve({
      signer: taker.account,
      digest: hexlify(computeMessageDigest(message)),
      schemeVersion: "QRL-SIGN-MSG-v1",
      ...signMessageForTest(taker, message),
    });
  };

  const run = async (token: string | undefined) => {
    const events: string[] = [];
    submitFillIntent.mockReset();
    submitFillIntent.mockImplementation((_id: string, signed: SignedFillIntentV1) => {
      events.push("submit");
      return Promise.resolve({
        ...signed,
        intentDigest: intentDigest(signed.intent, signed.auth),
        receivedAt: NOW,
      });
    });
    const records: { shareToken?: string | null }[] = [];
    await takeSignedOrder({
      order: madeOrder,
      asset: "ETH",
      taker: { takerEthAccount: ETH, takerQrlAccount: taker.account },
      signingScheme: "qrl-sign-message-v2",
      walletRdns: "com.qrlwallet.extension",
      request: wallet,
      ...(token === undefined ? {} : { shareToken: token }),
      now: NOW + 6,
      onRecovery: (record) => {
        events.push("recovery");
        records.push(record);
      },
    });
    return { events, record: records[0] };
  };

  it("hands the share token to the submit and keeps it in the record, saved before the submit", async () => {
    const { events, record } = await run(shareToken);
    expect(events).toEqual(["recovery", "submit"]);
    expect(record?.shareToken).toBe(shareToken);
    expect(submitFillIntent.mock.calls[0]?.[3]).toBe(shareToken);
  });

  it("without a token the submit gets none and the record holds null", async () => {
    const { record } = await run(undefined);
    expect(record?.shareToken).toBeNull();
    expect(submitFillIntent.mock.calls[0]?.[3]).toBeUndefined();
  });
});
