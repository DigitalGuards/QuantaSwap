// Persistence tests for the in-flight swap. The preimage in localStorage
// is safety-critical (losing it strands funds until the refund path), so
// roundtrips and preserved legacy-chain records are pinned here.

import { beforeEach, describe, expect, it } from "vitest";
import { PRELOCK_INITIATOR_TIMEOUT_S } from "../config";
import {
  clearActiveSwap,
  clearPrelockStage,
  clearSignedOrderStage,
  hasCurrentTermBinding,
  hasLegacySwapState,
  SWAP_STORAGE_KEY,
  ORDER_STORAGE_KEY,
  PRELOCK_STORAGE_KEY,
  loadActiveSwap,
  loadMyOrder,
  loadPrelockStage,
  loadSignedOrderStage,
  prelockStageS,
  saveActiveSwap,
  saveMyOrder,
  savePrelockStage,
  saveSignedOrderStage,
  swapCreditScanSinceS,
  type ActiveSwap,
  type PrelockStage,
} from "./activeSwap";

// Minimal localStorage for the node test environment.
function stubStorage(): void {
  const store = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
}

const swap: ActiveSwap = {
  role: "maker",
  termsBindingVersion: 1,
  orderId: "order-1",
  bookId: "primary",
  takerToken: null,
  direction: "eth->qrl",
  ethAsset: "ETH",
  fromAmount: "1000000000000000000",
  toAmount: "5000000000000000000",
  makerEthAccount: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  makerQrlAccount: `Q${"c".repeat(128)}`,
  takerEthAccount: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  takerQrlAccount: `Q${"d".repeat(128)}`,
  preimage: `0x${"34".repeat(32)}`,
  hashlock: `0x${"12".repeat(32)}`,
  initiatorTimeout: 1_800_007_200,
  responderTimeout: 1_800_003_600,
  createdAt: 1_800_000_000,
};

beforeEach(stubStorage);

describe("active swap persistence", () => {
  it.each([
    null,
    [],
    { ...swap, direction: "invalid" },
    { ...swap, fromAmount: 42 },
    { ...swap, ethAsset: null },
    { ...swap, bookId: 42 },
    { ...swap, initiatorTimeout: "1800007200" },
    { ...swap, intent: { intent: {}, auth: {} } },
    { ...swap, fill: { fill: {}, auth: {} } },
    { ...swap, acceptedPrelock: { hashlock: swap.hashlock } },
  ])("rejects malformed recovery state and preserves its stored bytes: %j", (value) => {
    const raw = JSON.stringify(value);
    localStorage.setItem(SWAP_STORAGE_KEY, raw);
    expect(loadActiveSwap()).toBeNull();
    expect(localStorage.getItem(SWAP_STORAGE_KEY)).toBe(raw);
  });
  it("roundtrips save -> load, preimage included", () => {
    saveActiveSwap(swap);
    expect(loadActiveSwap()).toEqual(swap);
  });

  it("returns null when nothing is stored", () => {
    expect(loadActiveSwap()).toBeNull();
  });

  it("returns null on corrupted JSON instead of throwing", () => {
    localStorage.setItem(SWAP_STORAGE_KEY, "{not json");
    expect(loadActiveSwap()).toBeNull();
  });

  it("clears", () => {
    saveActiveSwap(swap);
    clearActiveSwap();
    expect(loadActiveSwap()).toBeNull();
  });

  it("normalizes swaps stored before the taker token existed", () => {
    const { takerToken: _omit, ...legacy } = swap;
    localStorage.setItem(SWAP_STORAGE_KEY, JSON.stringify(legacy));
    expect(loadActiveSwap()).toEqual({ ...swap, takerToken: null });
  });

  it("hydrates swaps stored before the ETH-leg asset existed as native ETH", () => {
    const { ethAsset: _omit, ...legacy } = swap;
    localStorage.setItem(SWAP_STORAGE_KEY, JSON.stringify(legacy));
    expect(loadActiveSwap()).toEqual({ ...swap, ethAsset: "ETH" });
  });

  it("keeps a stored stable-pair asset intact", () => {
    saveActiveSwap({ ...swap, ethAsset: "USDC" });
    expect(loadActiveSwap()?.ethAsset).toBe("USDC");
    saveActiveSwap({ ...swap, ethAsset: "tUSDT" });
    expect(loadActiveSwap()?.ethAsset).toBe("tUSDT");
  });

  it("rejects an unknown persisted asset and retains its recovery bytes", () => {
    const raw = JSON.stringify({ ...swap, ethAsset: "DOGE" });
    localStorage.setItem(SWAP_STORAGE_KEY, raw);
    expect(loadActiveSwap()).toBeNull();
    expect(localStorage.getItem(SWAP_STORAGE_KEY)).toBe(raw);
  });

  it("persists a selected mirror and rejects an invalid stored identity", () => {
    saveActiveSwap({ ...swap, bookId: "community" });
    expect(loadActiveSwap()?.bookId).toBe("community");
    localStorage.setItem(SWAP_STORAGE_KEY, JSON.stringify({ ...swap, bookId: "../not-an-origin" }));
    expect(loadActiveSwap()).toBeNull();
  });

  it("roundtrips the prelocked flag and leaves classic swaps without it", () => {
    saveActiveSwap({ ...swap, prelocked: true });
    expect(loadActiveSwap()?.prelocked).toBe(true);
    saveActiveSwap(swap);
    expect(loadActiveSwap()?.prelocked).toBeUndefined();
  });

  it("roundtrips a request sent on the QRL chain, before and after the maker's fill", () => {
    const chainTake = {
      registry: `Q${"Ab".repeat(64)}`,
      maker: `Q${"c".repeat(128)}`,
      orderId: `0x${"01".repeat(32)}`,
      orderBytes: "0x5175616e7461",
      intentBytes: "0x5175616e7462",
      intentId: `0x${"02".repeat(32)}`,
      intentIssuedAt: 1_800_000_000,
      intentExpiresAt: 1_800_000_120,
      releaseSecret: `0x${"03".repeat(32)}`,
      fromBlock: 3684,
    };
    const waiting: ActiveSwap = { ...swap, role: "taker", hashlock: null, chainTake };
    saveActiveSwap(waiting);
    expect(loadActiveSwap()).toEqual(waiting);
    const filled: ActiveSwap = {
      ...waiting,
      chainTake: {
        ...chainTake,
        txHash: `0x${"04".repeat(64)}`,
        fill: {
          bytes: "0x5175616e7463",
          blockNumber: 3687,
          blockHash: `0x${"05".repeat(64)}`,
          transactionHash: `0x${"06".repeat(64)}`,
        },
      },
    };
    saveActiveSwap(filled);
    expect(loadActiveSwap()).toEqual(filled);
  });

  it.each([
    ["an account in mixed case", { maker: `Q${"C".repeat(128)}` }],
    ["a short order id", { orderId: "0x01" }],
    ["a missing secret", { releaseSecret: undefined }],
    ["a 32-byte request hash", { txHash: `0x${"04".repeat(32)}` }],
    ["a fractional block", { fromBlock: 1.5 }],
  ])("rejects a chain request record with %s and keeps its bytes", (_name, change) => {
    const raw = JSON.stringify({
      ...swap,
      role: "taker",
      hashlock: null,
      chainTake: {
        registry: `Q${"ab".repeat(64)}`,
        maker: `Q${"c".repeat(128)}`,
        orderId: `0x${"01".repeat(32)}`,
        orderBytes: "0x51",
        intentBytes: "0x52",
        intentId: `0x${"02".repeat(32)}`,
        intentIssuedAt: 1_800_000_000,
        intentExpiresAt: 1_800_000_120,
        releaseSecret: `0x${"03".repeat(32)}`,
        fromBlock: 3684,
        ...change,
      },
    });
    localStorage.setItem(SWAP_STORAGE_KEY, raw);
    expect(loadActiveSwap()).toBeNull();
    expect(localStorage.getItem(SWAP_STORAGE_KEY)).toBe(raw);
  });

  it("distinguishes current order-book records from legacy recovery state", () => {
    const { termsBindingVersion: _version, ...legacy } = swap;
    expect(hasCurrentTermBinding(swap)).toBe(true);
    expect(hasCurrentTermBinding(legacy)).toBe(false);
    expect(hasCurrentTermBinding({ ...legacy, role: "sandbox" })).toBe(true);
  });
});

describe("legacy testnet preservation", () => {
  it("preserves the old sandbox record without adopting it on v3", () => {
    localStorage.setItem(
      "quantaswap.demo.v1",
      JSON.stringify({
        direction: "qrl->eth",
        preimage: swap.preimage,
        hashlock: swap.hashlock,
        fromAmount: swap.fromAmount,
        toAmount: swap.toAmount,
        ethAccount: swap.makerEthAccount,
        qrlAccount: swap.makerQrlAccount,
        initiatorTimeout: swap.initiatorTimeout,
        responderTimeout: swap.responderTimeout,
        createdAt: swap.createdAt,
      }),
    );
    const original = localStorage.getItem("quantaswap.demo.v1");
    expect(loadActiveSwap()).toBeNull();
    expect(hasLegacySwapState()).toBe(true);
    expect(localStorage.getItem("quantaswap.demo.v1")).toBe(original);
    expect(localStorage.getItem(SWAP_STORAGE_KEY)).toBeNull();
  });

  it("ignores a corrupted legacy payload", () => {
    localStorage.setItem("quantaswap.demo.v1", "][");
    expect(loadActiveSwap()).toBeNull();
  });

  it("keeps previous swap, order, and staged secrets intact across v3 clear", () => {
    const legacyKeys = [
      "quantaswap.swap.v2",
      "quantaswap.myorder.v1",
      "quantaswap.signedorderstage.v1",
      "quantaswap.prelockstage.v1",
    ];
    for (const key of legacyKeys) localStorage.setItem(key, "preserved-recovery-state");
    expect(loadActiveSwap()).toBeNull();
    expect(loadMyOrder()).toBeNull();
    expect(loadSignedOrderStage()).toBeNull();
    expect(loadPrelockStage()).toBeNull();
    saveActiveSwap(swap);
    clearActiveSwap();
    clearSignedOrderStage();
    clearPrelockStage();
    for (const key of legacyKeys)
      expect(localStorage.getItem(key)).toBe("preserved-recovery-state");
  });
});

describe("previous QRL network records", () => {
  // The HTLCv3 address on RC1 equals the one on the QRL 2.0 test network with
  // 512-bit hashes (chain 3151910), so the storage keys rely on the chain id
  // and block 0 to keep that network's swaps apart.
  const RC1 =
    "quantaswap.v3.32382.0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7.";
  const PREVIOUS =
    "quantaswap.v3.3151910.0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10.";
  const previousKey = (key: string): string => {
    expect(key.startsWith(RC1)).toBe(true);
    return PREVIOUS + key.slice(RC1.length);
  };

  it("neither resumes nor removes a swap saved on the previous network", () => {
    const raw = JSON.stringify(swap);
    localStorage.setItem(previousKey(SWAP_STORAGE_KEY), raw);
    localStorage.setItem(previousKey(ORDER_STORAGE_KEY), "previous-order");
    localStorage.setItem(previousKey(PRELOCK_STORAGE_KEY), "previous-stage");
    expect(loadActiveSwap()).toBeNull();
    expect(loadMyOrder()).toBeNull();
    expect(loadPrelockStage()).toBeNull();
    saveActiveSwap(swap);
    clearActiveSwap();
    clearPrelockStage();
    expect(localStorage.getItem(previousKey(SWAP_STORAGE_KEY))).toBe(raw);
    expect(localStorage.getItem(previousKey(ORDER_STORAGE_KEY))).toBe("previous-order");
    expect(localStorage.getItem(previousKey(PRELOCK_STORAGE_KEY))).toBe("previous-stage");
  });
});

describe("my-order handle", () => {
  it("rejects incomplete signed artifacts without clearing recovery material", () => {
    const raw = JSON.stringify({ id: "o1", token: "t1", fill: { auth: {} } });
    localStorage.setItem(ORDER_STORAGE_KEY, raw);
    expect(loadMyOrder()).toBeNull();
    expect(localStorage.getItem(ORDER_STORAGE_KEY)).toBe(raw);
  });
  it("roundtrips and survives corruption", () => {
    const ref = {
      id: "o1",
      bookId: "community",
      token: "t1",
      direction: "qrl->eth" as const,
      asset: "USDC" as const,
      fromAmount: "5000000",
      toAmount: "6000000000000000000",
      shareToken: "ab".repeat(32),
      prelock: null,
    };
    saveMyOrder(ref);
    expect(loadMyOrder()).toEqual(ref);
    localStorage.setItem(ORDER_STORAGE_KEY, "?");
    expect(loadMyOrder()).toBeNull();
  });

  it("roundtrips a pre-funded handle's escrow anchors, preimage included", () => {
    const ref = {
      id: "o1",
      bookId: "primary",
      token: "t1",
      direction: "eth->qrl" as const,
      asset: "ETH" as const,
      fromAmount: "1000000000000000000",
      toAmount: "5000000000000000000",
      shareToken: null,
      prelock: {
        hashlock: `0x${"12".repeat(32)}`,
        preimage: `0x${"34".repeat(32)}`,
        initiatorTimeout: 1_800_172_800,
        leg: "eth" as const,
      },
    };
    saveMyOrder(ref);
    expect(loadMyOrder()).toEqual(ref);
  });

  it("hydrates handles stored before the asset existed as native ETH", () => {
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify({ id: "o1", token: "t1" }));
    // Pre-asset handles also predate amount anchoring: both hydrate null
    // and the match flow falls back to the book copy for those.
    expect(loadMyOrder()).toEqual({
      id: "o1",
      bookId: "primary",
      token: "t1",
      direction: null,
      asset: "ETH",
      fromAmount: null,
      toAmount: null,
      shareToken: null,
      prelock: null,
    });
  });

  it("hydrates handles stored before amount anchoring with null amounts", () => {
    localStorage.setItem(
      ORDER_STORAGE_KEY,
      JSON.stringify({ id: "o1", token: "t1", asset: "USDC" }),
    );
    expect(loadMyOrder()).toEqual({
      id: "o1",
      bookId: "primary",
      token: "t1",
      direction: null,
      asset: "USDC",
      fromAmount: null,
      toAmount: null,
      shareToken: null,
      prelock: null,
    });
  });
});

describe("prelock staging record", () => {
  const stage: PrelockStage = {
    hashlock: `0x${"12".repeat(32)}`,
    preimage: `0x${"34".repeat(32)}`,
    initiatorTimeout: 1_800_172_800,
    leg: "eth",
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "1000000000000000000",
    toAmount: "5000000000000000000",
    visibility: "private",
    allowedTakerEth: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    allowedTakerQrl: null,
    createdAt: 1_800_000_000,
  };

  it("roundtrips, clears, and survives corruption", () => {
    expect(loadPrelockStage()).toBeNull();
    savePrelockStage(stage);
    expect(loadPrelockStage()).toEqual(stage);
    clearPrelockStage();
    expect(loadPrelockStage()).toBeNull();
    localStorage.setItem(PRELOCK_STORAGE_KEY, "{nope");
    expect(loadPrelockStage()).toBeNull();
  });
});

describe("signed order publication staging", () => {
  const stage = {
    order: {
      direction: "eth->qrl" as const,
      asset: "ETH" as const,
      fromAmount: "1000000000000000000",
      toAmount: "5000000000000000000",
      makerEthAccount: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      makerQrlAccount: `Q${"c".repeat(128)}`,
      visibility: "private" as const,
    },
    auth: {
      version: "2" as const,
      scheme: "qrl-sign-message-v2" as const,
      issuedAt: 1_800_000_000,
      expiresAt: 1_800_003_600,
      nonce: `0x${"11".repeat(32)}`,
      makerTokenCommitment: `0x${"22".repeat(32)}`,
      shareTokenCommitment: `0x${"33".repeat(32)}`,
      signature: "0x44",
      publicKey: "0x55",
      descriptor: "0x010000",
    },
    makerToken: "66".repeat(32),
    shareToken: "77".repeat(32),
    orderDigest: `0x${"88".repeat(32)}`,
    bookId: "community",
    createdAt: 1_800_000_000,
  };

  it("roundtrips the exact signed envelope and both raw capabilities", () => {
    saveSignedOrderStage(stage);
    expect(loadSignedOrderStage()).toEqual(stage);
    clearSignedOrderStage();
    expect(loadSignedOrderStage()).toBeNull();
  });

  it("allows an exact retry and blocks overwrite by a different order", () => {
    saveSignedOrderStage(stage);
    expect(() => saveSignedOrderStage(stage)).not.toThrow();
    expect(() =>
      saveSignedOrderStage({
        ...stage,
        makerToken: "99".repeat(32),
      }),
    ).toThrow(/earlier signed order/);
    expect(loadSignedOrderStage()).toEqual(stage);
  });
});

describe("credit log scan bounds", () => {
  const STAGE_AT = 1_700_000_000;
  const T1 = STAGE_AT + PRELOCK_INITIATOR_TIMEOUT_S;

  it("names the stage time of a pre-funded escrow from its T1", () => {
    expect(prelockStageS({ initiatorTimeout: T1 })).toBe(STAGE_AT);
  });

  it("bounds a classic swap by its own record time", () => {
    expect(swapCreditScanSinceS({ createdAt: STAGE_AT + 500, initiatorTimeout: T1 })).toBe(
      STAGE_AT + 500,
    );
    expect(swapCreditScanSinceS({ createdAt: STAGE_AT + 500, initiatorTimeout: null })).toBe(
      STAGE_AT + 500,
    );
  });

  it("bounds a pre-funded maker swap by the escrow's stage, which precedes the match", () => {
    expect(
      swapCreditScanSinceS({ createdAt: STAGE_AT + 3600, prelocked: true, initiatorTimeout: T1 }),
    ).toBe(STAGE_AT);
  });

  it("never moves a pre-funded bound later than the record time", () => {
    // A T1 that would place the stage after the record is ignored.
    expect(
      swapCreditScanSinceS({
        createdAt: STAGE_AT - 10,
        prelocked: true,
        initiatorTimeout: T1,
      }),
    ).toBe(STAGE_AT - 10);
  });
});
