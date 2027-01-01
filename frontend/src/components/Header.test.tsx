// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QRL_LEG } from "@/config";
import { Header } from "./Header";

const ETH_ADDRESS = `0x${"12".repeat(20)}`;
const QRL_ADDRESS = `Q11111111${"2".repeat(52)}33333333` + `${"4".repeat(52)}55555555`;

afterEach(cleanup);

describe("Header connected-wallet identities", () => {
  it("renders a compact QRL identity with the complete address in the explorer link", () => {
    render(
      <MemoryRouter>
        <Header
          ethAccount={ETH_ADDRESS}
          onConnectEth={vi.fn()}
          onDisconnectEth={vi.fn()}
          qrlAccount={QRL_ADDRESS}
          qrlStatus="connected"
          onConnectQrl={vi.fn()}
          onDisconnectQrl={vi.fn()}
        />
      </MemoryRouter>,
    );

    const qrlLink = screen.getByRole("link", {
      name: `View QRL wallet ${QRL_ADDRESS} on ShorScan`,
    });
    expect(qrlLink.getAttribute("href")).toBe(`${QRL_LEG.explorerAddress}${QRL_ADDRESS}`);
    expect(qrlLink.textContent).toContain("QRL");
    expect(qrlLink.textContent).toContain("Q11111111...33333333...55555555");
    expect(qrlLink.textContent).not.toContain(QRL_ADDRESS);
  });

  it("says that the QRL wallet is locked and keeps both ways out", () => {
    const onConnectQrl = vi.fn();
    const onDisconnectQrl = vi.fn();
    render(
      <MemoryRouter>
        <Header
          ethAccount={null}
          onConnectEth={vi.fn()}
          onDisconnectEth={vi.fn()}
          qrlAccount={null}
          qrlStatus="locked"
          onConnectQrl={onConnectQrl}
          onDisconnectQrl={onDisconnectQrl}
        />
      </MemoryRouter>,
    );

    const locked = screen.getByRole("button", { name: "QRL wallet locked. Choose a wallet" });
    expect(locked.textContent).toContain("QRL wallet locked");
    fireEvent.click(locked);
    expect(onConnectQrl).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect QRL wallet" }));
    expect(onDisconnectQrl).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Connect ETH wallet" })).toBeTruthy();
  });

  it("shows the Swap, How it works and Makers & takers navigation links and toggles the day/night switch", () => {
    const onToggleTheme = vi.fn();
    render(
      <MemoryRouter>
        <Header
          ethAccount={null}
          onConnectEth={vi.fn()}
          onDisconnectEth={vi.fn()}
          qrlAccount={null}
          qrlStatus="disconnected"
          onConnectQrl={vi.fn()}
          onDisconnectQrl={vi.fn()}
          theme="light"
          onToggleTheme={onToggleTheme}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Sandbox")).toBeNull();
    expect(screen.getAllByText("Swap").length).toBeGreaterThan(0);
    expect(screen.getAllByText("How it works").length).toBeGreaterThan(0);
    for (const link of screen.getAllByRole("link", { name: "Makers & takers" })) {
      expect(link.getAttribute("href")).toBe("/makers");
    }
    expect(screen.getAllByRole("link", { name: "Makers & takers" }).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));
    expect(onToggleTheme).toHaveBeenCalledOnce();
  });
});
