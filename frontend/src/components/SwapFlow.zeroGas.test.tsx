// @vitest-environment jsdom
// Empty-address claim UX and human-maker sponsoring in SwapFlow:
// - A taker with 0 native gas on the payout leg never auto-pops a doomed claim
//   wallet request when the hold ends, sees calm guidance and recovery options,
//   and can switch to a funded account to collect to the agreed address.
// - A human maker can submit the taker's payout from Step 4 once the secret is
//   public and the initiator lock is safely before the claim cutoff.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAIM_MARGIN_S, type LegKey } from "@/config";
import type { LegState } from "@/lib/htlc";
import type { ActiveSwap } from "@/lib/activeSwap";
import { markFreshSwap } from "@/lib/freshSwaps";

const MAKER_ETH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TAKER_ETH = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAKER_QRL = `Q${"c".repeat(128)}`;
const TAKER_QRL = `Q${"d".repeat(128)}`;
const FUNDED_QRL = `Q${"e".repeat(128)}`;
const HASHLOCK = `0x${"12".repeat(32)}`;
const PREIMAGE = `0x${"34".repeat(32)}`;
const NOW = Math.floor(Date.now() / 1000);
const ETH_AMOUNT = 10n ** 18n;
const QRL_AMOUNT = 5n * 10n ** 18n;

const legStatus: Record<LegKey, LegState["status"]> = { eth: 2, qrl: 1 };
const legTimeoutIn: Record<LegKey, number> = { eth: 7200, qrl: 7200 };
const balances: Record<string, bigint> = {};
const claimCalls: { leg: string; data: string }[] = [];

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  const stateFor = (leg: LegKey): LegState => {
    const eth = leg === "eth";
    const status = legStatus[leg];
    return {
      status,
      initiator: eth ? TAKER_ETH : `0x${MAKER_QRL.slice(1)}`,
      recipient: eth ? MAKER_ETH : `0x${TAKER_QRL.slice(1)}`,
      token: eth ? actual.NATIVE_TOKEN : actual.QRL_NATIVE_TOKEN,
      amount: eth ? ETH_AMOUNT : QRL_AMOUNT,
      timeout: NOW + legTimeoutIn[leg],
      preimage: status === actual.SwapStatus.Claimed ? PREIMAGE : `0x${"0".repeat(64)}`,
    };
  };
  return {
    ...actual,
    getLegState: vi.fn((leg: LegKey) => Promise.resolve(stateFor(leg))),
    getConfirmedLegState: vi.fn((leg: LegKey) => Promise.resolve(stateFor(leg))),
    getSwapEvents: vi.fn(() => Promise.resolve([])),
    getChainClockReading: vi.fn(() =>
      Promise.resolve({ ageS: 10, claimHeadS: Math.floor(Date.now() / 1000) }),
    ),
    getTxSender: vi.fn(() => Promise.resolve(null)),
    readSwapCredit: vi.fn(() => Promise.resolve({ global: 0n, credited: 0n })),
    getNativeBalance: vi.fn((leg: LegKey, address: string) =>
      Promise.resolve(balances[`${leg}:${address}`] ?? 10n ** 18n),
    ),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return { ...actual, getOrder: vi.fn(() => Promise.reject(new Error("offline test"))) };
});

vi.mock("@/lib/legSender", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/legSender")>();
  return {
    ...actual,
    makeLegSender: () => vi.fn().mockResolvedValue(undefined),
    makePreflightedClaimSender: () =>
      vi.fn((leg: string, data: string) => {
        claimCalls.push({ leg, data });
        return Promise.resolve();
      }),
  };
});

const { SwapFlow } = await import("./SwapFlow");

const makeSwap = (role: "taker" | "maker"): ActiveSwap => ({
  role,
  termsBindingVersion: 1,
  orderId: "order-1",
  takerToken: null,
  direction: "qrl->eth",
  ethAsset: "ETH",
  fromAmount: QRL_AMOUNT.toString(),
  toAmount: ETH_AMOUNT.toString(),
  makerEthAccount: MAKER_ETH,
  makerQrlAccount: MAKER_QRL,
  takerEthAccount: TAKER_ETH,
  takerQrlAccount: TAKER_QRL,
  preimage: role === "maker" ? PREIMAGE : null,
  hashlock: HASHLOCK,
  initiatorTimeout: NOW + 7200,
  responderTimeout: NOW + 3600,
  createdAt: NOW,
});

const renderFlow = (
  swap: ActiveSwap,
  accounts: { eth?: string | null; qrl?: string | null } = {},
) => {
  const ethAccount =
    "eth" in accounts ? (accounts.eth ?? null) : swap.role === "maker" ? MAKER_ETH : TAKER_ETH;
  const qrlAccount =
    "qrl" in accounts ? (accounts.qrl ?? null) : swap.role === "maker" ? MAKER_QRL : TAKER_QRL;
  return render(
    <MemoryRouter>
      <SwapFlow
        swap={swap}
        ethAccount={ethAccount}
        qrlAccount={qrlAccount}
        browserProvider={null}
        ensureSepolia={vi.fn()}
        qrlRequest={vi.fn()}
        qrlTransport={null}
        onDiscard={vi.fn()}
      />
    </MemoryRouter>,
  );
};

const flush = async (ms = 0) => {
  await act(async () => {
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    else await Promise.resolve();
  });
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000 });
  legStatus.eth = 2;
  legStatus.qrl = 1;
  legTimeoutIn.eth = 7200;
  legTimeoutIn.qrl = 7200;
  claimCalls.length = 0;
  for (const key of Object.keys(balances)) {
    Reflect.deleteProperty(balances, key);
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SwapFlow empty-address taker claim UX", () => {
  it("names the collect-by time from the lock's on-chain timeout when it differs from the announced one", async () => {
    balances[`qrl:${TAKER_QRL}`] = 0n;
    legStatus.eth = 1;
    legStatus.qrl = 1;
    legTimeoutIn.qrl = 10_000;
    markFreshSwap(HASHLOCK);
    renderFlow(makeSwap("taker"));
    await flush();
    legStatus.eth = 2;
    await flush(5_000);
    const note = screen.getByTestId("claim-zero-gas-note").textContent;
    expect(note).toContain(
      `collected by ${new Date((NOW + 10_000 - CLAIM_MARGIN_S) * 1000).toLocaleString()}`,
    );
    expect(note).toContain(`collected it by ${new Date((NOW + 10_000) * 1000).toLocaleString()}`);
    expect(note).not.toContain(new Date((NOW + 7200 - CLAIM_MARGIN_S) * 1000).toLocaleString());
    expect(note).not.toContain(new Date((NOW + 7200) * 1000).toLocaleString());
  });

  it("suppresses auto-start for a 0-Quanta taker, explains options, and lets a funded account collect", async () => {
    balances[`qrl:${TAKER_QRL}`] = 0n;
    balances[`qrl:${FUNDED_QRL}`] = 10n ** 18n;
    legStatus.eth = 1;
    legStatus.qrl = 1;
    markFreshSwap(HASHLOCK);

    const swap = makeSwap("taker");
    const { rerender } = renderFlow(swap);
    await flush();

    // Maker claims ETH, revealing the secret while QRL stays open.
    legStatus.eth = 2;
    await flush(5_000);

    // During the 180s hold: zero-gas note is shown and the status line does not
    // promise that the wallet will open automatically.
    const duringHoldNote = screen.getByTestId("claim-zero-gas-note");
    expect(duringHoldNote.textContent).toContain("holds 0 Quanta for network fees");
    // The note says what the page can know, names the collect-by time in local
    // time and keeps one plain risk sentence.
    const cutoffText = new Date((NOW + 7200 - CLAIM_MARGIN_S) * 1000).toLocaleString();
    const takeBackText = new Date((NOW + 7200) * 1000).toLocaleString();
    const riskText = `If nobody has collected it by ${takeBackText}, your maker can take it back, and your maker has already received your payment.`;
    expect(duringHoldNote.textContent).toContain("This page cannot check that yours does.");
    expect(duringHoldNote.textContent).toContain(`collected by ${cutoffText}`);
    expect(duringHoldNote.textContent).toContain(riskText);
    expect(duringHoldNote.textContent).not.toContain("normally collects");
    const holdStatus = screen.getByTestId("swap-now").textContent;
    expect(holdStatus).toContain("the Collect button appears.");
    expect(holdStatus).not.toContain("wallet opens for it");

    // Advance past the 180s hold: AutoStartSteps must not trigger a doomed claim.
    await flush(185_000);
    expect(claimCalls).toHaveLength(0);

    const postHoldStatus = screen.getByTestId("swap-now").textContent;
    expect(postHoldStatus).toContain("This page cannot check that yours does.");
    expect(postHoldStatus).toContain(`collected by ${cutoffText}`);
    expect(postHoldStatus).toContain(riskText);

    const postHoldNote = screen.getByTestId("claim-zero-gas-note");
    expect(postHoldNote.textContent).toContain("switch to any funded");
    expect(postHoldNote.textContent).toContain(`collected by ${cutoffText}`);
    expect(postHoldNote.textContent).toContain(
      "If you switch accounts, the page shows its warning about a different wallet. That is expected for this one step.",
    );

    // Switching to another funded QRL account clears the zero-gas warning and
    // allows clicking Collect (HTLCv3 pays the agreed taker address).
    rerender(
      <MemoryRouter>
        <SwapFlow
          swap={swap}
          ethAccount={TAKER_ETH}
          qrlAccount={FUNDED_QRL}
          browserProvider={null}
          ensureSepolia={vi.fn()}
          qrlRequest={vi.fn()}
          qrlTransport={null}
          onDiscard={vi.fn()}
        />
      </MemoryRouter>,
    );
    await flush();

    expect(screen.queryByTestId("claim-zero-gas-note")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collect Quanta" }));
    await flush();
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.leg).toBe("qrl");
  });
});

describe("SwapFlow human-maker sponsored claim button", () => {
  it("lets a human maker submit the taker's payout once the secret is revealed", async () => {
    renderFlow(makeSwap("maker"));
    await flush();

    const button = screen.getByTestId("sponsor-taker-claim");
    expect(button.textContent).toBe("Collect for the taker");
    expect(button.hasAttribute("disabled")).toBe(false);

    fireEvent.click(button);
    await flush();
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.leg).toBe("qrl");
  });

  it("hides the maker sponsor button inside the claim cutoff margin", async () => {
    legTimeoutIn.qrl = 100;
    renderFlow(makeSwap("maker"));
    await flush();

    expect(screen.queryByTestId("sponsor-taker-claim")).toBeNull();
  });

  it("disables the maker sponsor button when the payout-leg wallet is disconnected", async () => {
    renderFlow(makeSwap("maker"), { qrl: null });
    await flush();

    const button = screen.getByTestId("sponsor-taker-claim");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Connect a wallet on QRL/)).toBeTruthy();
  });
});
