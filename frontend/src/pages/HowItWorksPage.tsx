import { Link } from "react-router";
import {
  ArrowLeftRight,
  BookOpen,
  Clock,
  Fuel,
  KeyRound,
  Lock,
  RefreshCcw,
  Repeat,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/UI/Button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { INITIATOR_TIMEOUT_S, RESPONDER_TIMEOUT_S } from "@/config";

const INITIATOR_HOURS = Math.round(INITIATOR_TIMEOUT_S / 3600);
const RESPONDER_HOURS = Math.round(RESPONDER_TIMEOUT_S / 3600);

function Section({
  icon: Icon,
  title,
  children,
  accent = "secondary",
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  children: React.ReactNode;
  accent?: "secondary" | "blue";
}) {
  return (
    <Card
      className={
        accent === "secondary"
          ? "border-l-2 border-l-secondary"
          : "border-l-2 border-l-identity-accent"
      }
    >
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Icon
            className={
              accent === "secondary" ? "h-5 w-5 text-secondary" : "h-5 w-5 text-identity-accent"
            }
          />
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm leading-relaxed text-muted-foreground">
        {children}
      </CardContent>
    </Card>
  );
}

export function HowItWorksPage() {
  return (
    <div className="page-enter mx-auto max-w-3xl space-y-6 py-6">
      <div>
        <h1 className="text-2xl font-bold">How QuantaSwap works</h1>
        <p className="mt-2 text-muted-foreground">
          A plain guide to swapping funds between two networks without handing them to anyone.
        </p>
      </div>

      <Section icon={ArrowLeftRight} title="The problem QuantaSwap solves">
        <p>
          Moving value between Ethereum and QRL normally means a bridge or an exchange holding your
          funds for you. Both are custody: a bridge hack or a frozen account can take your funds.
          QuantaSwap swaps funds directly between the two networks using swap contracts (hashed
          timelock contracts), so no operator ever holds them. Every swap either completes on both
          sides or gives each side its own funds back.
        </p>
      </Section>

      <Section icon={BookOpen} title="Finding the other side: the order book" accent="blue">
        <p>
          Swaps start on the{" "}
          <Link to="/" className="text-identity-accent hover:underline">
            Swap page
          </Link>
          : post an order naming what you give and what you want, or take one someone else posted.
          The order book only introduces the two of you and never holds funds. Both browsers check
          every amount, receiver and deadline on the network before anything is locked. If the order
          book vanished mid-swap, your funds would still complete or come back through the contracts
          alone.
        </p>
        <p>
          Curious how the steps below feel, without waiting for someone else? The{" "}
          <Link to="/sandbox" className="text-identity-accent hover:underline">
            Sandbox
          </Link>{" "}
          lets you play both sides of a swap from one browser and watch every step land on both
          networks.
        </p>
      </Section>

      <Section icon={Lock} title="Step 1: Both sides lock">
        <p>
          Your browser makes a random code and keeps it to itself. Only a fingerprint of the code
          (the hashlock) goes public. You lock your funds in the swap contract on your network, and
          the other side locks theirs on the other network, both under the same fingerprint.
        </p>
        <p>
          Nobody can collect a lock without the code, and each side can take its own funds back
          after a set time. Neither side has to trust the other: both are locked behind the same
          code.
        </p>
      </Section>

      <Section
        icon={KeyRound}
        title="Step 2: When one side collects, the other can too"
        accent="blue"
      >
        <p>
          To collect the funds locked for you, you give the contract the code. It checks the code
          against the fingerprint
          <code className="mx-1 rounded bg-muted px-1 py-0.5 text-xs">sha256(code)</code>
          and pays out. The moment you collect, the code becomes visible on the network.
        </p>
        <p>
          The other side reads that code and uses it to collect their funds on the other network.
          One reveal opens both locks, so the swap is <strong>atomic</strong>: nobody can walk away
          with both sides' funds.
        </p>
      </Section>

      <Section icon={Clock} title="Step 3: Take your funds back if it stalls">
        <p>
          Every lock has a deadline. If a swap does not complete, whoever locked can take their own
          funds back once their deadline passes. The two deadlines are different on purpose: the
          side that locks first waits at least twice as long as the side that locks second (
          {INITIATOR_HOURS}h versus {RESPONDER_HOURS}h in the current demo). That removes any moment
          where a payout and a take-back could both succeed.
        </p>
        <p>
          The outcome is always clean: you get the funds you wanted, or you get your own funds back.
          Never neither, never both.
        </p>
      </Section>

      <Section icon={Fuel} title="Receiving without network fees" accent="blue">
        <p>
          Anyone can send the payout transaction, and the funds can only go to the address chosen
          when they were locked.
        </p>
        <p>
          That means you can receive on a network where you hold nothing for fees when you take an
          order. A maker that runs the reference market maker software usually sends your final
          payout for you as soon as the code is public and pays the fee itself, and human makers can
          submit it for you from the swap screen. The page cannot check that a given maker does
          this. Nobody can redirect the funds, and you can always collect yourself from any funded
          wallet before the time shown on the swap screen.
        </p>
        <p>
          Posting your own order requires a small fee balance on both networks: only the maker holds
          the swap code, so the maker must send the transaction that unlocks the other side.
        </p>
      </Section>

      <Section icon={ShieldCheck} title="Security model">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Fixed contracts.</strong> The swap contracts cannot be changed or paused once
            deployed.
          </li>
          <li>
            <strong>Each code works once.</strong> A fingerprint (hashlock) can be used for one swap
            only, so a revealed code can never be reused on a new swap.
          </li>
          <li>
            <strong>Post-quantum signatures on the QRL side.</strong> QRL signs with Dilithium
            ML-DSA-87, designed to withstand quantum computers. The QRL side of every swap gets that
            protection.
          </li>
          <li>
            <strong>Your code stays in your browser.</strong> It is made and kept there, and it only
            reaches the network when you choose to collect.
          </li>
        </ul>
        <p>
          Like all smart-contract systems, the risk is never zero. QuantaSwap is testnet software
          today, so do not swap value you cannot afford to lose.
        </p>
      </Section>

      <Section icon={RefreshCcw} title="QuantaSwap and MyQRLWallet" accent="blue">
        <p>
          QuantaSwap is built by the team behind{" "}
          <a
            href="https://qrlwallet.com"
            target="_blank"
            rel="noreferrer"
            className="text-identity-accent hover:underline"
          >
            MyQRLWallet
          </a>
          . You pair the QRL leg straight from the MyQRLWallet app, desktop, or web wallet over the
          post-quantum connect bridge, and bring any EIP-6963 wallet such as MetaMask for the
          Ethereum leg. A solver mode, a Phala TEE-attested solver for single-click swaps without
          running both legs yourself, is on the roadmap. Learn more about the wallet at{" "}
          <a
            href="https://myqrlwallet.com"
            target="_blank"
            rel="noreferrer"
            className="text-identity-accent hover:underline"
          >
            myqrlwallet.com
          </a>
          , or explore the chain on{" "}
          <a
            href="https://shorscan.com"
            target="_blank"
            rel="noreferrer"
            className="text-identity-accent hover:underline"
          >
            ShorScan
          </a>
          .
        </p>
      </Section>

      <div className="flex justify-center pt-2 pb-6">
        <Button size="lg" asChild>
          <Link to="/">
            <Repeat className="h-4 w-4" />
            Start a swap
          </Link>
        </Button>
      </div>
    </div>
  );
}
