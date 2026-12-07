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
const mixed = (account: string) => `Q${account.slice(1).toUpperCase()}`;

afterEach(() => localStorage.clear());

describe("made-to-size take memo", () => {
  it("marks the pause window after a release, for that maker and wallet only", () => {
    rememberMadeToSizeTake("order-1", MAKER, TAKER);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 1_000)).toBeNull();
    noteTakeReleased("order-1", 1_000);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBe(1_000 + EARLY_RELEASE_COOLDOWN_MS);
    expect(earlyReleaseCooldownEnds(mixed(MAKER), mixed(TAKER), 2_000)).not.toBeNull();
    expect(earlyReleaseCooldownEnds(MAKER, `Q${"c".repeat(128)}`, 2_000)).toBeNull();
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 1_000 + EARLY_RELEASE_COOLDOWN_MS)).toBeNull();
  });

  it("ignores releases of takes it never recorded", () => {
    noteTakeReleased("someone-else", 1_000);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBeNull();
  });

  it("survives broken storage", () => {
    rememberMadeToSizeTake("order-1", MAKER, TAKER);
    noteTakeReleased("order-1", 1_000);
    const key = [...Array(localStorage.length).keys()]
      .map((n) => localStorage.key(n))
      .find((k) => k?.endsWith(".madeToSizeTakes"));
    if (key === undefined || key === null) throw new Error("memo key missing");
    localStorage.setItem(key, "{");
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBeNull();
    rememberMadeToSizeTake("order-2", MAKER, TAKER);
    expect(earlyReleaseCooldownEnds(MAKER, TAKER, 2_000)).toBeNull();
  });
});
