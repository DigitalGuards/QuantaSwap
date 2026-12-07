// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  EARLY_RELEASE_COOLDOWN_MS,
  earlyReleaseCooldownEnds,
  noteTakeReleased,
  rememberMadeToSizeTake,
} from "@/lib/madeToSizeMemo";

const MAKER = `Q${"a".repeat(128)}`;
const TAKER = `Q${"b".repeat(128)}`;

afterEach(() => localStorage.clear());

describe("made-to-size take memo", () => {
  it("names the end of the short cooldown after a release, for that maker and wallet only", () => {
    rememberMadeToSizeTake("order-1", MAKER, TAKER);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 1_000)).toBeNull();
    noteTakeReleased("order-1", 1_000);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBe(1_000 + EARLY_RELEASE_COOLDOWN_MS);
    expect(
      earlyReleaseCooldownEnds(MAKER.toUpperCase().replace("Q", "Q"), TAKER, 2_000),
    ).not.toBeNull();
    expect(earlyReleaseCooldownEnds(MAKER, `Q${"c".repeat(128)}`, 2_000)).toBeNull();
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 1_000 + EARLY_RELEASE_COOLDOWN_MS)).toBeNull();
  });

  it("ignores releases of takes it never recorded", () => {
    noteTakeReleased("someone-else", 1_000);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBeNull();
  });

  it("survives broken storage", () => {
    localStorage.setItem(
      [...Array(localStorage.length).keys()].map((i) => localStorage.key(i)).find(Boolean) ?? "x",
      "{",
    );
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBeNull();
  });
});
