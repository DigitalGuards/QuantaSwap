// Exchange-style order book, one pair per tab: QRL as the BASE of every
// pair, priced in the ETH-leg quote asset (native ETH, USDC, tUSDT), per
// the usual BASE/QUOTE convention. Asks (makers selling QRL for the
// quote) stack above the spread, bids (makers buying QRL) below, both
// with cumulative QRL depth bars anchored right, scoped to the active
// pair.
// Every row is one takeable protocol-mode order; clicking it starts the
// swap as taker.
//
// Color is polarity only (bid green / ask red, the exchange convention);
// the sides are also labeled and spatially split, so identity never
// rides on color alone. Bids wear the theme's success token (~7.8:1 on the
// navy card); ask text wears red-400 (~6.7:1). The theme's destructive
// token (0 72% 64%) itself now reaches ~5.5:1 on this card and clears
// WCAG AA at this size, but ask text keeps red-400 for its extra margin
// and to avoid coupling order-book polarity to a token shared with error
// copy. This mirrors the wallet's financial-polarity pairing (text-success
// with red-400/500). Depth fills stay translucent /10 token steps.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUnits } from "ethers";
import {
  ETH_ASSETS,
  ETH_ASSET_SYMBOLS,
  ETH_LEG,
  QRL_LEG,
  type EthAsset,
  type EthAssetSymbol,
  type LegKey,
} from "@/config";
import { useLegBalance } from "@/hooks/useLegBalance";
import type { QrlTransport } from "@/hooks/useQrlWallet";
import type { SpotPrices } from "@/hooks/useSpotPrices";
import { clearActiveSwap, saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { prelockEscrowIssue } from "@/lib/prelock";
import type { OrderDraft } from "@/components/PostOrderCard";
import {
  acceptOrder,
  acceptedOrderTerms,
  openBookStream,
  refreshDisconnectedOrderBooks,
  refreshOrderBook,
  releaseOrder,
  routeSignedOrder,
  summarizeMirrorAvailability,
  type MirrorBookResult,
  takeOrder,
  type OrderView,
} from "@/lib/orderbook";
import { shortAddr } from "@/lib/htlc";
import {
  SOURCE_LABEL,
  estimateRegistryCallFee,
  formatFeeQuanta,
  mergeOrderSources,
  registryRpc,
  useChainBook,
  type OrderSource,
} from "@/lib/chainBook";
import {
  FEE_ESTIMATE_SECRET,
  INSUFFICIENT_FUNDS_RE,
  buildChainIntent,
  chainTakeIssue,
  takeChainOrder,
} from "@/lib/chainTake";
import { orderSigningSchemeForWallet, verifyOrderV1Auth } from "@/lib/orderSigning";
import { takeSignedOrder } from "@/components/signedOrderFlow";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { ChainAddressPair } from "@/components/AddressFingerprint";
import { Button } from "@/components/UI/Button";
import { cn } from "@/utils/cn";
import { errorMessage } from "@/utils/errorMessage";

interface Props {
  ethAccount: string | null;
  qrlAccount: string | null;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  qrlWalletRdns: string | null;
  /** Active QRL transport, for a request sent on the QRL chain. */
  qrlTransport?: QrlTransport | null;
  /** The maker's own listing renders marked ("yours") and untakeable. */
  ownOrderId: string | null;
  /** Taking is disabled while you have an order or swap of your own. */
  takeDisabled: boolean;
  onTaken: (swap: ActiveSwap) => void;
  /** "Edit as my order": loads the clicked row's terms (viewer's
   *  perspective) into the post form instead of taking it. */
  onPrefill?: (draft: OrderDraft) => void;
  /** Optional reference spot prices so QRL/ETH prices can display in ~USD. */
  spotPrices?: SpotPrices | null;
}

interface BookRow {
  order: OrderView;
  /** Quote asset per 1 whole QRL (QRL is the base of every pair). */
  price: number;
  /** ETH-leg quote asset changing hands, in its base units. */
  amountUnits: bigint;
  /** QRL changing hands, wei. */
  totalQrl: bigint;
  /** Cumulative QRL wei from the best price outward, for the depth bar. */
  cumUnits: bigint;
}

// Price is in the quote asset per 1 QRL. Stable quotes read naturally at
// 2-4 decimals; an 18-decimal quote (ETH) needs more places (~0.00042650).
const fmtPrice = (price: number, quoteDecimals: number): string =>
  new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: quoteDecimals === 18 ? 8 : 4,
  }).format(price);

// Reference USD price per 1 QRL on QRL/ETH. Keeps 3 decimal places under $10
// so narrow spread rungs remain distinct while reading cleanly at a glance.
const fmtUsdPrice = (usd: number): string => {
  const digits = usd < 0.1 ? 4 : usd < 10 ? 3 : 2;
  return `~$${new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(usd)}`;
};

const fmtAmount = (units: bigint, decimals: number): string => {
  const s = formatUnits(units, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

/** What taking this order costs the taker, in the taker's own terms: they
 *  send the maker's `toAmount` and receive the maker's `fromAmount`. */
function describeTake(
  order: OrderView,
  asset: EthAsset,
): {
  send: string;
  sendAsset: string;
  recv: string;
  recvAsset: string;
} {
  const sellsAsset = order.direction === "eth->qrl";
  return {
    send: fmtAmount(BigInt(order.toAmount), sellsAsset ? 18 : asset.decimals),
    sendAsset: sellsAsset ? QRL_LEG.display : asset.symbol,
    recv: fmtAmount(BigInt(order.fromAmount), sellsAsset ? asset.decimals : 18),
    recvAsset: sellsAsset ? asset.symbol : QRL_LEG.display,
  };
}

// The chain request's fee is estimated before a wallet is connected with
// these stand-ins; the fee does not depend on the accounts.
const FEE_ESTIMATE_ETH = `0x${"0".repeat(39)}1`;
const FEE_ESTIMATE_QRL = `Q${"0".repeat(127)}1`;
const CHAIN_FEE_SHORT = "Your QRL wallet holds too little Quanta for the network fee.";
const CHAIN_FEE_FAILED =
  "The network fee could not be estimated, so the request cannot be sent right now.";

// Server cap rejections that mean "you cannot take more right now", as
// opposed to transient errors: surfaced as a blocking banner, not a small
// line, so a full book does not read as takeable when it is not.
const CAP_ERROR_RE = /take limit|swaps in progress/i;

/** Price and sizes of one order, taker's perspective on the active pair.
 *  QRL is the base of every pair, so price is quote-asset base units per
 *  one WHOLE QRL via bigint cross math (a float division of the raw
 *  strings would be off by 10^12 for 6-decimal assets), floated only at
 *  the end for display and sorting. */
function toRow(order: OrderView, asset: EthAsset): Omit<BookRow, "cumUnits"> {
  const sellsAsset = order.direction === "eth->qrl";
  const amountUnits = BigInt(sellsAsset ? order.fromAmount : order.toAmount);
  const totalQrl = BigInt(sellsAsset ? order.toAmount : order.fromAmount);
  const price =
    totalQrl === 0n
      ? 0
      : Number(formatUnits((amountUnits * 10n ** 18n) / totalQrl, asset.decimals));
  return { order, price, amountUnits, totalQrl };
}

// Depth bars scale against the near-spread levels (clamped at 100% deeper in
// the book) so a single far-out whale order does not flatten top-of-book depth.
const DEPTH_SCALE_LEVELS = 10;

type SideView = "both" | "asks" | "bids";

// Depth accumulates in the base (QRL), the axis both sides share.
function cumulate(rows: Omit<BookRow, "cumUnits">[]): BookRow[] {
  let cum = 0n;
  return rows.map((r) => {
    cum += r.totalQrl;
    return { ...r, cumUnits: cum };
  });
}

export function OrderBookPanel({
  ethAccount,
  qrlAccount,
  qrlRequest,
  qrlWalletRdns,
  qrlTransport = null,
  ownOrderId,
  takeDisabled,
  onTaken,
  onPrefill,
  spotPrices = null,
}: Props) {
  const [book, setBookState] = useState<MirrorBookResult | null>(null);
  // The rows of the last book result a mirror answered. They stay in the
  // merge while the mirrors are only checking, so that state neither closes
  // an open take box nor turns its order into a chain order. A result with
  // the mirrors unavailable drops them.
  const [answeredRows, setAnsweredRows] = useState<readonly OrderView[] | null>(null);
  const setBook = useCallback((next: MirrorBookResult) => {
    setBookState(next);
    const summary = summarizeMirrorAvailability(next.mirrors);
    if (summary.available > 0) setAnsweredRows(next.orders);
    else if (summary.state !== "checking") setAnsweredRows(null);
  }, []);
  const [pair, setPair] = useState<EthAssetSymbol>("ETH");
  const [sideView, setSideView] = useState<SideView>("both");
  const [ethPriceUnit, setEthPriceUnit] = useState<"usd" | "eth">("usd");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // A row clicked but not yet confirmed. Taking reserves the order and
  // starts the maker locking, so it needs an explicit confirm, not a raw
  // click on browse.
  const [pending, setPending] = useState<OrderView | null>(null);
  // The path the take box opened with. It stays while the box is open: a
  // book that stops or starts answering never moves the take between the
  // book and the QRL chain. If the path stops working, sending shows why.
  const [pendingPath, setPendingPath] = useState<"book" | "chain-unlisted" | "chain-down">("book");
  const [proof, setProof] = useState<{
    id: string;
    status: "checking" | "valid" | "invalid" | "legacy";
  } | null>(null);
  // Set when the server refuses further takes (per-IP caps reached); blocks
  // the whole book until the caps free rather than 429-ing click by click.
  const [capBlocked, setCapBlocked] = useState(false);
  // On-chain check of a pending pre-funded order's escrow claim. The book
  // cannot prove funding; this reads the lock at the head before the taker
  // burns a take slot (the hard gate stays the at-depth verification).
  const [escrow, setEscrow] = useState<{
    id: string;
    status: "checking" | "verified" | "unverified";
    issue: string | null;
  } | null>(null);
  // Live fee estimate for a request sent on the QRL chain.
  const [chainFee, setChainFee] = useState<{
    id: string;
    status: "checking" | "ready" | "failed";
    units: bigint | null;
  } | null>(null);
  const qrlAccountRef = useRef(qrlAccount);
  qrlAccountRef.current = qrlAccount;
  const liveQrlAccount = useCallback(() => qrlAccountRef.current, []);

  const asset = ETH_ASSETS[pair];
  const ethUsd = pair === "ETH" ? (spotPrices?.eth?.usd ?? null) : null;
  const showUsd = ethUsd !== null && ethPriceUnit === "usd";
  const signingScheme = orderSigningSchemeForWallet(qrlWalletRdns);
  // Orders listed on the QRL chain join the book's orders, and an order the
  // chain closed leaves the list. With no book answering, the chain's
  // orders are all there is.
  const chainBook = useChainBook();
  const mirrorSummary = summarizeMirrorAvailability(book?.mirrors ?? []);
  const heldBookRows =
    mirrorSummary.available === 0 && mirrorSummary.state === "checking" ? answeredRows : null;
  const bookAnswers = mirrorSummary.available > 0 || heldBookRows !== null;
  const bookRows = heldBookRows ?? book?.orders ?? null;
  const { orders, sources } = useMemo(
    () => mergeOrderSources(bookRows, bookAnswers, chainBook),
    [bookRows, bookAnswers, chainBook],
  );
  const chainById = useMemo(
    () => new Map(chainBook.orders.map((entry) => [entry.view.id, entry])),
    [chainBook],
  );
  const chainByIdRef = useRef(chainById);
  chainByIdRef.current = chainById;
  const ethBalance = useLegBalance("eth", ethAccount);
  const qrlBalance = useLegBalance("qrl", qrlAccount);
  const pendingPayLeg: LegKey | null =
    pending === null ? null : pending.direction === "qrl->eth" ? "eth" : "qrl";
  const pendingReceiveLeg: LegKey | null =
    pending === null ? null : pending.direction === "qrl->eth" ? "qrl" : "eth";
  const pendingMissingPayGas =
    (pendingPayLeg === "eth" && ethBalance === 0n) ||
    (pendingPayLeg === "qrl" && qrlBalance === 0n);
  const pendingZeroReceiveGas =
    (pendingReceiveLeg === "eth" && ethBalance === 0n) ||
    (pendingReceiveLeg === "qrl" && qrlBalance === 0n);

  useEffect(() => {
    if (!pending) {
      setProof(null);
      return undefined;
    }
    if (pending.makerAuth === undefined) {
      setProof({ id: pending.id, status: "legacy" });
      return undefined;
    }
    const target = pending;
    let stale = false;
    setProof({ id: target.id, status: "checking" });
    const timer = window.setTimeout(() => {
      const valid = verifyOrderV1Auth(target);
      if (!stale) setProof({ id: target.id, status: valid ? "valid" : "invalid" });
    }, 0);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [pending]);

  useEffect(() => {
    if (!pending || pending.prelocked !== true) {
      setEscrow(null);
      return undefined;
    }
    const target = pending;
    let stale = false;
    setEscrow({ id: target.id, status: "checking", issue: null });
    void prelockEscrowIssue(target, pair)
      .then((issue) => {
        if (!stale) setEscrow({ id: target.id, status: "verified", issue });
      })
      .catch(() => {
        if (!stale) setEscrow({ id: target.id, status: "unverified", issue: null });
      });
    return () => {
      stale = true;
    };
  }, [pending, pair]);

  useEffect(() => {
    if (
      pending !== null &&
      orders !== null &&
      !orders.some((order) => order.id === pending.id && order.orderDigest === pending.orderDigest)
    ) {
      setPending(null);
    }
  }, [orders, pending]);

  const refresh = useCallback(async () => {
    try {
      setBook(await refreshOrderBook());
    } catch {
      // transient; next poll retries
    }
  }, []);

  // Live books arrive independently. Poll only mirrors whose stream or
  // last validated snapshot is unavailable so one healthy stream never
  // suppresses another mirror's recovery.
  useEffect(() => {
    const stream = openBookStream(setBook);
    void refresh();
    const t = setInterval(() => {
      void refreshDisconnectedOrderBooks()
        .then(setBook)
        .catch(() => undefined);
    }, 5000);
    return () => {
      stream.close();
      clearInterval(t);
    };
  }, [refresh]);

  const take = (order: OrderView) => {
    if (!ethAccount || !qrlAccount || order.id === ownOrderId) return;
    setError(null);
    setBusyId(order.id);
    const taker = { takerEthAccount: ethAccount, takerQrlAccount: qrlAccount };
    if (order.makerAuth !== undefined) {
      let recovery: ActiveSwap | null = null;
      void (async () => {
        const routedOrder = routeSignedOrder(order);
        return takeSignedOrder({
          order: routedOrder,
          asset: pair,
          taker,
          signingScheme,
          walletRdns: qrlWalletRdns,
          request: qrlRequest,
          onRecovery: (swap) => {
            recovery = swap;
            saveActiveSwap(swap);
          },
        });
      })()
        .then((swap) => onTaken(swap))
        .catch((err: unknown) => {
          if (recovery !== null) {
            onTaken(recovery);
            return;
          }
          const message = errorMessage(err);
          setError(message);
          if (CAP_ERROR_RE.test(message)) setCapBlocked(true);
          void refresh();
        })
        .finally(() => setBusyId(null));
      return;
    }
    // Take by terms: if this exact row was just sniped, fill the next
    // order at the same terms or better instead of failing. The request
    // carries the active pair's asset so a QRL/USDC take can never fill a
    // QRL/ETH order whose raw amounts happen to satisfy the bounds.
    // Offline-maker rows are excluded from matching, so those go by
    // explicit id.
    const byId = order.makerSeen === false;
    const request = byId
      ? acceptOrder(order.id, taker)
      : takeOrder({
          direction: order.direction,
          asset: pair,
          maxPay: order.toAmount,
          minReceive: order.fromAmount,
          ...taker,
        });
    request
      .then(({ order: accepted, takerToken }) => {
        // Take-by-terms may legitimately fill a different row, but only
        // ever at the terms the user clicked or better. The response is
        // still the untrusted book's word, so re-check it before the
        // amounts are persisted as what this client will escrow and
        // verify against.
        let terms: ReturnType<typeof acceptedOrderTerms>;
        try {
          if (
            (accepted.makerAuth !== undefined && !verifyOrderV1Auth(accepted)) ||
            (order.makerAuth !== undefined && accepted.makerAuth === undefined)
          ) {
            throw new Error("The matched order does not carry a valid maker signature.");
          }
          terms = acceptedOrderTerms(
            order,
            accepted,
            pair,
            byId ? "same-order" : "same-or-better",
            taker,
          );
        } catch (err) {
          // Accept-by-id reserved the displayed id even if a hostile
          // response substituted another one. Take-by-terms legitimately
          // reserves the accepted id.
          const reservedId = byId ? order.id : accepted.id;
          void releaseOrder(reservedId, takerToken).catch(() => undefined);
          throw err;
        }
        const swap: ActiveSwap = {
          role: "taker",
          termsBindingVersion: 1,
          orderId: accepted.id,
          takerToken,
          shareToken: null,
          // Book's word only; the machine treats it as a rendering hint
          // (assign step instead of a lock step) and every fund-moving
          // gate still verifies the escrow on-chain at depth.
          ...(terms.prelocked ? { prelocked: true } : {}),
          acceptedPrelock: terms.prelocked
            ? { hashlock: terms.hashlock, initiatorTimeout: terms.initiatorTimeout }
            : null,
          direction: terms.direction,
          // The asset the taker agreed to is the displayed pair, anchored
          // client-side; on-chain token verification runs against this,
          // never against a book-provided value.
          ethAsset: pair,
          fromAmount: terms.fromAmount,
          toAmount: terms.toAmount,
          makerEthAccount: accepted.makerEthAccount,
          makerQrlAccount: accepted.makerQrlAccount,
          takerEthAccount: ethAccount,
          takerQrlAccount: qrlAccount,
          preimage: null,
          hashlock: null,
          initiatorTimeout: null,
          responderTimeout: null,
          createdAt: Math.floor(Date.now() / 1000),
        };
        saveActiveSwap(swap);
        onTaken(swap);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Failed to take the order";
        setError(message);
        if (CAP_ERROR_RE.test(message)) setCapBlocked(true);
        void refresh();
      })
      .finally(() => setBusyId(null));
  };

  // A request on the QRL chain: the taker's own intent() transaction. The
  // swap record is saved right before the wallet prompt; a decline or a
  // node refusal for want of fee money discards it again.
  const takeFromChain = (view: OrderView) => {
    const target = chainByIdRef.current.get(view.id);
    if (!ethAccount || !qrlAccount || view.id === ownOrderId || target === undefined) return;
    setError(null);
    setBusyId(view.id);
    let saved: ActiveSwap | null = null;
    void takeChainOrder({
      order: target,
      asset: pair,
      taker: { takerEthAccount: ethAccount, takerQrlAccount: qrlAccount },
      handles: {
        browserProvider: null,
        ensureSepolia: () => Promise.resolve(),
        qrlAccount,
        qrlTransport,
        qrlRequest,
        ownAccounts: { qrl: qrlAccount },
        liveQrlAccount,
      },
      reader: registryRpc,
      save: (swap) => {
        saveActiveSwap(swap);
        saved = swap;
      },
      discard: () => {
        saved = null;
        clearActiveSwap();
      },
    })
      .then((swap) => onTaken(swap))
      .catch((err: unknown) => {
        if (saved !== null) {
          onTaken(saved);
          return;
        }
        const message = errorMessage(err);
        setError(INSUFFICIENT_FUNDS_RE.test(message) ? CHAIN_FEE_SHORT : message);
      })
      .finally(() => setBusyId(null));
  };

  const confirmTake = () => {
    if (!pending || pendingMissingPayGas) return;
    const order = pending;
    setPending(null);
    if (takeOnChain) takeFromChain(order);
    else take(order);
  };

  const { asks, bids, maxCum, mid, spreadPct } = useMemo(() => {
    // Orders of other pairs (and of assets this build does not know) are
    // invisible here: unknown symbols match no tab, so they fail closed
    // out of the UI entirely. The caller's own order stays visible (a
    // hidden row reads as "my order vanished") but is marked and never
    // takeable.
    const visible = (orders ?? []).filter((o) => (o.asset ?? "ETH") === pair);
    // QRL is the base: asks are makers SELLING QRL for the quote asset
    // (direction qrl->eth), best = lowest quote price.
    const askRows = cumulate(
      visible
        .filter((o) => o.direction === "qrl->eth")
        .map((o) => toRow(o, asset))
        .sort((a, b) => a.price - b.price),
    );
    // Bids: makers BUYING QRL with the quote asset (direction eth->qrl),
    // best = highest quote price.
    const bidRows = cumulate(
      visible
        .filter((o) => o.direction === "eth->qrl")
        .map((o) => toRow(o, asset))
        .sort((a, b) => b.price - a.price),
    );
    const askScaleRow = askRows[Math.min(askRows.length, DEPTH_SCALE_LEVELS) - 1];
    const bidScaleRow = bidRows[Math.min(bidRows.length, DEPTH_SCALE_LEVELS) - 1];
    const askTop = askScaleRow?.cumUnits ?? 0n;
    const bidTop = bidScaleRow?.cumUnits ?? 0n;
    const bestAsk = askRows[0]?.price;
    const bestBid = bidRows[0]?.price;
    const m =
      bestAsk !== undefined && bestBid !== undefined
        ? (bestAsk + bestBid) / 2
        : (bestAsk ?? bestBid);
    const s =
      bestAsk !== undefined && bestBid !== undefined && m ? ((bestAsk - bestBid) / m) * 100 : null;
    return {
      asks: askRows,
      bids: bidRows,
      maxCum: askTop > bidTop ? askTop : bidTop,
      mid: m,
      spreadPct: s,
    };
  }, [orders, pair, asset]);

  const canTake =
    Boolean(ethAccount && qrlAccount) && !takeDisabled && !capBlocked && busyId === null;
  const bookDownWithChain = mirrorSummary.state === "unavailable" && chainBook.orders.length > 0;
  const pendingSource: OrderSource | null = pending ? (sources.get(pending.id) ?? "book") : null;
  // A request goes on the chain when the book could not take it as the box
  // opened.
  const takeOnChain = pending !== null && pendingPath !== "book";
  const pendingChainOrder = pending === null ? undefined : chainById.get(pending.id);
  const chainIssue =
    takeOnChain && pendingChainOrder !== undefined
      ? chainTakeIssue(pendingChainOrder, Math.floor(Date.now() / 1000))
      : null;
  const chainFeeReady =
    takeOnChain &&
    chainFee?.id === pending.id &&
    chainFee.status === "ready" &&
    chainFee.units !== null
      ? chainFee.units
      : null;
  const chainFeeFailed = takeOnChain && chainFee?.id === pending.id && chainFee.status === "failed";
  // The wallet reserves the fee at its price cap, which can reach about twice
  // the estimate, before the node admits the transaction. An empty wallet is
  // short even when the estimate failed.
  const chainFeeShort =
    takeOnChain &&
    qrlBalance !== null &&
    (chainFeeReady !== null ? qrlBalance < chainFeeReady * 2n : qrlBalance === 0n);

  // Read the request's fee once when the take box opens. The estimate also
  // fails when the order is no longer open on the chain.
  const pendingId = pending?.id ?? null;
  useEffect(() => {
    if (pendingId === null || !takeOnChain) {
      setChainFee(null);
      return undefined;
    }
    const target = chainByIdRef.current.get(pendingId);
    if (target === undefined) {
      setChainFee({ id: pendingId, status: "failed", units: null });
      return undefined;
    }
    let stale = false;
    setChainFee({ id: pendingId, status: "checking", units: null });
    const from = qrlAccountRef.current ?? FEE_ESTIMATE_QRL;
    void (async () => {
      const { data } = buildChainIntent({
        order: target,
        taker: {
          takerEthAccount: ethAccount ?? FEE_ESTIMATE_ETH,
          takerQrlAccount: from,
        },
        releaseSecret: FEE_ESTIMATE_SECRET,
        now: Math.floor(Date.now() / 1000),
      });
      return estimateRegistryCallFee(from, data);
    })()
      .then((units) => {
        if (!stale) setChainFee({ id: pendingId, status: "ready", units });
      })
      .catch(() => {
        if (!stale) setChainFee({ id: pendingId, status: "failed", units: null });
      });
    return () => {
      stale = true;
    };
  }, [pendingId, takeOnChain, ethAccount, qrlAccount]);
  const mirrorStatusText = bookDownWithChain
    ? "Order book not answering."
    : book === null
      ? "Checking order discovery."
      : mirrorSummary.state === "all"
        ? `All mirrors available (${mirrorSummary.available} of ${mirrorSummary.total}).`
        : mirrorSummary.state === "partial"
          ? `Partial order discovery (${mirrorSummary.available} of ${mirrorSummary.total} mirrors available).`
          : mirrorSummary.state === "checking"
            ? "Checking order discovery."
            : "Order discovery unavailable.";

  const Row = ({ row, side }: { row: BookRow; side: "ask" | "bid" }) => {
    const depth = maxCum > 0n ? Math.min(100, Number((row.cumUnits * 1000n) / maxCum) / 10) : 0;
    // Taking an ask buys QRL: the taker sends the quote asset. Taking a
    // bid sells QRL: the taker sends QRL.
    const give = side === "ask" ? asset.symbol : QRL_LEG.display;
    const get = side === "ask" ? QRL_LEG.display : asset.symbol;
    const offline = row.order.makerSeen === false;
    const own = row.order.id === ownOrderId;
    // Selecting a row is harmless (it only opens the banner); wallet
    // and cap gating applies to the Confirm-take button, so the terms
    // stay inspectable and "Edit as my order" stays reachable.
    const selectable = !own && !takeDisabled;
    const rateNote =
      ethUsd !== null
        ? ` · ${fmtPrice(row.price, asset.decimals)} ETH/QRL (${fmtUsdPrice(row.price * ethUsd)})`
        : "";
    return (
      <button
        type="button"
        disabled={!selectable}
        onClick={() => {
          setPending(row.order);
          setPendingPath(
            sources.get(row.order.id) !== "chain"
              ? "book"
              : bookDownWithChain
                ? "chain-down"
                : "chain-unlisted",
          );
        }}
        title={
          own
            ? "Your own order; manage it from your open-order card"
            : `Take: you send ${side === "ask" ? fmtAmount(row.amountUnits, asset.decimals) : fmtAmount(row.totalQrl, 18)} ${give}, receive ${side === "ask" ? fmtAmount(row.totalQrl, 18) : fmtAmount(row.amountUnits, asset.decimals)} ${get}${rateNote} · maker ${shortAddr(row.order.makerEthAccount)}${offline ? " · maker offline right now, the swap may not start" : ""}`
        }
        className={cn(
          "font-numeric relative grid w-full grid-cols-3 items-center gap-2 px-2 py-[5px] text-right text-xs",
          selectable ? "cursor-pointer hover:bg-muted/40" : "cursor-default",
          pending?.id === row.order.id && "bg-muted/40 ring-1 ring-identity-accent/40",
          offline && !own && "opacity-40",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "absolute inset-y-[1px] right-0 rounded-l-sm",
            side === "ask" ? "bg-destructive/10" : "bg-success/10",
          )}
          style={{ width: `${depth}%` }}
        />
        <span
          className={cn("relative text-left", side === "ask" ? "text-red-400" : "text-success")}
        >
          {busyId === row.order.id
            ? "requesting…"
            : showUsd
              ? fmtUsdPrice(row.price * ethUsd)
              : fmtPrice(row.price, asset.decimals)}
          {own ? (
            <span className="ml-1.5 rounded-sm bg-identity-accent/15 px-1 py-px text-[10px] font-medium text-identity-accent">
              yours
            </span>
          ) : null}
          {row.order.prelocked === true ? (
            <span
              className="ml-1.5 rounded-sm bg-success/15 px-1 py-px text-[10px] font-medium text-success"
              title="The maker locked these funds when posting. The app checks that before you commit"
            >
              funded
            </span>
          ) : null}
        </span>
        <span className="relative text-foreground/90">{fmtAmount(row.totalQrl, 18)}</span>
        <span className="relative text-muted-foreground">
          {fmtAmount(row.amountUnits, asset.decimals)}
        </span>
      </button>
    );
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-lg">Order book</CardTitle>
          <div className="space-y-0.5 text-right text-xs">
            <p className="text-muted-foreground">
              {orders === null ? "loading…" : `${asks.length + bids.length} open · QRL/${pair}`}
            </p>
            <p
              role="status"
              aria-live="polite"
              className={cn(
                "flex items-center justify-end gap-1.5",
                book === null || mirrorSummary.state === "checking"
                  ? "text-muted-foreground"
                  : mirrorSummary.state === "all"
                    ? "text-success"
                    : mirrorSummary.state === "partial"
                      ? "text-amber-400"
                      : "text-destructive",
              )}
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
              {mirrorStatusText}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div
            className="inline-flex w-fit gap-0.5 rounded-lg bg-muted p-0.5"
            role="tablist"
            aria-label="trading pair"
          >
            {ETH_ASSET_SYMBOLS.map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={pair === s}
                onClick={() => {
                  setPair(s);
                  setPending(null);
                  setError(null);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  pair === s
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                QRL/{s}
              </button>
            ))}
          </div>
          <div
            className="inline-flex w-fit gap-0.5 rounded-lg bg-muted p-0.5"
            role="group"
            aria-label="Order book side filter"
          >
            {(
              [
                { key: "both", label: "Both" },
                { key: "asks", label: "Asks" },
                { key: "bids", label: "Bids" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                aria-pressed={sideView === opt.key}
                onClick={() => setSideView(opt.key)}
                className={cn(
                  "cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  sideView === opt.key
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-0 px-3 pb-3">
        {capBlocked ? (
          <div className="mx-2 mb-2 rounded-md border border-amber-400/40 bg-amber-400/10 p-2.5 text-xs text-amber-400">
            You have reached the per-visitor take limit (4 swaps at once, 24 per day). Finish or let
            your current swaps expire before taking another.
          </div>
        ) : null}

        {pending ? (
          <div className="mx-2 mb-2 space-y-2 rounded-md border border-identity-accent/40 bg-identity-accent/10 p-3">
            {(() => {
              const t = describeTake(pending, asset);
              return (
                <p className="text-sm">
                  Take this order: send{" "}
                  <span className="font-medium">
                    {t.send} {t.sendAsset}
                  </span>
                  , receive{" "}
                  <span className="font-medium">
                    {t.recv} {t.recvAsset}
                  </span>
                  .
                </p>
              );
            })()}
            <div className="grid grid-cols-1 items-start gap-1 rounded-md border border-border/60 bg-background/30 p-2 text-xs sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-4">
              <span className="text-muted-foreground">Maker identity</span>
              <ChainAddressPair
                ethAddress={pending.makerEthAccount}
                qrlAddress={pending.makerQrlAccount}
                className="justify-items-start sm:justify-items-end"
              />
              <span className="text-muted-foreground">Listed on</span>
              <span className="sm:text-right">{SOURCE_LABEL[pendingSource ?? "book"]}</span>
              {takeOnChain ? (
                <>
                  <span className="text-muted-foreground">Request goes to</span>
                  <span className="sm:text-right">QRL chain</span>
                  <span className="text-muted-foreground">Network fee</span>
                  {chainFeeReady !== null ? (
                    <span className="sm:text-right">
                      about {formatFeeQuanta(chainFeeReady)}
                      <span className="block text-muted-foreground">Quanta</span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground sm:text-right">
                      {chainFeeFailed ? "not available" : "checking…"}
                    </span>
                  )}
                </>
              ) : null}
            </div>
            {pending.prelocked === true && escrow?.id === pending.id ? (
              escrow.status === "checking" ? (
                <p className="text-xs text-muted-foreground">
                  Checking that the maker&apos;s funds are locked…
                </p>
              ) : escrow.issue !== null ? (
                <p className="text-xs text-destructive">
                  The check of the maker&apos;s lock failed: {escrow.issue}. You cannot take this
                  order, because the listing does not match what is locked.
                </p>
              ) : escrow.status === "unverified" ? (
                <p className="text-xs text-amber-400">
                  Could not check the maker&apos;s lock right now. You can still take the order:
                  nothing moves from your side before the app checks it again.
                </p>
              ) : (
                <p className="text-xs text-success">
                  The maker&apos;s funds are locked in the swap contract.
                </p>
              )
            ) : null}
            {takeOnChain ? (
              <p className="text-xs text-success">
                Posted on the QRL chain by the maker&apos;s own account; checked in this browser.
              </p>
            ) : proof?.id === pending.id ? (
              proof.status === "checking" ? (
                <p className="text-xs text-muted-foreground">
                  Checking the maker&apos;s signature…
                </p>
              ) : proof.status === "invalid" ? (
                <p className="text-xs text-destructive">
                  The maker&apos;s signature is invalid or expired. You cannot take this order.
                </p>
              ) : proof.status === "valid" ? (
                <p className="text-xs text-success">
                  The maker&apos;s signature checks out in this browser.
                </p>
              ) : (
                <p className="text-xs text-amber-400">Older order without a maker signature.</p>
              )
            ) : null}
            <p className="text-xs text-muted-foreground">
              {takeOnChain
                ? `${pendingPath === "chain-unlisted" ? "The order book does not list this order" : "The order book is not answering"}, so confirming sends your fill request on the QRL chain. The maker may answer it or may not. The network fee is paid either way. No swap funds move at this step.`
                : pending.makerAuth !== undefined
                  ? "Confirming asks your QRL wallet to sign a short request. The maker picks one request and signs a match before you lock anything. No funds move during either signature."
                  : pending.prelocked === true
                    ? "Confirming reserves this order. The maker then names you as the receiver. It counts toward your daily limit whether or not you complete it."
                    : "Confirming reserves this order and the maker starts locking. It counts toward your daily limit whether or not you complete it."}
            </p>
            {pending.makerAuth !== undefined && signingScheme === null ? (
              <p className="text-xs text-amber-400">
                Connect MyQRLWallet Extension or the MyQRLWallet web wallet for orders with a maker
                signature.
              </p>
            ) : null}
            {chainIssue !== null ? (
              <p className="text-xs text-amber-400">{chainIssue}</p>
            ) : chainFeeFailed && !chainFeeShort ? (
              <p className="text-xs text-amber-400">{CHAIN_FEE_FAILED}</p>
            ) : null}
            {pendingMissingPayGas ? (
              <p data-testid="take-zero-pay-warning" className="text-xs text-amber-400">
                {pendingPayLeg === "qrl"
                  ? `You hold 0 ${QRL_LEG.display}, so you cannot take a bid. To buy ${QRL_LEG.display}, take an ask.`
                  : asset.address === null
                    ? `You hold 0 ${ETH_LEG.display} on ${ETH_LEG.name}. Taking an ask needs ${ETH_LEG.display} to lock your side.`
                    : `You hold 0 ${ETH_LEG.display} on ${ETH_LEG.name}. Taking an ask needs a little ${ETH_LEG.display} for the fee.`}
              </p>
            ) : chainFeeShort ? (
              <p data-testid="take-chain-fee-warning" className="text-xs text-amber-400">
                {CHAIN_FEE_SHORT}
              </p>
            ) : pendingZeroReceiveGas ? (
              <p
                data-testid="take-empty-receive-note"
                className="text-xs leading-relaxed text-identity-accent"
              >
                {pendingReceiveLeg === "qrl"
                  ? `You hold 0 ${QRL_LEG.display} for fees. Makers usually send your payout for you. If yours does not, collect it from a funded account in time.`
                  : `You hold 0 ${ETH_LEG.display} for fees. Makers usually send your payout for you. If yours does not, collect it from a funded account in time.`}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={
                  !canTake ||
                  pendingMissingPayGas ||
                  (pending.prelocked === true &&
                    escrow?.id === pending.id &&
                    escrow.issue !== null) ||
                  (proof?.id === pending.id &&
                    (proof.status === "checking" || proof.status === "invalid")) ||
                  (pending.makerAuth !== undefined && signingScheme === null) ||
                  (takeOnChain &&
                    (pendingChainOrder === undefined ||
                      chainIssue !== null ||
                      chainFeeReady === null ||
                      chainFeeShort))
                }
                onClick={confirmTake}
              >
                {takeOnChain
                  ? "Send request on QRL chain"
                  : pending.makerAuth !== undefined
                    ? "Sign request"
                    : "Confirm take"}
              </Button>
              {onPrefill ? (
                <Button
                  variant="outline"
                  size="sm"
                  title="Load these terms into the post form to tweak and list your own order"
                  onClick={() => {
                    // The viewer's perspective: they would give the
                    // order's toAmount side and want its fromAmount side,
                    // so their own listing is the mirror direction.
                    const sellsAsset = pending.direction === "eth->qrl";
                    onPrefill({
                      direction: sellsAsset ? "qrl->eth" : "eth->qrl",
                      asset: pair,
                      fromAmount: fmtAmount(
                        BigInt(pending.toAmount),
                        sellsAsset ? 18 : asset.decimals,
                      ),
                      toAmount: fmtAmount(
                        BigInt(pending.fromAmount),
                        sellsAsset ? asset.decimals : 18,
                      ),
                    });
                    setPending(null);
                  }}
                >
                  Edit as my order
                </Button>
              ) : null}
              <Button variant="outline" size="sm" onClick={() => setPending(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {bookDownWithChain ? (
          <p className="px-2 pb-2 text-xs text-muted-foreground">
            The order book is not answering, so these orders are read from the QRL chain.
          </p>
        ) : null}

        <div className="grid grid-cols-3 gap-2 px-2 pb-1.5 text-right text-[11px] text-muted-foreground">
          {ethUsd !== null ? (
            <button
              type="button"
              onClick={() => setEthPriceUnit((u) => (u === "usd" ? "eth" : "usd"))}
              title="Switch price column between ~USD and ETH"
              className="w-fit cursor-pointer text-left underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
            >
              {showUsd ? "Price (~USD)" : "Price (ETH)"}
            </button>
          ) : (
            <span className="text-left">Price ({pair})</span>
          )}
          <span>Amount (Quanta)</span>
          <span>Total ({pair})</span>
        </div>

        {book === null ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            Checking configured order book mirrors…
          </p>
        ) : mirrorSummary.state === "checking" ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            Checking configured order book mirrors…
          </p>
        ) : mirrorSummary.available === 0 && !bookDownWithChain ? (
          <div className="space-y-1 px-2 py-3 text-sm">
            <p className="text-destructive">Order discovery unavailable.</p>
            <p className="text-muted-foreground">
              Swaps already started still complete or return funds through their contracts.
            </p>
          </div>
        ) : asks.length === 0 && bids.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            {mirrorSummary.state === "partial"
              ? `No open QRL/${pair} orders found on the available mirrors. Discovery may be incomplete.`
              : `No open QRL/${pair} orders right now. Post one, or check back shortly.`}
          </p>
        ) : (
          <>
            {sideView !== "bids" ? (
              asks.length === 0 ? (
                <p className="px-2 py-2 text-center text-[11px] text-muted-foreground">no asks</p>
              ) : (
                <div
                  data-testid="orderbook-asks-list"
                  className={cn(
                    "flex flex-col-reverse overflow-y-auto overscroll-contain",
                    sideView === "asks" ? "max-h-[28rem]" : "max-h-56",
                  )}
                >
                  {/* best ask renders nearest the spread and stays pinned at the scroll origin */}
                  {asks.map((row) => (
                    <Row key={row.order.id} row={row} side="ask" />
                  ))}
                </div>
              )
            ) : null}

            <div className="my-1 flex items-baseline justify-between border-y border-border/60 bg-muted/40 px-2 py-1.5">
              <span className="font-numeric text-sm font-semibold">
                {mid !== undefined
                  ? showUsd
                    ? fmtUsdPrice(mid * ethUsd)
                    : fmtPrice(mid, asset.decimals)
                  : "-"}
                <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                  {mid !== undefined && showUsd
                    ? `${fmtPrice(mid, asset.decimals)} ETH`
                    : `QRL/${pair} mid`}
                </span>
              </span>
              <span className="text-[11px] text-muted-foreground">
                {spreadPct !== null ? `spread ${spreadPct.toFixed(2)}%` : "one-sided"}
              </span>
            </div>

            {sideView !== "asks" ? (
              bids.length === 0 ? (
                <p className="px-2 py-2 text-center text-[11px] text-muted-foreground">no bids</p>
              ) : (
                <div
                  data-testid="orderbook-bids-list"
                  className={cn(
                    "overflow-y-auto overscroll-contain",
                    sideView === "bids" ? "max-h-[28rem]" : "max-h-56",
                  )}
                >
                  {bids.map((row) => (
                    <Row key={row.order.id} row={row} side="bid" />
                  ))}
                </div>
              )
            ) : null}
          </>
        )}

        <div className="space-y-1 px-2 pt-2">
          <p className="text-[11px] text-muted-foreground">
            <span className="text-red-400">asks</span>: sell QRL for {pair} ·{" "}
            <span className="text-success">bids</span>: buy QRL with {pair} · each row is one
            takeable order
          </p>
          {!ethAccount || !qrlAccount ? (
            <p className="text-xs text-muted-foreground">Connect both wallets to take an order.</p>
          ) : qrlBalance === 0n && (ethBalance === null || ethBalance > 0n) ? (
            <p data-testid="book-empty-qrl-tip" className="text-xs text-identity-accent">
              {asset.address === null
                ? `0 ${QRL_LEG.display} yet? Take an ask above. Makers usually pay the payout fee.`
                : `0 ${QRL_LEG.display} yet? Take an ask above. You pay in ${pair} and need a little ${ETH_LEG.display} for the fee. Makers usually pay the payout fee.`}
            </p>
          ) : null}
          {takeDisabled ? (
            <p className="text-xs text-muted-foreground">
              Finish or cancel your own order before taking another.
            </p>
          ) : null}
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
      </CardContent>
    </Card>
  );
}
