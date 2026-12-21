/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
  readonly VITE_ORDERBOOK_MIRRORS?: string;
  readonly VITE_QUOTE_SIGNERS?: string;
  readonly VITE_QRL_ORDER_REGISTRY?: string;
}
