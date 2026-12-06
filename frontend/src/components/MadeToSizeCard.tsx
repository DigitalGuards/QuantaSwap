// The Swap card: one typed amount, one derived amount, priced only by a trusted
// maker's signed quote (contract section 6). With no listed signer or no valid
// quote the slot renders its children untouched, so the page is exactly as
// without the feature.
//
// Usage, in the page: <MadeToSizeSlot {...walletProps}>{leftColumn}</MadeToSizeSlot>

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDownUp } from "lucide-react";
import {
  ETH_ASSETS,
  ETH_LEG,
  MIN_QRL_AMOUNT_WEI,
  QRL_LEG,
  QUOTE_SIGNERS,
  type EthAssetSymbol,
  type QuoteSigner,
} from "@/config";
import { useLegBalance } from "@/hooks/useLegBalance";
import { useQuoteBook } from "@/hooks/useQuoteBook";
import { saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { authenticateOrder, fetchOrderRaw, postSwapRequest } from "@/lib/orderbook";
import { deriveSwapRequestIds, orderSigningSchemeForWallet } from "@/lib/orderSigning";
import {
  deriveCardView,
  fieldDecimals,
  normalizeTyped,
  planOf,
  trimAmount,
  type CardInput,
} from "@/lib/madeToSizeCardView";
import {
  maxAssetUnitsFor,
  quoteLimits,
  type Give,
  type SwapPlan,
  type Typed,
} from "@/lib/madeToSizePricing";
import { quoteFor, type TrustedQuote } from "@/lib/quoteBook";
import { runSwapRequest, type RequestOutcome } from "@/lib/swapRequestFlow";
import { takeSignedOrder } from "@/components/signedOrderFlow";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { Button } from "@/components/UI/Button";
import { Input } from "@/components/UI/Input";
import { errorMessage } from "@/utils/errorMessage";

export interface MadeToSizeWallets {
  ethAccount: string | null;
  qrlAccount: string | null;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  qrlWalletRdns: string | null;
  /** Taking is disabled while the user has an order or swap of their own. */
  takeDisabled: boolean;
  onTaken: (swap: ActiveSwap) => void;
  /** Reports whether the card is asking or taking, so the page can hold other takes. */
  onBusyChange?: (busy: boolean) => void;
}

interface SlotProps extends MadeToSizeWallets {
  children: ReactNode;
  /** The listed signers; the build setting when absent. */
  signers?: readonly QuoteSigner[];
}

const randomNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function MadeToSizeSlot({ children, signers = QUOTE_SIGNERS, ...wallets }: SlotProps) {
  const { book, quotes } = useQuoteBook(signers);
  // One signer speaks for the card: the first listed signer with a live quote.
  const speaking = useMemo(() => {
    for (const signer of signers) {
      const own = quotes.filter((q) => q.signer.id === signer.id);
      if (own.length > 0) return { signer, quotes: own };
    }
    return null;
  }, [signers, quotes]);
  if (signers.length === 0) return <>{children}</>;
  // With a listed signer the children keep one position in the tree whether or
  // not a quote exists, so their state survives the card coming and going. The
  // wrapper lays out as the children alone while there is no card.
  return (
    <div className={"space-y-4"}>
      {speaking === null ? null : (
        <MadeToSizeCard
          {...wallets}
          signer={speaking.signer}
          quotes={speaking.quotes}
          makerNow={(mono) => book.makerNow(speaking.signer.qrl, mono)}
          quoteAgeMs={(mono) => book.quoteAgeMs(speaking.signer.qrl, mono)}
        />
      )}
      {children}
    </div>
  );
}

interface CardProps extends MadeToSizeWallets {
  signer: QuoteSigner;
  quotes: readonly TrustedQuote[];
  makerNow: (monoMs: number) => number | null;
  quoteAgeMs: (monoMs: number) => number | null;
}

const OFFLINE_AFTER_MS = 20_000;

type Status =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "taking" }
  | { kind: "text"; text: string }
  | { kind: "price-changed" };

const coinOf = (leg: "eth" | "qrl"): string => (leg === "eth" ? ETH_LEG.display : QRL_LEG.display);

function MadeToSizeCard({
  ethAccount,
  qrlAccount,
  qrlRequest,
  qrlWalletRdns,
  takeDisabled,
  onTaken,
  onBusyChange,
  signer,
  quotes,
  makerNow,
  quoteAgeMs,
}: CardProps) {
  const assets = useMemo(() => quotes.map((q) => q.verified.quote.asset), [quotes]);
  const [asset, setAsset] = useState<EthAssetSymbol>(assets[0] ?? "ETH");
  const [give, setGive] = useState<Give>("asset");
  const [typed, setTyped] = useState<Typed>("pay");
  const [text, setText] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const busyRef = useRef(false);
  // The newest quotes, for code that runs after an await.
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  // The latest take lock, and the run in flight: a run that outlived its place
  // on the page ends silently, with no prompt, no save and no callback.
  const takeDisabledRef = useRef(takeDisabled);
  takeDisabledRef.current = takeDisabled;
  const runRef = useRef<{ left: boolean } | null>(null);
  useEffect(
    () => () => {
      if (runRef.current !== null) runRef.current.left = true;
    },
    [],
  );

  // The chosen asset stays chosen when its quote goes: the button says so.
  const activeAsset = asset;
  const trusted = quoteFor(quotes, signer.id, activeAsset);
  const input: CardInput = { give, asset: activeAsset, typed, text };
  const view = deriveCardView(input, trusted);
  const plan = planOf(view);
  const assetDecimals = ETH_ASSETS[activeAsset].decimals;

  const payLeg = give === "asset" ? "eth" : "qrl";
  const receiveLeg = give === "asset" ? "qrl" : "eth";
  const ethBalance = useLegBalance("eth", ethAccount);
  const qrlBalance = useLegBalance("qrl", qrlAccount);
  const balanceOf = (leg: "eth" | "qrl") => (leg === "eth" ? ethBalance : qrlBalance);
  const payEmpty = balanceOf(payLeg) === 0n;
  const receiveEmpty = balanceOf(receiveLeg) === 0n;
  const declared = trusted?.verified.quote.sponsoredPayout === true;
  const signingScheme = orderSigningSchemeForWallet(qrlWalletRdns);

  const resetFields = () => {
    setText("");
    setTyped("pay");
    setStatus({ kind: "idle" });
  };
  const changeAsset = (next: EthAssetSymbol) => {
    if (busyRef.current) return;
    setAsset(next);
    resetFields();
  };
  const flip = () => {
    if (busyRef.current) return;
    setGive(give === "asset" ? "qrl" : "asset");
    resetFields();
  };
  const typeInto = (field: Typed, value: string) => {
    if (busyRef.current) return;
    const decimals = fieldDecimals(give, activeAsset);
    const next = normalizeTyped(value, field === "pay" ? decimals.pay : decimals.receive);
    if (next === null) return;
    setTyped(field);
    setText(next);
    setStatus({ kind: "idle" });
  };

  // The chosen asset stays in the picker when its quote is gone, so the user can leave it.
  const pickerAssets = assets.includes(activeAsset) ? assets : [...assets, activeAsset];
  const fmtAsset = (units: bigint) => `${trimAmount(units, assetDecimals)} ${activeAsset}`;
  const busy = status.kind === "asking" || status.kind === "taking";
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  // The first reason the button cannot be pressed, in the order the brief lists.
  const blocked = ((): string | null => {
    if (!ethAccount || !qrlAccount) return "Connect both wallets";
    if (takeDisabled) return "Finish your open order first";
    if (signingScheme === null) return "Use a compatible QRL wallet";
    if (trusted === null) return "Not available right now";
    if (!view.plan.ok) {
      switch (view.plan.reason) {
        case "empty":
          return "Enter an amount";
        case "below-min":
          return `Minimum is ${fmtAsset(view.plan.minAssetUnits)}`;
        case "below-min-qrl":
          return `Minimum is ${trimAmount(MIN_QRL_AMOUNT_WEI, 18)} ${coinOf("qrl")}`;
        case "closed":
          return "Not available right now";
        case "above-max":
          return `Maximum is ${fmtAsset(view.plan.maxAssetUnits)} right now`;
      }
    }
    if (payEmpty) return `${coinOf(payLeg)} needed for the fee`;
    if (receiveEmpty && !declared) return `${coinOf(receiveLeg)} needed to collect your payout`;
    return null;
  })();

  // The status for an outcome that stops before the wallet prompt. After a price
  // change the newest quote already fills the form; the card keeps what the
  // user pays so the notice can say what they now receive.
  const outcomeStatus = (
    outcome: RequestOutcome,
    sent: SwapPlan,
    sentQuote: TrustedQuote,
  ): Status => {
    const label = signer.label;
    const noAnswer: Status = {
      kind: "text",
      text: `${label} did not answer. Nothing was signed and nothing moved.`,
    };
    switch (outcome.kind) {
      case "price-changed": {
        const next = quoteFor(quotesRef.current, signer.id, sent.asset);
        if (next === null || next.verified.quoteDigest === sentQuote.verified.quoteDigest) {
          return { kind: "text", text: `${label} is offline.` };
        }
        setTyped("pay");
        setText(
          trimAmount(
            sent.pay,
            fieldDecimals(sent.direction === "qrl->eth" ? "asset" : "qrl", sent.asset).pay,
          ),
        );
        return { kind: "price-changed" };
      }
      case "offline":
        return { kind: "text", text: `${label} is offline.` };
      case "no-answer":
        return noAnswer;
      case "busy":
        return {
          kind: "text",
          text: outcome.pending
            ? "A request from this network is still waiting. Try again in half a minute."
            : "Too many requests from this network. Try again later.",
        };
      case "book-down":
      case "refused":
        return {
          kind: "text",
          text: "The order book could not take the request. Nothing was signed and nothing moved.",
        };
      case "stopped":
        return { kind: "idle" };
      case "mismatch":
      case "order":
        return { kind: "text", text: "The answer did not match the request. Nothing was signed." };
    }
  };

  const swap = async (snapshot: SwapPlan, quote: TrustedQuote) => {
    if (busyRef.current || !ethAccount || !qrlAccount) return;
    if (signingScheme === null) return;
    busyRef.current = true;
    const run = { left: false };
    runRef.current = run;
    // A run ends silently once the card has left or another take has begun.
    const stop = () => run.left || takeDisabledRef.current;
    setStatus({ kind: "asking" });
    const taker = { takerEthAccount: ethAccount, takerQrlAccount: qrlAccount };
    const clockNow = (): number => {
      const now = makerNow(performance.now());
      if (now === null) throw new Error("no quote clock");
      return now;
    };
    try {
      const outcome = await runSwapRequest(
        {
          post: postSwapRequest,
          fetchOrder: fetchOrderRaw,
          authenticate: authenticateOrder,
          stop,
          makerNow: clockNow,
          mono: () => performance.now(),
          sleep,
          nonce: randomNonce,
          signerFresh: () => (quoteAgeMs(performance.now()) ?? Infinity) < OFFLINE_AFTER_MS,
        },
        {
          plan: snapshot,
          quote: quote.verified,
          taker,
          payout: receiveEmpty && quote.verified.quote.sponsoredPayout ? "sponsored" : "self",
        },
      );
      if (outcome.kind === "stopped" || stop()) {
        if (!run.left) setStatus({ kind: "idle" });
        return;
      }
      if (outcome.kind !== "order") {
        setStatus(outcomeStatus(outcome, snapshot, quote));
        return;
      }
      setStatus({ kind: "taking" });
      const held: { swap: ActiveSwap | null } = { swap: null };
      try {
        const swapRecord = await takeSignedOrder({
          order: outcome.order,
          asset: snapshot.asset,
          taker,
          signingScheme,
          walletRdns: qrlWalletRdns,
          request: qrlRequest,
          now: clockNow(),
          shareToken: deriveSwapRequestIds(outcome.request).shareToken,
          onRecovery: (record) => {
            held.swap = record;
            saveActiveSwap(record);
          },
        });
        onTaken(swapRecord);
      } catch (error) {
        if (held.swap !== null) {
          onTaken(held.swap);
          return;
        }
        if (!run.left) setStatus({ kind: "text", text: errorMessage(error) });
      }
    } finally {
      busyRef.current = false;
    }
  };

  const press = () => {
    if (blocked !== null || plan === null || trusted === null || busy || takeDisabled) return;
    void swap(plan, trusted);
  };

  const payText = typed === "pay" ? text : view.derivedText;
  const receiveText = typed === "receive" ? text : view.derivedText;
  const payUnit = give === "asset" ? activeAsset : QRL_LEG.display;
  const receiveUnit = give === "asset" ? QRL_LEG.display : activeAsset;
  const maxLine =
    trusted === null ? 0n : maxAssetUnitsFor(quoteLimits(trusted.verified.quote), give);
  const priceChanged = status.kind === "price-changed";
  const declaredLine = receiveEmpty && declared;

  return (
    <Card className="surface-ember" data-testid="made-to-size-card">
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">Swap</CardTitle>
        <p className="text-sm text-muted-foreground">{`At ${signer.label}'s price`}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {pickerAssets.length > 1 ? (
          <div className="flex gap-2" role="group" aria-label="Asset">
            {pickerAssets.map((symbol) => (
              <Button
                key={symbol}
                type="button"
                size="sm"
                variant={symbol === activeAsset ? "default" : "outline"}
                aria-pressed={symbol === activeAsset}
                disabled={busy}
                onClick={() => changeAsset(symbol)}
              >
                {symbol}
              </Button>
            ))}
          </div>
        ) : null}
        <label className="block space-y-1 text-sm">
          <span className="text-muted-foreground">You pay</span>
          <div className="flex items-center gap-2">
            <Input
              inputMode="decimal"
              autoComplete="off"
              value={payText}
              disabled={busy}
              onChange={(e) => typeInto("pay", e.target.value)}
              className="font-numeric"
              data-testid="swap-pay"
            />
            <span className="w-14 text-sm text-muted-foreground">{payUnit}</span>
          </div>
        </label>
        <div className="flex justify-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Switch direction"
            disabled={busy}
            onClick={flip}
          >
            <ArrowDownUp className="h-4 w-4" aria-hidden />
          </Button>
        </div>
        <label className="block space-y-1 text-sm">
          <span className="text-muted-foreground">You receive</span>
          <div className="flex items-center gap-2">
            <Input
              inputMode="decimal"
              autoComplete="off"
              value={receiveText}
              disabled={busy}
              onChange={(e) => typeInto("receive", e.target.value)}
              className="font-numeric"
              data-testid="swap-receive"
            />
            <span className="w-14 text-sm text-muted-foreground">{receiveUnit}</span>
          </div>
        </label>
        {trusted === null ? null : (
          <p className="text-xs text-muted-foreground">
            {`Up to ${fmtAsset(maxLine)} per swap right now.`}
          </p>
        )}
        {declaredLine ? (
          <p className="text-xs text-identity-accent">
            {`You hold 0 ${coinOf(receiveLeg)} for fees. ${signer.label} has declared that it sends your payout.`}
          </p>
        ) : null}
        {status.kind === "text" ? (
          <p role="status" className="text-sm text-amber-400">
            {status.text}
          </p>
        ) : null}
        {priceChanged && view.derivedText !== "" ? (
          <p role="status" className="text-sm text-amber-400">
            {`The price changed. You now receive ${view.derivedText} ${receiveUnit}.`}
          </p>
        ) : null}
        <Button
          className="w-full"
          size="lg"
          disabled={blocked !== null || busy || takeDisabled}
          onClick={press}
        >
          {status.kind === "taking"
            ? "Requesting…"
            : busy
              ? `Asking ${signer.label}...`
              : (blocked ??
                (priceChanged && view.derivedText !== "" ? "Swap at the new price" : "Swap"))}
        </Button>
      </CardContent>
    </Card>
  );
}
