import { NavLink, Link } from "react-router";
import { Lock, LogOut, Moon, Sun, Wallet } from "lucide-react";
import { Logo } from "@/components/Logo";
import { AddressFingerprint } from "@/components/AddressFingerprint";
import { Button } from "@/components/UI/Button";
import { QRL_LEG, ETH_LEG } from "@/config";
import type { QrlStatus } from "@/hooks/useQrlWallet";
import { hasLegacySwapState } from "@/lib/activeSwap";
import type { Theme } from "@/lib/theme";

const navItems = [
  { to: "/", label: "Swap" },
  { to: "/how-it-works", label: "How it works" },
  { to: "/makers", label: "Makers & takers" },
];

interface WalletSlotProps {
  label: string;
  account: string | null;
  /** Explorer address base URL; the account is appended for the deep link. */
  explorerBase: string;
  explorerName: string;
  pending?: boolean;
  /** The chosen wallet is locked: no account until its unlock. */
  locked?: boolean;
  onConnect: () => void;
  onDisconnect?: (() => void) | undefined;
}

function WalletSlot({
  label,
  account,
  explorerBase,
  explorerName,
  pending,
  locked,
  onConnect,
  onDisconnect,
}: WalletSlotProps) {
  const disconnectButton = onDisconnect ? (
    <Button
      variant="ghost"
      size="sm"
      className="px-2 text-muted-foreground"
      onClick={onDisconnect}
      aria-label={`Disconnect ${label}`}
    >
      <LogOut className="h-4 w-4" />
    </Button>
  ) : null;
  const chainLabel = label.startsWith("QRL") ? "QRL" : "ETH";
  if (account) {
    return (
      <div className="flex items-center gap-1">
        <a
          href={`${explorerBase}${account}`}
          target="_blank"
          rel="noreferrer"
          title={account}
          aria-label={`View ${label} ${account} on ${explorerName}`}
          className="font-data inline-flex min-h-9 items-center gap-2 whitespace-nowrap rounded-md border border-identity-accent/15 bg-identity-accent/[0.04] px-2.5 text-xs text-identity-accent transition-colors hover:border-identity-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span className="font-sans text-[10px] font-semibold tracking-wide xl:hidden">
            {chainLabel}
          </span>
          <AddressFingerprint address={account} className="hidden xl:inline" />
        </a>
        {disconnectButton}
      </div>
    );
  }
  if (locked) {
    return (
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          onClick={onConnect}
          aria-label={`${label} locked. Choose a wallet`}
        >
          <Lock className="h-4 w-4" />
          <span className="md:hidden">{chainLabel}</span>
          <span className="hidden whitespace-nowrap md:inline">{label} locked</span>
        </Button>
        {disconnectButton}
      </div>
    );
  }
  return (
    <Button size="sm" disabled={pending} onClick={onConnect} aria-label={`Connect ${label}`}>
      <Wallet className="h-4 w-4" />
      <span>{pending ? "Pairing…" : label}</span>
    </Button>
  );
}

interface Props {
  ethAccount: string | null;
  ethPending?: boolean;
  onConnectEth: () => void;
  onDisconnectEth: () => void;
  qrlAccount: string | null;
  qrlStatus: QrlStatus;
  onConnectQrl: () => void;
  onDisconnectQrl: () => void;
  theme?: Theme;
  onToggleTheme?: () => void;
}

export function Header(props: Props) {
  const isDark = props.theme === "dark";
  return (
    <header className="sticky top-0 z-20 border-b border-border bg-card/90 backdrop-blur">
      <div className="mx-auto flex min-h-14 max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-3 px-4 py-2.5 sm:flex-nowrap sm:py-0">
        <div className="flex items-center gap-6">
          <Link to="/" aria-label="QuantaSwap home">
            <Logo className="[&>span]:hidden sm:[&>span]:inline" />
          </Link>
          <nav aria-label="Main navigation" className="hidden items-center gap-1 lg:flex">
            {navItems.map((item) => (
              <NavLink key={item.to} to={item.to} end className="header-nav-link">
                {item.label}
              </NavLink>
            ))}
          </nav>
        </div>
        <span className="text-xs font-medium text-muted-foreground sm:hidden">RC1 Testnet</span>
        <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
          <span className="mr-1 hidden text-xs font-medium text-muted-foreground sm:inline">
            RC1 Testnet
          </span>
          <WalletSlot
            label="ETH wallet"
            account={props.ethAccount}
            explorerBase={ETH_LEG.explorerAddress}
            explorerName="Etherscan"
            pending={props.ethPending ?? false}
            onConnect={props.onConnectEth}
            onDisconnect={props.ethAccount ? props.onDisconnectEth : undefined}
          />
          <WalletSlot
            label="QRL wallet"
            account={props.qrlAccount}
            explorerBase={QRL_LEG.explorerAddress}
            explorerName="ShorScan"
            pending={props.qrlStatus === "pairing"}
            locked={props.qrlStatus === "locked"}
            onConnect={props.onConnectQrl}
            onDisconnect={
              props.qrlAccount || props.qrlStatus === "locked" ? props.onDisconnectQrl : undefined
            }
          />
          {props.onToggleTheme ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 w-9 shrink-0 px-0 text-muted-foreground hover:text-foreground"
              onClick={props.onToggleTheme}
              aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
              title={isDark ? "Switch to light mode" : "Switch to dark mode"}
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
          ) : null}
        </div>
      </div>
      {/* Mobile nav */}
      <nav
        aria-label="Mobile navigation"
        className="flex items-center justify-around border-t border-border px-2 py-1 lg:hidden"
      >
        {navItems.map((item) => (
          <NavLink key={item.to} to={item.to} end className="header-nav-link">
            {item.label}
          </NavLink>
        ))}
      </nav>
      {hasLegacySwapState() && (
        <p role="status" className="mx-auto max-w-5xl px-4 py-2 text-xs text-muted-foreground">
          Previous testnet swap records are preserved on this device. V3 uses a separate deployment.
          Keep your old recovery records until every earlier swap has settled.
        </p>
      )}
    </header>
  );
}
