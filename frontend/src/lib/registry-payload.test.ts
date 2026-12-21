import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The page reads the OrderRegistry with the same payload checks as the order
// book and the LP kit. The three packages carry one file each, and this test
// fails when any copy differs or is missing.
describe("the shared registry payload file", () => {
  const sources = [
    new URL("./registry-payload.ts", import.meta.url),
    new URL("../../../server/src/registry-payload.ts", import.meta.url),
    new URL("../../../marketmaker/src/registry-payload.ts", import.meta.url),
  ];

  it("exists in the page, the book and the maker kit", () => {
    for (const source of sources) expect(existsSync(source), source.pathname).toBe(true);
  });

  it("is byte-identical in the page, the book and the maker kit", () => {
    const [own, ...others] = sources.map((source) => readFileSync(source));
    expect(own).toBeDefined();
    expect(others).toHaveLength(2);
    for (const other of others) {
      expect(Buffer.compare(own ?? Buffer.alloc(0), other)).toBe(0);
    }
  });
});
