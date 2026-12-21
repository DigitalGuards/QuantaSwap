import { describe, expect, it } from "vitest";
import { parseConfiguredMirrors, parseOrderRegistry } from "./config";

describe("order book mirror configuration", () => {
  it("normalizes reviewed HTTP origins", () => {
    expect(
      parseConfiguredMirrors(
        JSON.stringify([
          { id: "operator-a", apiBase: "https://book.example/api/" },
          { id: "operator-b", apiBase: "http://127.0.0.1:8092/api" },
        ]),
      ),
    ).toEqual([
      { id: "operator-a", apiBase: "https://book.example/api" },
      { id: "operator-b", apiBase: "http://127.0.0.1:8092/api" },
    ]);
  });

  it("rejects duplicate ids and normalized API bases", () => {
    expect(() =>
      parseConfiguredMirrors(
        JSON.stringify([
          { id: "operator-a", apiBase: "https://book.example/api" },
          { id: "operator-a", apiBase: "https://other.example/api" },
        ]),
      ),
    ).toThrow(/duplicate ids/);
    expect(() =>
      parseConfiguredMirrors(
        JSON.stringify([
          { id: "operator-a", apiBase: "https://book.example:443/api/" },
          { id: "operator-b", apiBase: "https://book.example/api" },
        ]),
      ),
    ).toThrow(/duplicate API bases/);
  });

  it("caps fanout and requires an exact entry shape", () => {
    expect(() =>
      parseConfiguredMirrors(
        JSON.stringify(
          Array.from({ length: 16 }, (_value, index) => ({
            id: `operator-${index}`,
            apiBase: `https://book-${index}.example/api`,
          })),
        ),
      ),
    ).toThrow(/more than 15 entries/);
    expect(() =>
      parseConfiguredMirrors(
        JSON.stringify([
          {
            id: "operator-a",
            apiBase: "https://book.example/api",
            label: "duplicate",
          },
        ]),
      ),
    ).toThrow(/unexpected fields/);
  });
});

describe("explorer links", () => {
  it("sends QRL transaction and address links to ShorScan", async () => {
    const { QRL_LEG } = await import("./config");
    expect(QRL_LEG.explorerTx).toBe("https://shorscan.com/tx/");
    expect(QRL_LEG.explorerAddress).toBe("https://shorscan.com/address/");
  });
});

describe("order registry build variable", () => {
  const PROD =
    "Q3634b19188E238d888125c6cF29fBDb298a0e34103cC0DBD39f39766137Bc333d0201f59518fDef497533574B7e565f795205f65D48FE50ecE5208344ff9dC94";

  it("reads the first instance without the variable", () => {
    expect(parseOrderRegistry(undefined)).toMatch(/^QfFf52aa5ad87/);
    expect(parseOrderRegistry("")).toMatch(/^QfFf52aa5ad87/);
  });

  it("takes a Q-prefixed 64-byte address", () => {
    expect(parseOrderRegistry(PROD)).toBe(PROD);
  });

  it("refuses anything else", () => {
    expect(() => parseOrderRegistry("0x1234")).toThrow(/VITE_QRL_ORDER_REGISTRY/);
    expect(() => parseOrderRegistry(PROD.slice(0, -2))).toThrow(/VITE_QRL_ORDER_REGISTRY/);
    expect(() => parseOrderRegistry(42)).toThrow(/VITE_QRL_ORDER_REGISTRY/);
  });
});
