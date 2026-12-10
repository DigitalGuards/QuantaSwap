import { isArray, requireHex } from "@/utils/guards";
import { isEip1193Provider, isProviderDetail } from "@/lib/providerGuards";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BrowserProvider } from "ethers";
import { approvalWalletFor, type ApprovalWallet } from "@qrlwallet/connect-ui/wallets";
import { createApprovalRequests, isApprovalMethod } from "@qrlwallet/connect-ui/flow";
import { ETH_LEG } from "@/config";
import { rememberInjectedWallet, rememberedInjectedWallet } from "@/lib/injectedWalletMemory";
import { getMetaMaskClient, type MetaMaskClient } from "@/lib/metaMask";
import {
  getWalletConnectClient,
  isWalletConnectConfigured,
  rememberWalletConnect,
  shouldRestoreWalletConnect,
  type WalletConnectClient,
} from "@/lib/walletConnect";
import { errorMessage, isUserRejection } from "@/utils/errorMessage";

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  off?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}

export interface ProviderDetail {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: Eip1193Provider;
}

declare global {
  interface WindowEventMap {
    "eip6963:announceProvider": CustomEvent<unknown>;
  }
}

function firstAccount(value: unknown): string | null {
  if (!isArray(value)) return null;
  const account: unknown = value[0];
  return typeof account === "string" && /^0x[\da-f]{40}$/i.test(account) ? account : null;
}

function walletConnectDetail(client: WalletConnectClient): ProviderDetail {
  return {
    info: {
      uuid: "walletconnect",
      name: "WalletConnect",
      icon: "",
      rdns: "com.walletconnect",
    },
    provider: client,
  };
}

/** The rdns a reload of this tab finds the wallet by: set for wallets that
 *  announce themselves over EIP-6963. WalletConnect and MetaMask mobile keep
 *  their sessions elsewhere, and the window.ethereum fallback has no rdns. */
function restorableRdns(detail: ProviderDetail): string | null {
  const { uuid, rdns } = detail.info;
  if (uuid === "walletconnect" || uuid === "metamask-mobile" || uuid === "window.ethereum") {
    return null;
  }
  return rdns === "" ? null : rdns;
}

/** Longest wait for a remembered WalletConnect session before the chooser
 *  is usable again. */
const WALLETCONNECT_RESTORE_TIMEOUT_MS = 15_000;

/** Longest wait for a remembered browser wallet's account check before the
 *  chooser is usable again. */
const INJECTED_RESTORE_TIMEOUT_MS = 5_000;

/** eth_chainId as hex string (EIP-1193) or number (WalletConnect). */
function onEthLegChain(chainId: unknown): boolean {
  const expected = BigInt(ETH_LEG.chainIdHex);
  if (typeof chainId === "string") {
    try {
      return BigInt(chainId) === expected;
    } catch {
      return false;
    }
  }
  if (typeof chainId === "number")
    return Number.isSafeInteger(chainId) && BigInt(chainId) === expected;
  return typeof chainId === "bigint" && chainId === expected;
}

export function useEthWallet() {
  const [announced, setAnnounced] = useState<ProviderDetail[]>([]);
  const [legacy, setLegacy] = useState<ProviderDetail | null>(null);
  const [selected, setSelected] = useState<ProviderDetail | null>(null);
  const [approvals] = useState(createApprovalRequests);
  const [account, setAccount] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const generationRef = useRef(0);
  const busyRef = useRef(false);
  // Generation of an in-flight session restore that holds busyRef, 0 when
  // none does. Lets the restore always release the lock it took.
  const restoringRef = useRef(0);
  const pendingProvidersRef = useRef(new Set<Eip1193Provider>());
  const qrlProvidersRef = useRef(new Set<Eip1193Provider>());
  const activeRef = useRef<Eip1193Provider | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const metaMaskRef = useRef<MetaMaskClient | null>(null);
  const walletConnectRef = useRef<WalletConnectClient | null>(null);
  // The browser wallet this tab had connected before a reload, read once. A
  // remembered WalletConnect pairing goes first through its own restore, so
  // the two restores never run side by side.
  const [injectedRestore] = useState(() =>
    shouldRestoreWalletConnect() ? null : rememberedInjectedWallet("ethereum"),
  );
  const injectedRestoreDoneRef = useRef(false);

  useEffect(() => {
    const onAnnounce = (event: CustomEvent<unknown>) => {
      const detail: unknown = event.detail;
      if (!isProviderDetail(detail)) return;
      if (/qrl/i.test(detail.info.rdns) || /qrl/i.test(detail.info.name)) {
        qrlProvidersRef.current.add(detail.provider);
        setLegacy((previous) => (previous?.provider === detail.provider ? null : previous));
        return;
      }
      setAnnounced((previous) =>
        previous.some(
          (wallet) => wallet.info.uuid === detail.info.uuid || wallet.provider === detail.provider,
        )
          ? previous
          : [...previous, detail],
      );
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    return () => window.removeEventListener("eip6963:announceProvider", onAnnounce);
  }, []);

  const detach = useCallback(() => {
    activeRef.current = null;
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  useEffect(
    () => () => {
      generationRef.current += 1;
      detach();
    },
    [detach],
  );

  const providers = useMemo(
    () => (announced.length ? announced : legacy ? [legacy] : []),
    [announced, legacy],
  );

  const openPicker = useCallback(() => {
    if (busyRef.current) return;
    setError(null);
    // Older extensions may expose only window.ethereum. Offer it as an
    // explicit choice after asking EIP-6963 wallets to announce again.
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const provider = "ethereum" in window ? window.ethereum : undefined;
    setLegacy(
      isEip1193Provider(provider) && !qrlProvidersRef.current.has(provider)
        ? {
            info: { uuid: "window.ethereum", name: "Browser wallet", icon: "", rdns: "" },
            provider,
          }
        : null,
    );
    setPickerOpen(true);
  }, []);

  const closePicker = useCallback(() => {
    generationRef.current += 1;
    setPickerOpen(false);
    setError(null);
    busyRef.current = false;
    restoringRef.current = 0;
    setPendingId(null);
    // A canceled approval may still resolve inside the extension. Its
    // generation stays stale while the user chooses another wallet.
  }, []);

  const attach = useCallback(
    (detail: ProviderDetail, accounts: unknown) => {
      const next = firstAccount(accounts);
      if (!next)
        throw new Error("Your wallet did not share an Ethereum account. Try connecting again.");
      detach();
      activeRef.current = detail.provider;
      rememberWalletConnect(detail.info.uuid === "walletconnect");
      rememberInjectedWallet("ethereum", restorableRdns(detail));
      // Choosing another wallet ends any WalletConnect pairing, so a later
      // WalletConnect choice starts a fresh QR instead of silently resuming
      // the previous phone and account.
      const walletConnect = walletConnectRef.current;
      if (detail.info.uuid !== "walletconnect" && walletConnect?.session) {
        void walletConnect.disconnect().catch(() => undefined);
      }
      setSelected(detail);
      setAccount(next);
      setError(null);
      setPickerOpen(false);
      const onAccountsChanged = (value: unknown) => {
        if (activeRef.current !== detail.provider) return;
        const nextAccount = firstAccount(value);
        setAccount(nextAccount);
        setError(null);
        if (!nextAccount) {
          rememberWalletConnect(false);
          rememberInjectedWallet("ethereum", null);
          setSelected(null);
          detach();
        }
      };
      const onDisconnect = () => {
        if (activeRef.current !== detail.provider) return;
        generationRef.current += 1;
        rememberWalletConnect(false);
        rememberInjectedWallet("ethereum", null);
        detach();
        setSelected(null);
        setAccount(null);
        setError(null);
      };
      detail.provider.on?.("accountsChanged", onAccountsChanged);
      detail.provider.on?.("disconnect", onDisconnect);
      cleanupRef.current = () => {
        for (const [event, handler] of [
          ["accountsChanged", onAccountsChanged],
          ["disconnect", onDisconnect],
        ] as const) {
          if (detail.provider.removeListener) detail.provider.removeListener(event, handler);
          else detail.provider.off?.(event, handler);
        }
      };
    },
    [detach],
  );

  useEffect(() => {
    if (!shouldRestoreWalletConnect()) return;
    const generation = ++generationRef.current;
    busyRef.current = true;
    restoringRef.current = generation;
    setPendingId("walletconnect");
    const restore = async () => {
      const client = await getWalletConnectClient();
      walletConnectRef.current = client;
      if (generation !== generationRef.current) return;
      if (!client.session) {
        rememberWalletConnect(false);
        return;
      }
      // Restore an approved session without opening a new pairing request.
      const accounts = await client.request({ method: "eth_accounts" });
      if (generation === generationRef.current) {
        attach(walletConnectDetail(client), accounts);
      }
    };
    // An unreachable relay must not lock the chooser: stop waiting after the
    // limit and keep the remembered session for the next visit. A restore
    // that completes later still attaches unless the user chose meanwhile.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((done) => {
      timer = setTimeout(() => done("timeout"), WALLETCONNECT_RESTORE_TIMEOUT_MS);
    });
    void (async () => {
      try {
        await Promise.race([restore(), timeout]);
      } catch {
        if (generation === generationRef.current) rememberWalletConnect(false);
      } finally {
        clearTimeout(timer);
        if (restoringRef.current === generation) {
          restoringRef.current = 0;
          busyRef.current = false;
          setPendingId((id) => (id === "walletconnect" ? null : id));
        }
      }
    })();
    return () => {
      generationRef.current += 1;
    };
  }, [attach]);

  // Reconnects the browser wallet this tab had connected before a reload, once
  // it announces itself. eth_accounts never opens a prompt: it answers with the
  // accounts the wallet already shares with this site, and with none while the
  // wallet is locked or the site's access is gone. The page then stays
  // disconnected and forgets the wallet without a message.
  useEffect(() => {
    if (injectedRestore === null || injectedRestoreDoneRef.current) return;
    const detail = announced.find((wallet) => wallet.info.rdns === injectedRestore);
    if (!detail) return;
    injectedRestoreDoneRef.current = true;
    // A wallet the user is choosing or connecting goes first.
    if (pickerOpen || busyRef.current || activeRef.current !== null) return;
    const generation = ++generationRef.current;
    busyRef.current = true;
    restoringRef.current = generation;
    setPendingId(detail.info.uuid);
    const restore = async () => {
      try {
        const accounts = await detail.provider.request({ method: "eth_accounts" });
        if (generation === generationRef.current) attach(detail, accounts);
      } catch {
        // No shared account, or a failed check.
        if (generation === generationRef.current) rememberInjectedWallet("ethereum", null);
      }
    };
    // A wallet that never answers must not lock the chooser. A later answer
    // still connects unless the user chose a wallet meanwhile.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((done) => {
      timer = setTimeout(done, INJECTED_RESTORE_TIMEOUT_MS);
    });
    void Promise.race([restore(), timeout]).finally(() => {
      clearTimeout(timer);
      if (restoringRef.current === generation) {
        restoringRef.current = 0;
        busyRef.current = false;
        setPendingId((id) => (id === detail.info.uuid ? null : id));
      }
    });
  }, [announced, attach, injectedRestore, pickerOpen]);

  const connect = useCallback(
    async (choice: ProviderDetail) => {
      if (busyRef.current) return;
      if (pendingProvidersRef.current.has(choice.provider)) {
        setError("Complete or dismiss the existing connection request in this wallet, then retry.");
        return;
      }
      busyRef.current = true;
      pendingProvidersRef.current.add(choice.provider);
      const generation = ++generationRef.current;
      setPendingId(choice.info.uuid);
      setError(null);
      try {
        const accounts = await choice.provider.request({ method: "eth_requestAccounts" });
        if (generation === generationRef.current) attach(choice, accounts);
      } catch (cause) {
        if (generation === generationRef.current) {
          setError(
            isUserRejection(cause)
              ? "Connection declined. Choose a wallet to try again."
              : errorMessage(cause),
          );
        }
      } finally {
        pendingProvidersRef.current.delete(choice.provider);
        if (generation === generationRef.current) {
          busyRef.current = false;
          setPendingId(null);
        }
      }
    },
    [attach],
  );

  const connectMetaMask = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const generation = ++generationRef.current;
    setPendingId("metamask-mobile");
    setPickerOpen(false);
    setError(null);
    try {
      const client = await getMetaMaskClient();
      metaMaskRef.current = client;
      if (generation !== generationRef.current) return;
      const { accounts } = await client.connect({
        chainIds: [requireHex(ETH_LEG.chainIdHex)],
      });
      if (generation !== generationRef.current) {
        await client.disconnect();
        return;
      }
      attach(
        {
          info: { uuid: "metamask-mobile", name: "MetaMask", icon: "", rdns: "io.metamask" },
          provider: client.getProvider(),
        },
        accounts,
      );
    } catch (cause) {
      if (generation === generationRef.current) {
        setError(
          isUserRejection(cause)
            ? "Connection declined. Choose a wallet to try again."
            : errorMessage(cause),
        );
        setPickerOpen(true);
      }
    } finally {
      busyRef.current = false;
      setPendingId(null);
    }
  }, [attach]);

  const connectWalletConnect = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const generation = ++generationRef.current;
    setPendingId("walletconnect");
    setPickerOpen(false);
    setError(null);
    let client: WalletConnectClient | undefined;
    try {
      client = await getWalletConnectClient();
      walletConnectRef.current = client;
      if (generation !== generationRef.current) return;
      const accounts = await client.enable();
      if (generation !== generationRef.current) {
        await client.disconnect();
        return;
      }
      attach(walletConnectDetail(client), accounts);
    } catch (cause) {
      // Retire sessions that were approved without a usable account.
      if (client?.session && activeRef.current !== client) {
        await client.disconnect().catch(() => undefined);
      }
      if (generation === generationRef.current) {
        rememberWalletConnect(false);
        const message = errorMessage(cause);
        setError(
          isUserRejection(cause) ||
            /connection request reset|user rejected|user denied/i.test(message)
            ? "Connection canceled. Choose a wallet to try again."
            : message,
        );
        setPickerOpen(true);
      }
    } finally {
      if (generation === generationRef.current) {
        busyRef.current = false;
        setPendingId(null);
      }
    }
  }, [attach]);

  const disconnect = useCallback(async () => {
    generationRef.current += 1;
    const isMetaMask = selected?.info.uuid === "metamask-mobile";
    const isWalletConnect = selected?.info.uuid === "walletconnect";
    rememberWalletConnect(false);
    rememberInjectedWallet("ethereum", null);
    detach();
    setSelected(null);
    setAccount(null);
    setError(null);
    if (isMetaMask && metaMaskRef.current) {
      busyRef.current = true;
      setPendingId("metamask-mobile");
      try {
        await metaMaskRef.current.disconnect();
      } catch {
        setError(
          "The MetaMask session could not be closed. Disconnect QuantaSwap in MetaMask too.",
        );
      } finally {
        busyRef.current = false;
        setPendingId(null);
      }
    }
    if (isWalletConnect && walletConnectRef.current) {
      busyRef.current = true;
      setPendingId("walletconnect");
      try {
        await walletConnectRef.current.disconnect();
      } catch {
        setError(
          "The WalletConnect session could not be closed. Disconnect QuantaSwap in your wallet too.",
        );
      } finally {
        busyRef.current = false;
        setPendingId(null);
      }
    }
  }, [detach, selected]);

  // The one sender for every signature, transaction and chain switch of the
  // ETH leg, so its prompts are counted in one place. A plain object with
  // `request` is all ethers needs, and it works for any provider, also one
  // whose own properties cannot be wrapped.
  const counted = useMemo((): Eip1193Provider | null => {
    if (selected === null) return null;
    const { provider } = selected;
    return {
      request: (args) =>
        isApprovalMethod(args.method)
          ? approvals.track(() => provider.request(args))
          : provider.request(args),
    };
  }, [selected, approvals]);

  const ensureSepolia = useCallback(async (): Promise<void> => {
    if (!selected || !account || !counted) throw new Error("Ethereum wallet not connected");
    const wrongChain = new Error(
      `Switch your wallet to ${ETH_LEG.name} (chain ${ETH_LEG.chainIdHex}) and retry.`,
    );
    if (onEthLegChain(await selected.provider.request({ method: "eth_chainId" }))) return;
    try {
      await counted.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: ETH_LEG.chainIdHex }],
      });
    } catch {
      throw wrongChain;
    }
    // Some transports answer the switch without reaching the wallet, so the
    // chain is read back before any transaction relies on it.
    if (!onEthLegChain(await selected.provider.request({ method: "eth_chainId" }))) {
      throw wrongChain;
    }
  }, [selected, account, counted]);

  const browserProvider = useMemo(
    () => (counted && account ? new BrowserProvider(counted) : null),
    [counted, account],
  );

  // The wallet an open request waits for. WalletConnect and MetaMask Mobile
  // sessions live on another device; the plain window.ethereum fallback has
  // no name of its own.
  const approvalWallet = useMemo((): ApprovalWallet | null => {
    if (selected === null) return null;
    const { uuid } = selected.info;
    if (uuid === "walletconnect") return { name: "", icon: null, kind: "paired" };
    if (uuid === "metamask-mobile") return { name: "MetaMask", icon: null, kind: "paired" };
    if (uuid === "window.ethereum") return { name: "", icon: null, kind: "extension" };
    return approvalWalletFor(selected.info);
  }, [selected]);
  const approvalPending = useSyncExternalStore(
    (listener) => approvals.subscribe(listener),
    () => approvals.pending(),
  );

  return {
    providers,
    account,
    connect,
    connectMetaMask,
    connectWalletConnect,
    walletConnectAvailable: isWalletConnectConfigured(),
    disconnect,
    ensureSepolia,
    browserProvider,
    walletName: selected?.info.name ?? null,
    approvalWallet,
    approvalPending,
    error,
    pickerOpen,
    openPicker,
    closePicker,
    pendingId,
  };
}
