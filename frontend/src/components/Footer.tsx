import { Link } from "react-router";
import { GITHUB_URL, LEGACY_RELEASE_PATH } from "@/config";

export function Footer() {
  return (
    <footer className="mt-auto border-t border-border bg-card/90">
      <div className="mx-auto flex max-w-5xl flex-col items-center justify-between gap-3 px-4 py-6 text-xs text-muted-foreground sm:flex-row">
        <span>QuantaSwap: trustless atomic swaps between ETH and QRL 2.0</span>
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-3">
          <a
            href="https://myqrlwallet.com"
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground"
          >
            MyQRLWallet
          </a>
          <a
            href="https://quantapool.com"
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground"
          >
            QuantaPool
          </a>
          <a
            href="https://shorscan.com"
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground"
          >
            Explorer
          </a>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="hover:text-foreground">
            GitHub
          </a>
          <Link to="/legal" className="hover:text-foreground">
            Legal
          </Link>
          {LEGACY_RELEASE_PATH === "" ? null : (
            // Swap records are namespaced on the HTLC addresses they were
            // created against, so a swap started before the HTLCv3 cutover is
            // recovered in the release that created it.
            <a href={LEGACY_RELEASE_PATH} className="hover:text-foreground">
              Funds locked before the contract update? Open the previous release
            </a>
          )}
        </div>
      </div>
    </footer>
  );
}
