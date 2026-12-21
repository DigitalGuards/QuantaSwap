// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QRL_LEG, QRL_ORDER_REGISTRY } from "@/config";
import { HowItWorksPage } from "./HowItWorksPage";

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return {
    ...actual,
    getBlockNumber: vi.fn().mockRejectedValue(new Error("offline test")),
  };
});

afterEach(cleanup);

describe("HowItWorksPage", () => {
  it("lists the live contracts after the security model", () => {
    render(
      <MemoryRouter>
        <HowItWorksPage />
      </MemoryRouter>,
    );

    const security = screen.getByText("Security model");
    const contracts = screen.getByText("Live contracts");
    expect(
      security.compareDocumentPosition(contracts) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: `View the ${QRL_LEG.name} swap contract ${QRL_LEG.htlc} on the explorer`,
        })
        .getAttribute("href"),
    ).toBe(`https://shorscan.com/address/${QRL_LEG.htlc}`);
    expect(
      screen
        .getByRole("link", {
          name: `View the order registry contract ${QRL_ORDER_REGISTRY} on the explorer`,
        })
        .getAttribute("href"),
    ).toBe(`https://shorscan.com/address/${QRL_ORDER_REGISTRY}`);
  });
});
