import { describe, expect, it } from "vitest";
import { parseQuoteSigners } from "@/config";

const Q = `Q${"ab".repeat(64)}`;
const entry = (over: Record<string, unknown> = {}) => ({
  id: "house",
  label: "QuantaSwap maker",
  qrl: Q,
  ...over,
});

describe("parseQuoteSigners", () => {
  it("is empty by default", () => {
    expect(parseQuoteSigners(undefined)).toEqual([]);
    expect(parseQuoteSigners("")).toEqual([]);
  });

  it("parses a valid list", () => {
    expect(parseQuoteSigners(JSON.stringify([entry()]))).toEqual([entry()]);
  });

  it("refuses bad JSON, a non-array and too many entries", () => {
    expect(() => parseQuoteSigners("{")).toThrow(/valid JSON/);
    expect(() => parseQuoteSigners("{}")).toThrow(/array/);
    const many = Array.from({ length: 9 }, (_, i) =>
      entry({ id: `s${String(i)}`, qrl: `Q${String(i).repeat(128)}` }),
    );
    expect(() => parseQuoteSigners(JSON.stringify(many))).toThrow(/more than/);
  });

  it("refuses unknown or missing fields and bad values", () => {
    const bad: Record<string, unknown>[] = [
      entry({ extra: 1 }),
      { id: "house", label: "x" },
      entry({ id: "House" }),
      entry({ id: "" }),
      entry({ label: "" }),
      entry({ label: "a".repeat(41) }),
      entry({ label: "<b>x</b>" }),
      entry({ qrl: "Q1" }),
      entry({ qrl: `Q${"AB".repeat(64)}` }),
      entry({ qrl: 5 }),
    ];
    for (const row of bad) {
      expect(() => parseQuoteSigners(JSON.stringify([row]))).toThrow();
    }
    expect(() => parseQuoteSigners(JSON.stringify([5]))).toThrow(/object/);
  });

  it("refuses duplicate ids and duplicate accounts", () => {
    expect(() =>
      parseQuoteSigners(JSON.stringify([entry(), entry({ qrl: `Q${"cd".repeat(64)}` })])),
    ).toThrow(/duplicate ids/);
    expect(() => parseQuoteSigners(JSON.stringify([entry(), entry({ id: "other" })]))).toThrow(
      /duplicate accounts/,
    );
  });
});
