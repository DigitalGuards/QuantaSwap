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
  QUOTE_SIGNERS,
  ethAssetSymbolOrNull,
  type EthAssetSymbol,
  type LegKey,
  type QuoteSigner,
} from "@/config";
import type { ActiveSwap, Direction } from "@/lib/activeSwap";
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
import { createSignedOrder, type CreateOrderBody } from "@/lib/orderbook";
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
import { useMakerSwap } from "@/hooks/useMakerSwap";
import { useQuoteBook } from "@/hooks/useQuoteBook";
import type { SpotPrices } from "@/hooks/useSpotPrices";
import { deriveCardView, fieldDecimals, normalizeTyped, planOf } from "@/lib/madeToSizeCardView";
import type { Give } from "@/lib/madeToSizePricing";
import { quoteFor } from "@/lib/quoteBook";
import type { QrlTransport } from "@/hooks/useQrlWallet";
import { errorMessage, isUserRejection } from "@/utils/errorMessage";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { AddressFingerprint } from "@/components/AddressFingerprint";
import { Button } from "@/components/UI/Button";
import { Input } from "@/components/UI/Input";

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
  /** Optional reference USD prices for input hints. */
  spotPrices?: SpotPrices | null;
  onPosted: (ref: MyOrderRef) => void;
  /** The listed quote signers; the build setting when absent. */
  quoteSigners?: readonly QuoteSigner[];
  /** A swap at the maker's price was taken. Without it the form only posts orders. */
  onTaken?: (swap: ActiveSwap) => void;
  /** Another take is in progress on the page. */
  takeDisabled?: boolean;
  /** Reports whether a swap at the maker's price is asking or taking. */
  onBusyChange?: (busy: boolean) => void;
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
  spotPrices = null,
  onPosted,
  quoteSigners = QUOTE_SIGNERS,
  onTaken,
  takeDisabled = false,
  onBusyChange,
}: Props) {
  const [direction, setDirection] = useState<Direction>("eth->qrl");
  const [assetSymbol, setAssetSymbol] = useState<EthAssetSymbol>("ETH");
  const [fromAmount, setFromAmount] = useState("");
  const [toAmount, setToAmount] = useState("");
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
  // a fresh object, so the same row can be loaded twice).
  useEffect(() => {
    if (!prefill) return;
    // A drafted row's price is the user's own: it is never replaced by the maker's.
    setOwnPrice(true);
    setDirection(prefill.direction);
    setAssetSymbol(prefill.asset);
    setFromAmount(prefill.fromAmount);
    setToAmount(prefill.toAmount);
    setError(null);
  }, [prefill]);

  const asset = ETH_ASSETS[assetSymbol];
  // The ETH-leg side gives `asset`; the QRL side is always native QRL.
  const fromSymbol = direction === "eth->qrl" ? asset.symbol : QRL_LEG.display;
  const toSymbol = direction === "eth->qrl" ? QRL_LEG.display : asset.symbol;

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
      ? `Posting needs ${ETH_LEG.display} and ${QRL_LEG.display} for fees. Add a little of each, or take an order from the book.`
      : missingReceiveGas
        ? receiveLeg === "qrl"
          ? `Posting needs ${QRL_LEG.display} for fees: you send the first collect transaction yourself. With 0 ${QRL_LEG.display}, take an ask from the order book.`
          : `Posting needs ${ETH_LEG.display} for fees: you send the first collect transaction yourself. With 0 ${ETH_LEG.display}, take a bid from the order book.`
        : missingGiveGas
          ? giveLeg === "qrl"
            ? `You hold 0 ${QRL_LEG.display}, so you cannot lock or pay fees. Fund this address or switch wallets.`
            : `You hold 0 ${ETH_LEG.display}, so you cannot lock or pay fees. Fund this address or switch wallets.`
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

  const signingScheme = orderSigningSchemeForWallet(qrlWalletRdns);

  // The maker's price (contract section 6). "You want" fills in from the first
  // listed signer's verified quote for this asset. Typing in "You want" makes
  // the price the user's own and the form posts an order as before; clearing
  // it returns to the maker's price. With no listed signer, no live quote or
  // no `onTaken` the form is exactly the plain order form.
  const { book, quotes } = useQuoteBook(quoteSigners);
  const give: Give = direction === "eth->qrl" ? "asset" : "qrl";
  const priced = useMemo(() => {
    for (const signer of quoteSigners) {
      const quote = quoteFor(quotes, signer.id, assetSymbol);
      if (quote !== null) return { signer, quote };
    }
    return null;
  }, [quoteSigners, quotes, assetSymbol]);
  const [ownPrice, setOwnPrice] = useState(false);
  // While an own order is being posted the form stays on that order.
  const makerOffered =
    priced !== null && onTaken !== undefined && signedStage === null && staged === null && !busy;
  const atMakerPrice = makerOffered && !ownPrice;
  const makerView = atMakerPrice
    ? deriveCardView({ give, asset: assetSymbol, typed: "pay", text: fromAmount }, priced.quote)
    : null;
  const makerPlan = makerView === null ? null : planOf(makerView);
  const swapAtMaker = atMakerPrice && makerPlan !== null;
  const makerLabel = priced?.signer.label ?? "";
  const maker = useMakerSwap({
    signer: priced?.signer ?? null,
    quotes,
    ethAccount,
    qrlAccount,
    qrlRequest,
    qrlWalletRdns,
    takeDisabled,
    onTaken: (swap) => onTaken?.(swap),
    onBusyChange,
    makerNow: (signerQrl, mono) => book.makerNow(signerQrl, mono),
    quoteAgeMs: (signerQrl, mono) => book.quoteAgeMs(signerQrl, mono),
  });
  const makerBusy = maker.busy;
  const wantValue = atMakerPrice ? (makerView?.derivedText ?? "") : toAmount;
  const typeGive = (value: string) => {
    if (maker.isBusy()) return;
    // At the maker's price the amount keeps the asset's decimals, so the
    // derived field never goes blank without a reason on screen.
    const next = atMakerPrice ? normalizeTyped(value, fieldDecimals(give, assetSymbol).pay) : value;
    if (next === null) return;
    setFromAmount(next);
    maker.clearStatus();
  };
  const typeWant = (value: string) => {
    if (maker.isBusy()) return;
    setToAmount(value);
    // A typed price is the user's own even before a quote arrives; clearing
    // the field returns to the maker's price.
    setOwnPrice(value !== "");
    maker.clearStatus();
  };
  const declared = priced?.quote.verified.quote.sponsoredPayout === true;
  const makerBlocked =
    !ethAccount || !qrlAccount
      ? "Connect both wallets"
      : signingScheme === null
        ? "Use a compatible QRL wallet"
        : takeDisabled
          ? "Finish your open order first"
          : missingGiveGas
            ? `${giveLeg === "eth" ? ETH_LEG.display : QRL_LEG.display} needed for the fee`
            : missingReceiveGas && !declared
              ? `${receiveLeg === "eth" ? ETH_LEG.display : QRL_LEG.display} needed to collect your payout`
              : null;
  const fmtAssetUnits = (units: bigint) => `${trimAmount(units, asset.decimals)} ${asset.symbol}`;
  const makerLimitLine = ((): string | null => {
    if (!atMakerPrice || makerView === null || makerView.plan.ok) return null;
    const tail = "Type your own price to post an order.";
    switch (makerView.plan.reason) {
      case "empty":
        return null;
      case "above-max":
        return `The ${makerLabel} takes up to ${fmtAssetUnits(makerView.plan.maxAssetUnits)} per swap. ${tail}`;
      case "below-min":
        return `The ${makerLabel}'s minimum is ${fmtAssetUnits(makerView.plan.minAssetUnits)}. ${tail}`;
      case "below-min-qrl":
        return `The ${makerLabel}'s minimum is ${trimAmount(MIN_QRL_AMOUNT_WEI, 18)} ${QRL_LEG.display}. ${tail}`;
      case "closed":
        return `The ${makerLabel} is not taking this side right now. ${tail}`;
    }
  })();
  const pressMaker = () => {
    if (!swapAtMaker || makerBlocked !== null) return;
    maker.start(makerPlan, priced.quote, missingReceiveGas && declared ? "sponsored" : "self");
  };

  // The maker's label of the run in flight, kept if the quote lapses meanwhile.
  const runLabel = useRef(makerLabel);
  if (makerLabel !== "" && !makerBusy) runLabel.current = makerLabel;
  const showMakerButton = swapAtMaker || makerBusy;

  // An order posts the amounts on screen: at the maker's price the want field
  // shows the derived amount, so a stale hidden value can never be posted.
  const ready = Boolean(
    ethAccount && qrlAccount && Number(fromAmount) > 0 && Number(wantValue) > 0,
  );
  // The fold under the button starts open in the state where the button reads
  // "Use a compatible QRL wallet" (both wallets connected, the QRL wallet
  // cannot sign orders), because it names the wallets that can. The reader's
  // own toggle wins afterwards; only that state opens it again.
  const cannotSign = Boolean(ethAccount && qrlAccount) && signingScheme === null;
  const [postFoldOpen, setPostFoldOpen] = useState(cannotSign);
  useEffect(() => {
    if (cannotSign) setPostFoldOpen(true);
  }, [cannotSign]);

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
    if (atMakerPrice) return;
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
      disabled={makerBusy || busy}
      onChange={(e) => {
        const next = ethAssetSymbolOrNull(e.target.value);
        if (next !== null) setAssetSymbol(next);
      }}
      className="absolute top-1/2 right-0 -translate-y-1/2 rounded-md border border-border/60 bg-muted/60 px-2 py-1 text-sm font-medium text-foreground"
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

  const usdHintFor = (side: "eth" | "qrl", raw: string): string | null => {
    if (spotPrices === null) return null;
    const amount = Number(raw);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unitUsd =
      side === "qrl"
        ? (spotPrices.qrl?.usd ?? null)
        : assetSymbol === "ETH"
          ? (spotPrices.eth?.usd ?? null)
          : 1;
    if (unitUsd === null) return null;
    return `~$${new Intl.NumberFormat("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount * unitUsd)}`;
  };

  const legBox = (
    kind: "You give" | "You want",
    side: "eth" | "qrl",
    value: string,
    setValue: (v: string) => void,
  ) => {
    const usdHint = usdHintFor(side, value);
    return (
      <div className="space-y-1 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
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
            disabled={makerBusy || busy}
            onChange={(e) => {
              const next = e.target.value.replace(",", ".");
              if (next === "" || /^\d*\.?\d*$/.test(next)) setValue(next);
            }}
            className="font-numeric h-9 border-0 bg-transparent px-0 pr-24 text-2xl font-semibold focus-visible:ring-0"
          />
          {side === "eth" ? (
            assetPicker
          ) : (
            <span className="absolute top-1/2 right-1 -translate-y-1/2 text-sm font-medium text-muted-foreground">
              {QRL_LEG.display}
            </span>
          )}
        </div>
        {usdHint !== null ? (
          <p className="font-numeric text-xs text-muted-foreground">{usdHint}</p>
        ) : null}
      </div>
    );
  };

  const stagedAsset = staged ? ETH_ASSETS[staged.asset] : null;
  const stagedAmount =
    staged && stagedAsset
      ? staged.leg === "eth"
        ? `${trimAmount(BigInt(staged.fromAmount), stagedAsset.decimals)} ${stagedAsset.symbol}`
        : `${trimAmount(BigInt(staged.fromAmount), 18)} ${QRL_LEG.display}`
      : null;

  return (
    <Card className="surface-ember">
      <CardHeader className="p-4 pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-xl">{showMakerButton ? "Swap" : "Post an order"}</CardTitle>
          {makerOffered ? (
            <div
              className="inline-flex rounded-lg border border-border/60 bg-muted/50 p-0.5 text-xs"
              role="tablist"
              aria-label="Swap mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={!ownPrice}
                disabled={makerBusy || busy}
                onClick={() => {
                  setOwnPrice(false);
                  maker.clearStatus();
                }}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                  !ownPrice
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Market
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ownPrice}
                disabled={makerBusy || busy}
                onClick={() => {
                  if (wantValue !== "") setToAmount(wantValue);
                  setOwnPrice(true);
                  maker.clearStatus();
                }}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                  ownPrice
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Post order
              </button>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">Direct swap</span>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0">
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

        {legBox("You give", direction === "eth->qrl" ? "eth" : "qrl", fromAmount, typeGive)}
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            aria-label="switch direction"
            disabled={makerBusy || busy}
            onClick={() => {
              setDirection((d) => (d === "eth->qrl" ? "qrl->eth" : "eth->qrl"));
              setFromAmount(wantValue);
              setToAmount(fromAmount);
              setOwnPrice(false);
              maker.clearStatus();
            }}
          >
            <ArrowDownUp className="h-4 w-4" />
          </Button>
        </div>
        {legBox("You want", direction === "eth->qrl" ? "qrl" : "eth", wantValue, typeWant)}
        {swapAtMaker ? (
          <p className="text-xs text-identity-accent" data-testid="post-maker-price">
            {`At the ${makerLabel}'s price. Change it to post your own order.`}
          </p>
        ) : makerLimitLine !== null ? (
          <p className="text-xs text-muted-foreground" data-testid="post-maker-limit">
            {makerLimitLine}
          </p>
        ) : makerOffered && ownPrice ? (
          <p className="text-xs text-muted-foreground" data-testid="post-own-price">
            Your own price. The order waits on the book for someone to take it.
          </p>
        ) : null}

        <div className="space-y-1 rounded-md border border-border/60 bg-muted/35 px-3 py-2 text-sm">
          <div className="flex items-start justify-between gap-4">
            <span className="text-muted-foreground">Receive {toSymbol} to</span>
            <span className="min-w-0 text-right text-xs break-all text-identity-accent">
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
          {showMakerButton ? null : (
            <>
              <div className="flex items-start justify-between gap-4">
                <span className="text-muted-foreground">Order signature</span>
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
            </>
          )}
        </div>

        {showMakerButton ? null : (
          <div className="space-y-1.5">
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
              <details data-testid="post-lock-details" className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">How locking works</summary>
                <p className="mt-1 rounded-md border border-border/60 bg-muted/20 p-3 leading-relaxed">
                  Your {fromSymbol} goes into the swap contract right away, so takers can see the
                  order is backed. When someone accepts, your only step is one cheap transaction
                  that names them as the receiver. Until then you can take your funds back at any
                  time. Even if you lose this browser&apos;s data, the funds stay yours and you can
                  take them back after the 48h time runs out (use the lock transaction in your
                  wallet history).
                </p>
              </details>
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
                  You get a one-off link to hand to the person you trade with. Optionally reserve
                  the order for their addresses; leave blank to let anyone with the link take it.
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
        )}

        {!showMakerButton && zeroGasWarning !== null ? (
          <p
            data-testid="post-zero-gas-warning"
            className="rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs leading-relaxed text-amber-400"
          >
            {zeroGasWarning}
          </p>
        ) : null}

        {swapAtMaker && missingReceiveGas && declared ? (
          <p className="text-xs text-identity-accent">
            {`You hold 0 ${receiveLeg === "eth" ? ETH_LEG.display : QRL_LEG.display} for fees. The ${makerLabel} has declared that it sends your payout.`}
          </p>
        ) : null}
        {maker.status.kind === "text" ? (
          <p role="status" className="text-sm text-amber-400">
            {maker.status.text}
          </p>
        ) : null}
        {swapAtMaker && maker.status.kind === "price-changed" ? (
          <p role="status" className="text-sm text-amber-400">
            {`The price changed. You now receive ${wantValue} ${toSymbol}.`}
          </p>
        ) : null}
        {showMakerButton ? (
          <Button
            className="w-full"
            size="lg"
            disabled={makerBlocked !== null || makerBusy}
            onClick={pressMaker}
            data-testid="post-swap-at-maker"
          >
            {maker.status.kind === "taking"
              ? "Requesting…"
              : makerBusy
                ? `Asking the ${runLabel.current}…`
                : (makerBlocked ??
                  (maker.status.kind === "price-changed"
                    ? "Swap at the new price"
                    : "Swap at this price"))}
          </Button>
        ) : (
          <Button
            className="w-full"
            size="lg"
            disabled={
              !ready ||
              busy ||
              makerBusy ||
              signingScheme === null ||
              signedStage !== null ||
              zeroGasBlocked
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
                    : !(Number(wantValue) > 0)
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
        )}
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
        {showMakerButton ? null : (
          <details
            data-testid="post-happens-details"
            open={postFoldOpen}
            onToggle={(event) => setPostFoldOpen(event.currentTarget.open)}
            className="text-xs text-muted-foreground"
          >
            <summary className="cursor-pointer">What happens when you post</summary>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {prefund
                ? "Your funds are locked in the swap contract when you post. The swap still completes on both sides, or each side gets its own funds back after the time runs out."
                : "Posting is free and locks nothing. When a taker accepts, you lock first. The swap then completes on both sides, or each side gets its own funds back after the time runs out."}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              MyQRLWallet signs the complete terms of your order before publishing. Connect
              MyQRLWallet Extension or the MyQRLWallet web wallet. The signature covers both
              networks and this version of the contracts. Your browser checks it. No transaction or
              funds move during signing.
            </p>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
