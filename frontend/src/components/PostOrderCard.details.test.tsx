// @vitest-environment jsdom
// The Post card keeps its three explanations behind two native <details>
// elements that start closed.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hexToQ } from "@/lib/htlc";

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return { ...actual, getNativeBalance: vi.fn(() => Promise.resolve(10n ** 18n)) };
});

const { PostOrderCard } = await import("./PostOrderCard");

const card = (qrlWalletRdns: string, connected = true) => (
  <PostOrderCard
    ethAccount={connected ? "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" : null}
    qrlAccount={connected ? hexToQ(`0x${"ab".repeat(64)}`) : null}
    browserProvider={new BrowserProvider({ request: vi.fn() })}
    ensureSepolia={vi.fn()}
    qrlRequest={vi.fn()}
    qrlTransport={null}
    qrlWalletRdns={qrlWalletRdns}
    onPosted={vi.fn()}
  />
);

const renderCard = (qrlWalletRdns = "com.qrlwallet.extension", connected = true) =>
  render(card(qrlWalletRdns, connected));

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("PostOrderCard folded explanations", () => {
  it("holds the lock explanation behind a closed 'How locking works' summary", () => {
    renderCard();
    const lock = screen.getByTestId("post-lock-details");
    expect(lock.tagName).toBe("DETAILS");
    expect(lock.hasAttribute("open")).toBe(false);
    expect(lock.querySelector("summary")?.textContent).toBe("How locking works");
    expect(lock.querySelector("p")?.textContent).toContain(
      "goes into the swap contract right away",
    );
    expect(screen.getByText("Lock now")).toBeTruthy();
  });

  it("holds both paragraphs under the button behind one closed 'What happens when you post' summary", () => {
    renderCard();
    const post = screen.getByTestId("post-happens-details");
    expect(post.tagName).toBe("DETAILS");
    expect(post.hasAttribute("open")).toBe(false);
    expect(post.querySelector("summary")?.textContent).toBe("What happens when you post");
    const paragraphs = Array.from(post.querySelectorAll("p")).map((p) => p.textContent);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toContain("Your funds are locked in the swap contract when you post.");
    expect(paragraphs[1]).toContain("MyQRLWallet signs the complete terms of your order");
    expect(document.querySelectorAll("details")).toHaveLength(2);
  });

  it("leaves the checkbox alone when a summary is clicked", () => {
    renderCard();
    const lockNow = screen.getAllByRole("checkbox")[0];
    if (lockNow === undefined) throw new Error("Lock now checkbox missing");
    const before = lockNow instanceof HTMLInputElement ? lockNow.checked : null;
    const summary = screen.getByText("How locking works");
    fireEvent.click(summary);
    fireEvent.click(screen.getByText("What happens when you post"));
    expect(lockNow instanceof HTMLInputElement ? lockNow.checked : null).toBe(before);
    expect(before).toBe(true);
  });

  it("keeps an opened fold open through typing and a direction switch", () => {
    renderCard();
    const fold = screen.getByTestId("post-happens-details");
    if (!(fold instanceof HTMLDetailsElement)) throw new Error("not a details element");
    fold.open = true;
    const [from] = screen.getAllByRole("textbox");
    if (from === undefined) throw new Error("amount input missing");
    fireEvent.change(from, { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "switch direction" }));
    expect(screen.getByTestId("post-happens-details")).toBe(fold);
    expect(fold.open).toBe(true);
  });

  it("drops the lock explanation when Lock now is unticked, and words the post paragraph for it", () => {
    renderCard();
    const lockNow = screen.getAllByRole("checkbox")[0];
    if (lockNow === undefined) throw new Error("Lock now checkbox missing");
    fireEvent.click(lockNow);
    expect(screen.queryByTestId("post-lock-details")).toBeNull();
    expect(screen.getByTestId("post-happens-details").textContent).toContain(
      "Posting is free and locks nothing.",
    );
  });
});

describe("PostOrderCard fold state by wallet", () => {
  it("opens 'What happens when you post' while the QRL wallet cannot sign orders", () => {
    renderCard("com.example.unsupported");
    expect(screen.getByRole("button", { name: "Use a compatible QRL wallet" })).toBeTruthy();
    expect(screen.getByTestId("post-happens-details").hasAttribute("open")).toBe(true);
  });

  it("keeps it closed with a wallet that can sign", () => {
    renderCard();
    expect(screen.queryByRole("button", { name: "Use a compatible QRL wallet" })).toBeNull();
    expect(screen.getByTestId("post-happens-details").hasAttribute("open")).toBe(false);
  });
});

describe("PostOrderCard fold follows the reader", () => {
  const foldOf = () => {
    const fold = screen.getByTestId("post-happens-details");
    if (!(fold instanceof HTMLDetailsElement)) throw new Error("not a details element");
    return fold;
  };
  const toggleByHand = (fold: HTMLDetailsElement, open: boolean) => {
    fold.open = open;
    fireEvent(fold, new Event("toggle"));
  };

  it("stays open when a signing wallet connects after the reader opened it", () => {
    const { rerender } = renderCard("com.example.unsupported");
    toggleByHand(foldOf(), false);
    toggleByHand(foldOf(), true);
    rerender(card("com.qrlwallet.extension"));
    expect(foldOf().open).toBe(true);
  });

  it("stays closed when the reader closed it while the wallet cannot sign", () => {
    const { rerender } = renderCard("com.example.unsupported");
    expect(foldOf().open).toBe(true);
    toggleByHand(foldOf(), false);
    rerender(card("com.example.other"));
    expect(foldOf().open).toBe(false);
    rerender(card("com.qrlwallet.extension"));
    expect(foldOf().open).toBe(false);
  });

  it("stays closed with no wallet connected, whatever the wallet id", () => {
    renderCard("com.example.unsupported", false);
    expect(screen.queryByRole("button", { name: "Use a compatible QRL wallet" })).toBeNull();
    expect(foldOf().open).toBe(false);
  });

  it("opens when a wallet that cannot sign connects later", () => {
    const { rerender } = renderCard();
    expect(foldOf().open).toBe(false);
    rerender(card("com.example.unsupported"));
    expect(foldOf().open).toBe(true);
  });
});
