import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, parseUnits } from "ethers";
import type { BrowserProvider } from "ethers";
import { ArrowDownUp, BookPlus } from "lucide-react";
import {
  ETH_ASSETS,
  ETH_ASSET_SYMBOLS,
  ETH_LEG,
  MIN_QRL_AMOUNT_WEI,
  PRIMARY_ORDERBOOK_ID,
  PRELOCK_INITIATOR_TIMEOUT_S,
  QRL_LEG,
  ethAssetSymbolOrNull,
  type EthAssetSymbol,
  type LegKey,
} from "@/config";
import type { Direction } from "@/lib/activeSwap";
import {
  clearPrelockStage,
  clearSignedOrderStage,
  initiatorLeg,
  loadPrelockStage,
  loadSignedOrderStage,
  saveMyOrder,
  savePrelockStage,
  saveSignedOrderStage,
  type MyOrderRef,
  type PrelockStage,
  type SignedOrderStage,
} from "@/lib/activeSwap";
import { createSignedOrder, type CreateOrderBody, type OrderView } from "@/lib/orderbook";
import {
  assessOrderRate,
  computeCounterAmount,
  deriveBookPairQuote,
  targetRateForMode,
  tryParsePositiveUnits,
  type OrderPricingMode,
} from "@/lib/bookPricing";
import {
  orderDigest,
  orderSigningLabel,
  orderSigningSchemeForWallet,
  signOrderV1,
  verifyOrderCapabilities,
} from "@/lib/orderSigning";
import { generateSecret } from "@/lib/secrets";
import {
  NATIVE_TOKEN,
  QRL_NATIVE_TOKEN,
  SwapStatus,
  buildLockNativeOpenData,
  buildLockTokenOpenData,
  buildReleaseData,
  getLegState,
  readSwapCredit,
} from "@/lib/htlc";
import { makeLegSender, makeSettlementSender, sendEthTokenLock } from "@/lib/legSender";
import {
  DeferredPayoutPanel,
  attributedCredit,
  type DeferredPayoutTarget,
} from "@/components/DeferredPayoutPanel";
import { assertPortableOrderV1CanSign, isQip55QrlAddress } from "@/lib/qip55";
import { useLegBalance } from "@/hooks/useLegBalance";
import type { QrlTransport } from "@/hooks/useQrlWallet";
import { errorMessage, isUserRejection } from "@/utils/errorMessage";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { AddressFingerprint } from "@/components/AddressFingerprint";
import { Button } from "@/components/UI/Button";
import { Input } from "@/components/UI/Input";
import { cn } from "@/utils/cn";

const PRICING_MODE_OPTIONS: readonly { id: OrderPricingMode; label: string }[] = [
  { id: "fast", label: "Favor taker" },
  { id: "mid", label: "Mid" },
  { id: "join", label: "Join book" },
  { id: "custom", label: "Custom" },
];

/** A draft for the post form, human-unit input strings. Built by the
 *  order book's "Edit as my order" action: the clicked row's terms from
 *  the viewer's perspective, ready to tweak instead of hand-deriving
 *  prices from the book. */
export interface OrderDraft {
  direction: Direction;
  asset: EthAssetSymbol;
  fromAmount: string;
  toAmount: string;
}

interface Props {
  ethAccount: string | null;
  qrlAccount: string | null;
  /** Wallet plumbing for the pre-fund escrow transaction. */
  browserProvider: BrowserProvider | null;
  ensureSepolia: () => Promise<void>;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  qrlTransport: QrlTransport | null;
  qrlWalletRdns: string | null;
  /** Latest draft to load into the form (a fresh object per request). */
  prefill?: OrderDraft | null;
  /** Open orders from the live book, used to auto-calculate complementary amounts. */
  bookOrders?: readonly OrderView[];
  onPosted: (ref: MyOrderRef) => void;
}

const trimAmount = (units: bigint, decimals: number): string => {
  const s = formatUnits(units, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

/** parseUnits with a friendly error instead of ethers' internal one when
 *  the input carries more fraction digits than the asset supports. */
const parseAmount = (value: string, decimals: number, symbol: string): bigint => {
  const fraction = value.split(".")[1];
  if (fraction !== undefined && fraction.length > decimals) {
    throw new Error(`${symbol} supports at most ${decimals} decimal places`);
  }
  return parseUnits(value, decimals);
};

const ETH_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sameOrderAuth = (
  left: SignedOrderStage["auth"] | undefined,
  right: SignedOrderStage["auth"],
): boolean =>
  left !== undefined &&
  left.version === right.version &&
  left.scheme === right.scheme &&
  left.issuedAt === right.issuedAt &&
  left.expiresAt === right.expiresAt &&
  left.nonce === right.nonce &&
  left.makerTokenCommitment === right.makerTokenCommitment &&
  left.shareTokenCommitment === right.shareTokenCommitment &&
  left.signature === right.signature &&
  left.publicKey === right.publicKey &&
  left.descriptor === right.descriptor;

/** Poll until the escrow is visible Open at the head. Sepolia includes in
 *  ~12s, QRL in up to about a minute; two minutes of patience covers both
 *  with slack, and a timeout is recoverable (the staging record survives). */
async function waitForEscrow(leg: LegKey, hashlock: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    const state = await getLegState(leg, hashlock).catch(() => null);
    if (state && state.status === SwapStatus.Open) return;
    if (state && state.status !== SwapStatus.None) {
      throw new Error(
        "the locked funds already left the swap contract (paid out or taken back); use the recovery notice above",
      );
    }
    await sleep(3000);
  }
  throw new Error(
    "your lock has not confirmed yet; continue from the recovery notice above once it does",
  );
}

/** The credit ledger entry a release on this staged escrow would leave: the
 *  escrowed asset as the key, the initiator as the payee, and the hashlock
 *  that attributes it to this escrow and not to the shared per-address
 *  balance. */
export function prelockCreditTarget(
  stage: { leg: LegKey; hashlock: string },
  asset: EthAssetSymbol,
  initiator: { eth: string | null; qrl: string | null },
  notBeforeS?: number,
): DeferredPayoutTarget | null {
  const account = stage.leg === "eth" ? initiator.eth : initiator.qrl;
  if (account === null) return null;
  const info = ETH_ASSETS[asset];
  return {
    id: `${stage.leg}:${stage.hashlock}`,
    leg: stage.leg,
    hashlock: stage.hashlock,
    token: stage.leg === "eth" ? (info.address ?? NATIVE_TOKEN) : QRL_NATIVE_TOKEN,
    account,
    symbol: stage.leg === "eth" ? info.symbol : QRL_LEG.display,
    decimals: stage.leg === "eth" ? info.decimals : 18,
    ...(notBeforeS === undefined ? {} : { notBeforeS }),
  };
}

export function PostOrderCard({
  ethAccount,
  qrlAccount,
  browserProvider,
  ensureSepolia,
  qrlRequest,
  qrlTransport,
  qrlWalletRdns,
  prefill,
  bookOrders,
  onPosted,
}: Props) {
  const [direction, setDirection] = useState<Direction>("eth->qrl");
  const [assetSymbol, setAssetSymbol] = useState<EthAssetSymbol>("ETH");
  const [fromAmount, setFromAmount] = useState("");
  const [toAmount, setToAmount] = useState("");
  const [pricingMode, setPricingMode] = useState<OrderPricingMode>("fast");
  const [anchorSide, setAnchorSide] = useState<"from" | "to" | null>(null);
  const [isPrivate, setIsPrivate] = useState(false);
  // Pre-funding is the default: a funded listing is provable to takers. The
  // switch below turns it off. While an earlier pre-funded post is still
  // unresolved a second one is refused, so the form then starts on the
  // classic flow, which can still post.
  const [prefund, setPrefund] = useState(() => loadPrelockStage() === null);
  const [allowedEth, setAllowedEth] = useState("");
  const [allowedQrl, setAllowedQrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Sub-step label while the pre-fund flow walks its transactions. */
  const [stageLabel, setStageLabel] = useState<string | null>(null);
  /** Interrupted pre-funded post (escrow possibly on-chain, no order). */
  const [staged, setStaged] = useState<PrelockStage | null>(() => loadPrelockStage());
  const [signedStage, setSignedStage] = useState<SignedOrderStage | null>(() =>
    loadSignedOrderStage(),
  );
  /** A chain read for the staged record just returned None (no escrow yet).
   *  Reveals the explicit discard override: the record can only be dropped
   *  here by a warned user, never automatically, since a None reading
   *  cannot distinguish a rejected lock from one still confirming. */
  const [noEscrowSeen, setNoEscrowSeen] = useState(false);
  /** On-chain status of the staged escrow, probed when the recovery banner
   *  appears so it can lead with the RIGHT action (release a real escrow vs
   *  discard a rejected one) instead of making the maker click Release to
   *  discover there is nothing there. `absent` == None (not proof the lock
   *  is dead; a pending broadcast also reads None). */
  const [stagedChain, setStagedChain] = useState<"checking" | "open" | "absent" | "unknown">(
    "checking",
  );
  /** True while a fresh pre-fund post is actively running (lock + confirm +
   *  list). Suppresses the recovery banner so an in-flight post does not
   *  flash a "no escrow, discard?" prompt while its own lock is still
   *  landing; the banner is a recovery affordance for an INTERRUPTED post. */
  const [activePost, setActivePost] = useState(false);

  const qrlAccountRef = useRef(qrlAccount);
  qrlAccountRef.current = qrlAccount;
  const liveQrlAccount = useCallback(() => qrlAccountRef.current, []);
  // release() is a settlement: HTLCv3 attempts the payout inside a bounded
  // child frame, so without the published buffer the reclaim always defers
  // into a credit. Measured on the real artifact: a bare estimate and
  // estimate*1.3 both defer every time.
  const settleOnLeg = useMemo(
    () =>
      makeSettlementSender({
        browserProvider,
        ensureSepolia,
        qrlAccount,
        qrlTransport,
        qrlRequest,
      }),
    [browserProvider, ensureSepolia, qrlAccount, qrlTransport, qrlRequest],
  );
  /** A released escrow whose payout deferred. The staging record stays until
   *  the credit provably reaches zero, so the only handle on those funds is
   *  never deleted while they are still in the contract. */
  const [deferredRelease, setDeferredRelease] = useState<DeferredPayoutTarget | null>(null);

  // Probe the staged escrow when a recovery record is present. A settled
  // escrow (already released/refunded) is safe to auto-clear; Open means
  // real funds to finish or release; None (absent) leads with discard but
  // never auto-clears (a pending lock also reads None). Re-runs when the
  // record identity changes, and on the banner's Re-check button.
  const probeStaged = useCallback(async (rec: PrelockStage) => {
    setStagedChain("checking");
    try {
      const s = await getLegState(rec.leg, rec.hashlock);
      if (s.status === SwapStatus.Open) setStagedChain("open");
      else if (s.status === SwapStatus.None) {
        setStagedChain("absent");
        setNoEscrowSeen(true);
      } else {
        // Claimed/Refunded: an unassigned staged escrow can only reach a
        // terminal state by release/refund, so the funds are already
        // back with the maker. Safe to drop the record.
        clearPrelockStage();
        setStaged(null);
      }
    } catch {
      setStagedChain("unknown");
    }
  }, []);

  const stagedKey = staged ? `${staged.leg}:${staged.hashlock}` : null;
  useEffect(() => {
    // Probe only when the recovery banner is (about to be) visible, i.e.
    // NOT during an active post: at post start the lock has not mined yet,
    // so a probe would read None and leave a stale "absent" that surfaces
    // if the post then fails after the escrow confirmed. Re-runs when the
    // record appears or when activePost flips false (a post ended).
    if (!staged || activePost) return;
    void probeStaged(staged);
  }, [stagedKey, activePost, probeStaged]);

  // Load an explicit draft over whatever is in the form (each request is
  // a fresh object, so the same row can be loaded twice). Switch to custom
  // pricing so the exact clicked terms are preserved verbatim.
  useEffect(() => {
    if (!prefill) return;
    setDirection(prefill.direction);
    setAssetSymbol(prefill.asset);
    setFromAmount(prefill.fromAmount);
    setToAmount(prefill.toAmount);
    setPricingMode("custom");
    setAnchorSide(null);
    setError(null);
  }, [prefill]);

  const asset = ETH_ASSETS[assetSymbol];
  // The ETH-leg side gives `asset`; the QRL side is always native QRL.
  const fromSymbol = direction === "eth->qrl" ? asset.symbol : QRL_LEG.display;
  const toSymbol = direction === "eth->qrl" ? QRL_LEG.display : asset.symbol;

  const bookQuote = useMemo(
    () => deriveBookPairQuote(bookOrders ?? [], assetSymbol),
    [bookOrders, assetSymbol],
  );

  // If the user typed one side before the live order book finished loading,
  // fill the empty complementary side once the first quote arrives.
  useEffect(() => {
    if (pricingMode === "custom" || bookQuote === null || anchorSide === null) return;
    const rate = targetRateForMode(bookQuote, direction, pricingMode);
    if (anchorSide === "to" && toAmount.trim() !== "" && fromAmount.trim() === "") {
      setFromAmount(
        computeCounterAmount({
          editedSide: "to",
          editedValue: toAmount,
          direction,
          assetSymbol,
          rate,
          mode: pricingMode,
        }),
      );
    } else if (anchorSide === "from" && fromAmount.trim() !== "" && toAmount.trim() === "") {
      setToAmount(
        computeCounterAmount({
          editedSide: "from",
          editedValue: fromAmount,
          direction,
          assetSymbol,
          rate,
          mode: pricingMode,
        }),
      );
    }
  }, [bookQuote, pricingMode, anchorSide, direction, assetSymbol, fromAmount, toAmount]);

  const handleFromChange = (next: string) => {
    setFromAmount(next);
    setAnchorSide("from");
    if (pricingMode !== "custom" && bookQuote !== null) {
      const rate = targetRateForMode(bookQuote, direction, pricingMode);
      setToAmount(
        computeCounterAmount({
          editedSide: "from",
          editedValue: next,
          direction,
          assetSymbol,
          rate,
          mode: pricingMode,
        }),
      );
    }
  };

  const handleToChange = (next: string) => {
    setToAmount(next);
    setAnchorSide("to");
    if (pricingMode !== "custom" && bookQuote !== null) {
      const rate = targetRateForMode(bookQuote, direction, pricingMode);
      setFromAmount(
        computeCounterAmount({
          editedSide: "to",
          editedValue: next,
          direction,
          assetSymbol,
          rate,
          mode: pricingMode,
        }),
      );
    }
  };

  const selectPricingMode = (nextMode: OrderPricingMode) => {
    setPricingMode(nextMode);
    if (nextMode === "custom" || bookQuote === null) return;
    const rate = targetRateForMode(bookQuote, direction, nextMode);
    const activeAnchor =
      anchorSide ?? (toAmount.trim() !== "" ? "to" : fromAmount.trim() !== "" ? "from" : null);
    if (activeAnchor === "to" && toAmount.trim() !== "") {
      setFromAmount(
        computeCounterAmount({
          editedSide: "to",
          editedValue: toAmount,
          direction,
          assetSymbol,
          rate,
          mode: nextMode,
        }),
      );
    } else if (activeAnchor === "from" && fromAmount.trim() !== "") {
      setToAmount(
        computeCounterAmount({
          editedSide: "from",
          editedValue: fromAmount,
          direction,
          assetSymbol,
          rate,
          mode: nextMode,
        }),
      );
    }
  };

  const handleAssetChange = (next: EthAssetSymbol) => {
    setAssetSymbol(next);
    if (pricingMode === "custom") return;
    const nextQuote = deriveBookPairQuote(bookOrders ?? [], next);
    if (nextQuote === null) return;
    const rate = targetRateForMode(nextQuote, direction, pricingMode);
    const qrlSide: "from" | "to" = direction === "eth->qrl" ? "to" : "from";
    const qrlValue = qrlSide === "to" ? toAmount : fromAmount;
    if (qrlValue.trim() !== "") {
      const nextEth = computeCounterAmount({
        editedSide: qrlSide,
        editedValue: qrlValue,
        direction,
        assetSymbol: next,
        rate,
        mode: pricingMode,
      });
      setAnchorSide(qrlSide);
      if (qrlSide === "to") setFromAmount(nextEth);
      else setToAmount(nextEth);
    }
  };

  const handleFlipDirection = () => {
    const nextDirection: Direction = direction === "eth->qrl" ? "qrl->eth" : "eth->qrl";
    setDirection(nextDirection);
    if (pricingMode !== "custom" && bookQuote !== null) {
      const nextAnchor: "from" | "to" | null =
        anchorSide === "from"
          ? "to"
          : anchorSide === "to"
            ? "from"
            : toAmount.trim() !== ""
              ? "from"
              : fromAmount.trim() !== ""
                ? "to"
                : null;
      const anchoredValue =
        anchorSide === "from"
          ? fromAmount
          : anchorSide === "to"
            ? toAmount
            : toAmount.trim() !== ""
              ? toAmount
              : fromAmount;
      setAnchorSide(nextAnchor);
      if (nextAnchor !== null && anchoredValue.trim() !== "") {
        const rate = targetRateForMode(bookQuote, nextDirection, pricingMode);
        const computed = computeCounterAmount({
          editedSide: nextAnchor,
          editedValue: anchoredValue,
          direction: nextDirection,
          assetSymbol,
          rate,
          mode: pricingMode,
        });
        if (nextAnchor === "from") {
          setFromAmount(anchoredValue);
          setToAmount(computed);
        } else {
          setToAmount(anchoredValue);
          setFromAmount(computed);
        }
        return;
      }
    }
    setFromAmount(toAmount);
    setToAmount(fromAmount);
  };

  const rateAssessment = useMemo(
    () =>
      assessOrderRate({
        direction,
        assetSymbol,
        fromAmount,
        toAmount,
        quote: bookQuote,
      }),
    [direction, assetSymbol, fromAmount, toAmount, bookQuote],
  );

  const ethInputUnits = tryParsePositiveUnits(
    direction === "eth->qrl" ? fromAmount : toAmount,
    asset.decimals,
  );
  const qrlInputWei = tryParsePositiveUnits(direction === "eth->qrl" ? toAmount : fromAmount, 18);
  const minAmountHint =
    ethInputUnits !== null && ethInputUnits < asset.minBaseUnits
      ? `Minimum ${asset.symbol} amount is ${trimAmount(asset.minBaseUnits, asset.decimals)} ${asset.symbol}.`
      : qrlInputWei !== null && qrlInputWei < MIN_QRL_AMOUNT_WEI
        ? `Minimum ${QRL_LEG.display} amount is ${trimAmount(MIN_QRL_AMOUNT_WEI, 18)} ${QRL_LEG.display}.`
        : null;

  const ethBalance = useLegBalance("eth", ethAccount);
  const qrlBalance = useLegBalance("qrl", qrlAccount);
  // A maker must hold native fee coin on both legs: on the give leg to lock
  // (or assign), and on the receive leg because only the maker holds the
  // secret and must send the first claim transaction.
  const giveLeg: LegKey = direction === "eth->qrl" ? "eth" : "qrl";
  const receiveLeg: LegKey = direction === "eth->qrl" ? "qrl" : "eth";
  const missingGiveGas = (giveLeg === "eth" ? ethBalance : qrlBalance) === 0n;
  const missingReceiveGas = (receiveLeg === "eth" ? ethBalance : qrlBalance) === 0n;
  const zeroGasWarning =
    missingGiveGas && missingReceiveGas
      ? `Both connected addresses hold 0 balance for network fees. Posting an order requires ${ETH_LEG.display} on ${ETH_LEG.name} and ${QRL_LEG.display} on ${QRL_LEG.name} to lock and collect.`
      : missingReceiveGas
        ? receiveLeg === "qrl"
          ? `Your connected ${QRL_LEG.name} address holds 0 ${QRL_LEG.display} for network fees. Posting your own order requires ${QRL_LEG.display} to collect the taker's lock and reveal the swap code. Take an open ask on the order book to receive your first ${QRL_LEG.display} (makers can submit collection for you), or add a small amount of ${QRL_LEG.display} first.`
          : `Your connected ${ETH_LEG.name} address holds 0 ${ETH_LEG.display} for network fees. Posting your own order requires ${ETH_LEG.display} to collect the taker's lock and reveal the swap code. Take an open bid on the order book to receive funds on an empty Ethereum address (makers can submit collection for you), or add a small amount of ${ETH_LEG.display} first.`
        : missingGiveGas
          ? giveLeg === "qrl"
            ? `Your connected ${QRL_LEG.name} address holds 0 ${QRL_LEG.display}, so it cannot lock funds or pay network fees on ${QRL_LEG.name}. Fund this address or switch to a funded wallet to post this order.`
            : `Your connected ${ETH_LEG.name} address holds 0 ${ETH_LEG.display}, so it cannot lock funds or pay network fees on ${ETH_LEG.name}. Fund this address or switch to a funded wallet to post this order.`
          : null;
  const zeroGasBlocked = zeroGasWarning !== null;
  const zeroGasButtonLabel =
    missingGiveGas && missingReceiveGas
      ? "Need fees on both networks to post"
      : missingReceiveGas
        ? receiveLeg === "qrl"
          ? `${QRL_LEG.display} needed for fees to post`
          : `${ETH_LEG.display} needed for fees to post`
        : giveLeg === "qrl"
          ? `${QRL_LEG.display} needed to post`
          : `${ETH_LEG.display} needed to post`;

  const ready = Boolean(ethAccount && qrlAccount && Number(fromAmount) > 0 && Number(toAmount) > 0);
  const signingScheme = orderSigningSchemeForWallet(qrlWalletRdns);

  const publishSignedStage = async (stage: SignedOrderStage) => {
    if (!verifyOrderCapabilities(stage.order, stage.auth, stage.makerToken, stage.shareToken)) {
      throw new Error("The saved order capabilities do not match its signed commitments");
    }
    setStageLabel("Publishing the signed order");
    const created = await createSignedOrder(
      {
        order: stage.order,
        auth: stage.auth,
        makerToken: stage.makerToken,
        ...(stage.shareToken === undefined ? {} : { shareToken: stage.shareToken }),
      },
      stage.bookId,
    );
    if (
      created.order.orderDigest !== stage.orderDigest ||
      !sameOrderAuth(created.order.makerAuth, stage.auth)
    ) {
      throw new Error("The order book acknowledged a different signed order");
    }
    return created.order;
  };

  const createPortableOrder = async (body: CreateOrderBody) => {
    const unresolved = signedStage ?? loadSignedOrderStage();
    if (unresolved !== null) {
      setSignedStage(unresolved);
      throw new Error("An earlier signed order is still awaiting publication recovery");
    }
    setStageLabel("Signing the order in your QRL wallet");
    const signed = await signOrderV1({ body, walletRdns: qrlWalletRdns, request: qrlRequest });
    const stage: SignedOrderStage = {
      order: signed.order,
      auth: signed.auth,
      makerToken: signed.makerToken,
      ...(signed.shareToken === undefined ? {} : { shareToken: signed.shareToken }),
      orderDigest: orderDigest(signed.order, signed.auth),
      bookId: PRIMARY_ORDERBOOK_ID,
      createdAt: signed.auth.issuedAt,
    };
    saveSignedOrderStage(stage);
    setSignedStage(stage);
    const order = await publishSignedStage(stage);
    return {
      order,
      stage,
    };
  };

  const promoteSignedOrder = (
    stage: SignedOrderStage,
    order: Awaited<ReturnType<typeof publishSignedStage>>,
    prelockStage: PrelockStage | null,
  ): MyOrderRef => {
    const ref: MyOrderRef = {
      id: order.id,
      ...(order.bookId === undefined ? {} : { bookId: order.bookId }),
      orderAuth: stage.auth,
      orderDigest: stage.orderDigest,
      token: stage.makerToken,
      direction: stage.order.direction,
      asset: stage.order.asset,
      fromAmount: stage.order.fromAmount,
      toAmount: stage.order.toAmount,
      shareToken: stage.shareToken ?? null,
      prelock:
        prelockStage === null
          ? null
          : {
              hashlock: prelockStage.hashlock,
              preimage: prelockStage.preimage,
              initiatorTimeout: prelockStage.initiatorTimeout,
              leg: prelockStage.leg,
            },
    };
    saveMyOrder(ref);
    clearSignedOrderStage();
    setSignedStage(null);
    if (prelockStage !== null) {
      clearPrelockStage();
      setStaged(null);
    }
    onPosted(ref);
    return ref;
  };

  /** Create the book listing for an escrowed stage and hand over the
   *  order handle. Shared by the happy path and the recovery banner. */
  const listStagedOrder = async (
    stage: PrelockStage,
    makerEth: string,
    makerQrl: string,
  ): Promise<void> => {
    const { order, stage: signedOrderStage } = await createPortableOrder({
      direction: stage.direction,
      asset: stage.asset,
      fromAmount: stage.fromAmount,
      toAmount: stage.toAmount,
      makerEthAccount: makerEth,
      makerQrlAccount: makerQrl,
      ...(stage.visibility === "private"
        ? {
            visibility: "private" as const,
            ...(stage.allowedTakerEth !== null ? { allowedTakerEth: stage.allowedTakerEth } : {}),
            ...(stage.allowedTakerQrl !== null ? { allowedTakerQrl: stage.allowedTakerQrl } : {}),
          }
        : { visibility: "public" as const }),
      prelock: { hashlock: stage.hashlock, initiatorTimeout: stage.initiatorTimeout },
    });
    // Belt and braces: a book that predates prelock would silently drop
    // the field, leaving an on-chain escrow behind an ordinary listing.
    if (order.prelocked !== true) {
      throw new Error(
        "the order book did not accept the locked funds; take them back from the recovery notice above",
      );
    }
    promoteSignedOrder(signedOrderStage, order, stage);
  };

  const post = async () => {
    if (!ethAccount || !qrlAccount || zeroGasBlocked) return;
    setError(null);
    setBusy(true);
    try {
      assertPortableOrderV1CanSign(qrlAccount);
      const unresolved = signedStage ?? loadSignedOrderStage();
      if (unresolved !== null) {
        setSignedStage(unresolved);
        throw new Error("An earlier signed order is still awaiting publication recovery");
      }
      const ethSide = direction === "eth->qrl" ? fromAmount : toAmount;
      const qrlSide = direction === "eth->qrl" ? toAmount : fromAmount;
      const ethUnits = parseAmount(ethSide, asset.decimals, asset.symbol);
      const qrlWei = parseAmount(qrlSide, 18, QRL_LEG.display);
      if (ethUnits < asset.minBaseUnits) {
        throw new Error(
          `${asset.symbol} amount must be at least ${trimAmount(asset.minBaseUnits, asset.decimals)}`,
        );
      }
      if (qrlWei < MIN_QRL_AMOUNT_WEI) {
        throw new Error(`Quanta amount must be at least ${trimAmount(MIN_QRL_AMOUNT_WEI, 18)}`);
      }
      const fromUnits = direction === "eth->qrl" ? ethUnits : qrlWei;
      const toUnits = direction === "eth->qrl" ? qrlWei : ethUnits;
      const restrictEth = allowedEth.trim();
      const restrictQrl = allowedQrl.trim();
      if (isPrivate) {
        if (restrictEth && !ETH_ADDR_RE.test(restrictEth)) {
          throw new Error("Taker ETH address must be a 0x-prefixed 20-byte address");
        }
        if (restrictQrl && !isQip55QrlAddress(restrictQrl)) {
          throw new Error(
            "Taker QRL address must be a Q-prefixed 64-byte address with a valid checksum",
          );
        }
      }

      if (prefund) {
        // Re-read from storage, not just in-memory state: another tab may
        // have staged a pre-funded post since this card mounted, and its
        // record holds an escrow's only preimage. Never overwrite it.
        const existing = staged ?? loadPrelockStage();
        if (existing) {
          setStaged(existing);
          throw new Error(
            "an earlier post is still unfinished; finish it or take your funds back first (notice above)",
          );
        }
        // Escrow-before-listing, with the secret persisted BEFORE any
        // transaction: a crash after the lock broadcast must never cost
        // the preimage (losing it strands the funds until T1's
        // permissionless refund).
        const secret = await generateSecret();
        const now = Math.floor(Date.now() / 1000);
        const leg = initiatorLeg(direction);
        // The escrow is signed by whatever the wallet holds at send time, so
        // the sender is bound to the accounts this click lists the order with.
        const sendOnLeg = makeLegSender({
          browserProvider,
          ensureSepolia,
          qrlAccount,
          qrlTransport,
          qrlRequest,
          ownAccounts: { eth: ethAccount, qrl: qrlAccount },
          liveQrlAccount,
        });
        const stage: PrelockStage = {
          hashlock: secret.hashlock,
          preimage: secret.preimage,
          initiatorTimeout: now + PRELOCK_INITIATOR_TIMEOUT_S,
          leg,
          direction,
          asset: asset.symbol,
          fromAmount: fromUnits.toString(),
          toAmount: toUnits.toString(),
          visibility: isPrivate ? "private" : "public",
          allowedTakerEth: isPrivate && restrictEth ? restrictEth : null,
          allowedTakerQrl: isPrivate && restrictQrl ? restrictQrl : null,
          createdAt: now,
        };
        savePrelockStage(stage);
        setStaged(stage);
        setNoEscrowSeen(false);
        setActivePost(true);
        try {
          if (leg === "eth" && asset.address !== null) {
            await sendEthTokenLock({
              send: sendOnLeg,
              ethAccount,
              token: asset.address,
              symbol: asset.symbol,
              amount: fromUnits,
              approvalRace: asset.quirks.approvalRace,
              lockData: buildLockTokenOpenData(
                secret.hashlock,
                asset.address,
                fromUnits,
                stage.initiatorTimeout,
              ),
              onStage: setStageLabel,
            });
          } else {
            setStageLabel(`Lock ${fromSymbol}`);
            await sendOnLeg(
              leg,
              buildLockNativeOpenData(leg, secret.hashlock, stage.initiatorTimeout),
              fromUnits,
            );
          }
        } catch (lockErr) {
          // A declined wallet signature (ACTION_REJECTED / 4001) provably
          // never broadcast, so nothing can land on-chain: drop the staging
          // record so the maker can simply try again, no recovery banner.
          // Any other failure keeps the record (a broadcast may be pending).
          if (isUserRejection(lockErr)) {
            clearPrelockStage();
            setStaged(null);
          }
          throw lockErr;
        }
        setStageLabel("Waiting for your lock to confirm");
        await waitForEscrow(leg, secret.hashlock);
        setStageLabel("Listing the order");
        await listStagedOrder(stage, ethAccount, qrlAccount);
        return;
      }

      const { order, stage } = await createPortableOrder({
        direction,
        asset: asset.symbol,
        fromAmount: fromUnits.toString(),
        toAmount: toUnits.toString(),
        makerEthAccount: ethAccount,
        makerQrlAccount: qrlAccount,
        ...(isPrivate
          ? {
              visibility: "private" as const,
              ...(restrictEth ? { allowedTakerEth: restrictEth } : {}),
              ...(restrictQrl ? { allowedTakerQrl: restrictQrl } : {}),
            }
          : { visibility: "public" as const }),
      });
      // Anchor the terms we just posted, not the book's echo of them:
      // MyOrderCard builds the swap from this handle at match time.
      promoteSignedOrder(stage, order, null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setStageLabel(null);
      setActivePost(false);
    }
  };

  /** Retry the byte-identical signed envelope after a lost response or
   *  reload. The capabilities and proof are reused without another wallet
   *  prompt, then promoted only after the returned proof matches. */
  const resumeSignedPost = async () => {
    const stage = signedStage ?? loadSignedOrderStage();
    if (stage === null || !ethAccount || !qrlAccount) return;
    setError(null);
    setBusy(true);
    try {
      if (
        stage.order.makerEthAccount.toLowerCase() !== ethAccount.toLowerCase() ||
        stage.order.makerQrlAccount.toLowerCase() !== qrlAccount.toLowerCase()
      ) {
        throw new Error("Connect the same maker accounts that signed this pending order");
      }
      let prelockStage: PrelockStage | null = null;
      if (stage.order.prelock !== undefined) {
        prelockStage = staged ?? loadPrelockStage();
        if (
          prelockStage === null ||
          prelockStage.hashlock !== stage.order.prelock.hashlock ||
          prelockStage.initiatorTimeout !== stage.order.prelock.initiatorTimeout ||
          prelockStage.direction !== stage.order.direction ||
          prelockStage.asset !== stage.order.asset ||
          prelockStage.fromAmount !== stage.order.fromAmount ||
          prelockStage.toAmount !== stage.order.toAmount
        ) {
          throw new Error("The unfinished order has lost its recovery record");
        }
        const chain = await getLegState(prelockStage.leg, prelockStage.hashlock);
        if (chain.status !== SwapStatus.Open) {
          throw new Error("The unfinished order no longer has funds locked");
        }
      }
      const order = await publishSignedStage(stage);
      if (stage.order.prelock !== undefined && order.prelocked !== true) {
        throw new Error("The order book did not accept the locked funds");
      }
      promoteSignedOrder(stage, order, prelockStage);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setStageLabel(null);
    }
  };

  /** Recovery: list the interrupted stage as an order (escrow must be
   *  Open and unassigned on-chain). */
  const resumeStagedPost = async () => {
    if (!staged || !ethAccount || !qrlAccount) return;
    setError(null);
    setBusy(true);
    try {
      const state = await getLegState(staged.leg, staged.hashlock);
      if (state.status === SwapStatus.None) {
        // A None reading cannot see the mempool, so it cannot tell a
        // rejected lock from one still confirming. Never clear the record
        // here; reveal the explicit discard override instead.
        setStagedChain("absent");
        setNoEscrowSeen(true);
        throw new Error(
          "no lock is on the network for this record yet. If you approved the lock, wait for it to confirm and try again. If you rejected it, use Discard record below.",
        );
      }
      if (state.status !== SwapStatus.Open) {
        clearPrelockStage();
        setStaged(null);
        throw new Error(
          "the locked funds already left the swap contract (paid out or taken back); the old record was removed",
        );
      }
      setStagedChain("open");
      await listStagedOrder(staged, ethAccount, qrlAccount);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Recovery: reclaim the interrupted stage's escrow (or discard the
   *  record when nothing ever reached the chain). */
  const releaseStaged = async () => {
    if (!staged) return;
    setError(null);
    setBusy(true);
    try {
      const state = await getLegState(staged.leg, staged.hashlock);
      if (state.status === SwapStatus.Open) {
        setStageLabel("Taking your funds back");
        await settleOnLeg(staged.leg, buildReleaseData(staged.leg, staged.hashlock), 0n);
        for (let i = 0; i < 40; i += 1) {
          const cur = await getLegState(staged.leg, staged.hashlock).catch(() => null);
          if (cur && cur.status !== SwapStatus.Open) break;
          if (i === 39)
            throw new Error("taking your funds back is not confirmed yet; try again shortly");
          await sleep(3000);
        }
        // The escrow left the lock, and under HTLCv3 that does not mean it
        // reached the wallet. Confirm the payout before retiring the only
        // local handle on it, and surface the credit when it deferred.
        // The stage was written before the escrow transaction, so its time
        // bounds the credit log scan.
        const target = prelockCreditTarget(
          staged,
          staged.asset,
          {
            eth: ethAccount,
            qrl: qrlAccount,
          },
          staged.createdAt,
        );
        if (target === null) {
          clearPrelockStage();
          setStaged(null);
          return;
        }
        const reading = await readSwapCredit(
          target.leg,
          target.token,
          target.account,
          target.hashlock,
          target.notBeforeS,
        ).catch(() => null);
        if (reading === null) {
          setDeferredRelease(target);
          throw new Error(
            "your lock is released, but the app could not yet confirm that the funds arrived in your wallet. This record is kept until it can. Try again shortly.",
          );
        }
        if (attributedCredit(reading) > 0n) {
          setDeferredRelease(target);
          throw new Error(
            `your lock is released, but the funds could not be delivered to your address, so the swap contract is holding them for you. Collect them below. This record stays until you do.${
              reading.global > attributedCredit(reading)
                ? " That address also holds funds from other swaps, and collecting moves the whole balance."
                : ""
            }`,
          );
        }
        // Payout provably delivered: record dead.
        clearPrelockStage();
        setStaged(null);
        return;
      }
      if (state.status === SwapStatus.None) {
        // The lock is not on-chain. It may be rejected/never-sent, or it
        // may be broadcast and still confirming (a head read cannot see
        // the mempool, and a pending tx has no inclusion deadline). We
        // cannot tell, so we must NOT delete the record here: reveal the
        // explicit, warned discard override instead.
        setStagedChain("absent");
        setNoEscrowSeen(true);
        throw new Error(
          "no lock is on the network for this record. If you approved the lock, it may still be confirming, so wait and try again. If you rejected it, use Discard record below.",
        );
      }
      // Already settled (Claimed/Refunded): nothing at stake, record dead.
      clearPrelockStage();
      setStaged(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setStageLabel(null);
    }
  };

  /** Explicit override: drop a staging record whose escrow reads None.
   *  Re-checks the chain first and refuses if an escrow has since appeared
   *  (use Release then); otherwise the warned user consciously accepts the
   *  residual risk that a still-pending lock could mine after the record is
   *  gone. This is the ONLY path that clears a record on a None reading. */
  const discardStagedRecord = () => {
    if (!staged) return;
    if (
      !window.confirm(
        "Discard this record? Only do this if you rejected or never sent the lock transaction. " +
          "If a lock is still confirming, discarding now leaves those funds locked until the 48h time runs out, " +
          "and you would need the swap id from the lock transaction in your wallet history to take them back. Discard anyway?",
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    void (async () => {
      const state = await getLegState(staged.leg, staged.hashlock);
      if (state.status === SwapStatus.Open) {
        // The lock mined since the banner said absent: switch the banner to
        // the escrow-present state so the Release button the error names is
        // actually rendered.
        setStagedChain("open");
        setNoEscrowSeen(false);
        throw new Error("funds are locked after all: use Take back my funds, and do not discard");
      }
      clearPrelockStage();
      setStaged(null);
      setNoEscrowSeen(false);
    })()
      .catch((err: unknown) => {
        setError(errorMessage(err));
      })
      .finally(() => setBusy(false));
  };

  const assetPicker = (
    <select
      aria-label="Asset on the Ethereum side"
      value={assetSymbol}
      onChange={(e) => {
        const next = ethAssetSymbolOrNull(e.target.value);
        if (next !== null) handleAssetChange(next);
      }}
      className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md border border-border/60 bg-muted/40 px-1.5 py-1 text-sm font-medium text-muted-foreground"
    >
      {ETH_ASSET_SYMBOLS.map((s) => (
        // Option rows live in the native popup, which ignores most CSS;
        // explicit colors (plus :root color-scheme) keep them readable
        // on platforms that render the list themselves.
        <option key={s} value={s} className="bg-popover text-foreground">
          {s}
        </option>
      ))}
    </select>
  );

  const legBox = (
    kind: "You give" | "You want",
    side: "eth" | "qrl",
    value: string,
    setValue: (v: string) => void,
  ) => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{kind}</span>
        <span>{side === "eth" ? ETH_LEG.name : QRL_LEG.name}</span>
      </div>
      <div className="relative">
        <Input
          inputMode="decimal"
          placeholder={
            side === "eth" ? `min ${trimAmount(asset.minBaseUnits, asset.decimals)}` : "0.0"
          }
          value={value}
          onChange={(e) => {
            const next = e.target.value.replace(",", ".");
            if (next === "" || /^\d*\.?\d*$/.test(next)) setValue(next);
          }}
          className="font-numeric h-12 pr-20 text-lg"
        />
        {side === "eth" ? (
          assetPicker
        ) : (
          <span className="absolute top-1/2 right-3 -translate-y-1/2 text-sm font-medium text-muted-foreground">
            {QRL_LEG.display}
          </span>
        )}
      </div>
    </div>
  );

  const stagedAsset = staged ? ETH_ASSETS[staged.asset] : null;
  const stagedAmount =
    staged && stagedAsset
      ? staged.leg === "eth"
        ? `${trimAmount(BigInt(staged.fromAmount), stagedAsset.decimals)} ${stagedAsset.symbol}`
        : `${trimAmount(BigInt(staged.fromAmount), 18)} ${QRL_LEG.display}`
      : null;

  return (
    <Card className="surface-ember">
      <CardHeader className="pb-4">
        <div className="flex items-center justify-between">
          <CardTitle className="text-xl">Post an order</CardTitle>
          <span className="text-xs text-muted-foreground">Direct swap</span>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {signedStage && !activePost ? (
          <div className="space-y-2 rounded-md border border-amber-400/40 bg-amber-400/10 p-3">
            <p className="text-xs leading-relaxed text-amber-400">
              A signed order is awaiting a confirmed publication response. Its exact OrderV2 and
              private capabilities are saved in this browser, so retrying does not require another
              wallet signature and cannot create a different order.
            </p>
            <Button
              size="sm"
              disabled={busy || !ethAccount || !qrlAccount}
              onClick={() => void resumeSignedPost()}
            >
              {busy && stageLabel !== null ? `${stageLabel}…` : "Retry exact publication"}
            </Button>
          </div>
        ) : null}

        {staged && !signedStage && !activePost ? (
          <div className="space-y-2 rounded-md border border-amber-400/40 bg-amber-400/10 p-3">
            <p className="text-xs leading-relaxed text-amber-400">
              {stagedChain === "checking"
                ? "Checking an unfinished post…"
                : stagedChain === "open"
                  ? `A post did not finish, but your ${stagedAmount ?? "funds"} is locked in the swap contract. Finish listing it, or take it back to your wallet.`
                  : stagedChain === "absent"
                    ? "A post did not finish and nothing is locked. If you rejected or never sent the lock, discard this record. If you just approved it, it may still be confirming: check again in a moment."
                    : `A post did not finish (${stagedAmount ?? "funds"}). Check the lock again, then finish listing or take your funds back.`}{" "}
              This record holds the swap details needed to take your funds back, so it is kept until
              you resolve it.
            </p>
            <div className="flex flex-wrap gap-2">
              {/* Adapt to the probed chain state: lead with Release only when
                  an escrow really exists, and with Discard when the lock is
                  absent, instead of making the maker click Release to find
                  out there is nothing there. Resume lists from the staged
                  record's own terms (not the emptied form), so it gates on
                  the wallets alone. */}
              {stagedChain === "open" || stagedChain === "unknown" ? (
                <Button
                  size="sm"
                  disabled={busy || !ethAccount || !qrlAccount}
                  onClick={() => void resumeStagedPost()}
                >
                  Finish posting
                </Button>
              ) : null}
              {stagedChain === "open" || stagedChain === "unknown" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void releaseStaged()}
                >
                  {busy && stageLabel !== null ? `${stageLabel}…` : "Take back my funds"}
                </Button>
              ) : null}
              {stagedChain === "absent" || stagedChain === "unknown" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => staged && void probeStaged(staged)}
                >
                  Re-check
                </Button>
              ) : null}
              {noEscrowSeen && stagedChain !== "open" ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => discardStagedRecord()}
                >
                  Discard record
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {legBox("You give", direction === "eth->qrl" ? "eth" : "qrl", fromAmount, handleFromChange)}
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="icon"
            aria-label="switch direction"
            onClick={handleFlipDirection}
          >
            <ArrowDownUp className="h-4 w-4" />
          </Button>
        </div>
        {legBox("You want", direction === "eth->qrl" ? "qrl" : "eth", toAmount, handleToChange)}

        {bookQuote !== null ? (
          <div
            data-testid="post-pricing-bar"
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <span className="text-muted-foreground">Auto-price</span>
            <div role="group" aria-label="Order pricing mode" className="flex gap-1">
              {PRICING_MODE_OPTIONS.map((opt) => {
                const title =
                  opt.id === "fast"
                    ? direction === "eth->qrl"
                      ? "Match the best ask so makers and takers can fill quickly"
                      : "Match the best bid so makers and takers can fill quickly"
                    : opt.id === "mid"
                      ? "Use the order book midpoint"
                      : opt.id === "join"
                        ? direction === "eth->qrl"
                          ? "Match the best existing bid on the book"
                          : "Match the best existing ask on the book"
                        : "Enter both amounts independently";
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={pricingMode === opt.id}
                    title={title}
                    onClick={() => selectPricingMode(opt.id)}
                    className={cn(
                      "rounded-md px-2 py-1 text-xs font-medium transition-colors",
                      pricingMode === opt.id
                        ? "bg-muted/60 text-foreground"
                        : "text-muted-foreground hover:bg-muted/40",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-3 text-sm">
          {rateAssessment !== null ? (
            <div className="flex items-start justify-between gap-4" data-testid="post-rate-row">
              <span className="shrink-0 text-muted-foreground">Rate</span>
              <span className="min-w-0 text-right text-xs">
                <span className="font-numeric font-medium text-foreground">
                  {rateAssessment.formattedRate} {asset.symbol} / QRL
                </span>
                {rateAssessment.relation !== null ? (
                  <span
                    className={cn(
                      "block text-[11px]",
                      rateAssessment.warning ? "text-amber-400" : "text-muted-foreground",
                    )}
                  >
                    {rateAssessment.relation}
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          <div className="flex items-start justify-between gap-4">
            <span className="shrink-0 text-muted-foreground">Receive {toSymbol} to</span>
            <span className="min-w-0 text-right text-xs text-blue-accent">
              {direction === "eth->qrl" ? (
                qrlAccount ? (
                  <AddressFingerprint address={qrlAccount} />
                ) : (
                  "connect QRL wallet"
                )
              ) : ethAccount ? (
                <AddressFingerprint address={ethAccount} />
              ) : (
                "connect ETH wallet"
              )}
            </span>
          </div>
          <div className="flex items-start justify-between gap-4">
            <span className="shrink-0 text-muted-foreground">Order signature</span>
            <span className="text-right text-xs font-medium text-secondary">
              {orderSigningLabel(qrlWalletRdns)}
            </span>
          </div>
          <div className="flex items-start justify-between gap-4">
            <span className="shrink-0 text-muted-foreground">Take-back times</span>
            <span className="font-numeric text-right text-xs">
              {prefund
                ? "You can take yours back after 48h, the taker after 1h"
                : "You can take yours back after 2h, the taker after 1h"}
            </span>
          </div>
        </div>

        <div className="space-y-2">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={prefund}
              onChange={(e) => setPrefund(e.target.checked)}
              className="h-4 w-4 accent-[hsl(var(--primary))]"
            />
            <span className="font-medium">Lock now</span>
            <span className="text-xs text-muted-foreground">
              lock your {fromSymbol} now, take it back any time
            </span>
          </label>
          {prefund ? (
            <p className="rounded-md border border-border/60 bg-muted/20 p-3 text-xs leading-relaxed text-muted-foreground">
              Your {fromSymbol} goes into the swap contract right away, so takers can see the order
              is backed. When someone accepts, your only step is one cheap transaction that names
              them as the receiver. Until then you can take your funds back at any time. Even if you
              lose this browser&apos;s data, the funds stay yours and you can take them back after
              the 48h time runs out (use the lock transaction in your wallet history).
            </p>
          ) : null}
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={isPrivate}
              onChange={(e) => setIsPrivate(e.target.checked)}
              className="h-4 w-4 accent-[hsl(var(--primary))]"
            />
            <span className="whitespace-nowrap font-medium">Private swap</span>
            <span className="text-xs text-muted-foreground">
              hidden from the book, shared by link
            </span>
          </label>
          {isPrivate ? (
            <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-3">
              <p className="text-xs leading-relaxed text-muted-foreground">
                You get a one-off link to hand to the person you trade with. Optionally reserve the
                order for their addresses; leave blank to let anyone with the link take it.
              </p>
              <Input
                placeholder="Taker ETH address (optional, 0x…)"
                value={allowedEth}
                onChange={(e) => setAllowedEth(e.target.value)}
                className="font-data h-9 text-xs"
              />
              <Input
                placeholder="Taker QRL address (optional, Q…)"
                value={allowedQrl}
                onChange={(e) => setAllowedQrl(e.target.value)}
                className="font-data h-9 text-xs"
              />
            </div>
          ) : null}
        </div>

        {minAmountHint !== null && zeroGasWarning === null ? (
          <p data-testid="post-min-hint" className="text-xs text-amber-400">
            {minAmountHint}
          </p>
        ) : null}

        {zeroGasWarning !== null ? (
          <p
            data-testid="post-zero-gas-warning"
            className="rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs leading-relaxed text-amber-400"
          >
            {zeroGasWarning}
          </p>
        ) : null}

        <Button
          className="w-full"
          size="lg"
          disabled={
            !ready || busy || signingScheme === null || signedStage !== null || zeroGasBlocked
          }
          onClick={() => void post()}
        >
          <BookPlus className="h-4 w-4" />
          {!ethAccount || !qrlAccount
            ? "Connect both wallets to post"
            : signingScheme === null
              ? "Use a compatible QRL wallet"
              : zeroGasBlocked
                ? zeroGasButtonLabel
                : !(Number(fromAmount) > 0)
                  ? `Enter the ${fromSymbol} amount`
                  : !(Number(toAmount) > 0)
                    ? `Enter the ${toSymbol} amount`
                    : busy
                      ? stageLabel !== null
                        ? `${stageLabel}…`
                        : "Posting…"
                      : prefund
                        ? isPrivate
                          ? "Lock and post private order"
                          : "Lock and post order"
                        : isPrivate
                          ? "Post private order"
                          : "Post order"}
        </Button>
        {error ? <p className="text-sm break-words text-destructive">{error}</p> : null}

        {deferredRelease !== null ? (
          <DeferredPayoutPanel
            targets={[deferredRelease]}
            ethAccount={ethAccount}
            qrlAccount={qrlAccount}
            browserProvider={browserProvider}
            ensureSepolia={ensureSepolia}
            qrlRequest={qrlRequest}
            qrlTransport={qrlTransport}
            onCleared={() => {
              // The credit provably reached zero, so the record it was held
              // open for can finally go.
              clearPrelockStage();
              setStaged(null);
              setDeferredRelease(null);
            }}
          />
        ) : null}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {prefund
            ? "Your funds are locked in the swap contract when you post. The swap still completes on both sides, or each side gets its own funds back after the time runs out."
            : "Posting is free and locks nothing. When a taker accepts, you lock first. The swap then completes on both sides, or each side gets its own funds back after the time runs out."}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          MyQRLWallet signs the complete terms of your order before publishing. Connect MyQRLWallet
          Extension or the MyQRLWallet web wallet. The signature covers both networks and this
          version of the contracts. Your browser checks it. No transaction or funds move during
          signing.
        </p>
      </CardContent>
    </Card>
  );
}
