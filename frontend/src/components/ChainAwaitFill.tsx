import { useEffect, useRef, useState } from "react";
import { formatUnits } from "ethers";
import { ETH_ASSETS, QRL_LEG } from "@/config";
import { saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { REGISTRY_POLL_MS, registryRpc } from "@/lib/chainBook";
import { CHAIN_ANSWER_BACKSTOP_S, CHAIN_ANSWER_GRACE_S, ChainAnswerReader } from "@/lib/chainTake";
import { shortAddr } from "@/lib/htlc";
import { REGISTRY_TERM_LIMITS } from "@/lib/registry-payload";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { Button } from "@/components/UI/Button";

interface Props {
  swap: ActiveSwap;
  onReady: (swap: ActiveSwap) => void;
  onAbort: (reason: string | null) => void;
}

/** Seconds as m:ss. */
const clock = (seconds: number): string => {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Taker-side waiting room for a request sent on the QRL chain. The maker's
 *  answer is read from the order registry on the QRL chain. A maker that
 *  fills the request locks its leg for this taker right away, so the taker
 *  cannot leave while an answer can still come: once the chain shows no
 *  answer past the request's expiry and the answer grace, the reader ends
 *  the request itself. Leave opens only for a chain that stays unreadable,
 *  once no fill of this request could still be locked against. */
export function ChainAwaitFill({ swap, onReady, onAbort }: Props) {
  const [error, setError] = useState<string | null>(null);
  const expiresAt = swap.chainTake?.intentExpiresAt;
  // The reader waits for the maker's answer until the chain is past this.
  const answerEndsAt = expiresAt === undefined ? 0 : expiresAt + CHAIN_ANSWER_GRACE_S;
  // On a readable chain the reader gives up by this point at the latest.
  const readerGivesUpAt = expiresAt === undefined ? 0 : expiresAt + CHAIN_ANSWER_BACKSTOP_S;
  // Any fill of this request is issued before the request expires and must
  // be locked against before its respondBy, at most 900 s later. Past that,
  // leaving strands nothing that staying could save, so Leave opens even
  // when the chain cannot be read.
  const latestLeaveAt =
    expiresAt === undefined ? 0 : expiresAt + REGISTRY_TERM_LIMITS.maxFillResponseS;
  const [nowS, setNowS] = useState(() => Math.floor(Date.now() / 1000));
  const canLeave = nowS >= latestLeaveAt;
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

  useEffect(() => {
    if (canLeave) return undefined;
    const t = setInterval(() => setNowS(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [canLeave]);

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
        <Button
          variant="outline"
          size="sm"
          disabled={!canLeave}
          onClick={() => {
            if (canLeave) onAbort(null);
          }}
        >
          Leave
        </Button>
        <p className="text-xs text-muted-foreground">
          {canLeave
            ? "Leaving ends this match for good. The maker can post a new order."
            : nowS < answerEndsAt
              ? `This page waits ${clock(answerEndsAt - nowS)} more for the maker's answer. An answer locks the maker's funds for you, so you cannot leave yet. If none comes, this page ends the request after checking the QRL chain.`
              : error !== null
                ? `You cannot leave until this page has checked the QRL chain for the maker's answer. If the chain stays unreadable, you can leave in ${clock(latestLeaveAt - nowS)}.`
                : `Checking the QRL chain for the maker's answer. If there is none, this page ends the request by itself, at the latest in about ${clock(readerGivesUpAt - nowS)}.`}
        </p>
      </CardContent>
    </Card>
  );
}
