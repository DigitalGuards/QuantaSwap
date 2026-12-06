import { describe, expect, it } from "vitest";
import { normalizeTyped, parseTyped } from "@/lib/madeToSizeCardView";

describe("normalizeTyped", () => {
  it("passes the forms a user types through", () => {
    for (const value of ["", ".", "0.", "5", "0.5", "12.345", ".5"]) {
      expect(normalizeTyped(value, 18), value).toBe(value);
    }
  });

  it("drops leading zeros", () => {
    expect(normalizeTyped("05", 18)).toBe("5");
    expect(normalizeTyped("00.5", 18)).toBe("0.5");
    expect(normalizeTyped("000", 18)).toBe("0");
    expect(normalizeTyped("0", 18)).toBe("0");
  });

  it("refuses more places than the field has, for 18 and 6 decimals", () => {
    expect(normalizeTyped(`0.${"1".repeat(18)}`, 18)).not.toBeNull();
    expect(normalizeTyped(`0.${"1".repeat(19)}`, 18)).toBeNull();
    expect(normalizeTyped("0.123456", 6)).not.toBeNull();
    expect(normalizeTyped("0.1234567", 6)).toBeNull();
  });

  it("refuses anything but digits and one point", () => {
    for (const value of ["1e5", "-1", "1,5", "1.2.3", " 1", "0x1", "a"]) {
      expect(normalizeTyped(value, 18), value).toBeNull();
    }
  });

  it("whatever it passes parses or is a typing form", () => {
    for (const value of ["", ".", "0.", "5", "0.5", "123.456"]) {
      const normalized = normalizeTyped(value, 18);
      expect(normalized).not.toBeNull();
      if (normalized !== null && !["", "."].includes(normalized)) {
        expect(parseTyped(normalized, 18)).not.toBeNull();
      }
    }
  });
});
