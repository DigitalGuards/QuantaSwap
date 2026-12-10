// The browser wallet each leg had connected in this tab, kept by its EIP-6963
// rdns so a reload of the same tab can reconnect it without a prompt. Session
// storage keeps the choice inside the tab: a new tab starts disconnected.
// Same scheme as the reference dApp example of @qrlwallet/connect.

const KEYS = {
  ethereum: "quantaswap:ethereum:injected",
  qrl: "quantaswap:qrl:extension",
} as const;

export type InjectedWalletLeg = keyof typeof KEYS;

/** Remembers the wallet's rdns, or forgets the leg's wallet when given null. */
export function rememberInjectedWallet(leg: InjectedWalletLeg, rdns: string | null): void {
  try {
    if (rdns) sessionStorage.setItem(KEYS[leg], rdns);
    else sessionStorage.removeItem(KEYS[leg]);
  } catch {
    // Connecting still works when browser storage is unavailable.
  }
}

export function rememberedInjectedWallet(leg: InjectedWalletLeg): string | null {
  try {
    return sessionStorage.getItem(KEYS[leg]);
  } catch {
    return null;
  }
}
