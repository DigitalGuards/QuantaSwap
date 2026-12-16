import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import type { useEthWallet } from "@/hooks/useEthWallet";
import type { useQrlWallet } from "@/hooks/useQrlWallet";
import { loadMyOrder, type ActiveSwap, type MyOrderRef } from "@/lib/activeSwap";
import { releaseTake } from "@/lib/orderbook";
import { noteTakeReleased } from "@/lib/madeToSizeMemo";
import { PostOrderCard, type OrderDraft } from "@/components/PostOrderCard";
import { MyOrderCard } from "@/components/MyOrderCard";
import { OrderBookPanel } from "@/components/OrderBookPanel";
import { AwaitHashlock } from "@/components/AwaitHashlock";
import { ChainAwaitFill } from "@/components/ChainAwaitFill";
import { markFreshSwap } from "@/lib/freshSwaps";
import { SpotPriceStrip } from "@/components/SpotPriceStrip";
import { useSpotPrices } from "@/hooks/useSpotPrices";

interface Props {
  eth: ReturnType<typeof useEthWallet>;
  qrl: ReturnType<typeof useQrlWallet>;
  swap: ActiveSwap | null;
  setSwap: (swap: ActiveSwap | null) => void;
}

export function SwapPage({ eth, qrl, swap, setSwap }: Props) {
  const [myOrder, setMyOrder] = useState<MyOrderRef | null>(() => loadMyOrder());
  const [notice, setNotice] = useState<string | null>(null);
  // A swap at the maker's price is asking or taking: no other take may start meanwhile.
  const [cardBusy, setCardBusy] = useState(false);
  // "Edit as my order" hand-off from the book to the post form.
  const [prefill, setPrefill] = useState<OrderDraft | null>(null);
  const spotPrices = useSpotPrices();
  const navigate = useNavigate();

  // An active swap's canonical URL is /swap/<hashlock>: bookmarkable,
  // shareable, and recorded in browser history. The interactive flow (and
  // the maker announce-reconcile) lives on that route now; only a taker
  // still waiting for the maker's hashlock stays here, since there is no
  // hash to link yet.
  if (swap && swap.hashlock) {
    return <Navigate to={`/swap/${swap.hashlock}`} replace />;
  }

  return (
    <div className="page-enter space-y-4 py-4 pb-12 sm:space-y-5 sm:py-5">
      <section className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="space-y-1">
          <h1 className="text-3xl font-bold tracking-tight">
            Atomic swaps for <span className="text-primary">QRL</span>
          </h1>
          <p className="max-w-xl text-sm text-muted-foreground sm:text-base">
            Swap between Ethereum and QRL directly from your own wallets.
          </p>
        </div>
        <SpotPriceStrip prices={spotPrices} />
      </section>

      <section className={swap ? "mx-auto max-w-md" : "mx-auto max-w-md lg:max-w-5xl"}>
        {eth.error || notice ? (
          <div className="mb-4 space-y-4">
            {eth.error ? <p className="text-sm text-destructive">{eth.error}</p> : null}
            {notice ? (
              <p className="rounded-md border border-border/60 bg-muted/20 p-3 text-sm text-muted-foreground">
                {notice}
              </p>
            ) : null}
          </div>
        ) : null}

        {swap ? (
          <div className="space-y-4">
            {swap.role === "taker" && swap.chainTake !== undefined ? (
              <ChainAwaitFill
                swap={swap}
                onReady={(updated) => {
                  setNotice(null);
                  markFreshSwap(updated.hashlock);
                  setSwap(updated);
                  if (updated.hashlock) void navigate(`/swap/${updated.hashlock}`);
                }}
                onAbort={(reason) => {
                  setNotice(reason);
                  setSwap(null);
                }}
              />
            ) : swap.role === "taker" ? (
              <AwaitHashlock
                swap={swap}
                onReady={(updated) => {
                  setNotice(null);
                  markFreshSwap(updated.hashlock);
                  setSwap(updated);
                  if (updated.hashlock) void navigate(`/swap/${updated.hashlock}`);
                }}
                onAbort={(reason) => {
                  // Leaving before the maker's answer: a made-to-size take
                  // released here pauses new requests from this wallet.
                  if (swap.orderId !== null) noteTakeReleased(swap.orderId);
                  releaseTake(swap);
                  setNotice(reason);
                  setSwap(null);
                }}
              />
            ) : null}
          </div>
        ) : (
          <div className="space-y-4 lg:grid lg:grid-cols-2 lg:items-start lg:gap-5 lg:space-y-0">
            {myOrder ? (
              <MyOrderCard
                myOrder={myOrder}
                ethAccount={eth.account}
                qrlAccount={qrl.account}
                browserProvider={eth.browserProvider}
                ensureSepolia={eth.ensureSepolia}
                qrlRequest={qrl.request}
                qrlTransport={qrl.kind}
                qrlWalletRdns={qrl.rdns}
                onMatched={(matched) => {
                  setMyOrder(null);
                  markFreshSwap(matched.hashlock);
                  setSwap(matched);
                  if (matched.hashlock) void navigate(`/swap/${matched.hashlock}`);
                }}
                onClosed={() => setMyOrder(null)}
              />
            ) : (
              <PostOrderCard
                ethAccount={eth.account}
                qrlAccount={qrl.account}
                browserProvider={eth.browserProvider}
                ensureSepolia={eth.ensureSepolia}
                qrlRequest={qrl.request}
                qrlTransport={qrl.kind}
                qrlWalletRdns={qrl.rdns}
                prefill={prefill}
                spotPrices={spotPrices}
                onPosted={setMyOrder}
                onTaken={(taken) => {
                  setNotice(null);
                  markFreshSwap(taken.hashlock);
                  setSwap(taken);
                }}
                onBusyChange={setCardBusy}
              />
            )}
            <div className="space-y-4">
              <OrderBookPanel
                ethAccount={eth.account}
                qrlAccount={qrl.account}
                qrlRequest={qrl.request}
                qrlWalletRdns={qrl.rdns}
                qrlTransport={qrl.kind}
                ownOrderId={myOrder?.id ?? null}
                takeDisabled={Boolean(myOrder) || cardBusy}
                onTaken={(taken) => {
                  setNotice(null);
                  markFreshSwap(taken.hashlock);
                  setSwap(taken);
                }}
                onPrefill={setPrefill}
                spotPrices={spotPrices}
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
