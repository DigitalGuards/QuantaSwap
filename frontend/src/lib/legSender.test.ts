import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserProvider } from "ethers";
import { ETH_LEG, QRL_LEG, QRL_ORDER_REGISTRY } from "../config";
import { errorMessage } from "../utils/errorMessage";
import {
  DELIVERY_GAS_LIMIT,
  DELIVERY_GAS_RESERVE,
  SETTLEMENT_GAS_BUFFER,
  htlcInterface,
  resetDeliveryGasPolicyCache,
} from "./htlc";
import {
  makeLegSender,
  makePreflightedClaimSender,
  CLAIM_BALANCE_RECHECK_MS,
  makeSettlementSender,
  sendRegistryIntent,
  type LegSenderHandles,
} from "./legSender";

vi.mock("../config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config")>();
  return {
    ...actual,
    QRL_LEG: { ...actual.QRL_LEG, htlc: `Q${"ab".repeat(64)}` },
    ETH_LEG: { ...actual.ETH_LEG, htlc: `0x${"34".repeat(20)}` },
  };
});

const DATA = `0x${"12".repeat(68)}`;
const ETH_ACCOUNT = "0x1111111111111111111111111111111111111111";
const QRL_ACCOUNT = `Q${"2".repeat(128)}`;

const GAS_POLICY = htlcInterface.encodeFunctionResult("deliveryGasPolicy", [
  DELIVERY_GAS_LIMIT,
  DELIVERY_GAS_RESERVE,
]);
const QRL_GAS_POLICY = `0x${[DELIVERY_GAS_LIMIT, DELIVERY_GAS_RESERVE]
  .map((value) => value.toString(16).padStart(128, "0"))
  .join("")}`;

/** A JSON-RPC fetch stub serving the reads a settlement makes directly:
 *  the leg's deliveryGasPolicy(), the QRL identity checks and, on the QRL
 *  leg, qrl_estimateGas. */
function settlementFetch(
  options: {
    policy?: string;
    qrlEstimate?: string;
    /** One reading, or a sequence served in order (the last one repeats). */
    qrlBalance?: string | Error | (string | Error)[];
    ethBalance?: string | Error | (string | Error)[];
    /** Receives the method of every request, in order. */
    log?: string[];
  } = {},
): ReturnType<typeof vi.fn> {
  const queues = {
    qrl_getBalance: [options.qrlBalance ?? "0xde0b6b3a7640000"].flat(),
    eth_getBalance: [options.ethBalance ?? "0xde0b6b3a7640000"].flat(),
  };
  const nextBalance = (method: "qrl_getBalance" | "eth_getBalance"): string => {
    const queue = queues[method];
    const reading = queue.length > 1 ? queue.shift() : queue[0];
    if (reading === undefined || reading instanceof Error) throw reading ?? new Error("no reading");
    return reading;
  };
  return vi.fn(async (_url: unknown, init: RequestInit) => {
    const { method } = JSON.parse(init.body as string) as { method: string };
    options.log?.push(method);
    const result =
      method === "qrl_chainId"
        ? QRL_LEG.chainIdHex
        : method === "qrl_getBlockByNumber"
          ? { number: "0x0", hash: QRL_LEG.genesisHash }
          : method === "qrl_estimateGas"
            ? (options.qrlEstimate ?? "0x10000")
            : method === "qrl_getBalance" || method === "eth_getBalance"
              ? nextBalance(method)
              : (options.policy ?? (method === "qrl_call" ? QRL_GAS_POLICY : GAS_POLICY));
    return { ok: true, json: async () => ({ result }) };
  });
}

beforeEach(() => {
  resetDeliveryGasPolicyCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("secret-bearing claim preflight", () => {
  it("simulates from the actual Ethereum signer before sending", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const wait = vi.fn().mockResolvedValue(undefined);
    const sendTransaction = vi.fn().mockResolvedValue({ wait });
    const signer = { getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT), sendTransaction };
    const rpcSend = vi.fn().mockResolvedValue("0x");
    const estimateGas = vi.fn().mockResolvedValue(70_000n);
    const provider = {
      getSigner: vi.fn().mockResolvedValue(signer),
      send: rpcSend,
      estimateGas,
    } as unknown as BrowserProvider;
    const ensureSepolia = vi.fn().mockResolvedValue(undefined);
    const send = makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia,
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    });

    await send("eth", DATA, 0n);

    expect(rpcSend).toHaveBeenCalledWith("eth_call", [
      { from: ETH_ACCOUNT, to: ETH_LEG.htlc, data: DATA, value: "0x0" },
      "latest",
    ]);
    expect(rpcSend.mock.invocationCallOrder[0]!).toBeLessThan(
      sendTransaction.mock.invocationCallOrder[0]!,
    );
    // The HTLCv3 settlement rule: estimate plus the delivery budget plus
    // the credit reserve, so a payout that can be delivered is delivered.
    expect(sendTransaction).toHaveBeenCalledWith({
      to: ETH_LEG.htlc,
      data: DATA,
      value: 0n,
      gasLimit: 70_000n + SETTLEMENT_GAS_BUFFER,
    });
    expect(wait).toHaveBeenCalledOnce();
  });

  it("abandons an Ethereum claim when the broadcast guard refuses", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const sendTransaction = vi.fn();
    const provider = {
      getSigner: vi.fn().mockResolvedValue({
        getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
        sendTransaction,
      }),
      send: vi.fn().mockResolvedValue("0x"),
      estimateGas: vi.fn().mockResolvedValue(70_000n),
    } as unknown as BrowserProvider;
    const send = makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    });

    await expect(
      send("eth", DATA, 0n, async () => {
        throw new Error("inside the claim safety margin");
      }),
    ).rejects.toThrow(/claim safety margin/);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("refuses to settle when the deployed contract publishes another budget", async () => {
    vi.stubGlobal(
      "fetch",
      settlementFetch({
        policy: htlcInterface.encodeFunctionResult("deliveryGasPolicy", [1n, 2n]),
      }),
    );
    const sendTransaction = vi.fn();
    const provider = {
      getSigner: vi.fn().mockResolvedValue({
        getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
        sendTransaction,
      }),
      send: vi.fn().mockResolvedValue("0x"),
      estimateGas: vi.fn().mockResolvedValue(70_000n),
    } as unknown as BrowserProvider;
    const send = makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    });

    await expect(send("eth", DATA, 0n)).rejects.toThrow(/was not built for/);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("carries the settlement buffer on both QRL transports", async () => {
    for (const transport of ["extension", "relay"] as const) {
      resetDeliveryGasPolicyCache();
      vi.stubGlobal("fetch", settlementFetch({ qrlEstimate: "0x10000" }));
      const qrlRequest = vi.fn(
        async ({ method }: { method: string; params?: unknown[] }): Promise<unknown> => {
          if (method === "qrl_chainId") return QRL_LEG.chainIdHex;
          if (method === "qrl_getBlockByNumber")
            return { number: "0x0", hash: QRL_LEG.genesisHash };
          if (method === "qrl_sendTransaction") return `0x${"12".repeat(64)}`;
          throw new Error("Unexpected wallet request");
        },
      );
      await makePreflightedClaimSender({
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: transport,
        qrlRequest,
      })("qrl", DATA, 0n);
      const expected = 0x10000n + SETTLEMENT_GAS_BUFFER;
      const sent = qrlRequest.mock.calls
        .map(([args]) => args)
        .find((args) => args.method === "qrl_sendTransaction");
      // The extension signs the fields it is handed, so it needs numeric
      // gas under both keys; the relay estimates for itself and honours an
      // explicit canonical hex quantity.
      expect(sent?.params?.[0]).toMatchObject(
        transport === "extension"
          ? { value: "0x0", gas: Number(expected), gasLimit: Number(expected) }
          : { gas: `0x${expected.toString(16)}` },
      );
    }
  });

  // A decimal string such as "1500" is no JSON-RPC quantity, and a wallet may
  // refuse the request for it.
  it("writes the amount of a QRL lock as a hex quantity on both transports", async () => {
    for (const transport of ["extension", "relay"] as const) {
      vi.stubGlobal("fetch", settlementFetch({ qrlEstimate: "0x10000" }));
      const qrlRequest = vi.fn(
        ({ method }: { method: string; params?: unknown[] }): Promise<unknown> => {
          if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
          if (method === "qrl_getBlockByNumber")
            return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
          if (method === "qrl_sendTransaction") return Promise.resolve(`0x${"12".repeat(64)}`);
          return Promise.reject(new Error("Unexpected wallet request"));
        },
      );
      await makeLegSender({
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: transport,
        qrlRequest,
      })("qrl", DATA, 1_500_000_000_000_000_000n);
      const sent = qrlRequest.mock.calls
        .map(([args]) => args)
        .find((args) => args.method === "qrl_sendTransaction");
      expect(sent?.params?.[0]).toMatchObject({ value: "0x14d1120d7b160000" });
    }
  });

  it("does not ask the Ethereum wallet to send when simulation reverts", async () => {
    const sendTransaction = vi.fn();
    const provider = {
      getSigner: vi.fn().mockResolvedValue({
        getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
        sendTransaction,
      }),
      send: vi.fn().mockRejectedValue(new Error("recipient transfer reverted")),
    } as unknown as BrowserProvider;
    const send = makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    });

    await expect(send("eth", DATA, 0n)).rejects.toThrow(
      /check before collecting on Ethereum failed/,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  describe("wallet send failures", () => {
    const FAILED = /failed; check the network state before trying again/;
    const HASH = `0x${"ab".repeat(32)}`;

    // A decline leaves the sender as a bare code-4001 error: none of the
    // wallet's own error, which can embed the claim calldata, travels on.
    const expectDecline = async (send: Promise<void>) => {
      const thrown: unknown = await send.then(
        () => null,
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).toMatchObject({ code: 4001 });
      expect(JSON.stringify(thrown)).not.toContain(DATA.slice(2));
      expect(thrown instanceof Error ? thrown.message : "").not.toContain(DATA.slice(2));
      expect(errorMessage(thrown)).toBe("Transaction rejected in your wallet.");
    };

    const ethSender = (sendTransaction: ReturnType<typeof vi.fn>) => {
      vi.stubGlobal("fetch", settlementFetch());
      const provider = Object.assign(new BrowserProvider({ request: vi.fn() }), {
        getSigner: vi.fn().mockResolvedValue({
          getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
          sendTransaction,
        }),
        send: vi.fn().mockResolvedValue("0x"),
        estimateGas: vi.fn().mockResolvedValue(70_000n),
      });
      return makePreflightedClaimSender({
        browserProvider: provider,
        ensureSepolia: vi.fn().mockResolvedValue(undefined),
        qrlAccount: null,
        qrlTransport: null,
        qrlRequest: vi.fn(),
      });
    };
    const ethSendFails = (sendError: unknown) => ethSender(vi.fn().mockRejectedValue(sendError));
    const ethWaitFails = (waitError: unknown) =>
      ethSender(
        vi.fn().mockResolvedValue({ hash: HASH, wait: vi.fn().mockRejectedValue(waitError) }),
      );

    const qrlSender = (sendError: unknown) => {
      vi.stubGlobal("fetch", settlementFetch());
      const rejectSend = vi.fn<() => Promise<never>>().mockRejectedValue(sendError);
      const qrlRequest = vi.fn(
        ({ method }: { method: string; params?: unknown[] }): Promise<unknown> => {
          if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
          if (method === "qrl_getBlockByNumber")
            return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
          if (method === "qrl_sendTransaction") return rejectSend();
          return Promise.reject(new Error("Unexpected wallet request"));
        },
      );
      return makePreflightedClaimSender({
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: "extension",
        qrlRequest,
      });
    };

    it("reports a decline in the Ethereum wallet as a decline, without the wallet's error", async () => {
      const ethers = Object.assign(new Error(`user rejected action (data="${DATA}")`), {
        code: "ACTION_REJECTED",
        transaction: { data: DATA },
      });
      await expectDecline(ethSendFails(ethers)("eth", DATA, 0n));
      const nested = Object.assign(new Error("wrapped"), { info: { error: { code: 4001 } } });
      await expectDecline(ethSendFails(nested)("eth", DATA, 0n));
      await expectDecline(ethSendFails({ code: 4001, data: DATA })("eth", DATA, 0n));
    });

    it("reports a decline in the QRL wallet as a decline, without the wallet's error", async () => {
      await expectDecline(qrlSender({ code: 4001, data: DATA })("qrl", DATA, 0n));
      await expectDecline(qrlSender({ cause: { code: 4001 } })("qrl", DATA, 0n));
    });

    it("keeps the chain-state message for any other send failure", async () => {
      await expect(
        ethSendFails(new Error("replacement underpriced"))("eth", DATA, 0n),
      ).rejects.toThrow(FAILED);
      await expect(ethSendFails({ code: -32000 })("eth", DATA, 0n)).rejects.toThrow(FAILED);
      await expect(qrlSender(new Error("relay timeout"))("qrl", DATA, 0n)).rejects.toThrow(FAILED);
      await expect(qrlSender("nope")("qrl", DATA, 0n)).rejects.toThrow(FAILED);
    });

    it("keeps the chain-state message for a failure after the broadcast, whatever its code", async () => {
      const onSent = vi.fn();
      await expect(
        ethWaitFails({ code: 4001 })("eth", DATA, 0n, undefined, onSent),
      ).rejects.toThrow(FAILED);
      expect(onSent).toHaveBeenCalledWith(HASH);
      await expect(
        ethWaitFails(Object.assign(new Error("replaced"), { code: "ACTION_REJECTED" }))(
          "eth",
          DATA,
          0n,
        ),
      ).rejects.toThrow(FAILED);
    });
  });

  it("blocks legacy Q40 accounts before claim simulation or signing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const qrlRequest = vi.fn().mockResolvedValue("0xtx");
    const handles: LegSenderHandles = {
      browserProvider: null,
      ensureSepolia: vi.fn(),
      qrlAccount: `Q${"2".repeat(40)}`,
      qrlTransport: "extension",
      qrlRequest,
    };

    await expect(makePreflightedClaimSender(handles)("qrl", DATA, 0n)).rejects.toThrow(
      /64-byte address/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(qrlRequest).not.toHaveBeenCalled();
  });

  it("refuses a provider on the previous network before simulation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const qrlRequest = vi.fn(async ({ method }: { method: string }) =>
      // Chain 3151910 and its block 0: the network before RC1, same HTLC address.
      method === "qrl_chainId"
        ? "0x301826"
        : {
            number: "0x0",
            hash: "0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10",
          },
    );
    const send = makePreflightedClaimSender({
      browserProvider: null,
      ensureSepolia: vi.fn(),
      qrlAccount: QRL_ACCOUNT,
      qrlTransport: "extension",
      qrlRequest,
    });

    await expect(send("qrl", DATA, 0n)).rejects.toThrow(/identity mismatch/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(qrlRequest).toHaveBeenCalledTimes(2);
  });
});

describe("refund and credit settlement", () => {
  it("carries the settlement buffer on an Ethereum refund", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const wait = vi.fn().mockResolvedValue(undefined);
    const sendTransaction = vi.fn().mockResolvedValue({ wait });
    const provider = {
      getSigner: vi.fn().mockResolvedValue({
        getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
        sendTransaction,
      }),
      estimateGas: vi.fn().mockResolvedValue(45_000n),
    } as unknown as BrowserProvider;

    await makeSettlementSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    })("eth", DATA, 0n);

    expect(sendTransaction).toHaveBeenCalledWith({
      to: ETH_LEG.htlc,
      data: DATA,
      value: 0n,
      gasLimit: 45_000n + SETTLEMENT_GAS_BUFFER,
    });
  });
});

describe("qualified QRL sends", () => {
  it.each([false, true])(
    "pins the chain and rechecks after gas estimation, provider changed: %s",
    async (change) => {
      let providerChain = QRL_LEG.chainIdHex;
      const qrlRequest = vi.fn(async ({ method }: { method: string }): Promise<unknown> => {
        if (method === "qrl_chainId") return providerChain;
        if (method === "qrl_getBlockByNumber") return { number: "0x0", hash: QRL_LEG.genesisHash };
        if (method === "qrl_sendTransaction") return `0x${"12".repeat(64)}`;
        throw new Error("Unexpected wallet request");
      });
      const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
        const { method } = JSON.parse(init.body as string);
        if (method === "qrl_estimateGas" && change) providerChain = "0x301826";
        return {
          ok: true,
          json: async () => ({
            result:
              method === "qrl_chainId"
                ? QRL_LEG.chainIdHex
                : method === "qrl_getBlockByNumber"
                  ? { number: "0x0", hash: QRL_LEG.genesisHash }
                  : "0x10000",
          }),
        };
      });
      vi.stubGlobal("fetch", fetchMock);
      const handles: LegSenderHandles = {
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: "extension",
        qrlRequest,
      };
      const result = makeLegSender(handles)("qrl", DATA, 1n);
      if (change) await expect(result).rejects.toThrow(/identity mismatch/);
      else await result;
      const sends = qrlRequest.mock.calls.filter(([args]) => args.method === "qrl_sendTransaction");
      expect(sends).toHaveLength(change ? 0 : 1);
      if (!change)
        expect(qrlRequest).toHaveBeenCalledWith({
          method: "qrl_sendTransaction",
          params: [
            expect.objectContaining({
              chainId: QRL_LEG.chainIdHex,
              from: QRL_ACCOUNT,
              to: QRL_LEG.htlc,
            }),
          ],
        });
    },
  );
});

describe("the order registry request", () => {
  const walletLog = (events: string[]) =>
    vi.fn(({ method }: { method: string }): Promise<unknown> => {
      events.push(method);
      if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
      if (method === "qrl_getBlockByNumber")
        return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
      if (method === "qrl_sendTransaction") return Promise.resolve(`0x${"12".repeat(64)}`);
      return Promise.reject(new Error("Unexpected wallet request"));
    });

  it("sends intent() to the pinned registry with no value, after every check", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const events: string[] = [];
    const qrlRequest = walletLog(events);
    const onSent = vi.fn();
    await sendRegistryIntent(
      {
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: "extension",
        qrlRequest,
        ownAccounts: { qrl: QRL_ACCOUNT },
        liveQrlAccount: () => QRL_ACCOUNT,
      },
      DATA,
      { beforeWallet: () => events.push("beforeWallet"), onSent },
    );
    expect(events.slice(-2)).toEqual(["beforeWallet", "qrl_sendTransaction"]);
    expect(events.filter((method) => method === "qrl_chainId")).toHaveLength(2);
    expect(qrlRequest).toHaveBeenLastCalledWith({
      method: "qrl_sendTransaction",
      params: [
        {
          from: QRL_ACCOUNT,
          to: QRL_ORDER_REGISTRY,
          chainId: QRL_LEG.chainIdHex,
          value: "0x0",
          data: DATA,
          gas: Math.floor((0x10000 * 130) / 100),
          gasLimit: Math.floor((0x10000 * 130) / 100),
          type: "0x2",
        },
      ],
    });
    expect(onSent).toHaveBeenCalledWith(`0x${"12".repeat(64)}`);
  });

  it("never reaches the wallet, or the step before it, from another account", async () => {
    const events: string[] = [];
    const qrlRequest = walletLog(events);
    await expect(
      sendRegistryIntent(
        {
          browserProvider: null,
          ensureSepolia: vi.fn(),
          qrlAccount: QRL_ACCOUNT,
          qrlTransport: null,
          qrlRequest,
          ownAccounts: { qrl: `Q${"3".repeat(128)}` },
        },
        DATA,
        { beforeWallet: () => events.push("beforeWallet") },
      ),
    ).rejects.toThrow(/This step needs the swap's QRL 2.0 account/);
    expect(events).toEqual([]);
  });
});

describe("own lock and assign sender with the swap's own account", () => {
  const OTHER_ETH = "0x2222222222222222222222222222222222222222";
  const OTHER_QRL = `Q${"3".repeat(128)}`;

  const qrlHandles = (own: string, sentHash = `0x${"12".repeat(64)}`) => {
    const qrlRequest = vi.fn(({ method }: { method: string }): Promise<unknown> => {
      if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
      if (method === "qrl_getBlockByNumber")
        return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
      if (method === "qrl_sendTransaction") return Promise.resolve(sentHash);
      return Promise.reject(new Error("Unexpected wallet request"));
    });
    const handles: LegSenderHandles = {
      browserProvider: null,
      ensureSepolia: vi.fn(),
      qrlAccount: QRL_ACCOUNT,
      qrlTransport: null,
      qrlRequest,
      ownAccounts: { qrl: own },
    };
    return { handles, qrlRequest };
  };

  const ethHandles = (own: string, signerAddress = ETH_ACCOUNT) => {
    const sendTransaction = vi.fn().mockResolvedValue({ wait: vi.fn() });
    const signer = { getAddress: vi.fn().mockResolvedValue(signerAddress), sendTransaction };
    const provider = new BrowserProvider({ request: vi.fn() });
    provider.getSigner = vi.fn().mockResolvedValue(signer);
    const handles: LegSenderHandles = {
      browserProvider: provider,
      ensureSepolia: vi.fn(),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
      ownAccounts: { eth: own },
    };
    return { handles, sendTransaction };
  };

  it("refuses a QRL send from another account before it asks the wallet", async () => {
    const { handles, qrlRequest } = qrlHandles(OTHER_QRL);
    await expect(makeLegSender(handles)("qrl", DATA, 1n)).rejects.toThrow(
      /This step needs the swap's QRL 2.0 account/,
    );
    expect(qrlRequest).not.toHaveBeenCalled();
  });

  it("sends from the swap's own QRL account", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const { handles, qrlRequest } = qrlHandles(QRL_ACCOUNT);
    await makeLegSender(handles)("qrl", DATA, 1n);
    expect(qrlRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: "qrl_sendTransaction" }),
    );
  });

  it("reports a sent QRL hash at the 64-byte width of QRL 2.0 only", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const qrlHash = `0x${"ab".repeat(64)}`;
    const onSent = vi.fn();
    await makeLegSender(qrlHandles(QRL_ACCOUNT, qrlHash).handles)(
      "qrl",
      DATA,
      1n,
      undefined,
      onSent,
    );
    expect(onSent).toHaveBeenCalledWith(qrlHash);
    // A 32-byte answer is no QRL 2.0 transaction hash and shows no link.
    const short = vi.fn();
    await makeLegSender(qrlHandles(QRL_ACCOUNT, `0x${"ab".repeat(32)}`).handles)(
      "qrl",
      DATA,
      1n,
      undefined,
      short,
    );
    expect(short).not.toHaveBeenCalled();
  });

  it("refuses an Ethereum send from another signer before it sends", async () => {
    const { handles, sendTransaction } = ethHandles(OTHER_ETH);
    await expect(makeLegSender(handles)("eth", DATA, 1n)).rejects.toThrow(
      /This step needs the swap's Ethereum account/,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("sends from the swap's own Ethereum signer", async () => {
    const { handles, sendTransaction } = ethHandles(ETH_ACCOUNT);
    await makeLegSender(handles)("eth", DATA, 1n);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a QRL send when the live account changed while the checks ran", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    for (const transport of ["extension", "relay"] as const) {
      let live: string | null = QRL_ACCOUNT;
      const qrlRequest = vi.fn(({ method }: { method: string }): Promise<unknown> => {
        // The wallet's account changes while the network checks are awaited.
        live = OTHER_QRL;
        if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
        if (method === "qrl_getBlockByNumber")
          return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
        return Promise.resolve(`0x${"12".repeat(32)}`);
      });
      const handles: LegSenderHandles = {
        browserProvider: null,
        ensureSepolia: vi.fn(),
        qrlAccount: QRL_ACCOUNT,
        qrlTransport: transport === "extension" ? "extension" : null,
        qrlRequest,
        ownAccounts: { qrl: QRL_ACCOUNT },
        liveQrlAccount: () => live,
      };
      await expect(makeLegSender(handles)("qrl", DATA, 1n)).rejects.toThrow(
        /This step needs the swap's QRL 2.0 account/,
      );
      expect(
        qrlRequest.mock.calls.filter(([a]) => a.method === "qrl_sendTransaction"),
      ).toHaveLength(0);
    }
  });

  it("refuses a QRL send when the wallet disconnected before the send", async () => {
    vi.stubGlobal("fetch", settlementFetch());
    const { handles, qrlRequest } = qrlHandles(QRL_ACCOUNT);
    await expect(
      makeLegSender({ ...handles, liveQrlAccount: () => null })("qrl", DATA, 1n),
    ).rejects.toThrow(/QRL wallet not connected/);
    expect(qrlRequest.mock.calls.filter(([a]) => a.method === "qrl_sendTransaction")).toHaveLength(
      0,
    );
  });

  it("refuses the token approve of a lock from another signer", async () => {
    const { handles, sendTransaction } = ethHandles(OTHER_ETH);
    const token = `0x${"56".repeat(20)}`;
    await expect(makeLegSender(handles)("eth", DATA, 0n, token)).rejects.toThrow(
      /This step needs the swap's Ethereum account/,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("accepts letter-case and address-form variants of the own account", async () => {
    const checksummed = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    const eth = ethHandles(checksummed.toLowerCase(), checksummed);
    await makeLegSender(eth.handles)("eth", DATA, 1n);
    expect(eth.sendTransaction).toHaveBeenCalledTimes(1);

    vi.stubGlobal("fetch", settlementFetch());
    const qrl = qrlHandles(`0x${"2".repeat(128)}`);
    await makeLegSender(qrl.handles)("qrl", DATA, 1n);
    expect(qrl.qrlRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: "qrl_sendTransaction" }),
    );
  });
});

describe("zero-balance claim preflight", () => {
  const ethClaimProvider = () => {
    const wait = vi.fn().mockResolvedValue(undefined);
    const sendTransaction = vi.fn().mockResolvedValue({ hash: `0x${"12".repeat(32)}`, wait });
    const provider = new BrowserProvider({ request: vi.fn() });
    provider.getSigner = vi.fn().mockResolvedValue({
      getAddress: vi.fn().mockResolvedValue(ETH_ACCOUNT),
      sendTransaction,
    });
    const send = vi.fn().mockResolvedValue("0x");
    const estimateGas = vi.fn().mockResolvedValue(70_000n);
    provider.send = send;
    provider.estimateGas = estimateGas;
    return { provider, sendTransaction, send, estimateGas };
  };

  const qrlClaimRequest = () =>
    vi.fn(({ method }: { method: string; params?: unknown[] }): Promise<unknown> => {
      if (method === "qrl_chainId") return Promise.resolve(QRL_LEG.chainIdHex);
      if (method === "qrl_getBlockByNumber")
        return Promise.resolve({ number: "0x0", hash: QRL_LEG.genesisHash });
      if (method === "qrl_sendTransaction") return Promise.resolve(`0x${"ab".repeat(64)}`);
      return Promise.reject(new Error("Unexpected wallet request"));
    });

  const qrlSender = (qrlRequest = qrlClaimRequest()) =>
    makePreflightedClaimSender({
      browserProvider: null,
      ensureSepolia: vi.fn(),
      qrlAccount: QRL_ACCOUNT,
      qrlTransport: "extension",
      qrlRequest,
    });
  const ethSender = (provider: BrowserProvider) =>
    makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    });
  const sentRequests = (qrlRequest: ReturnType<typeof qrlClaimRequest>) =>
    qrlRequest.mock.calls.filter(([args]) => args.method === "qrl_sendTransaction");
  const settleRecheck = () => vi.advanceTimersByTimeAsync(CLAIM_BALANCE_RECHECK_MS);

  describe("with a controlled clock", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops a QRL claim before asking the wallet when the connected account holds 0 Quanta", async () => {
      vi.stubGlobal("fetch", settlementFetch({ qrlBalance: "0x0" }));
      const qrlRequest = qrlClaimRequest();
      const result = expect(qrlSender(qrlRequest)("qrl", DATA, 0n)).rejects.toThrow(
        /wallet has 0 Quanta for the fee, so nothing was sent\. Switch to a funded account or add a little Quanta\./,
      );
      await settleRecheck();
      await result;
      expect(sentRequests(qrlRequest)).toHaveLength(0);
    });

    it("stops an Ethereum claim before asking the wallet when the connected signer holds 0 ETH", async () => {
      vi.stubGlobal("fetch", settlementFetch({ ethBalance: "0x0" }));
      const { provider, sendTransaction } = ethClaimProvider();
      const result = expect(ethSender(provider)("eth", DATA, 0n)).rejects.toThrow(
        /0 ETH for the fee, so nothing was sent/,
      );
      await settleRecheck();
      await result;
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it("sends no code to any endpoint, and runs no guard, when an Ethereum sender holds 0 ETH", async () => {
      vi.stubGlobal("fetch", settlementFetch({ ethBalance: "0x0" }));
      const { provider, sendTransaction, send, estimateGas } = ethClaimProvider();
      const guard = vi.fn();
      const result = expect(ethSender(provider)("eth", DATA, 0n, guard)).rejects.toThrow(
        /0 ETH for the fee/,
      );
      await settleRecheck();
      await result;
      expect(send).not.toHaveBeenCalled();
      expect(estimateGas).not.toHaveBeenCalled();
      expect(guard).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it("sends no code to any endpoint, and runs no guard, when a QRL sender holds 0 Quanta", async () => {
      const methods: string[] = [];
      vi.stubGlobal("fetch", settlementFetch({ qrlBalance: "0x0", log: methods }));
      const qrlRequest = qrlClaimRequest();
      const guard = vi.fn();
      const result = expect(qrlSender(qrlRequest)("qrl", DATA, 0n, guard)).rejects.toThrow(
        /0 Quanta for the fee/,
      );
      await settleRecheck();
      await result;
      expect(methods).toContain("qrl_getBalance");
      expect(methods).not.toContain("qrl_call");
      expect(methods).not.toContain("qrl_estimateGas");
      expect(guard).not.toHaveBeenCalled();
      expect(sentRequests(qrlRequest)).toHaveLength(0);
    });

    it("lets the claim through when a lagging node reports 0 once and the second reading is funded", async () => {
      vi.stubGlobal("fetch", settlementFetch({ qrlBalance: ["0x0", "0xde0b6b3a7640000"] }));
      const qrlRequest = qrlClaimRequest();
      const result = qrlSender(qrlRequest)("qrl", DATA, 0n);
      await settleRecheck();
      await result;
      expect(sentRequests(qrlRequest)).toHaveLength(1);
    });

    it("reads a second time only after the wait, and stops when both readings are 0", async () => {
      const methods: string[] = [];
      vi.stubGlobal("fetch", settlementFetch({ ethBalance: "0x0", log: methods }));
      const { provider } = ethClaimProvider();
      const result = expect(ethSender(provider)("eth", DATA, 0n)).rejects.toThrow(/0 ETH/);
      await vi.advanceTimersByTimeAsync(CLAIM_BALANCE_RECHECK_MS - 1);
      expect(methods.filter((m) => m === "eth_getBalance")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(methods.filter((m) => m === "eth_getBalance")).toHaveLength(2);
    });

    it("lets the claim through when the second reading fails", async () => {
      vi.stubGlobal(
        "fetch",
        settlementFetch({ qrlBalance: ["0x0", new Error("balance rpc offline")] }),
      );
      const qrlRequest = qrlClaimRequest();
      const result = qrlSender(qrlRequest)("qrl", DATA, 0n);
      await settleRecheck();
      await result;
      expect(sentRequests(qrlRequest)).toHaveLength(1);
    });
  });

  it("proceeds normally when the advisory balance read fails", async () => {
    vi.stubGlobal(
      "fetch",
      settlementFetch({
        qrlBalance: new Error("balance rpc offline"),
        ethBalance: new Error("balance rpc offline"),
      }),
    );
    const { provider, sendTransaction } = ethClaimProvider();
    await makePreflightedClaimSender({
      browserProvider: provider,
      ensureSepolia: vi.fn().mockResolvedValue(undefined),
      qrlAccount: null,
      qrlTransport: null,
      qrlRequest: vi.fn(),
    })("eth", DATA, 0n);
    expect(sendTransaction).toHaveBeenCalledOnce();

    const qrlRequest = qrlClaimRequest();
    await makePreflightedClaimSender({
      browserProvider: null,
      ensureSepolia: vi.fn(),
      qrlAccount: QRL_ACCOUNT,
      qrlTransport: "extension",
      qrlRequest,
    })("qrl", DATA, 0n);
    expect(
      qrlRequest.mock.calls.filter(([args]) => args.method === "qrl_sendTransaction"),
    ).toHaveLength(1);
  });
});
