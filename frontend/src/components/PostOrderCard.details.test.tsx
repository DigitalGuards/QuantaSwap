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

const renderCard = () =>
  render(
    <PostOrderCard
      ethAccount="0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      qrlAccount={hexToQ(`0x${"ab".repeat(64)}`)}
      browserProvider={new BrowserProvider({ request: vi.fn() })}
      ensureSepolia={vi.fn()}
      qrlRequest={vi.fn()}
      qrlTransport={null}
      qrlWalletRdns="com.qrlwallet.extension"
      onPosted={vi.fn()}
    />,
  );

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
