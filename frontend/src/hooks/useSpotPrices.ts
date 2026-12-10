import { useEffect, useState } from "react";
import { ORDERBOOK_API } from "@/config";
import { isRecord } from "@/utils/guards";

export interface SpotQuote {
  usd: number;
  change24hPct: number | null;
  updatedAtS: number;
}

export interface SpotPrices {
  qrl: SpotQuote | null;
  eth: SpotQuote | null;
}

const POLL_MS = 60_000;

function parseQuote(value: unknown): SpotQuote | null {
  if (!isRecord(value)) return null;
  const usd = value.usd;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return null;
  const rawChange = value.change24hPct;
  const change24hPct =
    typeof rawChange === "number" && Number.isFinite(rawChange) ? rawChange : null;
  const rawUpdated = value.updatedAtS;
  const updatedAtS = typeof rawUpdated === "number" && Number.isFinite(rawUpdated) ? rawUpdated : 0;
  return { usd, change24hPct, updatedAtS };
}

export function parseSpotPrices(body: unknown): SpotPrices | null {
  if (!isRecord(body)) return null;
  const qrl = parseQuote(body.qrl);
  const eth = parseQuote(body.eth);
  if (qrl === null && eth === null) return null;
  return { qrl, eth };
}

export function useSpotPrices(): SpotPrices | null {
  const [prices, setPrices] = useState<SpotPrices | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      void fetch(`${ORDERBOOK_API}/prices`, { headers: { Accept: "application/json" } })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: unknown) => {
          if (!active) return;
          const parsed = parseSpotPrices(body);
          if (parsed !== null) setPrices(parsed);
        })
        .catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return prices;
}
