import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidSeedError, Web3 } from "@theqrl/web3";
import {
  loadConfig,
  normalizeQrlHexseed,
  readRequiredSecret,
} from "./config.js";
import { ProtocolSigner } from "./protocol-signing.js";
import { canonicalQip55QrlAddress } from "./qip55.js";
import { loadTakerConfig } from "./taker-config.js";

describe("bounded signed quote lifetime", () => {
  it("uses five minutes by default and rejects unsafe or noninteger bounds", () => {
    const keys = [
      "MM_ORDER_LIFETIME_S",
      "MM_ETH_PRIVATE_KEY",
      "MM_ETH_PRIVATE_KEY_FILE",
      "MM_QRL_HEXSEED",
      "MM_QRL_HEXSEED_FILE",
    ];
    const before = new Map(keys.map((key) => [key, process.env[key]]));
    try {
      process.env.MM_ETH_PRIVATE_KEY = "test-only-unused-key";
      process.env.MM_QRL_HEXSEED = "test-only-unused-seed";
      delete process.env.MM_ETH_PRIVATE_KEY_FILE;
      delete process.env.MM_QRL_HEXSEED_FILE;
      delete process.env.MM_ORDER_LIFETIME_S;
      assert.equal(loadConfig().orderLifetimeS, 300);
      for (const value of ["180", "300", "1800"]) {
        process.env.MM_ORDER_LIFETIME_S = value;
        assert.equal(loadConfig().orderLifetimeS, Number(value));
      }
      for (const value of ["0", "179", "1801", "300.5", "NaN", "Infinity"]) {
        process.env.MM_ORDER_LIFETIME_S = value;
        assert.throws(() => loadConfig(), /MM_ORDER_LIFETIME_S/);
      }
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

void describe("order refresh lead", () => {
  const keys = [
    "MM_ORDER_LIFETIME_S",
    "MM_ORDER_REFRESH_LEAD_S",
    "MM_TICK_MS",
    "MM_ASSETS",
    "MM_ORDERS_PER_DIRECTION",
    "MM_ORDERS_PER_LEVEL",
    "MM_USDC_ORDERS_PER_DIRECTION",
    "MM_REQUEST_MODE",
    "MM_STATE_FILE",
    "MM_ETH_PRIVATE_KEY",
    "MM_ETH_PRIVATE_KEY_FILE",
    "MM_QRL_HEXSEED",
    "MM_QRL_HEXSEED_FILE",
  ];
  const leadWith = (values: Record<string, string>): number => {
    let lead = Number.NaN;
    withEnv(
      keys,
      {
        MM_ETH_PRIVATE_KEY: "test-only-unused-key",
        MM_QRL_HEXSEED: "test-only-unused-seed",
        ...values,
      },
      () => {
        lead = loadConfig().orderRefreshLeadS;
      },
    );
    return lead;
  };

  void it("defaults to 90 s and accepts 60 s plus one tick through the lifetime minus 60 s and one tick", () => {
    assert.equal(leadWith({}), 90);
    assert.equal(leadWith({ MM_ORDER_REFRESH_LEAD_S: "75" }), 75);
    assert.equal(leadWith({ MM_ORDER_REFRESH_LEAD_S: "225" }), 225);
    assert.equal(leadWith({ MM_ORDER_LIFETIME_S: "180" }), 90);
    assert.equal(
      leadWith({ MM_ORDER_LIFETIME_S: "180", MM_ORDER_REFRESH_LEAD_S: "105" }),
      105,
    );
    assert.equal(
      leadWith({ MM_TICK_MS: "60000", MM_ORDER_REFRESH_LEAD_S: "120" }),
      120,
    );
    assert.equal(
      leadWith({ MM_TICK_MS: "60000", MM_ORDER_REFRESH_LEAD_S: "180" }),
      180,
    );
  });

  void it("refuses to start on a lead outside that range", () => {
    const refused: [Record<string, string>, RegExp][] = [
      [{ MM_ORDER_REFRESH_LEAD_S: "74" }, /between 75 and 225/],
      [{ MM_ORDER_REFRESH_LEAD_S: "226" }, /between 75 and 225/],
      [
        { MM_ORDER_LIFETIME_S: "180", MM_ORDER_REFRESH_LEAD_S: "106" },
        /between 75 and 105 \(60 plus the 15 s MM_TICK_MS, up to MM_ORDER_LIFETIME_S minus 60 and the tick\)/,
      ],
      ...["0", "-90", "90.5", "1e400", "NaN", "Infinity", "ninety"].map(
        (value): [Record<string, string>, RegExp] => [
          { MM_ORDER_REFRESH_LEAD_S: value },
          /^Error: MM_ORDER_REFRESH_LEAD_S must be an integer between 75 and 225/,
        ],
      ),
    ];
    for (const [values, message] of refused) {
      assert.throws(() => leadWith(values), message, JSON.stringify(values));
    }
  });

  // With a one-minute tick, a rung kept at 90 s left has 30 s at the next tick.
  void it("refuses a lead below 60 s plus one MM_TICK_MS", () => {
    const refused: [Record<string, string>, RegExp][] = [
      [{ MM_TICK_MS: "60000" }, /between 120 and 180 \(60 plus the 60 s/],
      [
        { MM_TICK_MS: "60000", MM_ORDER_REFRESH_LEAD_S: "119" },
        /between 120 and 180/,
      ],
      [
        { MM_TICK_MS: "60001", MM_ORDER_REFRESH_LEAD_S: "120" },
        /between 121 and 179/,
      ],
    ];
    for (const [values, message] of refused) {
      assert.throws(() => leadWith(values), message, JSON.stringify(values));
    }
  });

  // At the defaults a listing is replaced every 196 s at the most and each
  // signed order is retained 601 s from issuance, so a listing keeps up to
  // four records at once.
  void it("refuses a ladder whose replacements could fill the retained-order budget", () => {
    assert.equal(leadWith({ MM_ORDERS_PER_DIRECTION: "7" }), 90);
    assert.equal(
      leadWith({
        MM_ORDER_LIFETIME_S: "1800",
        MM_ORDER_REFRESH_LEAD_S: "1645",
      }),
      1645,
    );
    const refused: [Record<string, string>, RegExp][] = [
      [
        { MM_ORDERS_PER_DIRECTION: "8" },
        /^Error: the ladder's 16 listings can retain 64 signed orders at once, above the budget of 60/,
      ],
      [
        { MM_ASSETS: "ETH,USDC", MM_ORDERS_PER_LEVEL: "2" },
        /16 listings can retain 64 signed orders/,
      ],
      [
        { MM_ORDER_LIFETIME_S: "1800", MM_ORDER_REFRESH_LEAD_S: "1646" },
        /4 listings can retain 64 signed orders/,
      ],
      [
        { MM_ORDER_LIFETIME_S: "1800", MM_ORDER_REFRESH_LEAD_S: "1725" },
        /4 listings can retain 140 signed orders/,
      ],
    ];
    for (const [values, message] of refused) {
      assert.throws(() => leadWith(values), message, JSON.stringify(values));
    }
    // A request maker posts no ladder.
    const dir = mkdtempSync(join(tmpdir(), "quantaswap-config-"));
    try {
      assert.equal(
        leadWith({
          MM_REQUEST_MODE: "true",
          MM_STATE_FILE: join(dir, "state.json"),
          MM_ORDERS_PER_DIRECTION: "8",
        }),
        90,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function withSecretEnv(run: () => void): void {
  const direct = process.env.TEST_SIGNING_SECRET;
  const file = process.env.TEST_SIGNING_SECRET_FILE;
  try {
    delete process.env.TEST_SIGNING_SECRET;
    delete process.env.TEST_SIGNING_SECRET_FILE;
    run();
  } finally {
    if (direct === undefined) delete process.env.TEST_SIGNING_SECRET;
    else process.env.TEST_SIGNING_SECRET = direct;
    if (file === undefined) delete process.env.TEST_SIGNING_SECRET_FILE;
    else process.env.TEST_SIGNING_SECRET_FILE = file;
  }
}

describe("file-backed signing secrets", () => {
  it("reads a secret file and strips its trailing newline", () => {
    withSecretEnv(() => {
      const dir = mkdtempSync(join(tmpdir(), "mm-secret-test-"));
      try {
        const file = join(dir, "key");
        writeFileSync(file, "0xabc\n", { mode: 0o600 });
        process.env.TEST_SIGNING_SECRET_FILE = file;
        assert.equal(readRequiredSecret("TEST_SIGNING_SECRET"), "0xabc");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("rejects ambiguous direct and file sources", () => {
    withSecretEnv(() => {
      process.env.TEST_SIGNING_SECRET = "direct";
      process.env.TEST_SIGNING_SECRET_FILE = "/not/read";
      assert.throws(
        () => readRequiredSecret("TEST_SIGNING_SECRET"),
        /mutually exclusive/,
      );
    });
  });

  it("rejects missing and empty secrets", () => {
    withSecretEnv(() => {
      assert.throws(
        () => readRequiredSecret("TEST_SIGNING_SECRET"),
        /is required/,
      );
      const dir = mkdtempSync(join(tmpdir(), "mm-secret-test-"));
      try {
        const file = join(dir, "key");
        writeFileSync(file, "\n", { mode: 0o600 });
        process.env.TEST_SIGNING_SECRET_FILE = file;
        assert.throws(
          () => readRequiredSecret("TEST_SIGNING_SECRET"),
          /empty secret file/,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("CoinPaprika fallback interval", () => {
  it("defaults to the budget floor and rejects anything below it", () => {
    const keys = [
      "MM_PRICE_FALLBACK_INTERVAL_S",
      "MM_ETH_PRIVATE_KEY",
      "MM_ETH_PRIVATE_KEY_FILE",
      "MM_QRL_HEXSEED",
      "MM_QRL_HEXSEED_FILE",
    ];
    const before = new Map(keys.map((key) => [key, process.env[key]]));
    try {
      process.env.MM_ETH_PRIVATE_KEY = "test-only-unused-key";
      process.env.MM_QRL_HEXSEED = "test-only-unused-seed";
      delete process.env.MM_ETH_PRIVATE_KEY_FILE;
      delete process.env.MM_QRL_HEXSEED_FILE;
      delete process.env.MM_PRICE_FALLBACK_INTERVAL_S;
      assert.equal(loadConfig().priceFallbackIntervalS, 900);
      process.env.MM_PRICE_FALLBACK_INTERVAL_S = "3600";
      assert.equal(loadConfig().priceFallbackIntervalS, 3600);
      for (const value of ["0", "60", "899"]) {
        process.env.MM_PRICE_FALLBACK_INTERVAL_S = value;
        assert.throws(() => loadConfig(), /MM_PRICE_FALLBACK_INTERVAL_S/);
      }
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

/** Run with the given variables set and every other listed one unset, then
 *  restore the environment as it was. */
function withEnv(
  keys: readonly string[],
  values: Readonly<Record<string, string>>,
  run: () => void,
): void {
  const before = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) {
      const value = values[key];
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}

void describe("QRL extended seed spelling", () => {
  // @theqrl/web3 2.0.0 parses a seed only with a lowercase 0x prefix and
  // throws InvalidSeedError on the bare hex and on 0X, both of which 1.0.3
  // signed with. A seed file written by hand can carry either, so the loaders
  // settle the spelling before web3 or the protocol signer reads the seed.
  const body = `010000${"c3".repeat(48)}`;
  const canonical = `0x${body}`;
  const spellings = [body, `0X${body}`, ` ${canonical}\n`, canonical];

  void it("hands web3 the 0x spelling of every accepted form", () => {
    assert.throws(
      () => new Web3().qrl.accounts.seedToAccount(body),
      InvalidSeedError,
    );
    const expected = new Web3().qrl.accounts.seedToAccount(canonical).address;
    for (const spelling of spellings) {
      const seed = normalizeQrlHexseed(spelling);
      assert.equal(seed, canonical);
      assert.equal(
        new Web3().qrl.accounts.seedToAccount(seed).address,
        expected,
      );
    }
    // The hex digits keep their case, which web3 parses as well.
    const upper = normalizeQrlHexseed(body.toUpperCase());
    assert.equal(upper, `0x${body.toUpperCase()}`);
    assert.equal(
      new Web3().qrl.accounts.seedToAccount(upper).address,
      expected,
    );
  });

  void it("binds web3 and the protocol signer to one account", () => {
    const seed = normalizeQrlHexseed(body);
    const signer = new ProtocolSigner(seed);
    try {
      assert.equal(
        canonicalQip55QrlAddress(
          new Web3().qrl.accounts.seedToAccount(seed).address,
        ),
        canonicalQip55QrlAddress(signer.address),
      );
    } finally {
      signer.close();
    }
  });

  void it("leaves any other value for the signer to refuse", () => {
    for (const value of [
      "test-only-unused-seed",
      `0x${body.slice(2)}`,
      `${canonical}00`,
      `0x${"zz".repeat(51)}`,
      `0x0x${body}`,
    ]) {
      assert.equal(normalizeQrlHexseed(value), value);
    }
  });

  void it("spells MM_QRL_HEXSEED for web3 from the environment and from a file", () => {
    const keys = [
      "MM_ETH_PRIVATE_KEY",
      "MM_ETH_PRIVATE_KEY_FILE",
      "MM_QRL_HEXSEED",
      "MM_QRL_HEXSEED_FILE",
    ];
    withEnv(
      keys,
      { MM_ETH_PRIVATE_KEY: "test-only-unused-key", MM_QRL_HEXSEED: body },
      () => {
        assert.equal(loadConfig().qrlHexseed, canonical);
      },
    );
    const dir = mkdtempSync(join(tmpdir(), "mm-seed-test-"));
    try {
      const file = join(dir, "qrl-hexseed");
      writeFileSync(file, `0X${body}\n`, { mode: 0o600 });
      withEnv(
        keys,
        {
          MM_ETH_PRIVATE_KEY: "test-only-unused-key",
          MM_QRL_HEXSEED_FILE: file,
        },
        () => {
          assert.equal(loadConfig().qrlHexseed, canonical);
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("spells TAKER_QRL_HEXSEED for web3", () => {
    withEnv(
      [
        "TAKER_ETH_PRIVATE_KEY",
        "TAKER_ETH_PRIVATE_KEY_FILE",
        "TAKER_QRL_HEXSEED",
        "TAKER_QRL_HEXSEED_FILE",
      ],
      {
        TAKER_ETH_PRIVATE_KEY: "test-only-unused-key",
        TAKER_QRL_HEXSEED: body,
      },
      () => {
        assert.equal(loadTakerConfig().qrlHexseed, canonical);
      },
    );
  });
});
