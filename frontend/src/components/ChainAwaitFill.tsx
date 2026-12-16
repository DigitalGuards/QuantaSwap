import { useEffect, useRef, useState } from "react";
import { formatUnits } from "ethers";
import { ETH_ASSETS, QRL_LEG } from "@/config";
import { saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { REGISTRY_POLL_MS, registryRpc } from "@/lib/chainBook";
import { ChainAnswerReader } from "@/lib/chainTake";
import { shortAddr } from "@/lib/htlc";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { Button } from "@/components/UI/Button";

interface Props {
  swap: ActiveSwap;
  onReady: (swap: ActiveSwap) => void;
  onAbort: (reason: string | null) => void;
}

/** Taker-side waiting room for a request sent on the QRL chain. The maker's
 *  answer is read from the order registry on the QRL chain. Nothing is
 *  locked on either chain yet, so leaving is always safe. */
export function ChainAwaitFill({ swap, onReady, onAbort }: Props) {
  const [error, setError] = useState<string | null>(null);
  // The callbacks change on every render of the page; the reader and its
  // cursor must not.
  const handlers = useRef({ onReady, onAbort });
  handlers.current = { onReady, onAbort };

  useEffect(() => {
    const reader = new ChainAnswerReader(swap, registryRpc.rpc, registryRpc.ensureIdentity);
    let stop = false;
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const answer = await reader.poll();
        if (stop) return;
        setError(null);
        if (answer.kind === "ready") {
          saveActiveSwap(answer.swap);
          handlers.current.onReady(answer.swap);
        } else if (answer.kind === "abort") {
          handlers.current.onAbort(answer.reason);
        }
      } catch {
        if (!stop) setError("The QRL chain could not be read just now. This page tries again.");
      } finally {
        busy = false;
      }
    };
    void poll();
    const t = setInterval(() => void poll(), REGISTRY_POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [swap]);

  // The taker sends the responder leg (toAmount) and receives the initiator
  // leg (fromAmount).
  const asset = ETH_ASSETS[swap.ethAsset];
  const sellsAsset = swap.direction === "eth->qrl";
  const send = {
    amount: formatUnits(BigInt(swap.toAmount), sellsAsset ? 18 : asset.decimals),
    symbol: sellsAsset ? QRL_LEG.display : asset.symbol,
  };
  const recv = {
    amount: formatUnits(BigInt(swap.fromAmount), sellsAsset ? asset.decimals : 18),
    symbol: sellsAsset ? asset.symbol : QRL_LEG.display,
  };
  const txHash = swap.chainTake?.txHash;

  return (
    <Card className="surface-ember">
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">Request sent on QRL chain</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          You send{" "}
          <span className="font-numeric font-medium">
            {send.amount} {send.symbol}
          </span>{" "}
          and receive{" "}
          <span className="font-numeric font-medium">
            {recv.amount} {recv.symbol}
          </span>
          .
        </p>
        <p className="text-sm text-muted-foreground">
          Waiting for the maker to answer your request on the QRL chain. Before you can lock
          anything, this browser checks the maker&apos;s answer, your request and the deadlines.
        </p>
        {txHash !== undefined ? (
          <p className="text-xs text-muted-foreground">
            Request transaction{" "}
            <a
              href={`${QRL_LEG.explorerTx}${txHash}`}
              target="_blank"
              rel="noreferrer"
              className="font-data text-identity-accent hover:underline"
            >
              {shortAddr(txHash)}
            </a>
          </p>
        ) : null}
        {error ? <p className="text-sm text-amber-400">{error}</p> : null}
        <Button variant="outline" size="sm" onClick={() => onAbort(null)}>
          Leave
        </Button>
        <p className="text-xs text-muted-foreground">
          Leaving ends this match for good. The maker can post a new order.
        </p>
      </CardContent>
    </Card>
  );
}
