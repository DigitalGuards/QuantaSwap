// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const relay = vi.hoisted(() => ({
  storedSession: false,
  disconnect: vi.fn(async () => undefined),
}));

vi.mock("@qrlwallet/connect", () => {
  class QRLConnectMock {
    private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

    disconnect = relay.disconnect;
    getAccounts = vi.fn(() => [] as string[]);
    getChannelId = vi.fn(() => "relay-channel");
    getConnectionURI = vi.fn(async () => "qrlconnect://relay-channel");
    getStatus = vi.fn(() => "disconnected");
    hasStoredSession = vi.fn(() => relay.storedSession);
    isConnected = vi.fn(() => false);
    isMobile = vi.fn(() => false);
    newConnection = vi.fn(async () => "qrlconnect://fresh-channel");
    request = vi.fn(async () => [] as string[]);

    on(event: string, handler: (...args: unknown[]) => void) {
      const listeners = this.handlers.get(event) ?? new Set();
      listeners.add(handler);
      this.handlers.set(event, listeners);
    }

    off(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.get(event)?.delete(handler);
    }
  }

  return {
    QRLConnect: QRLConnectMock,
    QRL_CONNECT_PROVIDER_INFO: {
      uuid: "qrl-connect",
      name: "MyQRLWallet",
      icon: "data:image/png;base64,",
      rdns: "com.qrlwallet.connect",
    },
    attemptWalletRedirect: vi.fn(async () => false),
    getAppStoreUrl: vi.fn(() => "https://qrlwallet.com"),
  };
});

import { rememberInjectedWallet, rememberedInjectedWallet } from "@/lib/injectedWalletMemory";
import { useQrlWallet } from "./useQrlWallet";

type ProviderRequest = { method: string; params?: unknown[] | object };
type ProviderHandler = (...args: unknown[]) => void;

class FakeQrlProvider {
  private readonly handlers = new Map<string, Set<ProviderHandler>>();

  constructor(
    private readonly requestAccounts: () => Promise<unknown>,
    private readonly accounts: () => Promise<unknown> = () => Promise.resolve([]),
  ) {}

  request = vi.fn(async ({ method }: ProviderRequest) => {
    if (method === "qrl_requestAccounts") return this.requestAccounts();
    if (method === "qrl_accounts") return this.accounts();
    throw new Error(`Unexpected provider method: ${method}`);
  });

  on(event: string, handler: ProviderHandler) {
    const listeners = this.handlers.get(event) ?? new Set();
    listeners.add(handler);
    this.handlers.set(event, listeners);
  }

  removeListener(event: string, handler: ProviderHandler) {
    this.handlers.get(event)?.delete(handler);
  }

  emit(event: string, value: unknown) {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(value);
  }

  listeners(): number {
    return [...this.handlers.values()].reduce((sum, handlers) => sum + handlers.size, 0);
  }
}

/** An extension with one shared account that can be locked and can lose its permission. */
class LockableProvider extends FakeQrlProvider {
  readonly wallet: { locked: boolean; granted: boolean; account: string };

  constructor(wallet: Partial<LockableProvider["wallet"]> = {}) {
    const state = { locked: false, granted: true, account: extensionAccount, ...wallet };
    const shared = () => {
      if (state.locked) return Promise.resolve([]);
      if (state.granted) return Promise.resolve([state.account]);
      return Promise.reject(withdrawn);
    };
    super(shared, shared);
    this.wallet = state;
  }

  lock() {
    this.wallet.locked = true;
    this.emit("accountsChanged", []);
  }

  /** Without a permission the account list stays empty, and the wallet sends no event. */
  unlock(account = this.wallet.account) {
    this.wallet.locked = false;
    this.wallet.account = account;
    if (this.wallet.granted) this.emit("accountsChanged", [account]);
  }

  withdraw() {
    this.wallet.granted = false;
    this.emit("accountsChanged", []);
  }
}

const extensionAccount = `Q${"ab".repeat(64)}`;
const otherAccount = `Q${"cd".repeat(64)}`;
const withdrawn = Object.assign(new Error("This website is not connected"), { code: 4100 });
const listenerCleanups: (() => void)[] = [];

function extensionDetail(
  provider: Pick<FakeQrlProvider, "request">,
  uuid = "myqrlwallet-extension",
  rdns = "com.qrlwallet.extension",
  name = "MyQRLWallet Extension",
) {
  return { info: { uuid, name, icon: "data:image/png;base64,", rdns }, provider };
}

function announceOnRequest(...details: ReturnType<typeof extensionDetail>[]) {
  const announce = () => {
    for (const detail of details) {
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    }
  };
  window.addEventListener("eip6963:requestProvider", announce);
  listenerCleanups.push(() => window.removeEventListener("eip6963:requestProvider", announce));
}

function requestedMethods(provider: FakeQrlProvider): string[] {
  return provider.request.mock.calls.map(([args]) => args.method);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  listenerCleanups.splice(0).forEach((dispose) => dispose());
  sessionStorage.clear();
  relay.storedSession = false;
  relay.disconnect.mockReset().mockResolvedValue(undefined);
});

/** Runs a step and waits until every answer it asked for has arrived. */
function settled(step: () => unknown) {
  return act(() => {
    step();
    return new Promise<void>((done) => setTimeout(done, 0));
  });
}

const comeBack = () => window.dispatchEvent(new Event("focus"));

/** Renders the hook next to an announced extension and connects it. */
async function connected(provider: FakeQrlProvider) {
  const detail = extensionDetail(provider);
  announceOnRequest(detail);
  const view = renderHook(() => useQrlWallet());
  await act(() => view.result.current.connectWallet(detail.info.uuid));
  expect(view.result.current.status).toBe("connected");
  provider.request.mockClear();
  return view;
}

describe("useQrlWallet extension lifecycle", () => {
  it("connects, clears revoked permission, reconnects, and preserves a 4100 message", async () => {
    const mixedCaseAccount =
      "Qd5812F6Cf4a0f645aa620cd57319a0Ed649dd8f5519A9dde7770ae5b0E49e547985f35eB972A2a07041561aa39c65A3991478f9B1e6749e05277dcf58A9A8B72";
    const canonicalAccount = mixedCaseAccount.toLowerCase().replace(/^q/, "Q");
    const unauthorized = {
      code: 4100,
      message: `The requested account ${canonicalAccount} has not been authorized by the user.`,
    };
    const requestAccounts = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce([mixedCaseAccount])
      .mockResolvedValueOnce([canonicalAccount])
      .mockRejectedValueOnce(unauthorized);
    const provider = new FakeQrlProvider(requestAccounts, () => Promise.reject(withdrawn));
    const detail = {
      info: {
        uuid: "myqrlwallet-extension",
        name: "MyQRLWallet Extension",
        icon: "data:image/png;base64,",
        rdns: "com.qrlwallet.extension",
      },
      provider,
    };
    const announce = () => {
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    };
    window.addEventListener("eip6963:requestProvider", announce);

    const { result, unmount } = renderHook(() => useQrlWallet());

    await waitFor(() => {
      expect(result.current.wallets).toEqual([
        expect.objectContaining({
          uuid: detail.info.uuid,
          kind: "myqrlwallet",
          name: "MyQRLWallet",
          primaryLabel: "Browser extension",
          secondaryUuid: null,
        }),
      ]);
    });

    await act(async () => {
      await result.current.connectWallet(detail.info.uuid);
    });

    expect(result.current.account).toBe(mixedCaseAccount);
    expect(result.current.status).toBe("connected");
    expect(result.current.kind).toBe("extension");
    expect(result.current.rdns).toBe(detail.info.rdns);
    expect(result.current.error).toBeNull();

    act(() => {
      provider.emit("accountsChanged", []);
    });

    await waitFor(() => {
      expect(result.current.account).toBeNull();
      expect(result.current.status).toBe("disconnected");
      expect(result.current.kind).toBeNull();
      expect(result.current.rdns).toBeNull();
    });

    await act(async () => {
      await result.current.connectWallet(detail.info.uuid);
    });

    expect(result.current.account).toBe(canonicalAccount);
    expect(result.current.status).toBe("connected");
    expect(result.current.kind).toBe("extension");

    act(() => {
      provider.emit("accountsChanged", []);
    });
    await waitFor(() => expect(result.current.status).toBe("disconnected"));

    await act(async () => {
      await result.current.connectWallet(detail.info.uuid);
    });

    expect(result.current.account).toBeNull();
    expect(result.current.status).toBe("disconnected");
    expect(result.current.kind).toBeNull();
    expect(result.current.error).toBe(unauthorized.message);
    expect(requestAccounts).toHaveBeenCalledTimes(3);

    window.removeEventListener("eip6963:requestProvider", announce);
    unmount();
  });
});

describe("useQrlWallet picker rows", () => {
  it("folds the two MyQRLWallet announcements into one row with a relay action", async () => {
    const extension = {
      info: {
        uuid: "myqrlwallet-extension",
        name: "MyQRLWallet Extension",
        icon: "data:image/png;base64,ext",
        rdns: "com.qrlwallet.extension",
      },
      provider: new FakeQrlProvider(async () => []),
    };
    const relay = {
      info: {
        uuid: "myqrlwallet-relay",
        name: "MyQRLWallet",
        icon: "data:image/png;base64,relay",
        rdns: "com.qrlwallet.connect",
      },
      provider: new FakeQrlProvider(async () => []),
    };
    const qrlExtension = {
      info: {
        uuid: "qrl-web3-wallet",
        name: "QRL Web3 Wallet",
        icon: "data:image/png;base64,qrl",
        rdns: "theqrl.org",
      },
      provider: new FakeQrlProvider(async () => []),
    };
    const announce = () => {
      for (const detail of [relay, extension, qrlExtension]) {
        window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
      }
    };
    window.addEventListener("eip6963:requestProvider", announce);

    const { result, unmount } = renderHook(() => useQrlWallet());

    await waitFor(() => {
      expect(result.current.wallets).toEqual([
        expect.objectContaining({
          kind: "myqrlwallet",
          uuid: extension.info.uuid,
          name: "MyQRLWallet",
          icon: relay.info.icon,
          primaryLabel: "Browser extension",
          secondaryUuid: relay.info.uuid,
          secondaryLabel: "Use phone or desktop app",
        }),
        expect.objectContaining({
          kind: "wallet",
          uuid: qrlExtension.info.uuid,
          name: qrlExtension.info.name,
          rdns: qrlExtension.info.rdns,
        }),
      ]);
    });

    window.removeEventListener("eip6963:requestProvider", announce);
    unmount();
  });

  it("starts relay pairing from the row itself when no extension announced", async () => {
    const relay = {
      info: {
        uuid: "myqrlwallet-relay",
        name: "MyQRLWallet",
        icon: "data:image/png;base64,relay",
        rdns: "com.qrlwallet.connect",
      },
      provider: new FakeQrlProvider(async () => []),
    };
    const announce = () => {
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: relay }));
    };
    window.addEventListener("eip6963:requestProvider", announce);

    const { result, unmount } = renderHook(() => useQrlWallet());

    await waitFor(() => {
      expect(result.current.wallets).toEqual([
        expect.objectContaining({
          kind: "myqrlwallet",
          uuid: relay.info.uuid,
          primaryLabel: "Phone, web or desktop",
          secondaryUuid: null,
          secondaryLabel: null,
        }),
      ]);
    });

    window.removeEventListener("eip6963:requestProvider", announce);
    unmount();
  });
});

describe("useQrlWallet extension restore after a reload", () => {
  it("reconnects the extension this tab had connected with qrl_accounts and no prompt", async () => {
    const provider = new FakeQrlProvider(
      () => Promise.resolve([extensionAccount]),
      () => Promise.resolve([extensionAccount]),
    );
    const detail = extensionDetail(provider);
    announceOnRequest(detail);
    const before = renderHook(() => useQrlWallet());
    await act(() => before.result.current.connectWallet(detail.info.uuid));
    expect(before.result.current.status).toBe("connected");
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");
    before.unmount();
    provider.request.mockClear();

    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(result.current.status).toBe("connected"));
    expect(result.current.account).toBe(extensionAccount);
    expect(result.current.kind).toBe("extension");
    expect(result.current.rdns).toBe("com.qrlwallet.extension");
    expect(result.current.error).toBeNull();
    expect(requestedMethods(provider)).toEqual(["qrl_accounts"]);
  });

  it.each([
    ["took the permission back", () => Promise.reject(withdrawn)],
    ["fails the check", () => Promise.reject(new Error("Extension unavailable"))],
  ])("forgets a remembered extension that %s, without an error", async (_case, answer) => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const provider = new FakeQrlProvider(() => Promise.resolve([extensionAccount]), answer);
    announceOnRequest(extensionDetail(provider));
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(rememberedInjectedWallet("qrl")).toBeNull());
    expect(requestedMethods(provider)).toEqual(["qrl_accounts"]);
    expect(result.current.status).toBe("disconnected");
    expect(result.current.account).toBeNull();
    expect(result.current.kind).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("forgets the extension on an explicit disconnect, so the next reload stays disconnected", async () => {
    const provider = new FakeQrlProvider(
      () => Promise.resolve([extensionAccount]),
      () => Promise.resolve([extensionAccount]),
    );
    const detail = extensionDetail(provider);
    announceOnRequest(detail);
    const before = renderHook(() => useQrlWallet());
    await act(() => before.result.current.connectWallet(detail.info.uuid));
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");
    await act(() => before.result.current.disconnect());
    expect(before.result.current.status).toBe("disconnected");
    expect(rememberedInjectedWallet("qrl")).toBeNull();
    before.unmount();
    provider.request.mockClear();

    const { result } = renderHook(() => useQrlWallet());
    expect(result.current.wallets).toHaveLength(1);
    expect(result.current.status).toBe("disconnected");
    expect(provider.request).not.toHaveBeenCalled();
  });

  it("forgets the extension when the extension ends the grant", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");
    act(() => provider.withdraw());
    await waitFor(() => expect(result.current.status).toBe("disconnected"));
    expect(result.current.kind).toBeNull();
    expect(result.current.error).toBeNull();
    expect(rememberedInjectedWallet("qrl")).toBeNull();
  });

  it("lets a wallet the user chooses during the restore win", async () => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const late = deferred<unknown>();
    const remembered = new FakeQrlProvider(
      () => Promise.resolve([extensionAccount]),
      () => late.promise,
    );
    const other = new FakeQrlProvider(() => Promise.resolve([otherAccount]));
    const otherDetail = extensionDetail(other, "qrl-web3-wallet", "theqrl.org", "QRL Web3 Wallet");
    announceOnRequest(extensionDetail(remembered), otherDetail);
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(requestedMethods(remembered)).toEqual(["qrl_accounts"]));
    act(() => result.current.connect());
    await act(() => result.current.connectWallet(otherDetail.info.uuid));
    expect(result.current.account).toBe(otherAccount);
    await act(async () => {
      late.resolve([extensionAccount]);
      await late.promise;
    });
    expect(result.current.account).toBe(otherAccount);
    expect(result.current.rdns).toBe("theqrl.org");
    expect(rememberedInjectedWallet("qrl")).toBe("theqrl.org");
    expect(requestedMethods(remembered)).toEqual(["qrl_accounts"]);
  });

  it("leaves the choice to the user who opens the chooser before the restore has its answer", async () => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const late = deferred<unknown>();
    const provider = new FakeQrlProvider(
      () => Promise.resolve([extensionAccount]),
      () => late.promise,
    );
    announceOnRequest(extensionDetail(provider));
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(requestedMethods(provider)).toEqual(["qrl_accounts"]));
    act(() => result.current.connect());
    await act(async () => {
      late.resolve([extensionAccount]);
      await late.promise;
    });
    expect(result.current.pickerOpen).toBe(true);
    expect(result.current.status).toBe("disconnected");
    expect(result.current.account).toBeNull();
  });

  it("leaves a stored relay session to the SDK and restores the extension only without one", async () => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const provider = new FakeQrlProvider(
      () => Promise.resolve([extensionAccount]),
      () => Promise.resolve([extensionAccount]),
    );
    announceOnRequest(extensionDetail(provider));
    relay.storedSession = true;
    const withRelay = renderHook(() => useQrlWallet());
    expect(withRelay.result.current.wallets).toHaveLength(1);
    expect(withRelay.result.current.status).toBe("disconnected");
    expect(provider.request).not.toHaveBeenCalled();
    withRelay.unmount();

    relay.storedSession = false;
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(result.current.status).toBe("connected"));
    expect(requestedMethods(provider)).toEqual(["qrl_accounts"]);
  });
});

describe("useQrlWallet with a locked extension", () => {
  it("keeps the wallet without an account and takes the account back after the unlock", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);

    act(() => provider.lock());
    expect(result.current.status).toBe("locked");
    expect(result.current.account).toBeNull();
    expect(result.current.kind).toBe("extension");
    expect(result.current.rdns).toBe("com.qrlwallet.extension");
    expect(result.current.error).toBeNull();
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");

    act(() => provider.unlock());
    expect(result.current.status).toBe("connected");
    expect(result.current.account).toBe(extensionAccount);
    // The lock is checked without a prompt, and the unlock needs no request.
    await waitFor(() => expect(requestedMethods(provider)).toEqual(["qrl_accounts"]));
  });

  it("takes the account that is active at the unlock", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    act(() => provider.unlock(otherAccount));
    expect(result.current.status).toBe("connected");
    expect(result.current.account).toBe(otherAccount);
  });

  it("waits for the unlock after a reload with a locked extension", async () => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const provider = new LockableProvider({ locked: true });
    announceOnRequest(extensionDetail(provider));
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(result.current.status).toBe("locked"));
    expect(result.current.account).toBeNull();
    expect(result.current.kind).toBe("extension");
    expect(result.current.error).toBeNull();
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");

    act(() => provider.unlock());
    expect(result.current.status).toBe("connected");
    expect(result.current.account).toBe(extensionAccount);
    expect(requestedMethods(provider)).toEqual(["qrl_accounts"]);
  });

  it("forgets the wallet when the permission went during the lock", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    expect(result.current.status).toBe("locked");
    provider.wallet.granted = false;
    act(() => provider.unlock());
    expect(result.current.status).toBe("locked");
    await settled(comeBack);
    expect(result.current.status).toBe("disconnected");
    expect(result.current.kind).toBeNull();
    expect(result.current.error).toBeNull();
    expect(rememberedInjectedWallet("qrl")).toBeNull();
  });

  it("asks a wallet without events again when the person comes back to the page", async () => {
    rememberInjectedWallet("qrl", "com.qrlwallet.extension");
    const wallet = new LockableProvider({ locked: true });
    const provider = { request: wallet.request };
    announceOnRequest(extensionDetail(provider));
    const { result } = renderHook(() => useQrlWallet());
    await waitFor(() => expect(result.current.status).toBe("locked"));
    act(() => wallet.unlock());
    expect(result.current.status).toBe("locked");
    await settled(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(result.current.status).toBe("connected");
    expect(result.current.account).toBe(extensionAccount);
    expect(requestedMethods(wallet)).not.toContain("qrl_requestAccounts");
  });

  it("stays with a locked wallet that is asked again in vain", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    await waitFor(() => expect(provider.request).toHaveBeenCalledTimes(1));

    await settled(comeBack);
    expect(provider.request).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe("locked");

    provider.request.mockRejectedValueOnce(new Error("The extension is starting"));
    await settled(comeBack);
    expect(provider.request).toHaveBeenCalledTimes(3);
    expect(result.current.status).toBe("locked");

    act(() => provider.unlock());
    expect(result.current.status).toBe("connected");
    await settled(comeBack);
    expect(provider.request).toHaveBeenCalledTimes(3);
  });

  it("leaves the account alone that came back while the wallet was asked again", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    await waitFor(() => expect(provider.request).toHaveBeenCalledTimes(1));
    const answer = deferred<string[]>();
    provider.request.mockReturnValueOnce(answer.promise);
    await settled(comeBack);
    act(() => provider.unlock());
    expect(result.current.status).toBe("connected");
    await settled(() => answer.resolve([extensionAccount]));
    expect(result.current.status).toBe("connected");
    expect(provider.request).toHaveBeenCalledTimes(2);
  });

  it("closes the chooser when the wallet is unlocked behind it", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    act(() => result.current.connect());
    expect(result.current.pickerOpen).toBe(true);
    expect(result.current.status).toBe("locked");
    act(() => provider.unlock());
    expect(result.current.pickerOpen).toBe(false);
    expect(result.current.status).toBe("connected");
  });

  it("stays with the pairing chosen while the extension is locked", async () => {
    const provider = new LockableProvider();
    announceOnRequest({
      info: {
        uuid: "qrl-connect",
        name: "MyQRLWallet",
        icon: "data:image/png;base64,",
        rdns: "com.qrlwallet.connect",
      },
      provider: new FakeQrlProvider(() => Promise.resolve([])),
    });
    const { result } = await connected(provider);
    act(() => provider.lock());
    act(() => result.current.connect());
    await act(() => result.current.connectWallet("qrl-connect"));
    expect(result.current.status).toBe("pairing");
    act(() => provider.unlock());
    expect(result.current.status).toBe("pairing");
    expect(result.current.kind).toBe("relay");
    expect(result.current.account).toBeNull();
    expect(rememberedInjectedWallet("qrl")).toBeNull();
  });

  it("forgets the locked wallet on an explicit disconnect", async () => {
    const provider = new LockableProvider();
    const { result } = await connected(provider);
    act(() => provider.lock());
    await act(() => result.current.disconnect());
    expect(result.current.status).toBe("disconnected");
    expect(rememberedInjectedWallet("qrl")).toBeNull();
    act(() => provider.unlock());
    expect(result.current.status).toBe("disconnected");
    expect(result.current.account).toBeNull();
  });

  it("stops listening to the wallet when the page part goes", async () => {
    const provider = new LockableProvider();
    const { unmount } = await connected(provider);
    expect(provider.listeners()).toBeGreaterThan(0);
    unmount();
    expect(provider.listeners()).toBe(0);
    // A reload of the tab still finds its wallet.
    expect(rememberedInjectedWallet("qrl")).toBe("com.qrlwallet.extension");
  });
});

describe("useQrlWallet change from the relay to an extension", () => {
  it("ends every pairing before the extension is asked", async () => {
    const provider = new LockableProvider();
    const order: string[] = [];
    relay.disconnect.mockImplementation(() => {
      order.push("relay ended");
      return Promise.resolve(undefined);
    });
    provider.request.mockImplementationOnce(({ method }) => {
      order.push(method);
      return Promise.resolve([extensionAccount]);
    });
    const detail = extensionDetail(provider);
    announceOnRequest(detail);
    const { result } = renderHook(() => useQrlWallet());
    await act(() => result.current.connectWallet(detail.info.uuid));
    expect(order).toEqual(["relay ended", "qrl_requestAccounts"]);
    expect(result.current.status).toBe("connected");
  });

  it("asks no extension while a pairing could not be ended", async () => {
    relay.disconnect.mockRejectedValue(new Error("relay still live"));
    const provider = new LockableProvider();
    const detail = extensionDetail(provider);
    announceOnRequest(detail);
    const { result } = renderHook(() => useQrlWallet());
    await act(() => result.current.connectWallet(detail.info.uuid));
    expect(provider.request).not.toHaveBeenCalled();
    expect(result.current.status).toBe("disconnected");
    expect(result.current.error).toBe("Could not retire relay session: relay still live");
  });

  it("stays disconnected after a refused request and lets the user try again", async () => {
    const refused = Object.assign(new Error("User rejected the request."), { code: 4001 });
    const provider = new FakeQrlProvider(
      vi
        .fn<() => Promise<unknown>>()
        .mockRejectedValueOnce(refused)
        .mockResolvedValueOnce([extensionAccount]),
    );
    const detail = extensionDetail(provider);
    announceOnRequest(detail);
    const { result } = renderHook(() => useQrlWallet());
    await act(() => result.current.connectWallet(detail.info.uuid));
    expect(result.current.status).toBe("disconnected");
    expect(result.current.kind).toBeNull();
    expect(result.current.error).toBe("User rejected the request.");
    await act(() => result.current.connectWallet(detail.info.uuid));
    expect(result.current.status).toBe("connected");
    expect(result.current.error).toBeNull();
  });

  it.each([
    ["an address it cannot read", ["Q1234"], "Wallet returned an invalid account list"],
    ["two accounts", [extensionAccount, otherAccount], "Wallet returned an invalid QRL account"],
  ])(
    "ends the connection with a message when the extension reports %s",
    async (_case, accounts, message) => {
      const provider = new LockableProvider();
      const { result } = await connected(provider);
      act(() => provider.emit("accountsChanged", accounts));
      expect(result.current.status).toBe("disconnected");
      expect(result.current.account).toBeNull();
      expect(result.current.error).toBe(message);
      expect(rememberedInjectedWallet("qrl")).toBeNull();
    },
  );
});
