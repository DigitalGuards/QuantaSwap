import { Link } from "react-router";
import { ArrowRightLeft, Package, Store } from "lucide-react";
import { PageSection as Section } from "@/components/PageSection";

const REPO = "https://github.com/DigitalGuards/QuantaSwap";
const DOCS = `${REPO}/blob/main`;

export const MAKER_LINKS = {
  takerGuide: `${DOCS}/docs/TAKERS.md`,
  lpKit: `${DOCS}/marketmaker/README.md`,
  liquidityGuide: `${DOCS}/docs/LIQUIDITY_PROVIDERS.md`,
  mirrorGuide: `${DOCS}/docs/MIRROR_OPERATORS.md`,
  orderbookApi: `${DOCS}/docs/ORDERBOOK_API.md`,
  releases: `${REPO}/releases`,
  faucet: "https://shorscan.com/faucet",
} as const;

const PACKAGES = [
  {
    name: "LP kit",
    runs: "the market maker and the scripted taker.",
    image: "ghcr.io/digitalguards/quantaswap-marketmaker",
  },
  {
    name: "Order book",
    runs: "your own copy of the order book, called a mirror. It never holds funds or keys.",
    image: "ghcr.io/digitalguards/quantaswap-orderbook",
  },
] as const;

function Ext({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-identity-accent hover:underline"
    >
      {children}
    </a>
  );
}

function Lead({ children }: { children: React.ReactNode }) {
  return <strong className="font-semibold text-foreground">{children}</strong>;
}

export function MakersPage() {
  return (
    <div className="page-enter mx-auto max-w-3xl space-y-6 py-6">
      <div>
        <h1 className="text-2xl font-bold">Makers and takers</h1>
        <p className="mt-2 text-muted-foreground">
          Every swap pairs a maker, who posts an order, with a taker, who takes it. Anyone can be
          either, in the browser or with the open-source tools below. Everything runs on test
          networks, so use test funds only.
        </p>
      </div>

      <Section icon={ArrowRightLeft} title="Take an order">
        <p>
          <Lead>In the browser:</Lead> pick an order in the order book on the{" "}
          <Link to="/" className="text-identity-accent hover:underline">
            Swap page
          </Link>
          , connect an Ethereum wallet and MyQRLWallet, and follow the steps.
        </p>
        <p>
          <Lead>From a script:</Lead> the taker in the LP kit lists, checks and takes orders without
          a browser, for bots and arbitrage.
        </p>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <Ext href={MAKER_LINKS.takerGuide}>Taker guide</Ext>
        </p>
      </Section>

      <Section icon={Store} title="Become a maker" accent="blue">
        <p>
          <Lead>In the browser:</Lead> choose Post order on the Swap page and fill in your order.
          You need a small fee balance on both networks. Your order stays in the book while the Swap
          page stays open in that tab; about 90 seconds after you leave it, the book dims it.
        </p>
        <p>
          <Lead>Always online:</Lead> the LP kit runs the market maker that keeps the book stocked
          today. It posts a price ladder, answers takers, and locks, claims and refunds by itself,
          with your keys on your own machine. You need a computer that stays online with Docker, and
          test funds on both networks: Sepolia ETH from any Sepolia faucet, test Quanta from the{" "}
          <Ext href={MAKER_LINKS.faucet}>ShorScan faucet</Ext>.
        </p>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <Ext href={MAKER_LINKS.lpKit}>LP kit guide</Ext>
          <Ext href={MAKER_LINKS.liquidityGuide}>Providing liquidity</Ext>
        </p>
      </Section>

      <Section icon={Package} title="Packages">
        <div className="divide-y divide-border border-y border-border">
          {PACKAGES.map((pkg) => (
            <div key={pkg.name} className="space-y-1 py-3">
              <p>
                <span className="font-medium text-foreground">{pkg.name}:</span> {pkg.runs}
              </p>
              <code className="block break-all font-mono text-xs text-foreground">{pkg.image}</code>
            </div>
          ))}
        </div>
        <p>
          Each release lists its image digest and the command that checks its signature before you
          run it.
        </p>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <Ext href={MAKER_LINKS.releases}>All releases</Ext>
          <Ext href={MAKER_LINKS.mirrorGuide}>Mirror operator guide</Ext>
          <Ext href={MAKER_LINKS.orderbookApi}>Order book API</Ext>
        </p>
      </Section>
    </div>
  );
}
