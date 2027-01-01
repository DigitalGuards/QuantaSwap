import { useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { ROUTER_BASENAME } from "@/config";
import { useEthWallet } from "@/hooks/useEthWallet";
import { useQrlWallet } from "@/hooks/useQrlWallet";
import { clearActiveSwap, loadActiveSwap, saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { useTheme } from "@/lib/theme";
import { Header } from "@/components/Header";
import { RouteMeta } from "@/components/RouteMeta";
import { Footer } from "@/components/Footer";
import { PairingModal } from "@/components/PairingModal";
import { WalletPickerModal } from "@/components/WalletPickerModal";
import { EthWalletPickerModal } from "@/components/EthWalletPickerModal";
import { SwapPage } from "@/pages/SwapPage";
import { HowItWorksPage } from "@/pages/HowItWorksPage";
import { MakersPage } from "@/pages/MakersPage";
import { LegalPage } from "@/pages/LegalPage";
import { SwapStatusPage } from "@/pages/SwapStatusPage";
import { PrivateOrderPage } from "@/pages/PrivateOrderPage";
import { ApprovalHint } from "@/components/ApprovalHint";

export default function App() {
  const eth = useEthWallet();
  const qrl = useQrlWallet();
  const { theme, toggleTheme } = useTheme();
  const developmentDeployment =
    typeof window !== "undefined" && window.location.hostname === "dev.quantaswap.io";

  // One active swap at a time, persisted across refreshes (the preimage lives inside it).
  const [swap, setSwapState] = useState<ActiveSwap | null>(() => loadActiveSwap());
  const setSwap = (next: ActiveSwap | null) => {
    if (next) saveActiveSwap(next);
    else clearActiveSwap();
    setSwapState(next);
  };

  return (
    <BrowserRouter basename={ROUTER_BASENAME}>
      <RouteMeta />
      <Header
        ethAccount={eth.account}
        ethPending={eth.pendingId !== null}
        onConnectEth={eth.openPicker}
        onDisconnectEth={() => void eth.disconnect()}
        qrlAccount={qrl.account}
        qrlStatus={qrl.status}
        onConnectQrl={qrl.connect}
        onDisconnectQrl={() => void qrl.disconnect()}
        theme={theme}
        onToggleTheme={toggleTheme}
      />

      {/* The wallet a request is waiting for, named where the user is
          looking. One place for every wallet request on the site: a prompt
          can sit unseen behind the wallet's toolbar icon. It only informs,
          so clicks and taps pass through to the page below. */}
      <div className="pointer-events-none fixed right-4 top-20 z-50 flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2">
        <ApprovalHint
          wallet={eth.approvalWallet}
          pending={eth.approvalPending}
          theme={theme}
          className="rounded-xl bg-background [&:has([shown])]:shadow-xl"
        />
        <ApprovalHint
          wallet={qrl.approvalWallet}
          pending={qrl.approvalPending}
          theme={theme}
          className="rounded-xl bg-background [&:has([shown])]:shadow-xl"
        />
      </div>

      {developmentDeployment ? (
        <div
          role="status"
          className="border-b border-accent/40 bg-accent/10 px-4 py-1 text-center text-sm text-foreground"
        >
          Development deployment · portable OrderV2 · QRL v2.0 RC1 Testnet
        </div>
      ) : null}

      {eth.error && !eth.pickerOpen ? (
        <div
          role="alert"
          className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-center text-sm text-destructive"
        >
          {eth.error}
        </div>
      ) : null}

      {qrl.error ? (
        <div
          role="alert"
          className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-center text-sm text-destructive"
        >
          {qrl.error}
        </div>
      ) : null}

      {qrl.status === "locked" ? (
        <div
          role="status"
          className="border-b border-border bg-muted/40 px-4 py-2 text-center text-sm text-foreground"
        >
          {qrl.approvalWallet?.name ?? "Your QRL wallet"} is locked. Open it from the browser
          toolbar and unlock it. This page then connects again by itself.
        </div>
      ) : null}

      <main className="mx-auto w-full max-w-5xl flex-1 px-4">
        <Routes>
          <Route
            path="/"
            element={<SwapPage eth={eth} qrl={qrl} swap={swap} setSwap={setSwap} />}
          />
          <Route path="/how-it-works" element={<HowItWorksPage />} />
          <Route path="/makers" element={<MakersPage />} />
          <Route path="/legal" element={<LegalPage />} />
          <Route
            path="/swap/:hashlock"
            element={<SwapStatusPage eth={eth} qrl={qrl} swap={swap} setSwap={setSwap} />}
          />
          <Route
            path="/o/:id"
            element={<PrivateOrderPage eth={eth} qrl={qrl} swap={swap} setSwap={setSwap} />}
          />
          <Route
            path="*"
            element={<SwapPage eth={eth} qrl={qrl} swap={swap} setSwap={setSwap} />}
          />
        </Routes>
      </main>

      <Footer />

      <EthWalletPickerModal
        open={eth.pickerOpen}
        wallets={eth.providers}
        pendingId={eth.pendingId}
        error={eth.error}
        onSelect={(wallet) => void eth.connect(wallet)}
        onMetaMask={() => void eth.connectMetaMask()}
        walletConnectAvailable={eth.walletConnectAvailable}
        onWalletConnect={() => void eth.connectWalletConnect()}
        onClose={eth.closePicker}
      />

      <WalletPickerModal
        open={qrl.pickerOpen}
        wallets={qrl.wallets}
        onSelect={(uuid) => void qrl.connectWallet(uuid)}
        onClose={qrl.closePicker}
      />

      {qrl.uri ? (
        <PairingModal
          uri={qrl.uri}
          statusDetail={qrl.statusDetail}
          theme={theme}
          onNewConnection={() => void qrl.newConnection()}
          onCancel={() => void qrl.cancelPairing()}
        />
      ) : null}
    </BrowserRouter>
  );
}
