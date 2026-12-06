import { useEffect, useMemo, useRef, useState } from "react";
import type { QuoteSigner } from "@/config";
import { listQuotes } from "@/lib/orderbook";
import { OrderGoneError } from "@/lib/orderbookClient";
import { QuoteBook, type TrustedQuote } from "@/lib/quoteBook";

export const QUOTE_POLL_MS = 5_000;
const EXPIRY_TICK_MS = 1_000;

export interface QuoteBookState {
  book: QuoteBook;
  quotes: readonly TrustedQuote[];
}

/**
 * Reads the primary book's quotes every 5 s and keeps the ones that verify,
 * come from a listed signer and are unexpired by the signer's own clock. With
 * no listed signer it does nothing at all. A 404 clears every quote, so an
 * older book shows no card.
 */
export function useQuoteBook(signers: readonly QuoteSigner[]): QuoteBookState {
  const book = useMemo(() => new QuoteBook(signers), [signers]);
  const [tick, setTick] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    if (signers.length === 0) return undefined;
    const poll = async () => {
      try {
        const raw = await listQuotes();
        if (!alive.current) return;
        book.ingest(raw, performance.now());
      } catch (error) {
        if (!alive.current) return;
        if (error instanceof OrderGoneError) book.clear();
      }
      setTick((n) => n + 1);
    };
    void poll();
    const pollTimer = setInterval(() => void poll(), QUOTE_POLL_MS);
    const expiryTimer = setInterval(() => setTick((n) => n + 1), EXPIRY_TICK_MS);
    return () => {
      alive.current = false;
      clearInterval(pollTimer);
      clearInterval(expiryTimer);
    };
  }, [book, signers]);

  // The tick is the dependency: the clock moves on without a new answer.
  const quotes = useMemo(() => book.live(performance.now()), [book, tick]);
  return { book, quotes };
}
