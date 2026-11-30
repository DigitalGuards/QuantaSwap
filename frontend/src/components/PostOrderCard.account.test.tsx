// @vitest-environment jsdom
// A pre-funded post signs its escrow with whatever the wallet holds at send
// time. A signer that is not the account the order is listed with is refused
// before the wallet is asked.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hexToQ } from "@/lib/htlc";

const ETH_ACCOUNT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_ETH = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const QRL_ACCOUNT = hexToQ(`0x${"ab".repeat(64)}`);

const { PostOrderCard } = await import("./PostOrderCard");

const providerWithSigner = (address: string) => {
  const sendTransaction = vi
    .fn()
    .mockResolvedValue({ hash: `0x${"12".repeat(32)}`, wait: vi.fn() });
  const provider = new BrowserProvider({ request: vi.fn() });
  provider.getSigner = vi
    .fn()
    .mockResolvedValue({ getAddress: () => Promise.resolve(address), sendTransaction });
  return { provider, sendTransaction };
};

const renderCard = (provider: BrowserProvider) =>
  render(
    <PostOrderCard
      ethAccount={ETH_ACCOUNT}
      qrlAccount={QRL_ACCOUNT}
      browserProvider={provider}
      ensureSepolia={vi.fn()}
      qrlRequest={vi.fn()}
      qrlTransport={null}
      qrlWalletRdns="com.qrlwallet.extension"
      onPosted={vi.fn()}
    />,
  );

const fillAndPost = async () => {
  const [from, to] = screen.getAllByRole("textbox");
  if (from === undefined || to === undefined) throw new Error("amount inputs missing");
  fireEvent.change(from, { target: { value: "1" } });
  fireEvent.change(to, { target: { value: "5" } });
  fireEvent.click(await screen.findByRole("button", { name: /Escrow & post order/ }));
};

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("PostOrderCard pre-funded post", () => {
  it("sends nothing when the signer switched away from the listing account", async () => {
    const { provider, sendTransaction } = providerWithSigner(OTHER_ETH);
    renderCard(provider);
    await fillAndPost();
    await waitFor(() =>
      expect(screen.getByText(/This step needs the swap's Ethereum account/)).toBeTruthy(),
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("sends the escrow when the signer is the listing account", async () => {
    const { provider, sendTransaction } = providerWithSigner(ETH_ACCOUNT);
    renderCard(provider);
    await fillAndPost();
    await waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(1));
  });
});
