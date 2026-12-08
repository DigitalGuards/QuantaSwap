import type { SpotPrices, SpotQuote } from "@/hooks/useSpotPrices";
import { cn } from "@/utils/cn";

function formatUsd(usd: number): string {
  const fractionDigits = usd >= 100 ? 2 : usd >= 1 ? 2 : 4;
  return `$${new Intl.NumberFormat("en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(usd)}`;
}

function formatChange(pct: number): string {
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function SpotChip({
  symbol,
  quote,
  title,
  icon,
  badgeClass,
}: {
  symbol: string;
  quote: SpotQuote;
  title: string;
  icon: React.ReactNode;
  badgeClass: string;
}) {
  return (
    <div
      title={title}
      className="surface-glass inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs"
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full",
          badgeClass,
        )}
      >
        {icon}
      </span>
      <span className="font-semibold text-foreground">{symbol}</span>
      <span className="font-numeric font-medium text-muted-foreground">{formatUsd(quote.usd)}</span>
      {quote.change24hPct !== null ? (
        <span
          className={cn(
            "font-numeric rounded px-1.5 py-0.5 text-[11px] font-semibold",
            quote.change24hPct >= 0
              ? "bg-success/15 text-success"
              : "bg-destructive/15 text-red-400",
          )}
        >
          {formatChange(quote.change24hPct)}
        </span>
      ) : null}
    </div>
  );
}

export function SpotPriceStrip({ prices }: { prices: SpotPrices | null }) {
  if (prices === null || (prices.qrl === null && prices.eth === null)) return null;

  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Reference spot prices">
      {prices.qrl !== null ? (
        <SpotChip
          symbol="QRL"
          quote={prices.qrl}
          title="Reference QRL USD price (ShorScan)"
          badgeClass="bg-primary/15 text-primary"
          icon={
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
            >
              <path d="M12 3a7 7 0 1 0 5.3 11.6L20 18" />
              <circle cx="12" cy="10" r="2.2" fill="currentColor" stroke="none" />
            </svg>
          }
        />
      ) : null}
      {prices.eth !== null ? (
        <SpotChip
          symbol="ETH"
          quote={prices.eth}
          title="Reference ETH USD price"
          badgeClass="bg-indigo-500/15 text-indigo-600 dark:text-indigo-300"
          icon={
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2L5.5 12.2 12 16l6.5-3.8L12 2zm0 16.2L5.5 14.3 12 22l6.5-7.7L12 18.2z" />
            </svg>
          }
        />
      ) : null}
    </div>
  );
}
