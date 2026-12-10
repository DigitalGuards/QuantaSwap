import { isArray } from "@/utils/guards";
import { isProviderDetail } from "@/lib/providerGuards";
// QRL leg wallet with an EIP-6963 picker across the two QRL-capable
// transports: the QRL browser extension (injected provider) and MyQRLWallet
// via @qrlwallet/connect (post-quantum encrypted relay, QR pairing).
// Relay pairing UX mirrors the reference dApp example
// (shorscan.com/dapp-example): getConnectionURI() for first connect +
// auto-reconnect, newConnection() only as an explicit reset, mobile
// qrlconnect:// deep link, QR auto-regeneration on wallet-initiated
// disconnect. Picker pattern ported from QuantaPool.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  QRLConnect,
  QRL_CONNECT_PROVIDER_INFO,
  attemptWalletRedirect,
  getAppStoreUrl,
  type ConnectionStatus,
} from "@qrlwallet/connect";
// The dependency-free subpath: the package index also pulls in the DOM
// pairing modal, which this hook never needs.
import {
  approvalWalletFor,
  groupMyQrlWallet,
  type ApprovalWallet,
  type Eip6963ProviderInfo,
} from "@qrlwallet/connect-ui/wallets";
import { createApprovalRequests, isApprovalMethod } from "@qrlwallet/connect-ui/flow";
import { rememberInjectedWallet, rememberedInjectedWallet } from "@/lib/injectedWalletMemory";
import {
  bindAuthorizedMessageSigner,
  getAuthorizedQrlAccount,
  requireQrlAccount,
} from "@/lib/qrlAddress";
import {
  activateExtensionAfterRelayRetirement,
  ChannelTaskGuard,
  ConnectionAttemptGuard,
  RelayResetGuard,
  shouldIgnoreRelayResetEvent,
} from "@/lib/relayReset";
import { errorMessage } from "@/utils/errorMessage";

export type QrlStatus = "disconnected" | "pairing" | "connected";
/** Which transport is active; drives the qrl_sendTransaction param shape. */
export type QrlTransport = "relay" | "extension";

// Injected QRL extensions: the upstream QRL Web3 Wallet and the MyQRLWallet
// Extension fork (minted 2026-07-09). Both speak the same provider API.
const QRL_EXTENSION_RDNS = new Set(["theqrl.org", "com.qrlwallet.extension"]);
const QRL_CONNECT_RDNS = QRL_CONNECT_PROVIDER_INFO.rdns;

export interface QrlProvider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
}

interface Eip6963Detail {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: QrlProvider;
}

/**
 * The single MyQRLWallet row. MyQRLWallet announces once per transport (the
 * browser extension and the connect SDK's relay entry), so the two
 * announcements are folded into one row. `uuid` is the announcement a click
 * on the row body uses, `secondaryUuid` the one the extra action uses.
 */
export interface MyQrlWalletRow {
  kind: "myqrlwallet";
  uuid: string;
  name: string;
  icon: string;
  /** Plain secondary line: "Browser extension" or "Phone, web or desktop". */
  primaryLabel: string;
  /** Relay announcement for the extra action; null when the row has one path. */
  secondaryUuid: string | null;
  secondaryLabel: string | null;
}

/** Any other QRL-capable wallet, listed on its own. */
export interface OtherQrlWalletRow {
  kind: "wallet";
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

/** A row shown in the QRL-leg picker. */
export type DiscoveredQrlWallet = MyQrlWalletRow | OtherQrlWalletRow;

export function useQrlWallet() {
  const sdkRef = useRef<QRLConnect | null>(null);
  const detailMapRef = useRef(new Map<string, Eip6963Detail>());
  const extensionRef = useRef<QrlProvider | null>(null);
  const wiredExtensionProvidersRef = useRef(new WeakSet<QrlProvider>());
  const kindRef = useRef<QrlTransport | null>(null);
  const userDisconnectedRef = useRef(false);
  const wasConnectedRef = useRef(false);
  const authorizationGuardRef = useRef(new ChannelTaskGuard());
  const disconnectInFlightRef = useRef<Promise<unknown> | null>(null);
  const relayResetGuardRef = useRef(new RelayResetGuard());
  const connectionAttemptGuardRef = useRef(new ConnectionAttemptGuard());
  // The extension this tab had connected before a reload, read once, and the
  // generation of its restore. A choice, a disconnect or an unmount moves the
  // generation on, so a late restore answer connects nothing.
  const [extensionRestore] = useState(() => {
    const remembered = rememberedInjectedWallet("qrl");
    return remembered !== null && QRL_EXTENSION_RDNS.has(remembered) ? remembered : null;
  });
  const extensionRestoreDoneRef = useRef(false);
  const restoreGenerationRef = useRef(0);
  const [wallets, setWallets] = useState<DiscoveredQrlWallet[]>([]);
  const [announced, setAnnounced] = useState<Eip6963ProviderInfo[]>([]);
  const [approvals] = useState(createApprovalRequests);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [kind, setKind] = useState<QrlTransport | null>(null);
  const [rdns, setRdns] = useState<string | null>(null);
  const [status, setStatus] = useState<QrlStatus>("disconnected");
  const [statusDetail, setStatusDetail] = useState<string>("");
  const [account, setAccount] = useState<string | null>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const setTransport = useCallback((next: QrlTransport | null, extensionRdns?: string) => {
    kindRef.current = next;
    setKind(next);
    setRdns(
      next === "relay" ? QRL_CONNECT_RDNS : next === "extension" ? (extensionRdns ?? null) : null,
    );
    // A reload of this tab restores a connected extension. Every other
    // transport change forgets it; the relay restores from the SDK's stored
    // session.
    rememberInjectedWallet("qrl", next === "extension" ? (extensionRdns ?? null) : null);
  }, []);

  const sdk = useCallback((): QRLConnect => {
    if (!sdkRef.current) {
      sdkRef.current = new QRLConnect({
        dappMetadata: {
          name: "QuantaSwap",
          url: location.origin,
          // Peer redirect: after approving on mobile the wallet bounces the
          // user back here instead of stranding them in the wallet app.
          redirectUrl: location.href,
        },
        autoReconnect: true,
      });
    }
    return sdkRef.current;
  }, []);

  /** Returns the retirement error, keeping UI state intact until confirmation. */
  const retireRelay = useCallback((): Promise<unknown> => {
    if (disconnectInFlightRef.current) return disconnectInFlightRef.current;
    userDisconnectedRef.current = true;

    const retirement = (async (): Promise<unknown> => {
      try {
        await sdk().disconnect();
        extensionRef.current = null;
        userDisconnectedRef.current = false;
        wasConnectedRef.current = false;
        setTransport(null);
        setStatus("disconnected");
        setStatusDetail("");
        setAccount(null);
        setUri(null);
        return null;
      } catch (err) {
        userDisconnectedRef.current = false;
        return err;
      }
    })();
    const tracked = retirement.finally(() => {
      if (disconnectInFlightRef.current === tracked) disconnectInFlightRef.current = null;
    });
    disconnectInFlightRef.current = tracked;
    return tracked;
  }, [sdk, setTransport]);

  const authorizeRelay = useCallback(
    (qrl: QRLConnect): Promise<void> => {
      const channelId = qrl.getChannelId();
      return authorizationGuardRef.current.run(channelId, async () => {
        try {
          const next = await getAuthorizedQrlAccount(qrl);
          if (
            kindRef.current !== "relay" ||
            qrl.getChannelId() !== channelId ||
            userDisconnectedRef.current ||
            relayResetGuardRef.current.active ||
            connectionAttemptGuardRef.current.isPending("extension")
          ) {
            return;
          }
          wasConnectedRef.current = true;
          setAccount(next);
          setStatus("connected");
          setUri(null);
          setError(null);
        } catch (err) {
          if (
            kindRef.current !== "relay" ||
            qrl.getChannelId() !== channelId ||
            userDisconnectedRef.current ||
            relayResetGuardRef.current.active ||
            connectionAttemptGuardRef.current.isPending("extension")
          ) {
            return;
          }
          const authorizationError = errorMessage(err);
          const retirementError = await retireRelay();
          const message =
            retirementError === null
              ? `Could not authorize wallet account: ${authorizationError}`
              : `Could not authorize wallet account: ${authorizationError}. Could not retire pairing: ${errorMessage(retirementError)}`;
          setError(message);
          if (retirementError !== null) setStatusDetail(message);
        }
      });
    },
    [retireRelay],
  );

  // EIP-6963 discovery: surface only QRL-capable wallets (the QRL extension
  // and the relay SDK's own announcement); MetaMask-style providers cannot
  // sign QRL transactions and belong to the ETH leg picker.
  useEffect(() => {
    sdk(); // constructing the SDK makes it announce over EIP-6963
    const onAnnounce = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (!isProviderDetail(detail) || !detail.info.uuid) return;
      const info = detail.info;
      if (info.rdns !== QRL_CONNECT_RDNS && !QRL_EXTENSION_RDNS.has(info.rdns)) return;
      if (detailMapRef.current.has(info.uuid)) return;
      detailMapRef.current.set(info.uuid, detail);
      setAnnounced([...detailMapRef.current.values()].map((entry) => entry.info));
      setWallets(
        groupMyQrlWallet(detailMapRef.current.values()).map((entry): DiscoveredQrlWallet =>
          entry.kind === "myqrlwallet"
            ? {
                kind: "myqrlwallet",
                uuid: entry.uuid,
                name: entry.name,
                icon: entry.icon,
                primaryLabel: entry.primaryLabel,
                secondaryUuid:
                  entry.secondary === "relay" ? (entry.relay?.info.uuid ?? null) : null,
                secondaryLabel: entry.secondaryLabel,
              }
            : {
                kind: "wallet",
                uuid: entry.uuid,
                name: entry.name,
                icon: entry.icon,
                rdns: entry.rdns,
              },
        ),
      );
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    // Spec: dispatch AFTER listening so wallets that announced early re-announce.
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    return () => window.removeEventListener("eip6963:announceProvider", onAnnounce);
  }, [sdk]);

  const showPairing = useCallback(
    async (fresh: boolean, attemptGeneration?: number) => {
      const attemptIsCurrent = () =>
        attemptGeneration === undefined ||
        connectionAttemptGuardRef.current.isCurrent(attemptGeneration);
      if (!attemptIsCurrent() || relayResetGuardRef.current.active) return;
      setError(null);
      const qrl = sdk();
      const previousChannelId = qrl.getChannelId();
      const resetGeneration = relayResetGuardRef.current.begin();
      setStatusDetail(fresh ? "rotating connection..." : "preparing connection...");
      let connectionUri: string;
      try {
        connectionUri = fresh ? await qrl.newConnection() : await qrl.getConnectionURI();
        if (!attemptIsCurrent() || !relayResetGuardRef.current.isCurrent(resetGeneration)) {
          return;
        }
        extensionRef.current = null;
        setTransport("relay");
        userDisconnectedRef.current = false;
        wasConnectedRef.current = false;
        setAccount(null);
        setUri(null);
      } catch (err) {
        if (
          attemptIsCurrent() &&
          relayResetGuardRef.current.isCurrent(resetGeneration) &&
          qrl.getChannelId() !== previousChannelId &&
          kindRef.current !== "extension"
        ) {
          wasConnectedRef.current = false;
          setTransport(null);
          setAccount(null);
          setStatus("disconnected");
          setUri(null);
        }
        throw err;
      } finally {
        relayResetGuardRef.current.finish(resetGeneration);
      }

      if (!attemptIsCurrent()) return;
      setUri(connectionUri);
      setStatus("pairing");
      setStatusDetail(qrl.getStatus());
      if (qrl.isMobile()) {
        // Deep-link into the app; if nothing handles the protocol (app not
        // installed, or chooser dismissed) fall back to the pairing modal
        // with copy-code plus an install pointer instead of dead-ending.
        const opened = await attemptWalletRedirect(connectionUri).catch(() => false);
        if (opened) return;
        setError(
          `MyQRLWallet app not detected. Install it (${getAppStoreUrl()}) or use the copy-code option with the wallet at qrlwallet.com.`,
        );
      }
    },
    [sdk, setTransport],
  );

  // Relay session events. Ignored while the extension transport is active so
  // a stale relay session cannot clobber an extension connection.
  useEffect(() => {
    const qrl = sdk();
    const onConnect = () => {
      if (
        kindRef.current === "extension" ||
        userDisconnectedRef.current ||
        relayResetGuardRef.current.active ||
        connectionAttemptGuardRef.current.isPending("extension")
      ) {
        return;
      }
      setTransport("relay");
      if (qrl.getAccounts().length === 0) setStatus("pairing");
      void authorizeRelay(qrl);
    };
    const onAccounts = (accounts: unknown) => {
      if (kindRef.current === "extension" || userDisconnectedRef.current) return;
      if (connectionAttemptGuardRef.current.isPending("extension")) return;
      if (shouldIgnoreRelayResetEvent(relayResetGuardRef.current, "accounts")) return;
      if (isArray(accounts) && accounts.length === 0) {
        void retireRelay().then((retirementError) => {
          if (retirementError !== null) {
            const message = `Could not retire pairing: ${errorMessage(retirementError)}`;
            setError(message);
            setStatusDetail(message);
          }
        });
        return;
      }
      try {
        const next = requireQrlAccount(accounts);
        setTransport("relay");
        wasConnectedRef.current = true;
        setAccount(next);
        setStatus("connected");
        setUri(null);
        setError(null);
      } catch (err) {
        void retireRelay().then((retirementError) => {
          const accountError = errorMessage(err);
          const message =
            retirementError === null
              ? accountError
              : `${accountError}. Could not retire pairing: ${errorMessage(retirementError)}`;
          setError(message);
          if (retirementError !== null) setStatusDetail(message);
        });
      }
    };
    const onStatus = (s: ConnectionStatus) => {
      if (connectionAttemptGuardRef.current.isPending("extension")) return;
      if (shouldIgnoreRelayResetEvent(relayResetGuardRef.current, "status")) return;
      setStatusDetail(s);
    };
    const onDisconnect = () => {
      if (kindRef.current === "extension") return;
      if (connectionAttemptGuardRef.current.isPending("extension")) return;
      if (shouldIgnoreRelayResetEvent(relayResetGuardRef.current, "disconnect")) return;
      // The SDK also emits 'disconnect' when its reconnect probe gives up on
      // a wallet that is merely backgrounded (routine on mobile: the wallet
      // app loses its socket seconds after backgrounding). The stored
      // session survives that and any request revives it: relay-buffered
      // and, on mobile, deep-linked awake. Rotating to a fresh pairing here
      // would orphan the wallet side's session and could strand an approval
      // already in flight. Only a wallet-initiated terminate (stored
      // session gone) falls through to re-pair.
      if (!userDisconnectedRef.current && qrl.hasStoredSession()) {
        return;
      }
      setStatus("disconnected");
      setAccount(null);
      // Wallet-initiated disconnect: regenerate the QR so the user can
      // re-pair immediately (reference-example behavior).
      if (wasConnectedRef.current && !userDisconnectedRef.current) {
        wasConnectedRef.current = false;
        void showPairing(false).catch(async (err: unknown) => {
          const retirementError = await retireRelay();
          const pairingError = errorMessage(err);
          const message =
            retirementError === null
              ? `Could not create replacement pairing: ${pairingError}`
              : `Could not create replacement pairing: ${pairingError}. Could not retire relay session: ${errorMessage(retirementError)}`;
          setError(message);
          setStatusDetail(message);
        });
      }
    };
    qrl.on("connect", onConnect);
    qrl.on("accountsChanged", onAccounts);
    qrl.on("statusChanged", onStatus);
    qrl.on("disconnect", onDisconnect);
    if (qrl.isConnected()) onConnect();
    return () => {
      qrl.off("connect", onConnect);
      qrl.off("accountsChanged", onAccounts);
      qrl.off("statusChanged", onStatus);
      qrl.off("disconnect", onDisconnect);
    };
  }, [authorizeRelay, retireRelay, sdk, showPairing, setTransport]);

  /** Header button: open the wallet picker (re-poll announcements first). */
  const connect = useCallback(() => {
    // The user takes over the choice: a restore still waiting for its answer
    // connects nothing.
    restoreGenerationRef.current += 1;
    setError(null);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    setPickerOpen(true);
  }, []);

  const closePicker = useCallback(() => setPickerOpen(false), []);

  /** Makes an injected QRL extension the active transport for its account. */
  const activateExtension = useCallback(
    (detail: Eip6963Detail, accounts: unknown) => {
      const first = requireQrlAccount(accounts);
      extensionRef.current = detail.provider;
      setTransport("extension", detail.info.rdns);
      setAccount(first);
      setStatus("connected");
      setError(null);
      if (!wiredExtensionProvidersRef.current.has(detail.provider)) {
        wiredExtensionProvidersRef.current.add(detail.provider);
        detail.provider.on?.("accountsChanged", (accs) => {
          if (kindRef.current !== "extension" || extensionRef.current !== detail.provider) {
            return;
          }
          if (isArray(accs) && accs.length === 0) {
            extensionRef.current = null;
            setTransport(null);
            setAccount(null);
            setStatus("disconnected");
            return;
          }
          try {
            setAccount(requireQrlAccount(accs));
          } catch (err) {
            extensionRef.current = null;
            setTransport(null);
            setAccount(null);
            setStatus("disconnected");
            setError(errorMessage(err));
          }
        });
      }
    },
    [setTransport],
  );

  /** Connect the wallet the user clicked in the picker. */
  const connectWallet = useCallback(
    async (uuid: string) => {
      const detail = detailMapRef.current.get(uuid);
      if (!detail) return;
      const selectionKind = detail.info.rdns === QRL_CONNECT_RDNS ? "relay" : "extension";
      if (relayResetGuardRef.current.active) return;
      const attemptGeneration = connectionAttemptGuardRef.current.begin(selectionKind);
      if (attemptGeneration === null) return;
      restoreGenerationRef.current += 1;
      setPickerOpen(false);
      if (selectionKind === "relay") {
        try {
          await showPairing(false, attemptGeneration);
        } catch (err) {
          const retirementError = await retireRelay();
          if (connectionAttemptGuardRef.current.isCurrent(attemptGeneration)) {
            const pairingError = errorMessage(err);
            const message =
              retirementError === null
                ? `Could not start pairing: ${pairingError}`
                : `Could not start pairing: ${pairingError}. Could not retire relay session: ${errorMessage(retirementError)}`;
            setError(message);
            if (retirementError !== null) setStatusDetail(message);
          }
        } finally {
          connectionAttemptGuardRef.current.finish(attemptGeneration);
        }
        return;
      }
      try {
        const activation = await activateExtensionAfterRelayRetirement(
          retireRelay,
          async () => {
            if (!connectionAttemptGuardRef.current.isCurrent(attemptGeneration)) {
              throw new Error("Wallet connection attempt changed");
            }
            return detail.provider.request({
              method: "qrl_requestAccounts",
            });
          },
          (accounts) => {
            if (!connectionAttemptGuardRef.current.isCurrent(attemptGeneration)) {
              throw new Error("Wallet connection attempt changed");
            }
            activateExtension(detail, accounts);
          },
        );

        if (!connectionAttemptGuardRef.current.isCurrent(attemptGeneration)) return;
        if (!activation.ok) {
          const message = `Could not retire relay session: ${errorMessage(activation.retirementError)}`;
          setError(message);
          setStatusDetail(message);
          return;
        }
      } catch (err) {
        if (connectionAttemptGuardRef.current.isCurrent(attemptGeneration)) {
          setError(errorMessage(err));
        }
      } finally {
        connectionAttemptGuardRef.current.finish(attemptGeneration);
      }
    },
    [activateExtension, retireRelay, showPairing],
  );

  // Reconnects the extension this tab had connected before a reload. The
  // probe is the one createExtensionSession's restore() sends in
  // @qrlwallet/connect-ui: qrl_accounts never opens a prompt and answers with
  // the accounts the extension already shares with this site. A locked
  // extension or a withdrawn grant shares none, so the page stays
  // disconnected and forgets the extension without a message.
  const restoreExtension = useCallback(
    async (detail: Eip6963Detail) => {
      const generation = ++restoreGenerationRef.current;
      const stillIdle = () =>
        generation === restoreGenerationRef.current &&
        kindRef.current === null &&
        !connectionAttemptGuardRef.current.isPending() &&
        !relayResetGuardRef.current.active;
      try {
        const accounts = await detail.provider.request({ method: "qrl_accounts" });
        if (stillIdle()) activateExtension(detail, accounts);
      } catch {
        // No shared account, or a failed check.
        if (stillIdle()) rememberInjectedWallet("qrl", null);
      }
    },
    [activateExtension],
  );

  // One restore per load, once the remembered extension announces itself. As
  // in the reference dApp example, a stored relay session reconnects on its
  // own and keeps priority. A wallet the user is choosing goes first too.
  useEffect(() => {
    if (extensionRestore === null || extensionRestoreDoneRef.current) return;
    const info = announced.find((entry) => entry.rdns === extensionRestore);
    const detail = info === undefined ? undefined : detailMapRef.current.get(info.uuid);
    if (!detail) return;
    extensionRestoreDoneRef.current = true;
    if (
      pickerOpen ||
      kindRef.current !== null ||
      sdk().hasStoredSession() ||
      connectionAttemptGuardRef.current.isPending() ||
      relayResetGuardRef.current.active
    ) {
      return;
    }
    void restoreExtension(detail);
  }, [announced, extensionRestore, pickerOpen, restoreExtension, sdk]);

  useEffect(
    () => () => {
      restoreGenerationRef.current += 1;
    },
    [],
  );

  // Explicit reset: tears down the existing relay pairing and rotates
  // channel/keys. Relay-only concept.
  const newConnection = useCallback(async () => {
    if (relayResetGuardRef.current.active || connectionAttemptGuardRef.current.isPending()) {
      return;
    }
    try {
      await showPairing(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not create a new connection";
      setError(message);
      setStatusDetail(message);
    }
  }, [showPairing]);

  const cancelPairing = useCallback(async () => {
    if (relayResetGuardRef.current.active || connectionAttemptGuardRef.current.isPending()) {
      return;
    }
    if (kindRef.current !== "relay") {
      setUri(null);
      setStatus("disconnected");
      return;
    }
    setError(null);
    setStatusDetail("cancelling...");
    const retirementError = await retireRelay();
    if (retirementError !== null) {
      const message = `Could not cancel pairing: ${errorMessage(retirementError)}`;
      setError(message);
      setStatusDetail(message);
    }
  }, [retireRelay]);

  const disconnect = useCallback(async () => {
    if (relayResetGuardRef.current.active || connectionAttemptGuardRef.current.isPending()) {
      return;
    }
    restoreGenerationRef.current += 1;
    if (kindRef.current === "extension") {
      // No standard revoke call for injected providers; forget the local
      // selection, same convention as the ETH leg.
      extensionRef.current = null;
      userDisconnectedRef.current = false;
      wasConnectedRef.current = false;
      setTransport(null);
      setStatus("disconnected");
      setAccount(null);
      return;
    }
    if (kindRef.current !== "relay") {
      setTransport(null);
      setStatus("disconnected");
      setAccount(null);
      return;
    }
    setError(null);
    const retirementError = await retireRelay();
    if (retirementError !== null) {
      setError(`Could not disconnect wallet: ${errorMessage(retirementError)}`);
    }
  }, [retireRelay, setTransport]);

  const request = useCallback(
    (args: { method: string; params?: unknown[] }) => {
      const authorizedRequest = bindAuthorizedMessageSigner(args, account);
      const send = (): Promise<unknown> => {
        if (kindRef.current === "extension") {
          const provider = extensionRef.current;
          if (!provider) throw new Error("QRL extension not connected");
          return provider.request(authorizedRequest);
        }
        return sdk().request(authorizedRequest);
      };
      // Every signature and transaction of the QRL leg goes through here, so
      // its prompts are counted in one place.
      return isApprovalMethod(args.method) ? approvals.track(send) : send();
    },
    [sdk, account, approvals],
  );

  // The wallet an open request waits for: the newest announcement behind
  // the active transport. Until the relay has announced itself, its own
  // provider info stands in.
  const approvalWallet = useMemo((): ApprovalWallet | null => {
    if (kind === null) return null;
    const info = announced.filter((entry) => entry.rdns === rdns).at(-1);
    if (info) return approvalWalletFor(info);
    return kind === "relay"
      ? approvalWalletFor({ ...QRL_CONNECT_PROVIDER_INFO, uuid: "" })
      : { name: "", icon: null, kind: "extension" };
  }, [announced, kind, rdns]);
  const approvalPending = useSyncExternalStore(
    (listener) => approvals.subscribe(listener),
    () => approvals.pending(),
  );

  return {
    status,
    statusDetail,
    account,
    uri,
    error,
    wallets,
    pickerOpen,
    kind,
    rdns,
    approvalWallet,
    approvalPending,
    connect,
    closePicker,
    connectWallet,
    newConnection,
    cancelPairing,
    disconnect,
    request,
  };
}
