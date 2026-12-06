// Tests of the made-to-size limit policy: one passing baseline, one mutation
// per refusal reason, the hard caps, the budgets, the live maxima and the
// idle-capital bound.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  REFUSAL_REASONS,
  buildQuoteTerms,
  capsIssue,
  committedAssetUnits,
  decideFillSelection,
  computeLiveMaxima,
  decideRequest,
  type LiveCounters,
  type MakerFunds,
  type OrderToSign,
  type PublishedQuote,
  type RefusalReason,
  type RequestLimits,
  type RequestPolicyInput,
  type SwapRequestTerms,
} from "./request-policy.js";
import { qrlInForAssetOut, qrlOutForAssetIn } from "./request-quote.js";

const E18 = 10n ** 18n;
const NOW = 1_800_000_000;
const MAKER_Q = "Q" + "1".repeat(64);
const TAKER_Q = "Q" + "2".repeat(64);
const TAKER_ETH = "0x" + "ab".repeat(20);
const BUY = 1_683n * E18; // QRL wei per whole ETH the maker pays
const SELL = 1_717n * E18; // QRL wei per whole ETH the maker asks

const limits = (): RequestLimits => ({
  maxInflight: 2,
  maxUnanswered: 4,
  perOrderMaxAssetUnits: 10n ** 17n,
  perOrderMinAssetUnits: 10n ** 15n,
  hourBudgetAssetUnits: 3n * 10n ** 17n,
  dayMaxSwaps: 40,
  maxRetainedRows: 60,
});

const counters = (): LiveCounters => ({
  inflight: 0,
  unanswered: 0,
  hourUsedAssetUnits: 0n,
  daySwaps: 0,
  retainedRows: 0,
  sponsoredLiveQrl: 0,
  sponsoredLiveEth: 0,
});

const funds = (): MakerFunds => ({
  qrl: {
    balanceWei: 1_000n * E18,
    feeReserveWei: 5n * E18,
    floorWei: 5n * E18,
    reservedWei: 0n,
  },
  asset: { balance: 2n * E18, floor: 5n * 10n ** 16n, reserved: 0n },
  ethGas: { balanceWei: 2n * E18, reserveWei: 10n ** 16n },
});

const quote = (): PublishedQuote => ({
  quoteDigest: "0x" + "dd".repeat(32),
  makerQrlAccount: MAKER_Q,
  asset: "ETH",
  buyWeiPerUnit: BUY,
  sellWeiPerUnit: SELL,
  minAssetUnits: 10n ** 15n,
  maxBuyAssetUnits: 10n ** 17n,
  maxSellAssetUnits: 10n ** 17n,
  orderLifetimeS: 480,
  sponsoredPayout: true,
  expiresAt: NOW + 90,
});

/** The user gives 0.01 ETH and receives its QRL value. */
const UNITS = 10n ** 16n;
const FROM = qrlOutForAssetIn(UNITS, BUY, 18) ?? 0n;

const request = (): SwapRequestTerms => ({
  makerQrlAccount: MAKER_Q,
  quoteDigest: quote().quoteDigest,
  direction: "qrl->eth",
  asset: "ETH",
  fromAmount: FROM,
  toAmount: UNITS,
  takerEthAccount: TAKER_ETH,
  takerQrlAccount: TAKER_Q,
  payout: "sponsored",
  issuedAt: NOW,
  expiresAt: NOW + 30,
});

const baseline = (): RequestPolicyInput => ({
  request: request(),
  facts: { digestRecomputes: true, orderIdSeen: false },
  quote: quote(),
  nowS: NOW,
  limits: limits(),
  counters: counters(),
  funds: funds(),
  requester: { payBalance: 10n ** 17n, payFeeBalance: 10n ** 17n },
  cooldownAccounts: new Set<string>(),
  inFlightAccounts: new Set<string>(),
  sponsor: { enabled: true, qrlFeeWei: 2n * E18, ethFeeWei: 10n ** 15n },
});

function reasonOf(input: RequestPolicyInput): RefusalReason | "sign" {
  const d = decideRequest(input);
  return d.decision === "sign" ? "sign" : d.reason;
}

/** The same baseline with the user giving QRL and receiving the asset. */
function buyingEth(): RequestPolicyInput {
  const b = baseline();
  return {
    ...b,
    request: {
      ...b.request,
      direction: "eth->qrl",
      fromAmount: UNITS,
      toAmount: qrlInForAssetOut(UNITS, SELL, 18) ?? 0n,
    },
    requester: { payBalance: 10n ** 21n, payFeeBalance: 10n ** 21n },
  };
}

void describe("decideRequest baseline", () => {
  void it("signs the exact economic fields of the request", () => {
    const d = decideRequest(baseline());
    assert.deepEqual(d, {
      decision: "sign",
      order: {
        direction: "qrl->eth",
        asset: "ETH",
        fromAmount: FROM,
        toAmount: UNITS,
        allowedTakerEth: TAKER_ETH,
        allowedTakerQrl: TAKER_Q,
        issuedAt: NOW,
        expiresAt: NOW + 480,
        sponsored: true,
      },
    });
  });

  void it("signs the other direction and a self payout without the marker", () => {
    const input = buyingEth();
    const d = decideRequest({
      ...input,
      request: { ...input.request, payout: "self" },
      sponsor: { ...input.sponsor, enabled: false },
    });
    assert.equal(d.decision, "sign");
    assert.equal(d.order.sponsored, false);
    assert.equal(d.order.direction, "eth->qrl");
  });
});

/** Each case breaks the baseline in exactly one way. */
const MUTATIONS: Record<
  RefusalReason,
  (b: RequestPolicyInput) => RequestPolicyInput
> = {
  "invalid-request": (b) => ({
    ...b,
    request: { ...b.request, fromAmount: -1n },
  }),
  "digest-mismatch": (b) => ({
    ...b,
    facts: { ...b.facts, digestRecomputes: false },
  }),
  "order-id-seen": (b) => ({
    ...b,
    facts: { ...b.facts, orderIdSeen: true },
  }),
  malformed: (b) => ({
    ...b,
    request: { ...b.request, expiresAt: NOW + 31 },
  }),
  "invalid-limits": (b) => ({
    ...b,
    limits: { ...b.limits, maxInflight: Number.NaN },
  }),
  "invalid-counters": (b) => ({
    ...b,
    counters: { ...b.counters, inflight: Number.NaN },
  }),
  "request-expired": (b) => ({
    ...b,
    request: { ...b.request, issuedAt: NOW - 31, expiresAt: NOW - 1 },
  }),
  "issued-at-skew": (b) => ({
    ...b,
    request: { ...b.request, issuedAt: NOW + 31, expiresAt: NOW + 61 },
  }),
  "quote-unknown": (b) => ({ ...b, quote: null }),
  "maker-mismatch": (b) => ({
    ...b,
    request: { ...b.request, makerQrlAccount: "Q" + "9".repeat(64) },
  }),
  "quote-expired": (b) => ({
    ...b,
    quote: { ...quote(), expiresAt: NOW - 30 },
  }),
  "asset-unknown": (b) => ({
    ...b,
    request: { ...b.request, asset: "DOGE" },
  }),
  "asset-mismatch": (b) => ({
    ...b,
    request: { ...b.request, asset: "USDC" },
  }),
  "side-closed": (b) => ({ ...b, quote: { ...quote(), buyWeiPerUnit: 0n } }),
  "outside-fit": (b) => ({
    ...b,
    request: { ...b.request, fromAmount: FROM + 1n },
  }),
  "outside-limits": (b) => ({
    ...b,
    request: {
      ...b.request,
      toAmount: 10n ** 15n - 1n,
      fromAmount: qrlOutForAssetIn(10n ** 15n - 1n, BUY, 18) ?? 0n,
    },
  }),
  "inflight-cap": (b) => ({
    ...b,
    counters: { ...b.counters, inflight: 2 },
  }),
  "unanswered-cap": (b) => ({
    ...b,
    limits: { ...b.limits, maxInflight: 8 },
    counters: { ...b.counters, unanswered: 4 },
  }),
  "hour-budget": (b) => ({
    ...b,
    counters: {
      ...b.counters,
      hourUsedAssetUnits: b.limits.hourBudgetAssetUnits - UNITS + 1n,
    },
  }),
  "day-budget": (b) => ({ ...b, counters: { ...b.counters, daySwaps: 40 } }),
  "retained-rows": (b) => ({
    ...b,
    counters: { ...b.counters, retainedRows: 60 },
  }),
  "fee-reserve": (b) => ({
    ...b,
    funds: {
      ...b.funds,
      ethGas: { balanceWei: 10n ** 16n - 1n, reserveWei: 10n ** 16n },
    },
  }),
  inventory: (b) => ({
    ...b,
    funds: {
      ...b.funds,
      qrl: {
        ...b.funds.qrl,
        reservedWei: 1_000n * E18 - 10n * E18 - FROM + 1n,
      },
    },
  }),
  "requester-read-failed": (b) => ({
    ...b,
    requester: { ...b.requester, payBalance: null },
  }),
  "requester-pay-balance": (b) => ({
    ...b,
    requester: { payBalance: UNITS - 1n, payFeeBalance: 10n ** 17n },
  }),
  "requester-fee-balance": (b) => ({
    ...b,
    // Native ETH pays and funds fees: nothing is left after paying.
    requester: { payBalance: UNITS, payFeeBalance: UNITS },
  }),
  "taker-cooldown": (b) => ({
    ...b,
    cooldownAccounts: new Set([TAKER_Q.toLowerCase()]),
  }),
  "taker-in-flight": (b) => ({
    ...b,
    inFlightAccounts: new Set([TAKER_Q.toLowerCase()]),
  }),
  "sponsor-off": (b) => ({
    ...b,
    sponsor: { ...b.sponsor, enabled: false },
  }),
  "sponsor-fee-reserve": (b) => ({
    ...b,
    sponsor: { ...b.sponsor, qrlFeeWei: 5n * E18 + 1n },
  }),
};

void describe("each refusal reason alone", () => {
  void it("has a mutation for every reason of the closed list", () => {
    assert.deepEqual(
      Object.keys(MUTATIONS).sort(),
      [...REFUSAL_REASONS].sort(),
    );
  });

  for (const reason of REFUSAL_REASONS) {
    void it(`refuses with ${reason}`, () => {
      const mutate = MUTATIONS[reason];
      assert.equal(reasonOf(mutate(baseline())), reason);
    });
  }

  void it("refuses a sponsored payout the quote did not declare", () => {
    assert.equal(
      reasonOf({
        ...baseline(),
        quote: { ...quote(), sponsoredPayout: false },
      }),
      "sponsor-off",
    );
  });

  void it("refuses a quote under another digest", () => {
    assert.equal(
      reasonOf({
        ...baseline(),
        quote: { ...quote(), quoteDigest: "0x" + "ee".repeat(32) },
      }),
      "quote-unknown",
    );
  });
});

void describe("boundaries of the request checks", () => {
  const at = (issuedAt: number): RequestPolicyInput => {
    const b = baseline();
    return {
      ...b,
      request: { ...b.request, issuedAt, expiresAt: issuedAt + 30 },
    };
  };

  void it("answers a request from 30 s ahead until it expires 30 s after issue", () => {
    assert.equal(reasonOf(at(NOW - 30)), "sign");
    assert.equal(reasonOf(at(NOW - 31)), "request-expired");
    assert.equal(reasonOf(at(NOW - 60)), "request-expired");
    assert.equal(reasonOf(at(NOW + 30)), "sign");
    assert.equal(reasonOf(at(NOW + 31)), "issued-at-skew");
  });

  void it("derives the order's expiry from the request's issuedAt with now set apart from it", () => {
    const d = decideRequest(at(NOW - 20));
    assert.equal(d.decision, "sign");
    assert.equal(d.order.issuedAt, NOW - 20);
    assert.equal(d.order.expiresAt, NOW - 20 + 480);
    const ahead = decideRequest(at(NOW + 10));
    assert.equal(ahead.decision, "sign");
    assert.equal(ahead.order.expiresAt, NOW + 10 + 480);
  });

  void it("accepts a quote expired 29 s ago and refuses one expired 30 s ago", () => {
    const withExpiry = (expiresAt: number): RequestPolicyInput => ({
      ...baseline(),
      quote: { ...quote(), expiresAt },
    });
    assert.equal(reasonOf(withExpiry(NOW + 1)), "sign");
    assert.equal(reasonOf(withExpiry(NOW)), "sign");
    assert.equal(reasonOf(withExpiry(NOW - 29)), "sign");
    assert.equal(reasonOf(withExpiry(NOW - 30)), "quote-expired");
  });

  void it("holds the size band at both edges of the quote", () => {
    const sized = (units: bigint, max: bigint): RequestPolicyInput => ({
      ...baseline(),
      quote: { ...quote(), maxBuyAssetUnits: max },
      requester: { payBalance: 10n ** 18n, payFeeBalance: 10n ** 18n },
      request: {
        ...request(),
        toAmount: units,
        fromAmount: qrlOutForAssetIn(units, BUY, 18) ?? 0n,
      },
    });
    assert.equal(reasonOf(sized(10n ** 15n, 10n ** 17n)), "sign");
    assert.equal(
      reasonOf(sized(10n ** 15n - 1n, 10n ** 17n)),
      "outside-limits",
    );
    assert.equal(reasonOf(sized(10n ** 17n, 10n ** 17n)), "sign");
    assert.equal(
      reasonOf(sized(10n ** 17n + 1n, 10n ** 17n)),
      "outside-limits",
    );
  });
});

void describe("hard caps", () => {
  void it("refuses a third swap in flight when the cap is 2", () => {
    const withInflight = (n: number): RequestPolicyInput => ({
      ...baseline(),
      counters: { ...counters(), inflight: n },
    });
    assert.equal(reasonOf(withInflight(1)), "sign");
    assert.equal(reasonOf(withInflight(2)), "inflight-cap");
  });

  void it("signs with one swap in flight and one unanswered order (caps 2 and 4)", () => {
    assert.equal(
      reasonOf({
        ...baseline(),
        counters: { ...counters(), inflight: 1, unanswered: 1 },
      }),
      "sign",
    );
    assert.equal(
      reasonOf({
        ...baseline(),
        counters: { ...counters(), unanswered: 2 },
      }),
      "sign",
    );
  });

  void it("refuses a fifth unanswered order when the cap is 4", () => {
    const wide = (unanswered: number): RequestPolicyInput => ({
      ...baseline(),
      counters: { ...counters(), unanswered },
    });
    assert.equal(reasonOf(wide(3)), "sign");
    assert.equal(reasonOf(wide(4)), "unanswered-cap");
  });

  void it("fails closed on counters that are no non-negative safe integers", () => {
    for (const bad of [
      Number.NaN,
      -1,
      1.5,
      Number.POSITIVE_INFINITY,
      2 ** 60,
    ]) {
      for (const key of [
        "inflight",
        "unanswered",
        "daySwaps",
        "retainedRows",
        "sponsoredLiveQrl",
        "sponsoredLiveEth",
      ] as const) {
        assert.equal(
          reasonOf({ ...baseline(), counters: { ...counters(), [key]: bad } }),
          "invalid-counters",
        );
      }
    }
    assert.equal(
      reasonOf({
        ...baseline(),
        counters: { ...counters(), hourUsedAssetUnits: -1n },
      }),
      "invalid-counters",
    );
  });

  void it("holds the amount bounds of the protocol on both sides", () => {
    const b = baseline();
    const tinyQrl = {
      ...b,
      request: { ...b.request, fromAmount: 10n ** 15n - 1n },
    };
    assert.equal(reasonOf(tinyQrl), "invalid-request");
    assert.equal(
      reasonOf({
        ...b,
        request: { ...b.request, fromAmount: 10n ** 15n },
      }),
      "sign",
    );
    const huge = buyingEth();
    assert.equal(
      reasonOf({
        ...huge,
        request: { ...huge.request, toAmount: 10n ** 24n + 1n },
        requester: { payBalance: 10n ** 30n, payFeeBalance: 10n ** 30n },
      }),
      "invalid-request",
    );
    assert.equal(
      reasonOf({
        ...huge,
        request: { ...huge.request, toAmount: 10n ** 24n },
        requester: { payBalance: 10n ** 30n, payFeeBalance: 10n ** 30n },
      }),
      "sign",
    );
  });

  void it("keeps the signing caps in one function", () => {
    assert.equal(
      capsIssue(
        { maxInflight: 2, maxUnanswered: 4 },
        { inflight: 0, unanswered: 0 },
      ),
      null,
    );
    assert.equal(
      capsIssue(
        { maxInflight: 2, maxUnanswered: 4 },
        { inflight: 2, unanswered: 0 },
      ),
      "inflight-cap",
    );
    assert.equal(
      capsIssue(
        { maxInflight: 2, maxUnanswered: 4 },
        { inflight: 1, unanswered: 4 },
      ),
      "unanswered-cap",
    );
  });
});

void describe("budgets", () => {
  void it("holds the per-hour budget to the unit", () => {
    const used = (hourUsedAssetUnits: bigint): RequestPolicyInput => ({
      ...baseline(),
      counters: { ...counters(), hourUsedAssetUnits },
    });
    const budget = limits().hourBudgetAssetUnits;
    assert.equal(reasonOf(used(budget - UNITS)), "sign");
    assert.equal(reasonOf(used(budget - UNITS + 1n)), "hour-budget");
  });

  void it("holds the per-day count and the retained-row budget", () => {
    const day = (daySwaps: number): RequestPolicyInput => ({
      ...baseline(),
      counters: { ...counters(), daySwaps },
    });
    assert.equal(reasonOf(day(39)), "sign");
    assert.equal(reasonOf(day(40)), "day-budget");
    const rows = (retainedRows: number): RequestPolicyInput => ({
      ...baseline(),
      counters: { ...counters(), retainedRows },
    });
    assert.equal(reasonOf(rows(59)), "sign");
    assert.equal(reasonOf(rows(60)), "retained-rows");
  });
});

void describe("inventory with reservations", () => {
  const qrlReserved = (reservedWei: bigint): RequestPolicyInput => ({
    ...baseline(),
    funds: { ...funds(), qrl: { ...funds().qrl, reservedWei } },
  });

  void it("takes the fee reserve, the floor and the reservations off the QRL balance", () => {
    const exact = 1_000n * E18 - 5n * E18 - 5n * E18 - FROM;
    assert.equal(reasonOf(qrlReserved(exact)), "sign");
    assert.equal(reasonOf(qrlReserved(exact + 1n)), "inventory");
  });

  void it("takes the gas reserve off the balance of the native coin", () => {
    const base = buyingEth();
    const withAsset = (reserved: bigint): RequestPolicyInput => ({
      ...base,
      funds: { ...base.funds, asset: { ...base.funds.asset, reserved } },
    });
    // balance 2e18 - gas reserve 1e16 - floor 5e16 = 1.94e18 before reservations
    const exact = 2n * E18 - 10n ** 16n - 5n * 10n ** 16n - UNITS;
    assert.equal(reasonOf(withAsset(exact)), "sign");
    assert.equal(reasonOf(withAsset(exact + 1n)), "inventory");
  });

  void it("leaves the gas reserve alone for a token and checks the gas balance apart", () => {
    const b = buyingEth();
    const units = 5_000_000n; // 5 USDC
    const sell = 2_020_000_000_000_000_000n;
    const usdc: RequestPolicyInput = {
      ...b,
      quote: {
        ...quote(),
        asset: "USDC",
        buyWeiPerUnit: 1_980_000_000_000_000_000n,
        sellWeiPerUnit: sell,
        minAssetUnits: 1_000_000n,
        maxBuyAssetUnits: 200_000_000n,
        maxSellAssetUnits: 200_000_000n,
      },
      request: {
        ...b.request,
        asset: "USDC",
        fromAmount: units,
        toAmount: qrlInForAssetOut(units, sell, 6) ?? 0n,
      },
      funds: {
        ...b.funds,
        asset: { balance: 55_000_000n, floor: 50_000_000n, reserved: 0n },
        ethGas: { balanceWei: 2n * E18, reserveWei: E18 },
      },
      limits: {
        ...b.limits,
        perOrderMaxAssetUnits: 200_000_000n,
        perOrderMinAssetUnits: 1_000_000n,
        hourBudgetAssetUnits: 600_000_000n,
      },
    };
    assert.equal(reasonOf(usdc), "sign");
    assert.equal(
      reasonOf({
        ...usdc,
        funds: {
          ...usdc.funds,
          asset: { ...usdc.funds.asset, floor: 50_000_001n },
        },
      }),
      "inventory",
    );
    assert.equal(
      reasonOf({
        ...usdc,
        funds: { ...usdc.funds, ethGas: { balanceWei: 1n, reserveWei: E18 } },
      }),
      "fee-reserve",
    );
  });
});

void describe("the requester", () => {
  void it("needs a fee balance beyond the payment when the pay coin pays fees", () => {
    const b = baseline();
    const pays = (payBalance: bigint, payFeeBalance: bigint) =>
      reasonOf({ ...b, requester: { payBalance, payFeeBalance } });
    assert.equal(pays(UNITS + 1n, UNITS + 1n), "sign");
    assert.equal(pays(UNITS, UNITS), "requester-fee-balance");
  });

  void it("needs a nonzero ETH balance when a token pays", () => {
    const b = baseline();
    const sell = 2_020_000_000_000_000_000n;
    const units = 5_000_000n;
    const usdc: RequestPolicyInput = {
      ...b,
      quote: {
        ...quote(),
        asset: "USDC",
        buyWeiPerUnit: 1_980_000_000_000_000_000n,
        sellWeiPerUnit: sell,
        minAssetUnits: 1_000_000n,
        maxBuyAssetUnits: 200_000_000n,
      },
      request: {
        ...b.request,
        asset: "USDC",
        toAmount: units,
        fromAmount:
          qrlOutForAssetIn(units, 1_980_000_000_000_000_000n, 6) ?? 0n,
      },
      limits: {
        ...b.limits,
        perOrderMaxAssetUnits: 200_000_000n,
        perOrderMinAssetUnits: 1_000_000n,
        hourBudgetAssetUnits: 600_000_000n,
      },
    };
    assert.equal(
      reasonOf({
        ...usdc,
        requester: { payBalance: units, payFeeBalance: 1n },
      }),
      "sign",
    );
    assert.equal(
      reasonOf({
        ...usdc,
        requester: { payBalance: units, payFeeBalance: 0n },
      }),
      "requester-fee-balance",
    );
    assert.equal(
      reasonOf({
        ...usdc,
        requester: { payBalance: units - 1n, payFeeBalance: 1n },
      }),
      "requester-pay-balance",
    );
  });

  void it("matches the taker's QRL account without regard to case and never the Ethereum account", () => {
    const b = baseline();
    const mixed = { ...b.request, takerQrlAccount: TAKER_Q.toUpperCase() };
    assert.equal(
      reasonOf({
        ...b,
        request: mixed,
        cooldownAccounts: new Set([TAKER_Q.toLowerCase()]),
      }),
      "taker-cooldown",
    );
    assert.equal(
      reasonOf({
        ...b,
        cooldownAccounts: new Set([TAKER_ETH.toLowerCase()]),
        inFlightAccounts: new Set([TAKER_ETH.toLowerCase()]),
      }),
      "sign",
    );
    assert.equal(
      reasonOf({
        ...b,
        inFlightAccounts: new Set([TAKER_Q.toLowerCase()]),
      }),
      "taker-in-flight",
    );
    assert.equal(
      reasonOf({
        ...b,
        cooldownAccounts: new Set(["0x" + "cd".repeat(20)]),
      }),
      "sign",
    );
  });
});

void describe("sponsoring", () => {
  void it("covers every sponsored order already live on the lock network", () => {
    const b = baseline();
    // QRL network: reserve 5e18, fee 2e18 each: two orders fit, three do not.
    const live = (sponsoredLiveQrl: number): RequestPolicyInput => ({
      ...b,
      counters: { ...b.counters, sponsoredLiveQrl },
    });
    assert.equal(reasonOf(live(1)), "sign");
    assert.equal(reasonOf(live(2)), "sponsor-fee-reserve");
  });

  void it("counts live sponsored orders per lock network", () => {
    // Two sponsored orders that lock ETH do not use the QRL reserve.
    const q = baseline();
    assert.equal(
      reasonOf({ ...q, counters: { ...q.counters, sponsoredLiveEth: 2 } }),
      "sign",
    );
    // Two sponsored orders that lock QRL do not use the ETH reserve.
    const e = buyingEth();
    assert.equal(
      reasonOf({ ...e, counters: { ...e.counters, sponsoredLiveQrl: 5 } }),
      "sign",
    );
    // The ETH network refuses once its own count reaches the reserve.
    assert.equal(
      reasonOf({ ...e, counters: { ...e.counters, sponsoredLiveEth: 10 } }),
      "sponsor-fee-reserve",
    );
  });

  void it("reads the ETH network for an order that locks ETH", () => {
    const b = buyingEth();
    assert.equal(reasonOf(b), "sign");
    assert.equal(
      reasonOf({ ...b, sponsor: { ...b.sponsor, ethFeeWei: 10n ** 16n + 1n } }),
      "sponsor-fee-reserve",
    );
  });

  void it("does not ask for sponsoring on a self payout", () => {
    const b = baseline();
    assert.equal(
      reasonOf({
        ...b,
        request: { ...b.request, payout: "self" },
        sponsor: { ...b.sponsor, enabled: false },
        quote: { ...quote(), sponsoredPayout: false },
      }),
      "sign",
    );
  });
});

void describe("live maxima", () => {
  const prices = { buyWeiPerUnit: BUY, sellWeiPerUnit: SELL };
  const maxima = (c: LiveCounters, f: MakerFunds, l = limits()) =>
    computeLiveMaxima({
      asset: "ETH",
      prices,
      limits: l,
      counters: c,
      funds: f,
    });

  void it("starts at the per-order cap", () => {
    assert.deepEqual(maxima(counters(), funds()), {
      maxBuyAssetUnits: 10n ** 17n,
      maxSellAssetUnits: 10n ** 17n,
    });
  });

  void it("shrinks to what is left of the hour budget", () => {
    const m = maxima(
      { ...counters(), hourUsedAssetUnits: 3n * 10n ** 17n - 4n * 10n ** 16n },
      funds(),
    );
    assert.equal(m.maxBuyAssetUnits, 4n * 10n ** 16n);
    assert.equal(m.maxSellAssetUnits, 4n * 10n ** 16n);
  });

  void it("shrinks to the inventory of the side the maker pays from", () => {
    const f = funds();
    const m = maxima(counters(), {
      ...f,
      qrl: { ...f.qrl, reservedWei: 1_000n * E18 - 10n * E18 - 20n * E18 },
      asset: {
        ...f.asset,
        reserved: 2n * E18 - 10n ** 16n - 5n * 10n ** 16n - 10n ** 16n,
      },
    });
    // 20 QRL at 1683 QRL per ETH is 0.0118... ETH, rounded down.
    assert.equal(m.maxBuyAssetUnits, (20n * E18 * E18) / BUY);
    assert.equal(m.maxSellAssetUnits, 10n ** 16n);
  });

  void it("is 0 on a closed side and for an unknown asset", () => {
    assert.deepEqual(
      computeLiveMaxima({
        asset: "ETH",
        prices: { buyWeiPerUnit: 0n, sellWeiPerUnit: SELL },
        limits: limits(),
        counters: counters(),
        funds: funds(),
      }),
      { maxBuyAssetUnits: 0n, maxSellAssetUnits: 10n ** 17n },
    );
    assert.deepEqual(
      computeLiveMaxima({
        asset: "DOGE",
        prices,
        limits: limits(),
        counters: counters(),
        funds: funds(),
      }),
      { maxBuyAssetUnits: 0n, maxSellAssetUnits: 0n },
    );
  });
});

/** Deterministic generator: bigint below `bound`. */
function makeRng(seed: bigint): (bound: bigint) => bigint {
  let state = seed;
  return (bound) => {
    state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    const hi = state;
    state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    return (((hi >> 20n) << 44n) | (state >> 20n)) % bound;
  };
}

void describe("the published maxima and the policy agree", () => {
  void it("signs a request at each published maximum and refuses one unit more where the policy binds", () => {
    const rng = makeRng(42n);
    let signedBuy = 0;
    let signedSell = 0;
    let refusedPast = 0;
    for (let i = 0; i < 400; i += 1) {
      const l: RequestLimits = {
        ...limits(),
        perOrderMaxAssetUnits: 10n ** 15n + rng(10n ** 17n),
        hourBudgetAssetUnits: 10n ** 15n + rng(4n * 10n ** 17n),
      };
      const c: LiveCounters = {
        ...counters(),
        hourUsedAssetUnits: rng(l.hourBudgetAssetUnits / 2n + 1n),
      };
      const f = funds();
      const fs: MakerFunds = {
        ...f,
        qrl: { ...f.qrl, reservedWei: rng(1_000n * E18 - 9n * E18) },
        asset: { ...f.asset, reserved: rng(2n * E18 - 6n * 10n ** 16n) },
      };
      const built = buildQuoteTerms({
        asset: "ETH",
        nowS: NOW,
        mid: { milli: 1_700_000n, atS: null },
        maxMidAgeS: 600,
        spreadBps: 100n,
        limits: l,
        counters: c,
        funds: fs,
      });
      if (built === null) continue;
      const q: PublishedQuote = {
        ...quote(),
        ...built,
      };
      const base: RequestPolicyInput = {
        ...baseline(),
        limits: l,
        counters: c,
        funds: fs,
        quote: q,
        requester: { payBalance: 10n ** 24n, payFeeBalance: 10n ** 24n },
      };
      if (built.maxBuyAssetUnits > 0n) {
        const units = built.maxBuyAssetUnits;
        const d = decideRequest({
          ...base,
          request: {
            ...base.request,
            direction: "qrl->eth",
            toAmount: units,
            fromAmount: qrlOutForAssetIn(units, built.buyWeiPerUnit, 18) ?? 0n,
          },
        });
        assert.equal(d.decision, "sign");
        signedBuy += 1;
      }
      if (built.maxSellAssetUnits > 0n) {
        const units = built.maxSellAssetUnits;
        const toAmount =
          qrlInForAssetOut(units, built.sellWeiPerUnit, 18) ?? 0n;
        const at = (n: bigint, quoteMax: bigint): RequestDecision2 =>
          decideRequest({
            ...base,
            quote: { ...q, maxSellAssetUnits: quoteMax },
            request: {
              ...base.request,
              direction: "eth->qrl",
              fromAmount: n,
              toAmount:
                qrlInForAssetOut(n, built.sellWeiPerUnit, 18) ?? toAmount,
            },
          });
        assert.equal(at(units, units).decision, "sign");
        signedSell += 1;
        if (units < l.perOrderMaxAssetUnits) {
          const past = at(units + 1n, units + 1n);
          assert.equal(past.decision, "refuse");
          refusedPast += 1;
        }
      }
    }
    assert.ok(signedBuy > 50 && signedSell > 50 && refusedPast > 20);
  });
});

type RequestDecision2 = ReturnType<typeof decideRequest>;

void describe("fill gate", () => {
  const args = (
    over: Partial<Parameters<typeof decideFillSelection>[0]> = {},
  ): Parameters<typeof decideFillSelection>[0] => ({
    inflight: 0,
    maxInflight: 2,
    orderExpiresAt: NOW + 480,
    nowS: NOW,
    orderAssetUnits: UNITS,
    hourUsedAssetUnits: 0n,
    daySwaps: 0,
    hourBudgetAssetUnits: 3n * 10n ** 17n,
    dayMaxSwaps: 40,
    ...over,
  });
  const gate = (
    over: Partial<Parameters<typeof decideFillSelection>[0]> = {},
  ) => decideFillSelection(args(over));

  void it("selects while swaps in flight are under the cap", () => {
    assert.deepEqual(gate(), { decision: "select" });
    assert.deepEqual(gate({ inflight: 1 }), { decision: "select" });
    assert.deepEqual(gate({ inflight: 2 }), {
      decision: "decline",
      reason: "inflight-cap",
    });
  });

  void it("needs 300 s of order life left", () => {
    assert.deepEqual(gate({ orderExpiresAt: NOW + 300 }), {
      decision: "select",
    });
    assert.deepEqual(gate({ orderExpiresAt: NOW + 299 }), {
      decision: "decline",
      reason: "order-life-short",
    });
  });

  void it("reports the in-flight cap first", () => {
    assert.deepEqual(gate({ inflight: 2, orderExpiresAt: NOW + 10 }), {
      decision: "decline",
      reason: "inflight-cap",
    });
  });

  void it("declines a fill that would pass the hour or the day budget", () => {
    const budget = 3n * 10n ** 17n;
    assert.deepEqual(gate({ hourUsedAssetUnits: budget - UNITS }), {
      decision: "select",
    });
    assert.deepEqual(gate({ hourUsedAssetUnits: budget - UNITS + 1n }), {
      decision: "decline",
      reason: "hour-budget",
    });
    assert.deepEqual(gate({ daySwaps: 39 }), { decision: "select" });
    assert.deepEqual(gate({ daySwaps: 40 }), {
      decision: "decline",
      reason: "day-budget",
    });
  });

  void it("stops four orders that each passed the hour budget at signing", () => {
    // Hour budget 0.3 ETH, 0.2 used: four orders of 0.1 each sign (the
    // signing check sees 0.2 + 0.1), but only one of them may fill.
    const base = baseline();
    const counted = { ...counters(), hourUsedAssetUnits: 2n * 10n ** 17n };
    const order = (): OrderToSign => {
      const d = decideRequest({
        ...base,
        counters: counted,
        request: {
          ...base.request,
          toAmount: 10n ** 17n,
          fromAmount: qrlOutForAssetIn(10n ** 17n, BUY, 18) ?? 0n,
        },
        requester: { payBalance: 10n ** 18n, payFeeBalance: 10n ** 18n },
      });
      assert.equal(d.decision, "sign");
      return d.order;
    };
    const orders = [order(), order(), order(), order()];
    let used = 2n * 10n ** 17n;
    let selected = 0;
    for (const o of orders) {
      const g = gate({
        orderAssetUnits: committedAssetUnits(o),
        hourUsedAssetUnits: used,
        inflight: 0,
      });
      if (g.decision === "select") {
        selected += 1;
        used += committedAssetUnits(o);
      } else {
        assert.equal(g.reason, "hour-budget");
      }
    }
    assert.equal(selected, 1);
    assert.equal(used, 3n * 10n ** 17n);
  });

  void it("declines input that is no safe integer or no valid limit", () => {
    const bad = [
      { inflight: Number.NaN },
      { inflight: -1 },
      { maxInflight: Number.NaN },
      { maxInflight: 0 },
      { nowS: Number.NaN },
      { orderExpiresAt: Number.NaN },
      { daySwaps: Number.NaN },
      { dayMaxSwaps: Number.NaN },
      { hourBudgetAssetUnits: 0n },
      { hourUsedAssetUnits: -1n },
      { orderAssetUnits: -1n },
    ];
    for (const over of bad) {
      assert.deepEqual(gate(over), {
        decision: "decline",
        reason: "invalid-input",
      });
    }
    const missing = Object.assign(args(), { maxInflight: undefined });
    assert.equal(decideFillSelection(missing).decision, "decline");
    const noExpiry = Object.assign(args(), { orderExpiresAt: undefined });
    assert.equal(decideFillSelection(noExpiry).decision, "decline");
  });
});

void describe("limits and the clock fail closed", () => {
  void it("refuses a NaN or missing limit, clock or expiry", () => {
    const b = baseline();
    for (const key of ["maxInflight", "maxUnanswered"] as const) {
      for (const value of [Number.NaN, undefined, 0]) {
        assert.equal(
          reasonOf({
            ...b,
            limits: Object.assign(limits(), { [key]: value }),
          }),
          "invalid-limits",
        );
      }
    }
    assert.equal(
      reasonOf({ ...b, limits: { ...limits(), hourBudgetAssetUnits: 0n } }),
      "invalid-limits",
    );
    assert.equal(reasonOf({ ...b, nowS: Number.NaN }), "invalid-limits");
    assert.equal(
      reasonOf({ ...b, quote: { ...quote(), expiresAt: Number.NaN } }),
      "quote-unknown",
    );
    assert.equal(
      reasonOf({
        ...b,
        quote: Object.assign(quote(), { expiresAt: undefined }),
      }),
      "quote-unknown",
    );
  });

  void it("publishes no quote on an invalid limit or clock", () => {
    assert.equal(
      buildQuoteTerms({
        asset: "ETH",
        nowS: NOW,
        mid: { milli: 1_700_000n, atS: null },
        maxMidAgeS: 600,
        spreadBps: 100n,
        limits: { ...limits(), maxInflight: Number.NaN },
        counters: counters(),
        funds: funds(),
      }),
      null,
    );
  });

  void it("compares the maker account without regard to case", () => {
    const b = baseline();
    const lower = "Q" + "ab".repeat(64);
    assert.equal(
      reasonOf({
        ...b,
        quote: { ...quote(), makerQrlAccount: lower },
        request: { ...b.request, makerQrlAccount: lower.toUpperCase() },
      }),
      "sign",
    );
  });
});

void describe("idle capital", () => {
  void it("keeps swaps in flight and locked value under the caps over random sequences", () => {
    let declinedCap = 0;
    let declinedLife = 0;
    let declinedHour = 0;
    let declinedDay = 0;
    for (const maxInflight of [1, 2, 3, 4]) {
      const rng = makeRng(BigInt(maxInflight) * 7919n);
      const l: RequestLimits = {
        ...limits(),
        maxInflight,
        maxUnanswered: 4,
        hourBudgetAssetUnits: 3n * 10n ** 17n,
        dayMaxSwaps: 25,
        maxRetainedRows: 1_000_000,
      };
      let hourUsed = 0n; // filled value in the current hour
      let daySwaps = 0; // fills in the current day
      const open: OrderToSign[] = []; // unanswered orders
      const filled: OrderToSign[] = []; // swaps in flight
      let peak = 0n;
      let signed = 0;
      let fills = 0;
      for (let step = 0; step < 3_000; step += 1) {
        if (step % 100 === 0) hourUsed = 0n;
        if (step % 1_000 === 0) daySwaps = 0;
        const c: LiveCounters = {
          ...counters(),
          inflight: filled.length,
          unanswered: open.length,
          hourUsedAssetUnits: hourUsed,
          daySwaps,
        };
        const q = quote();
        const buy = rng(2n) === 0n;
        const units =
          q.minAssetUnits + rng(q.maxBuyAssetUnits - q.minAssetUnits + 1n);
        const r: SwapRequestTerms = buy
          ? {
              ...request(),
              direction: "qrl->eth",
              toAmount: units,
              fromAmount: qrlOutForAssetIn(units, BUY, 18) ?? 0n,
            }
          : {
              ...request(),
              direction: "eth->qrl",
              fromAmount: units,
              toAmount: qrlInForAssetOut(units, SELL, 18) ?? 0n,
            };
        const d = decideRequest({
          ...baseline(),
          request: r,
          limits: l,
          counters: c,
          requester: { payBalance: 10n ** 24n, payFeeBalance: 10n ** 24n },
        });
        if (d.decision === "sign") {
          open.push(d.order);
          signed += 1;
        }
        // A random event: a proposal reaches the gate, a swap finishes, an
        // order expires.
        const event = rng(4n);
        if (event <= 1n && open.length > 0) {
          const [o] = open.splice(Number(rng(BigInt(open.length))), 1);
          if (o !== undefined) {
            const gateDecision = decideFillSelection({
              inflight: filled.length,
              maxInflight,
              orderExpiresAt: o.expiresAt,
              nowS: o.issuedAt + Number(rng(481n)),
              orderAssetUnits: committedAssetUnits(o),
              hourUsedAssetUnits: hourUsed,
              daySwaps,
              hourBudgetAssetUnits: l.hourBudgetAssetUnits,
              dayMaxSwaps: l.dayMaxSwaps,
            });
            if (gateDecision.decision === "select") {
              filled.push(o);
              fills += 1;
              hourUsed += committedAssetUnits(o);
              daySwaps += 1;
            } else if (gateDecision.reason === "inflight-cap") {
              declinedCap += 1;
            } else if (gateDecision.reason === "order-life-short") {
              declinedLife += 1;
            } else if (gateDecision.reason === "hour-budget") {
              declinedHour += 1;
            } else if (gateDecision.reason === "day-budget") {
              declinedDay += 1;
            }
          }
        } else if (event === 2n && filled.length > 0) {
          filled.splice(Number(rng(BigInt(filled.length))), 1);
        } else if (event === 3n && open.length > 0) {
          open.splice(Number(rng(BigInt(open.length))), 1);
        }
        const locked = filled.reduce(
          (sum, o) => sum + committedAssetUnits(o),
          0n,
        );
        if (locked > peak) peak = locked;
        assert.ok(hourUsed <= l.hourBudgetAssetUnits);
        assert.ok(daySwaps <= l.dayMaxSwaps);
        assert.ok(filled.length <= maxInflight);
        assert.ok(open.length <= l.maxUnanswered);
        assert.ok(locked <= l.perOrderMaxAssetUnits * BigInt(maxInflight));
      }
      assert.ok(signed > 100);
      assert.ok(fills > 50);
      assert.ok(peak > 0n);
    }
    assert.ok(declinedCap > 0 && declinedLife > 0);
    assert.ok(declinedHour > 0 && declinedDay > 0);
  });
});

void describe("buildQuoteTerms", () => {
  const build = (over: Partial<Parameters<typeof buildQuoteTerms>[0]> = {}) =>
    buildQuoteTerms({
      asset: "ETH",
      nowS: NOW,
      mid: { milli: 1_700_000n, atS: NOW - 5 },
      maxMidAgeS: 600,
      spreadBps: 100n,
      limits: limits(),
      counters: counters(),
      funds: funds(),
      ...over,
    });

  void it("quotes both sides from a fresh mid with the live limits", () => {
    assert.deepEqual(build(), {
      asset: "ETH",
      buyWeiPerUnit: BUY,
      sellWeiPerUnit: SELL,
      minAssetUnits: 10n ** 15n,
      maxBuyAssetUnits: 10n ** 17n,
      maxSellAssetUnits: 10n ** 17n,
    });
  });

  void it("quotes a 6-decimal asset at its own protocol minimum", () => {
    const l = { ...limits(), perOrderMinAssetUnits: 1n };
    const built = build({
      asset: "USDC",
      mid: { milli: 2_000n, atS: null },
      limits: {
        ...l,
        perOrderMaxAssetUnits: 200_000_000n,
        hourBudgetAssetUnits: 600_000_000n,
      },
      funds: {
        ...funds(),
        asset: { balance: 1_000_000_000n, floor: 5_000_000n, reserved: 0n },
      },
    });
    if (built === null) assert.fail("a quote is expected");
    assert.equal(built.minAssetUnits, 1_000_000n);
    assert.equal(built.buyWeiPerUnit, 1_980_000_000_000_000_000n);
    assert.equal(built.sellWeiPerUnit, 2_020_000_000_000_000_000n);
    assert.equal(built.maxSellAssetUnits, 200_000_000n);
  });

  void it("publishes nothing without a mid, with an unknown asset or a bad spread", () => {
    assert.equal(build({ mid: null }), null);
    assert.equal(build({ asset: "DOGE" }), null);
    assert.equal(build({ spreadBps: 0n }), null);
  });

  void it("holds the mid age bound with the feed on", () => {
    assert.notEqual(
      build({ mid: { milli: 1_700_000n, atS: NOW - 600 } }),
      null,
    );
    assert.equal(build({ mid: { milli: 1_700_000n, atS: NOW - 601 } }), null);
  });

  void it("counts a pinned mid as fresh with the feed off", () => {
    assert.notEqual(
      build({ nowS: NOW + 10_000_000, mid: { milli: 1_700_000n, atS: null } }),
      null,
    );
  });

  void it("closes the buy side when the QRL inventory cannot fund the smallest order", () => {
    const f = funds();
    const built = build({
      funds: {
        ...f,
        qrl: { ...f.qrl, reservedWei: 1_000n * E18 - 10n * E18 - 1n * E18 },
      },
    });
    if (built === null) assert.fail("a quote is expected");
    assert.equal(built.buyWeiPerUnit, 0n);
    assert.equal(built.maxBuyAssetUnits, 0n);
    assert.equal(built.sellWeiPerUnit, SELL);
  });

  void it("closes the sell side when the asset inventory is under the floor", () => {
    const f = funds();
    const built = build({
      funds: { ...f, asset: { ...f.asset, balance: f.asset.floor } },
    });
    if (built === null) assert.fail("a quote is expected");
    assert.equal(built.sellWeiPerUnit, 0n);
    assert.equal(built.maxSellAssetUnits, 0n);
    assert.equal(built.buyWeiPerUnit, BUY);
  });

  void it("publishes nothing when both sides are closed", () => {
    const f = funds();
    assert.equal(
      build({
        funds: {
          ...f,
          qrl: { ...f.qrl, balanceWei: 0n },
          asset: { ...f.asset, balance: 0n },
        },
      }),
      null,
    );
    assert.equal(
      build({
        counters: { ...counters(), hourUsedAssetUnits: 3n * 10n ** 17n },
      }),
      null,
    );
  });

  void it("closes the whole quote at a cap, a budget or a broken fee reserve", () => {
    assert.equal(build({ counters: { ...counters(), inflight: 2 } }), null);
    assert.equal(build({ counters: { ...counters(), daySwaps: 40 } }), null);
    assert.equal(
      build({ counters: { ...counters(), retainedRows: 60 } }),
      null,
    );
    const f = funds();
    assert.equal(
      build({
        funds: { ...f, ethGas: { balanceWei: 0n, reserveWei: 10n ** 16n } },
      }),
      null,
    );
  });
});

void describe("published bounds stay inside the protocol's", () => {
  const rich = (): MakerFunds => ({
    qrl: {
      balanceWei: 10n ** 25n,
      feeReserveWei: 5n * E18,
      floorWei: 5n * E18,
      reservedWei: 0n,
    },
    asset: { balance: 10n ** 24n, floor: 0n, reserved: 0n },
    ethGas: { balanceWei: 2n * E18, reserveWei: 10n ** 16n },
  });
  const wide = (): RequestLimits => ({
    ...limits(),
    perOrderMaxAssetUnits: 10n ** 30n,
    perOrderMinAssetUnits: 1n,
    hourBudgetAssetUnits: 10n ** 31n,
  });

  const cases = [
    { asset: "USDC", decimals: 6, midMilli: 2_000n },
    // 0.05 QRL per USDC: the protocol's asset maximum binds first.
    { asset: "USDC", decimals: 6, midMilli: 50n },
    // 0.001 QRL per USDC: one USDC is worth less than the QRL minimum.
    { asset: "USDC", decimals: 6, midMilli: 1n },
    { asset: "ETH", decimals: 18, midMilli: 1_700_000n },
  ];

  for (const c of cases) {
    void it(`signs a request at each published bound for ${c.asset} at mid ${String(c.midMilli)}`, () => {
      const built = buildQuoteTerms({
        asset: c.asset,
        nowS: NOW,
        mid: { milli: c.midMilli, atS: null },
        maxMidAgeS: 600,
        spreadBps: 100n,
        limits: wide(),
        counters: counters(),
        funds: rich(),
      });
      if (built === null) assert.fail("a quote is expected");
      const q: PublishedQuote = { ...quote(), ...built };
      const base: RequestPolicyInput = {
        ...baseline(),
        limits: wide(),
        funds: rich(),
        quote: q,
        requester: { payBalance: 10n ** 40n, payFeeBalance: 10n ** 40n },
      };
      const assetMax = c.asset === "ETH" ? 10n ** 24n : 10n ** 13n;
      let checked = 0;
      for (const units of [built.minAssetUnits, built.maxBuyAssetUnits]) {
        if (built.buyWeiPerUnit === 0n) break;
        const from = qrlOutForAssetIn(units, built.buyWeiPerUnit, c.decimals);
        const d = decideRequest({
          ...base,
          request: {
            ...base.request,
            asset: c.asset,
            direction: "qrl->eth",
            toAmount: units,
            fromAmount: from ?? 0n,
          },
        });
        assert.equal(d.decision, "sign");
        checked += 1;
      }
      for (const units of [built.minAssetUnits, built.maxSellAssetUnits]) {
        if (built.sellWeiPerUnit === 0n) break;
        const to = qrlInForAssetOut(units, built.sellWeiPerUnit, c.decimals);
        const d = decideRequest({
          ...base,
          request: {
            ...base.request,
            asset: c.asset,
            direction: "eth->qrl",
            fromAmount: units,
            toAmount: to ?? 0n,
          },
        });
        assert.equal(d.decision, "sign");
        checked += 1;
      }
      assert.equal(checked, 4);
      assert.ok(built.maxBuyAssetUnits <= assetMax);
      assert.ok(built.maxSellAssetUnits <= assetMax);
      assert.ok(built.minAssetUnits >= (ASSET_MIN[c.asset] ?? 0n));
      // The minimum is worth the QRL minimum on each side.
      const buyMin = qrlOutForAssetIn(
        built.minAssetUnits,
        built.buyWeiPerUnit,
        c.decimals,
      );
      assert.ok((buyMin ?? 0n) >= 10n ** 15n);
      const sellMin = qrlInForAssetOut(
        built.minAssetUnits,
        built.sellWeiPerUnit,
        c.decimals,
      );
      assert.ok((sellMin ?? 0n) >= 10n ** 15n);
      // And one unit below it is not worth the minimum on the dearer side.
      if (c.midMilli === 1n) {
        const below = qrlOutForAssetIn(
          built.minAssetUnits - 1n,
          built.buyWeiPerUnit,
          c.decimals,
        );
        assert.ok((below ?? 0n) < 10n ** 15n);
      }
      // The QRL maximum holds on both sides.
      const buyTop = qrlOutForAssetIn(
        built.maxBuyAssetUnits,
        built.buyWeiPerUnit,
        c.decimals,
      );
      assert.ok((buyTop ?? 0n) <= 10n ** 24n);
      const sellTop = qrlInForAssetOut(
        built.maxSellAssetUnits,
        built.sellWeiPerUnit,
        c.decimals,
      );
      assert.ok((sellTop ?? 0n) <= 10n ** 24n);
    });
  }

  void it("clamps to the asset maximum when the QRL bound is far away", () => {
    const built = buildQuoteTerms({
      asset: "USDC",
      nowS: NOW,
      mid: { milli: 50n, atS: null },
      maxMidAgeS: 600,
      spreadBps: 100n,
      limits: wide(),
      counters: counters(),
      funds: rich(),
    });
    if (built === null) assert.fail("a quote is expected");
    assert.equal(built.maxBuyAssetUnits, 10n ** 13n);
    assert.equal(built.maxSellAssetUnits, 10n ** 13n);
  });

  void it("closes a side with no size left", () => {
    // At 1 milli the QRL minimum needs about 1.01 million units on the buy
    // side; with only 1,000,000 units of the asset in stock the sell side
    // has no size left, and the buy side stays.
    const f = rich();
    const built = buildQuoteTerms({
      asset: "USDC",
      nowS: NOW,
      mid: { milli: 1n, atS: null },
      maxMidAgeS: 600,
      spreadBps: 100n,
      limits: wide(),
      counters: counters(),
      funds: { ...f, asset: { balance: 1_000_000n, floor: 0n, reserved: 0n } },
    });
    if (built === null) assert.fail("a quote is expected");
    assert.equal(built.sellWeiPerUnit, 0n);
    assert.equal(built.maxSellAssetUnits, 0n);
    assert.ok(built.buyWeiPerUnit > 0n);
  });
});

const ASSET_MIN: Record<string, bigint> = {
  ETH: 10n ** 15n,
  USDC: 10n ** 6n,
};
