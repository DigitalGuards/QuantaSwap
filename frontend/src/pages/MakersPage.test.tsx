// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MAKER_LINKS, MakersPage } from "./MakersPage";

afterEach(cleanup);

describe("MakersPage", () => {
  it("covers taking, making and the packages, with links to the guides on main", () => {
    render(
      <MemoryRouter>
        <MakersPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Makers and takers" })).toBeTruthy();
    for (const title of ["Take an order", "Become a maker", "Packages"]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
    const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
    expect(href("Swap page")).toBe("/");
    expect(href("Taker guide")).toBe(MAKER_LINKS.takerGuide);
    expect(href("LP kit guide")).toBe(MAKER_LINKS.lpKit);
    expect(href("Providing liquidity")).toBe(MAKER_LINKS.liquidityGuide);
    expect(href("ShorScan faucet")).toBe(MAKER_LINKS.faucet);
    expect(href("All releases")).toBe(MAKER_LINKS.releases);
    expect(href("Mirror operator guide")).toBe(MAKER_LINKS.mirrorGuide);
    expect(href("Order book API")).toBe(MAKER_LINKS.orderbookApi);
    for (const url of Object.values(MAKER_LINKS)) {
      expect(url.startsWith("https://")).toBe(true);
      if (url.includes("/blob/")) expect(url).toContain("/blob/main/");
    }
  });
});
