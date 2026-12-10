// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberInjectedWallet, rememberedInjectedWallet } from "@/lib/injectedWalletMemory";
import { getMetaMaskClient, type MetaMaskClient } from "@/lib/metaMask";
import {
  getWalletConnectClient,
  rememberWalletConnect,
  shouldRestoreWalletConnect,
  type WalletConnectClient,
} from "@/lib/walletConnect";
import { useEthWallet, type ProviderDetail } from "./useEthWallet";

vi.mock("@/lib/metaMask", () => ({ getMetaMaskClient: vi.fn() }));
vi.mock("@/lib/walletConnect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/walletConnect")>()),
  getWalletConnectClient: vi.fn(),
}));

const accountA = `0x${"11".repeat(20)}`;
const accountB = `0x${"22".repeat(20)}`;
const cleanups: (() => void)[] = [];

class FakeProvider {
  handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  request = vi.fn(
    async ({ method }: { method: string; params?: unknown[] | object }): Promise<unknown> => {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [accountA];
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error(`Unexpected request: ${method}`);
    },
  );
  on(event: string, handler: (...args: unknown[]) => void) {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
  }
  removeListener(event: string, handler: (...args: unknown[]) => void) {
    this.handlers.get(event)?.delete(handler);
  }
  emit(event: string, value?: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(value);
  }
}

function wallet(name = "MetaMask", rdns = "io.metamask") {
  const provider = new FakeProvider();
  const detail = { info: { uuid: name, name, rdns, icon: "" }, provider } satisfies ProviderDetail;
  return detail;
}

function discover(wallets: ProviderDetail[]) {
  const announce = () =>
    wallets.forEach((detail) =>
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail })),
    );
  window.addEventListener("eip6963:requestProvider", announce);
  cleanups.push(() => window.removeEventListener("eip6963:requestProvider", announce));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function requestedMethods(provider: FakeProvider): string[] {
  return provider.request.mock.calls.map(([args]) => args.method);
}

function mockMobile() {
  const provider = new FakeProvider();
  const client = {
    connect: vi.fn(async () => ({ accounts: [accountA], chainId: "0xaa36a7" })),
    getProvider: () => provider,
    disconnect: vi.fn(async () => undefined),
  };
  vi.mocked(getMetaMaskClient).mockResolvedValue(client as unknown as MetaMaskClient);
  return { client, provider };
}

afterEach(() => {
  cleanup();
  cleanups.splice(0).forEach((dispose) => dispose());
  Reflect.deleteProperty(window, "ethereum");
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllEnvs();
});

function mockWalletConnect() {
  const sessionState: { session: object | undefined } = { session: {} };
  const client = Object.assign(new FakeProvider(), {
    enable: vi.fn(async () => [accountA]),
    disconnect: vi.fn(async () => undefined),
    ...sessionState,
  });
  vi.mocked(getWalletConnectClient).mockResolvedValue(client as unknown as WalletConnectClient);
  return client;
}

describe("WalletConnect connections", () => {
  beforeEach(() => vi.stubEnv("VITE_WALLETCONNECT_PROJECT_ID", "0".repeat(32)));

  it("loads on selection, follows account changes, and closes the session on disconnect", async () => {
    const client = mockWalletConnect();
    const { result } = renderHook(useEthWallet);
    expect(getWalletConnectClient).not.toHaveBeenCalled();
    act(() => result.current.openPicker());
    await act(async () => result.current.connectWalletConnect());
    expect(client.enable).toHaveBeenCalledOnce();
    expect(result.current.walletName).toBe("WalletConnect");
    expect(result.current.pickerOpen).toBe(false);
    expect(shouldRestoreWalletConnect()).toBe(true);
    act(() => client.emit("accountsChanged", [accountB]));
    expect(result.current.account).toBe(accountB);
    await act(async () => result.current.disconnect());
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(result.current.account).toBeNull();
    expect(client.handlers.get("accountsChanged")?.size).toBe(0);
    expect(shouldRestoreWalletConnect()).toBe(false);
  });

  it.each(["accountsChanged", "disconnect"])(
    "clears the remembered choice after wallet-side %s",
    async (event) => {
      const client = mockWalletConnect();
      const { result } = renderHook(useEthWallet);
      await act(async () => result.current.connectWalletConnect());
      act(() => client.emit(event, []));
      expect(result.current.account).toBeNull();
      expect(shouldRestoreWalletConnect()).toBe(false);
    },
  );

  it("ends the WalletConnect pairing when another wallet is chosen", async () => {
    const client = mockWalletConnect();
    const detail = wallet();
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connectWalletConnect());
    expect(result.current.walletName).toBe("WalletConnect");
    await act(async () => result.current.connect(detail));
    expect(result.current.account).toBe(accountA);
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(shouldRestoreWalletConnect()).toBe(false);
  });

  it("releases the chooser when a session restore hangs", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getWalletConnectClient).mockReturnValue(new Promise(() => undefined));
      rememberWalletConnect(true);
      const { result } = renderHook(useEthWallet);
      expect(result.current.pendingId).toBe("walletconnect");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(result.current.pendingId).toBeNull();
      act(() => result.current.openPicker());
      expect(result.current.pickerOpen).toBe(true);
      // A slow relay is no reason to forget the approved session.
      expect(shouldRestoreWalletConnect()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores an existing session without a new QR or approval request", async () => {
    const client = mockWalletConnect();
    rememberWalletConnect(true);
    const { result } = renderHook(useEthWallet);
    await waitFor(() => expect(result.current.account).toBe(accountA));
    expect(client.request).toHaveBeenCalledWith({ method: "eth_accounts" });
    expect(client.enable).not.toHaveBeenCalled();
    expect(result.current.pickerOpen).toBe(false);
    expect(result.current.pendingId).toBeNull();
  });

  it("forgets an expired session without creating a replacement pairing", async () => {
    const client = mockWalletConnect();
    client.session = undefined;
    rememberWalletConnect(true);
    const { result } = renderHook(useEthWallet);
    await waitFor(() => expect(result.current.pendingId).toBeNull());
    expect(result.current.account).toBeNull();
    expect(client.enable).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
    expect(shouldRestoreWalletConnect()).toBe(false);
  });

  it("returns to the chooser after QR cancellation and permits retry", async () => {
    const client = mockWalletConnect();
    client.session = undefined;
    client.enable.mockRejectedValueOnce(new Error("Connection request reset. Please try again."));
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connectWalletConnect());
    expect(result.current.pickerOpen).toBe(true);
    expect(result.current.error).toMatch(/Connection canceled/);
    expect(result.current.pendingId).toBeNull();
    await act(async () => result.current.connectWalletConnect());
    expect(result.current.account).toBe(accountA);
  });

  it("retires an approved session that has no usable account", async () => {
    const client = mockWalletConnect();
    client.enable.mockResolvedValueOnce([]);
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connectWalletConnect());
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(result.current.account).toBeNull();
    expect(result.current.error).toMatch(/did not share/);
    expect(shouldRestoreWalletConnect()).toBe(false);
  });

  it("ignores and closes a session approved after unmount", async () => {
    const client = mockWalletConnect();
    const pending = deferred<string[]>();
    client.enable.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(useEthWallet);
    let connecting!: Promise<void>;
    await act(async () => {
      connecting = result.current.connectWalletConnect();
    });
    await act(async () => result.current.connectMetaMask());
    expect(getMetaMaskClient).not.toHaveBeenCalled();
    unmount();
    await act(async () => {
      pending.resolve([accountA]);
      await connecting;
    });
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(shouldRestoreWalletConnect()).toBe(false);
  });

  it("keeps a disconnected session forgotten when SDK teardown fails", async () => {
    const client = mockWalletConnect();
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connectWalletConnect());
    client.disconnect.mockRejectedValueOnce(new Error("Offline"));
    await act(async () => result.current.disconnect());
    expect(result.current.account).toBeNull();
    expect(result.current.error).toMatch(/Disconnect QuantaSwap in your wallet too/);
    expect(shouldRestoreWalletConnect()).toBe(false);
  });
});

describe("Ethereum wallet selection", () => {
  it.each([1, 2])(
    "opens the chooser with %i installed wallets without requesting an account",
    (count) => {
      const wallets = [wallet(), wallet("Rabby", "io.rabby")].slice(0, count);
      discover(wallets);
      const { result } = renderHook(useEthWallet);
      act(() => result.current.openPicker());
      expect(result.current.pickerOpen).toBe(true);
      expect(result.current.providers).toHaveLength(count);
      for (const detail of wallets) expect(detail.provider.request).not.toHaveBeenCalled();
      expect(getMetaMaskClient).not.toHaveBeenCalled();
    },
  );

  it("prompts only the selected wallet and keeps QRL providers out of the ETH list", async () => {
    const metamask = wallet();
    const rabby = wallet("Rabby", "io.rabby");
    discover([metamask, rabby, wallet("MyQRLWallet", "com.qrlwallet.extension")]);
    const { result } = renderHook(useEthWallet);
    act(() => result.current.openPicker());
    await act(async () => result.current.connect(rabby));
    expect(result.current.providers).toHaveLength(2);
    expect(metamask.provider.request).not.toHaveBeenCalled();
    expect(rabby.provider.request).toHaveBeenCalledOnce();
    expect(result.current.walletName).toBe("Rabby");
    expect(result.current.account).toBe(accountA);
    expect(result.current.pickerOpen).toBe(false);
  });

  it("offers an older injected provider as an explicit choice", async () => {
    const provider = new FakeProvider();
    Object.defineProperty(window, "ethereum", { configurable: true, value: provider });
    const { result } = renderHook(useEthWallet);
    act(() => result.current.openPicker());
    expect(provider.request).not.toHaveBeenCalled();
    const choice = result.current.providers[0];
    expect(choice?.info.name).toBe("Browser wallet");
    if (!choice) throw new Error("Missing legacy choice");
    await act(async () => result.current.connect(choice));
    expect(result.current.account).toBe(accountA);
  });

  it("keeps rejection errors in the chooser and allows a successful retry", async () => {
    const detail = wallet();
    detail.provider.request.mockRejectedValueOnce({ code: 4001 });
    discover([detail]);
    const { result } = renderHook(useEthWallet);
    act(() => result.current.openPicker());
    await act(async () => result.current.connect(detail));
    expect(result.current.pickerOpen).toBe(true);
    expect(result.current.error).toMatch(/Connection declined/);
    expect(result.current.pendingId).toBeNull();
    await act(async () => result.current.connect(detail));
    expect(result.current.account).toBe(accountA);
    expect(result.current.error).toBeNull();
  });

  it("ignores a canceled approval while the user connects a different wallet", async () => {
    const pending = deferred<unknown>();
    const first = wallet();
    const second = wallet("Rabby", "io.rabby");
    first.provider.request.mockReturnValueOnce(pending.promise);
    discover([first, second]);
    const { result } = renderHook(useEthWallet);
    act(() => result.current.openPicker());
    let connecting!: Promise<void>;
    act(() => {
      connecting = result.current.connect(first);
    });
    await act(async () => result.current.connect(second));
    expect(second.provider.request).not.toHaveBeenCalled();
    act(() => result.current.closePicker());
    expect(result.current.pendingId).toBeNull();
    act(() => result.current.openPicker());
    await act(async () => result.current.connect(first));
    expect(first.provider.request).toHaveBeenCalledOnce();
    expect(result.current.error).toMatch(/existing connection request/);
    await act(async () => result.current.connect(second));
    expect(result.current.walletName).toBe("Rabby");
    await act(async () => {
      pending.resolve([accountA]);
      await connecting;
    });
    expect(result.current.walletName).toBe("Rabby");
    expect(result.current.pendingId).toBeNull();
  });

  it("cleans up old listeners when switching wallets and on dapp disconnect", async () => {
    const first = wallet();
    const second = wallet("Rabby", "io.rabby");
    discover([first, second]);
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connect(first));
    await act(async () => result.current.connect(second));
    expect(first.provider.handlers.get("accountsChanged")?.size).toBe(0);
    act(() => first.provider.emit("accountsChanged", [accountB]));
    expect(result.current.account).toBe(accountA);
    act(() => second.provider.emit("accountsChanged", [accountB]));
    expect(result.current.account).toBe(accountB);
    await act(async () => result.current.disconnect());
    act(() => second.provider.emit("accountsChanged", [accountA]));
    expect(result.current.account).toBeNull();
    expect(result.current.browserProvider).toBeNull();
    expect(second.provider.handlers.get("disconnect")?.size).toBe(0);
  });

  it.each(["accountsChanged", "disconnect"])(
    "clears the provider after wallet-side %s",
    async (event) => {
      const detail = wallet();
      const { result } = renderHook(useEthWallet);
      await act(async () => result.current.connect(detail));
      act(() => detail.provider.emit(event, []));
      expect(result.current.account).toBeNull();
      expect(result.current.browserProvider).toBeNull();
      await expect(result.current.ensureSepolia()).rejects.toThrow("not connected");
    },
  );

  it("rejects empty or malformed account responses", async () => {
    const detail = wallet();
    const { result } = renderHook(useEthWallet);
    for (const accounts of [[], ["Q" + "11".repeat(20)], null, "0x1234"]) {
      detail.provider.request.mockResolvedValueOnce(accounts);
      await act(async () => result.current.connect(detail));
      expect(result.current.account).toBeNull();
      expect(result.current.error).toMatch(/did not share/);
    }
  });

  it("requests Sepolia when the selected wallet is on another chain", async () => {
    const detail = wallet();
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connect(detail));
    detail.provider.request.mockResolvedValueOnce("0x1");
    await act(async () => result.current.ensureSepolia());
    expect(detail.provider.request).toHaveBeenCalledWith({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0xaa36a7" }],
    });
    expect(detail.provider.request).toHaveBeenLastCalledWith({ method: "eth_chainId" });
  });

  it("accepts a numeric chain id, the shape WalletConnect returns", async () => {
    const detail = wallet();
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connect(detail));
    detail.provider.request.mockResolvedValueOnce(11155111);
    await act(async () => result.current.ensureSepolia());
    expect(detail.provider.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "wallet_switchEthereumChain" }),
    );
  });

  it("refuses when the chain is still wrong after the switch", async () => {
    const detail = wallet();
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connect(detail));
    detail.provider.request
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(1);
    await expect(result.current.ensureSepolia()).rejects.toThrow("Switch your wallet");
  });
});

describe("Browser wallet restore after a reload", () => {
  it("reconnects the wallet this tab had connected with eth_accounts and no prompt", async () => {
    const detail = wallet();
    discover([detail]);
    const before = renderHook(useEthWallet);
    await act(() => before.result.current.connect(detail));
    expect(rememberedInjectedWallet("ethereum")).toBe("io.metamask");
    before.unmount();
    detail.provider.request.mockClear();

    const { result } = renderHook(useEthWallet);
    await waitFor(() => expect(result.current.account).toBe(accountA));
    expect(result.current.walletName).toBe("MetaMask");
    expect(result.current.pendingId).toBeNull();
    expect(result.current.error).toBeNull();
    expect(requestedMethods(detail.provider)).toEqual(["eth_accounts"]);
  });

  it.each([
    ["answers no account", () => Promise.resolve([])],
    ["fails the check", () => Promise.reject(new Error("Wallet unavailable"))],
  ])("forgets a remembered wallet that %s, without an error", async (_case, answer) => {
    rememberInjectedWallet("ethereum", "io.metamask");
    const detail = wallet();
    detail.provider.request.mockImplementationOnce(answer);
    discover([detail]);
    const { result } = renderHook(useEthWallet);
    await waitFor(() => {
      expect(rememberedInjectedWallet("ethereum")).toBeNull();
      expect(result.current.pendingId).toBeNull();
    });
    expect(requestedMethods(detail.provider)).toEqual(["eth_accounts"]);
    expect(result.current.account).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.pickerOpen).toBe(false);
  });

  it("forgets the wallet on an explicit disconnect, so the next reload stays disconnected", async () => {
    const detail = wallet();
    discover([detail]);
    const before = renderHook(useEthWallet);
    await act(() => before.result.current.connect(detail));
    expect(rememberedInjectedWallet("ethereum")).toBe("io.metamask");
    await act(() => before.result.current.disconnect());
    expect(rememberedInjectedWallet("ethereum")).toBeNull();
    before.unmount();
    detail.provider.request.mockClear();

    const { result } = renderHook(useEthWallet);
    expect(result.current.providers).toHaveLength(1);
    expect(result.current.account).toBeNull();
    expect(result.current.pendingId).toBeNull();
    expect(detail.provider.request).not.toHaveBeenCalled();
  });

  it.each(["accountsChanged", "disconnect"])(
    "forgets the wallet after wallet-side %s",
    async (event) => {
      const detail = wallet();
      const { result } = renderHook(useEthWallet);
      await act(() => result.current.connect(detail));
      expect(rememberedInjectedWallet("ethereum")).toBe("io.metamask");
      act(() => detail.provider.emit(event, []));
      expect(result.current.account).toBeNull();
      expect(rememberedInjectedWallet("ethereum")).toBeNull();
    },
  );

  it("lets a wallet the user chooses during a slow restore win", async () => {
    vi.useFakeTimers();
    try {
      rememberInjectedWallet("ethereum", "io.metamask");
      const metamask = wallet();
      const rabby = wallet("Rabby", "io.rabby");
      const late = deferred<unknown>();
      metamask.provider.request.mockReturnValueOnce(late.promise);
      discover([metamask, rabby]);
      const { result } = renderHook(useEthWallet);
      expect(requestedMethods(metamask.provider)).toEqual(["eth_accounts"]);
      expect(result.current.pendingId).toBe("MetaMask");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(result.current.pendingId).toBeNull();
      act(() => result.current.openPicker());
      await act(() => result.current.connect(rabby));
      expect(result.current.walletName).toBe("Rabby");
      await act(async () => {
        late.resolve([accountB]);
        await late.promise;
      });
      expect(result.current.walletName).toBe("Rabby");
      expect(result.current.account).toBe(accountA);
      expect(rememberedInjectedWallet("ethereum")).toBe("io.rabby");
      expect(metamask.provider.handlers.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a remembered WalletConnect pairing to its own restore", async () => {
    vi.stubEnv("VITE_WALLETCONNECT_PROJECT_ID", "0".repeat(32));
    const client = mockWalletConnect();
    rememberWalletConnect(true);
    rememberInjectedWallet("ethereum", "io.metamask");
    const metamask = wallet();
    discover([metamask]);
    const { result } = renderHook(useEthWallet);
    await waitFor(() => expect(result.current.walletName).toBe("WalletConnect"));
    expect(client.request).toHaveBeenCalledWith({ method: "eth_accounts" });
    expect(metamask.provider.request).not.toHaveBeenCalled();
    expect(rememberedInjectedWallet("ethereum")).toBeNull();
  });
});

describe("MetaMask mobile connection", () => {
  it("loads on selection, requests Sepolia, and disconnects the SDK session", async () => {
    const { client, provider } = mockMobile();
    const { result } = renderHook(useEthWallet);
    expect(getMetaMaskClient).not.toHaveBeenCalled();
    await act(async () => result.current.connectMetaMask());
    expect(client.connect).toHaveBeenCalledWith({ chainIds: ["0xaa36a7"] });
    expect(result.current.account).toBe(accountA);
    expect(result.current.walletName).toBe("MetaMask");
    act(() => provider.emit("accountsChanged", [accountB]));
    expect(result.current.account).toBe(accountB);
    await act(async () => result.current.disconnect());
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(result.current.account).toBeNull();
    expect(provider.handlers.get("accountsChanged")?.size).toBe(0);
  });

  it("reopens the chooser after a declined mobile connection", async () => {
    const { client } = mockMobile();
    client.connect.mockRejectedValueOnce({ code: 4001 });
    const { result } = renderHook(useEthWallet);
    await act(async () => result.current.connectMetaMask());
    expect(result.current.pickerOpen).toBe(true);
    expect(result.current.error).toMatch(/Connection declined/);
    expect(result.current.pendingId).toBeNull();
  });

  it("discards and closes a mobile session approved after unmount", async () => {
    const { client } = mockMobile();
    const pending = deferred<{ accounts: string[]; chainId: string }>();
    client.connect.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(useEthWallet);
    let connecting!: Promise<void>;
    await act(async () => {
      connecting = result.current.connectMetaMask();
    });
    unmount();
    await act(async () => {
      pending.resolve({ accounts: [accountA], chainId: "0xaa36a7" });
      await connecting;
    });
    expect(client.disconnect).toHaveBeenCalledOnce();
  });
});
