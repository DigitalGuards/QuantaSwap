// @vitest-environment jsdom
// An own lock or assign needs the swap's own account on the leg it sends on.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegState } from "@/lib/htlc";
import type { ActiveSwap } from "@/lib/activeSwap";
import type { OrderView } from "@/lib/orderbook";

const MAKER_ETH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TAKER_ETH = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAKER_QRL = `Q${"c".repeat(128)}`;
const TAKER_QRL = `Q${"d".repeat(128)}`;
const HASHLOCK = `0x${"12".repeat(32)}`;
const PREIMAGE = `0x${"34".repeat(32)}`;
const NOW = Math.floor(Date.now() / 1000);
const ETH_AMOUNT = 10n ** 18n;
const QRL_AMOUNT = 5n * 10n ** 18n;

/** Per-leg on-chain status: 0 none, 1 open, 2 claimed, 3 refunded. */
const legStatus: Record<"eth" | "qrl", LegState["status"]> = { eth: 0, qrl: 0 };
const legTimeoutIn: Record<"eth" | "qrl", number> = { eth: 7200, qrl: 3600 };
const orderState: { order: OrderView | null } = { order: null };
const sender = { mode: "pending" };
const sends: string[] = [];
const dir: { v: "eth->qrl" | "qrl->eth" } = { v: "eth->qrl" };
const unassigned = { v: false };
/** On-chain initiator of the maker-funded ETH leg, when it differs from the record. */
const chainInitiator: { eth: string | null } = { eth: null };
const realSender = { v: false };

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  const stateFor = (leg: "eth" | "qrl"): LegState => {
    const eth = leg === "eth";
    const status = legStatus[leg];
    const flipped = dir.v === "qrl->eth";
    const makerFunds = eth !== flipped;
    return {
      status,
      initiator: eth
        ? makerFunds
          ? (chainInitiator.eth ?? MAKER_ETH)
          : TAKER_ETH
        : makerFunds
          ? `0x${MAKER_QRL.slice(1)}`
          : `0x${TAKER_QRL.slice(1)}`,
      recipient:
        unassigned.v && makerFunds
          ? eth
            ? actual.NATIVE_TOKEN
            : actual.QRL_NATIVE_TOKEN
          : eth
            ? makerFunds
              ? TAKER_ETH
              : MAKER_ETH
            : makerFunds
              ? `0x${TAKER_QRL.slice(1)}`
              : `0x${MAKER_QRL.slice(1)}`,
      token: eth ? actual.NATIVE_TOKEN : actual.QRL_NATIVE_TOKEN,
      amount: eth ? ETH_AMOUNT : QRL_AMOUNT,
      timeout: NOW + legTimeoutIn[leg],
      preimage: status === actual.SwapStatus.Claimed ? PREIMAGE : `0x${"0".repeat(64)}`,
    };
  };
  return {
    ...actual,
    getLegState: vi.fn((leg: "eth" | "qrl") => Promise.resolve(stateFor(leg))),
    getConfirmedLegState: vi.fn((leg: "eth" | "qrl") => Promise.resolve(stateFor(leg))),
    getSwapEvents: vi.fn(() => Promise.resolve([])),
    readSwapCredit: vi.fn(() => Promise.resolve({ global: 0n, credited: 0n })),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    getOrder: vi.fn(() =>
      orderState.order === null
        ? Promise.reject(new Error("offline test"))
        : Promise.resolve(orderState.order),
    ),
  };
});

const result = () =>
  sender.mode === "reject"
    ? Promise.reject(new Error("User rejected the request"))
    : new Promise<void>(() => undefined);

vi.mock("@/lib/legSender", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/legSender")>();
  return {
    ...actual,
    makeLegSender: (handles: Parameters<typeof actual.makeLegSender>[0]) =>
      realSender.v
        ? actual.makeLegSender(handles)
        : (leg: string) => {
            sends.push(leg);
            return result();
          },
    makeSettlementSender: () => (leg: string) => {
      sends.push(`settle-${leg}`);
      return result();
    },
    makePreflightedClaimSender: () => (leg: string) => {
      sends.push(`claim-${leg}`);
      return result();
    },
  };
});

const { SwapFlow } = await import("./SwapFlow");

const swap = (role: ActiveSwap["role"], prelocked: boolean): ActiveSwap => ({
  role,
  termsBindingVersion: 1,
  orderId: "order-1",
  takerToken: null,
  direction: dir.v,
  ethAsset: "ETH",
  fromAmount: (dir.v === "eth->qrl" ? ETH_AMOUNT : QRL_AMOUNT).toString(),
  toAmount: (dir.v === "eth->qrl" ? QRL_AMOUNT : ETH_AMOUNT).toString(),
  makerEthAccount: MAKER_ETH,
  makerQrlAccount: MAKER_QRL,
  takerEthAccount: TAKER_ETH,
  takerQrlAccount: TAKER_QRL,
  preimage: role === "taker" ? null : PREIMAGE,
  hashlock: HASHLOCK,
  ...(prelocked ? { prelocked: true } : {}),
  initiatorTimeout: NOW + 7200,
  responderTimeout: NOW + 3600,
  createdAt: NOW - 60,
});

const ui = (
  role: ActiveSwap["role"],
  accounts: { eth: string; qrl: string },
  prelocked = false,
) => (
  <MemoryRouter>
    <SwapFlow
      swap={swap(role, prelocked)}
      ethAccount={accounts.eth}
      qrlAccount={accounts.qrl}
      browserProvider={null}
      ensureSepolia={vi.fn()}
      qrlRequest={vi.fn()}
      qrlTransport={null}
      onDiscard={vi.fn()}
    />
  </MemoryRouter>
);

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const MAKER = { eth: MAKER_ETH, qrl: MAKER_QRL };
const TAKER = { eth: TAKER_ETH, qrl: TAKER_QRL };

beforeEach(() => {
  vi.useFakeTimers();
  legStatus.eth = 0;
  legStatus.qrl = 0;
  sender.mode = "pending";
  dir.v = "eth->qrl";
  legTimeoutIn.eth = 7200;
  legTimeoutIn.qrl = 3600;
  unassigned.v = false;
  chainInitiator.eth = null;
  realSender.v = false;
  sends.length = 0;
  vi.spyOn(document, "hasFocus").mockImplementation(() => true);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Scenario {
  name: string;
  direction: "eth->qrl" | "qrl->eth";
  role: ActiveSwap["role"];
  prelocked: boolean;
  button: RegExp;
  own: { eth: string; qrl: string };
  wrong: { eth: string; qrl: string };
  leg: "eth" | "qrl";
  sentLeg: string;
  prepare: () => void;
}

const scenarios: Scenario[] = [
  {
    name: "taker lock on QRL 2.0",
    direction: "eth->qrl",
    role: "taker",
    prelocked: false,
    button: /^Lock/,
    own: TAKER,
    wrong: { eth: TAKER_ETH, qrl: MAKER_QRL },
    leg: "qrl",
    sentLeg: "qrl",
    prepare: () => {
      legStatus.eth = 1;
    },
  },
  {
    name: "taker lock on Ethereum",
    direction: "qrl->eth",
    role: "taker",
    prelocked: false,
    button: /^Lock/,
    own: TAKER,
    wrong: { eth: MAKER_ETH, qrl: TAKER_QRL },
    leg: "eth",
    sentLeg: "eth",
    prepare: () => {
      legStatus.qrl = 1;
    },
  },
  {
    name: "maker lock on Ethereum",
    direction: "eth->qrl",
    role: "maker",
    prelocked: false,
    button: /^Lock/,
    own: MAKER,
    wrong: { eth: TAKER_ETH, qrl: MAKER_QRL },
    leg: "eth",
    sentLeg: "eth",
    prepare: () => undefined,
  },
  {
    name: "maker lock on QRL 2.0",
    direction: "qrl->eth",
    role: "maker",
    prelocked: false,
    button: /^Lock/,
    own: MAKER,
    wrong: { eth: MAKER_ETH, qrl: TAKER_QRL },
    leg: "qrl",
    sentLeg: "qrl",
    prepare: () => undefined,
  },
  {
    name: "maker assign on Ethereum",
    direction: "eth->qrl",
    role: "maker",
    prelocked: true,
    button: /^Assign/,
    own: MAKER,
    wrong: { eth: TAKER_ETH, qrl: MAKER_QRL },
    leg: "eth",
    sentLeg: "eth",
    prepare: () => {
      legStatus.eth = 1;
      unassigned.v = true;
    },
  },
  {
    name: "maker assign on QRL 2.0",
    direction: "qrl->eth",
    role: "maker",
    prelocked: true,
    button: /^Assign/,
    own: MAKER,
    wrong: { eth: MAKER_ETH, qrl: TAKER_QRL },
    leg: "qrl",
    sentLeg: "qrl",
    prepare: () => {
      legStatus.qrl = 1;
      unassigned.v = true;
    },
  },
];

describe("an own step needs the swap's own account", () => {
  for (const sc of scenarios) {
    it(`${sc.name}: a different account disables the button and nothing is sent`, async () => {
      dir.v = sc.direction;
      legTimeoutIn.eth = sc.direction === "eth->qrl" ? 7200 : 3600;
      legTimeoutIn.qrl = sc.direction === "eth->qrl" ? 3600 : 7200;
      sc.prepare();
      render(ui(sc.role, sc.wrong, sc.prelocked));
      await tick(100);
      const button = screen.getByRole("button", { name: sc.button });
      expect(button.hasAttribute("disabled")).toBe(true);
      expect(screen.getByTestId("wrong-account-hint").textContent).toContain(
        `swap's ${sc.leg === "eth" ? "Ethereum" : "QRL 2.0"} account`,
      );
      fireEvent.click(button);
      await tick(20_000);
      expect(sends).toHaveLength(0);
    });

    it(`${sc.name}: the swap's own account starts the step`, async () => {
      dir.v = sc.direction;
      legTimeoutIn.eth = sc.direction === "eth->qrl" ? 7200 : 3600;
      legTimeoutIn.qrl = sc.direction === "eth->qrl" ? 3600 : 7200;
      sc.prepare();
      render(ui(sc.role, sc.own, sc.prelocked));
      await tick(100);
      const button = screen.getByRole("button", { name: sc.button });
      expect(button.hasAttribute("disabled")).toBe(false);
      expect(screen.queryByTestId("wrong-account-hint")).toBeNull();
      fireEvent.click(button);
      await tick(0);
      expect(sends).toEqual([sc.sentLeg]);
    });
  }
});

describe("what the guard leaves alone", () => {
  it("keeps the lock enabled when only the other leg's account differs", async () => {
    legStatus.eth = 1;
    // Taker locks on QRL 2.0; the Ethereum account differs, the QRL one is the swap's own.
    render(ui("taker", { eth: MAKER_ETH, qrl: TAKER_QRL }));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Lock/ });
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByTestId("wrong-account-hint")).toBeNull();
    fireEvent.click(button);
    await tick(0);
    expect(sends).toEqual(["qrl"]);
  });

  it("keeps the claim enabled with a different account", async () => {
    legStatus.eth = 1;
    legStatus.qrl = 1;
    render(ui("maker", { eth: MAKER_ETH, qrl: TAKER_QRL }));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Claim/ });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    await tick(0);
    expect(sends).toEqual(["claim-qrl"]);
  });

  it("keeps the refund enabled with a different account", async () => {
    legStatus.eth = 1;
    legTimeoutIn.eth = -100;
    render(ui("maker", { eth: TAKER_ETH, qrl: MAKER_QRL }));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Refund/ });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    await tick(0);
    expect(sends).toEqual(["settle-eth"]);
  });

  it("keeps the release enabled with a different account", async () => {
    legStatus.eth = 1;
    unassigned.v = true;
    render(ui("maker", { eth: TAKER_ETH, qrl: MAKER_QRL }, true));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Release/ });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    await tick(0);
    expect(sends).toEqual(["settle-eth"]);
  });
});

describe("assign follows the escrow's on-chain initiator", () => {
  const prepare = () => {
    legStatus.eth = 1;
    unassigned.v = true;
    // The record says MAKER_ETH, the escrow was locked by TAKER_ETH.
    chainInitiator.eth = TAKER_ETH;
  };

  it("enables assign for the initiator and sends it", async () => {
    prepare();
    render(ui("maker", { eth: TAKER_ETH, qrl: MAKER_QRL }, true));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Assign/ });
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByTestId("wrong-account-hint")).toBeNull();
    fireEvent.click(button);
    await tick(0);
    expect(sends).toEqual(["eth"]);
  });

  it("disables assign for the recorded account and names the initiator", async () => {
    prepare();
    render(ui("maker", { eth: MAKER_ETH, qrl: MAKER_QRL }, true));
    await tick(100);
    const button = screen.getByRole("button", { name: /^Assign/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("wrong-account-hint").textContent).toContain("0xbbbbbb…bbbb");
    fireEvent.click(button);
    await tick(20_000);
    expect(sends).toHaveLength(0);
  });
});

describe("the status line follows the account gate", () => {
  it("does not say it is the user's turn while the account is wrong", async () => {
    legStatus.eth = 1;
    render(ui("taker", { eth: TAKER_ETH, qrl: MAKER_QRL }));
    await tick(100);
    expect(screen.queryByTestId("swap-now")?.textContent ?? "").not.toContain("Your turn");
  });
});

describe("the real sender behind the button", () => {
  const signerAt = (address: string) => {
    const sendTransaction = vi
      .fn()
      .mockResolvedValue({ hash: `0x${"12".repeat(32)}`, wait: vi.fn() });
    const provider = new BrowserProvider({ request: vi.fn() });
    provider.getSigner = vi
      .fn()
      .mockResolvedValue({ getAddress: () => Promise.resolve(address), sendTransaction });
    return { provider, sendTransaction };
  };
  const uiWith = (provider: BrowserProvider) => (
    <MemoryRouter>
      <SwapFlow
        swap={swap("maker", false)}
        ethAccount={MAKER_ETH}
        qrlAccount={MAKER_QRL}
        browserProvider={provider}
        ensureSepolia={vi.fn()}
        qrlRequest={vi.fn()}
        qrlTransport={null}
        onDiscard={vi.fn()}
      />
    </MemoryRouter>
  );

  it("refuses a lock when the signer is not the swap's own account", async () => {
    realSender.v = true;
    const { provider, sendTransaction } = signerAt(TAKER_ETH);
    render(uiWith(provider));
    await tick(100);
    fireEvent.click(screen.getByRole("button", { name: /^Lock/ }));
    await tick(0);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(screen.getByText(/This step needs the swap's Ethereum account/)).toBeTruthy();
  });

  it("sends the lock when the signer is the swap's own account", async () => {
    realSender.v = true;
    const { provider, sendTransaction } = signerAt(MAKER_ETH);
    render(uiWith(provider));
    await tick(100);
    fireEvent.click(screen.getByRole("button", { name: /^Lock/ }));
    await tick(0);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});
