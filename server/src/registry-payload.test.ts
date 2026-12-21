import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  SCHEME_TAG_MSG,
  computeMessageDigest,
  type TypedDataPayload,
} from "@qrlwallet/connect";
import { CryptoBytes, cryptoSignSignature } from "@theqrl/mldsa87";
import {
  buildFillIntentV1Payload,
  buildFillV1Payload,
  buildOrderV1Payload,
  verifyFillIntentV1,
  verifyFillV1,
  verifyOrderV1,
  type FillIntentV1Terms,
  type FillV1Terms,
  type SignedOrderTerms,
} from "./order-signing.js";
import { protocolMessageBytes } from "./protocol-v2-wire.js";
import { testKey } from "./quote-test-helper.js";
import { bookRegistryPolicy } from "./registry-index.js";
import {
  RegistryCheckError,
  decodeCanonicalPayload,
  decodeRegistryLog,
  deriveRegistryOrderId,
  registryEventTopic,
  sha256Hex,
  verifyIntentPosted,
  verifyOrderFilled,
  verifyOrderPosted,
  type RegistryOrder,
} from "./registry-payload.js";
import {
  MAKER,
  OTHER_MAKER,
  T0,
  TAKER,
  bytes32,
  fillBytes,
  fillTerms,
  intentBytes,
  intentTerms,
  orderBytes,
  orderIdOf,
  orderTerms,
} from "./registry-test-helper.js";

const policy = bookRegistryPolicy;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function refused(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof RegistryCheckError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

function postedEvent(terms: SignedOrderTerms) {
  return {
    maker: terms.makerQrlAccount,
    orderId: orderIdOf(terms),
    expiresAt: BigInt(terms.expiresAt),
    payload: orderBytes(terms),
  };
}

function heldOrder(terms = orderTerms()): RegistryOrder {
  return verifyOrderPosted(postedEvent(terms), policy, T0);
}

function intentEvent(terms: FillIntentV1Terms, order: SignedOrderTerms) {
  const payload = intentBytes(terms);
  return {
    maker: order.makerQrlAccount,
    orderId: orderIdOf(order),
    taker: terms.takerQrlAccount,
    intentId: sha256Hex(payload),
    expiresAt: BigInt(terms.expiresAt),
    payload,
  };
}

function fillEvent(terms: FillV1Terms, order: SignedOrderTerms) {
  return {
    maker: order.makerQrlAccount,
    orderId: orderIdOf(order),
    taker: terms.takerQrlAccount,
    intentId: terms.intentDigest,
    hashlock: terms.hashlock,
    payload: fillBytes(terms),
  };
}

/** Rewrites the canonical JSON text of a payload. */
function edit(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const text = decoder.decode(bytes);
  assert.ok(text.includes(from), `payload lacks ${from}`);
  return encoder.encode(text.replace(from, to));
}

void describe("registry payload decoding", () => {
  void it("round-trips canonical bytes and returns the message", () => {
    const terms = orderTerms();
    const message = decodeCanonicalPayload("OrderV2", orderBytes(terms));
    assert.equal(message.nonce, terms.nonce);
    assert.equal(message.prelocked, false);
  });

  void it("refuses bytes that do not re-encode to themselves", () => {
    const bytes = orderBytes(orderTerms());
    refused(
      () => decodeCanonicalPayload("OrderV2", edit(bytes, '","', '", "')),
      /not canonical/,
    );
    refused(
      () =>
        decodeCanonicalPayload(
          "OrderV2",
          edit(
            bytes,
            '["direction","eth->qrl"]',
            '["direction","eth\\u002dqrl"]',
          ),
        ),
      /not canonical|direction/,
    );
    refused(
      () =>
        decodeCanonicalPayload(
          "OrderV2",
          edit(bytes, "QuantaSwap Protocol V2", "QuantaSwap Protocol V3"),
        ),
      /prefix/,
    );
    refused(
      () => decodeCanonicalPayload("FillV2", bytes),
      /not a version 2 FillV2/,
    );
    refused(
      () =>
        decodeCanonicalPayload(
          "OrderV2",
          Uint8Array.from([
            ...bytes.subarray(0, 40),
            0xff,
            ...bytes.subarray(41),
          ]),
        ),
      /UTF-8 JSON/,
    );
  });

  void it("refuses another deployment domain", () => {
    const bytes = orderBytes(orderTerms());
    refused(
      () =>
        decodeCanonicalPayload(
          "OrderV2",
          edit(bytes, '["qrlChainId","32382"]', '["qrlChainId","32383"]'),
        ),
      /deployment domain mismatch/,
    );
  });

  void it("refuses message deployment terms that differ from the pinned profile", () => {
    // The domain is intact; only the message's own qrlChainId changes. The
    // encoder checks the domain alone, so this check is the verifier's.
    const bytes = orderBytes(orderTerms());
    const text = decoder.decode(bytes);
    const last = text.lastIndexOf('["qrlChainId","32382"]');
    const tampered = encoder.encode(
      `${text.slice(0, last)}["qrlChainId","32383"]${text.slice(last + 22)}`,
    );
    refused(
      () => decodeCanonicalPayload("OrderV2", tampered),
      /qrlChainId is not this deployment's/,
    );
  });
});

void describe("OrderPosted reader checks", () => {
  void it("accepts a matching order", () => {
    const order = heldOrder();
    assert.equal(order.orderId, orderIdOf(orderTerms()));
    assert.equal(order.orderDigest, sha256Hex(orderBytes(orderTerms())));
  });

  void it("refuses a maker that is not the poster", () => {
    refused(
      () =>
        verifyOrderPosted(
          { ...postedEvent(orderTerms()), maker: OTHER_MAKER },
          policy,
          T0,
        ),
      /not the poster/,
    );
  });

  void it("refuses an orderId not derived from the maker and nonce", () => {
    refused(
      () =>
        verifyOrderPosted(
          { ...postedEvent(orderTerms()), orderId: bytes32(0x99) },
          policy,
          T0,
        ),
      /orderId is not derived/,
    );
  });

  void it("refuses an event expiry that differs from the payload", () => {
    const event = postedEvent(orderTerms());
    refused(
      () =>
        verifyOrderPosted(
          { ...event, expiresAt: event.expiresAt + 1n },
          policy,
          T0,
        ),
      /expiresAt differs/,
    );
  });

  void it("applies the signed-order term rules", () => {
    const cases: [Partial<SignedOrderTerms>, RegExp][] = [
      [{ expiresAt: String(T0 - 10 + 48 * 3600 + 1) }, /48 hours/],
      [{ issuedAt: String(T0 + 301), expiresAt: String(T0 + 3600) }, /future/],
      [{ expiresAt: String(T0 + 59) }, /too close to expiry/],
      [{ allowedTakerQrl: TAKER }, /cannot restrict the taker/],
      [{ fromAmount: "999999999999999" }, /asset bounds/],
      [{ toAmount: "1000000000000000000000001" }, /asset bounds/],
      [
        { makerTokenCommitment: `0x${"00".repeat(32)}` },
        /makerTokenCommitment/,
      ],
      [{ visibility: "private" }, /shareTokenCommitment/],
      [{ hashlock: bytes32(0x77) }, /without a prelock/],
      [{ makerEthAccount: `0x${"11".repeat(20)}` }, /makerEthAccount/],
    ];
    for (const [overrides, pattern] of cases) {
      refused(
        () => verifyOrderPosted(postedEvent(orderTerms(overrides)), policy, T0),
        pattern,
      );
    }
  });

  void it("refuses an asset the policy does not know", () => {
    refused(
      () =>
        verifyOrderPosted(
          postedEvent(orderTerms({ asset: "USDC" })),
          { ...policy, assetBounds: () => undefined },
          T0,
        ),
      /asset is unknown/,
    );
  });

  void it("applies the prelock listing window", () => {
    const prelock = (issued: number, timeout: number, expires: number) =>
      orderTerms({
        prelocked: true,
        hashlock: bytes32(0x77),
        issuedAt: String(issued),
        initiatorTimeout: String(timeout),
        expiresAt: String(expires),
      });
    assert.ok(
      verifyOrderPosted(
        postedEvent(prelock(T0, T0 + 3 * 3600, T0 + 3600)),
        policy,
        T0,
      ),
    );
    refused(
      () =>
        verifyOrderPosted(
          postedEvent(prelock(T0, T0 + 3 * 3600 - 1, T0 + 3600)),
          policy,
          T0,
        ),
      /listing window/,
    );
    refused(
      () =>
        verifyOrderPosted(
          postedEvent(prelock(T0, T0 + 3 * 3600, T0 + 3 * 3600 + 1)),
          policy,
          T0,
        ),
      /prelock timeout/,
    );
  });
});

void describe("IntentPosted reader checks", () => {
  const order = orderTerms();

  void it("accepts an intent for the held order", () => {
    const intent = verifyIntentPosted(
      intentEvent(intentTerms(order), order),
      heldOrder(order),
      T0 + 120,
    );
    assert.equal(intent.intentId, sha256Hex(intentBytes(intentTerms(order))));
  });

  void it("refuses a taker that is not the poster", () => {
    refused(
      () =>
        verifyIntentPosted(
          { ...intentEvent(intentTerms(order), order), taker: OTHER_MAKER },
          heldOrder(order),
          T0 + 120,
        ),
      /not the poster/,
    );
  });

  void it("refuses an intentId that is not the digest of the bytes", () => {
    refused(
      () =>
        verifyIntentPosted(
          {
            ...intentEvent(intentTerms(order), order),
            intentId: bytes32(0x99),
          },
          heldOrder(order),
          T0 + 120,
        ),
      /intentId is not the SHA-256/,
    );
  });

  void it("refuses an event expiry that differs from the payload", () => {
    const event = intentEvent(intentTerms(order), order);
    refused(
      () =>
        verifyIntentPosted(
          { ...event, expiresAt: event.expiresAt + 1n },
          heldOrder(order),
          T0 + 120,
        ),
      /expiresAt differs/,
    );
  });

  void it("refuses an intent naming another order", () => {
    const other = orderTerms({ nonce: bytes32(0x44) });
    const terms = intentTerms(other);
    refused(
      () =>
        verifyIntentPosted(
          intentEvent(terms, order),
          heldOrder(order),
          T0 + 120,
        ),
      /names another order/,
    );
  });

  void it("refuses an intent over 120 seconds and a taker the order excludes", () => {
    refused(
      () =>
        verifyIntentPosted(
          intentEvent(
            intentTerms(order, { expiresAt: String(T0 + 221) }),
            order,
          ),
          heldOrder(order),
          T0 + 120,
        ),
      /120 seconds/,
    );
    const shareToken = `0x${"aa".repeat(32)}`;
    const restricted = orderTerms({
      visibility: "private",
      allowedTakerQrl: OTHER_MAKER,
      shareTokenCommitment: shareToken,
    });
    refused(
      () =>
        verifyIntentPosted(
          intentEvent(intentTerms(restricted), restricted),
          heldOrder(restricted),
          T0 + 120,
        ),
      /not allowed/,
    );
  });
});

void describe("OrderFilled reader checks", () => {
  const order = orderTerms();
  const intent = intentTerms(order);
  const fill = fillTerms(order, intent);
  const held = () => ({
    order: heldOrder(order),
    intent: verifyIntentPosted(
      intentEvent(intent, order),
      heldOrder(order),
      T0 + 120,
    ),
  });

  void it("accepts a fill with and without the held order and intent", () => {
    const full = verifyOrderFilled(fillEvent(fill, order), T0 + 180, held());
    assert.equal(full.orderChecked, true);
    assert.equal(full.intentChecked, true);
    const bare = verifyOrderFilled(fillEvent(fill, order), T0 + 180);
    assert.equal(bare.orderChecked, false);
  });

  void it("refuses each mismatched event field", () => {
    const event = fillEvent(fill, order);
    refused(
      () => verifyOrderFilled({ ...event, taker: OTHER_MAKER }, T0 + 180),
      /taker differs/,
    );
    refused(
      () => verifyOrderFilled({ ...event, intentId: bytes32(0x99) }, T0 + 180),
      /intentId differs/,
    );
    refused(
      () => verifyOrderFilled({ ...event, hashlock: bytes32(0x99) }, T0 + 180),
      /hashlock differs/,
    );
    refused(
      () => verifyOrderFilled({ ...event, maker: OTHER_MAKER }, T0 + 180),
      /orderId is not derived/,
    );
    refused(
      () => verifyOrderFilled(event, Number(fill.respondBy)),
      /at or after the FillV2 respondBy/,
    );
  });

  void it("checks the held order: its digest and its expiry", () => {
    const other = orderTerms({ toAmount: "100000000000000000001" });
    const wrongDigest = fillTerms(order, intent, {
      orderDigest: sha256Hex(orderBytes(other)),
    });
    refused(
      () => verifyOrderFilled(fillEvent(wrongDigest, order), T0 + 180, held()),
      /names another order/,
    );
    const shortOrder = orderTerms({ expiresAt: String(T0 + 1000) });
    const shortIntent = intentTerms(shortOrder);
    const late = fillTerms(shortOrder, shortIntent);
    refused(
      () =>
        verifyOrderFilled(fillEvent(late, shortOrder), T0 + 180, {
          order: heldOrder(shortOrder),
        }),
      /after the order's expiry/,
    );
  });

  void it("checks the held intent: digest, taker and release commitment", () => {
    const otherIntent = intentTerms(order, {
      releaseCommitment: bytes32(0x98),
    });
    const heldOther = verifyIntentPosted(
      intentEvent(otherIntent, order),
      heldOrder(order),
      T0 + 120,
    );
    refused(
      () =>
        verifyOrderFilled(fillEvent(fill, order), T0 + 180, {
          order: heldOrder(order),
          intent: heldOther,
        }),
      /names another intent/,
    );
    const mismatch = fillTerms(order, intent, {
      releaseCommitment: bytes32(0x97),
    });
    refused(
      () => verifyOrderFilled(fillEvent(mismatch, order), T0 + 180, held()),
      /taker terms differ/,
    );
  });

  void it("applies the signed-fill timing rules", () => {
    const cases: [Partial<FillV1Terms>, RegExp][] = [
      [{ respondBy: String(T0 + 150 + 59) }, /60 to 900/],
      [{ respondBy: String(T0 + 150 + 901) }, /60 to 900/],
      [{ responderTimeout: String(T0 + 150 + 900 + 600) }, /more than 600/],
      [{ initiatorTimeout: String(T0 + 150 + 7199) }, /twice the responder/],
      [
        {
          responderTimeout: String(T0 + 150 + 7201),
          initiatorTimeout: String(T0 + 150 + 14402),
        },
        /responder timeout exceeds/,
      ],
      [{ hashlock: `0x${"00".repeat(32)}` }, /hashlock cannot be zero/],
    ];
    for (const [overrides, pattern] of cases) {
      const terms = fillTerms(order, intent, overrides);
      refused(
        () => verifyOrderFilled(fillEvent(terms, order), T0 + 180),
        pattern,
      );
    }
    const wide = fillTerms(order, intent, {
      initiatorTimeout: String(T0 + 150 + 4 * 3600 + 2),
      responderTimeout: String(T0 + 150 + 2 * 3600),
    });
    assert.ok(verifyOrderFilled(fillEvent(wide, order), T0 + 180));
    refused(
      () => verifyOrderFilled(fillEvent(wide, order), T0 + 180, held()),
      /initiator timeout exceeds/,
    );
  });
});

// --- the unsigned checks agree with the signed path --------------------------

const makerKey = testKey(71);
const takerKey = testKey(72);

function sign(payload: TypedDataPayload, key: ReturnType<typeof testKey>) {
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(
    signature,
    computeMessageDigest(protocolMessageBytes(payload)),
    key.secretKey,
    false,
    SCHEME_TAG_MSG,
  );
  return {
    signature: `0x${Buffer.from(signature).toString("hex")}`,
    publicKey: key.publicKey,
    descriptor: "0x010000",
  };
}

function signedOrder(terms: SignedOrderTerms) {
  const auth = {
    version: "2",
    scheme: "qrl-sign-message-v2",
    issuedAt: Number(terms.issuedAt),
    expiresAt: Number(terms.expiresAt),
    nonce: terms.nonce,
    makerTokenCommitment: terms.makerTokenCommitment,
    shareTokenCommitment: terms.shareTokenCommitment,
    ...sign(buildOrderV1Payload(terms, "qrl-sign-message-v2"), makerKey),
  };
  const body: Record<string, unknown> = {
    direction: terms.direction,
    asset: terms.asset,
    fromAmount: terms.fromAmount,
    toAmount: terms.toAmount,
    makerEthAccount: terms.makerEthAccount.split(":")[2],
    makerQrlAccount: terms.makerQrlAccount,
    visibility: terms.visibility,
    ...(terms.prelocked
      ? {
          prelock: {
            hashlock: terms.hashlock,
            initiatorTimeout: Number(terms.initiatorTimeout),
          },
        }
      : {}),
  };
  return { body, auth };
}

function outcome(run: () => unknown): boolean {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

void describe("unsigned checks agree with the signed verifiers", () => {
  const base = { makerQrlAccount: makerKey.account };

  void it("at the order lifetime, issuance, expiry and prelock boundaries", () => {
    const now = T0;
    const variants: Partial<SignedOrderTerms>[] = [
      {},
      { issuedAt: String(now - 10), expiresAt: String(now - 10 + 48 * 3600) },
      {
        issuedAt: String(now - 10),
        expiresAt: String(now - 10 + 48 * 3600 + 1),
      },
      { issuedAt: String(now + 300), expiresAt: String(now + 3600) },
      { issuedAt: String(now + 301), expiresAt: String(now + 3600) },
      { issuedAt: String(now - 10), expiresAt: String(now + 60) },
      { issuedAt: String(now - 10), expiresAt: String(now + 59) },
      { issuedAt: String(now + 10), expiresAt: String(now + 10) },
      ...[3 * 3600 - 1, 3 * 3600, 72 * 3600, 72 * 3600 + 1].map((window) => ({
        prelocked: true,
        hashlock: bytes32(0x77),
        issuedAt: String(now),
        initiatorTimeout: String(now + window),
        expiresAt: String(now + 3600),
      })),
      {
        prelocked: true,
        hashlock: bytes32(0x77),
        issuedAt: String(now),
        initiatorTimeout: String(now + 4 * 3600),
        expiresAt: String(now + 4 * 3600 + 1),
      },
      { visibility: "private" },
    ];
    for (const variant of variants) {
      const terms = orderTerms({ ...base, ...variant });
      const { body, auth } = signedOrder(terms);
      const signed = outcome(() => verifyOrderV1(body, auth, { now }));
      const unsigned = outcome(() =>
        verifyOrderPosted(postedEvent(terms), policy, now),
      );
      assert.equal(unsigned, signed, JSON.stringify(variant));
    }
  });

  void it("at the fill response, runway and window boundaries", () => {
    const now = T0 + 180;
    const order = orderTerms(base);
    const { body, auth } = signedOrder(order);
    const verifiedOrder = verifyOrderV1(body, auth, { now: T0 });
    const intent = intentTerms(order, { takerQrlAccount: takerKey.account });
    const intentAuth = {
      version: "2",
      scheme: "qrl-sign-message-v2",
      issuedAt: Number(intent.issuedAt),
      expiresAt: Number(intent.expiresAt),
      nonce: intent.requestNonce,
      ...sign(
        buildFillIntentV1Payload(intent, "qrl-sign-message-v2"),
        takerKey,
      ),
    };
    const intentBody = {
      orderDigest: intent.orderDigest,
      takerEthAccount: intent.takerEthAccount.split(":")[2],
      takerQrlAccount: intent.takerQrlAccount,
      releaseCommitment: intent.releaseCommitment,
    };
    const verifiedIntent = verifyFillIntentV1(
      intentBody,
      intentAuth,
      verifiedOrder,
      {
        now: T0 + 120,
      },
    );
    const issued = T0 + 150;
    const variants: Partial<FillV1Terms>[] = [
      {},
      { respondBy: String(issued + 60) },
      { respondBy: String(issued + 59) },
      { respondBy: String(issued + 900) },
      { respondBy: String(issued + 901) },
      {
        respondBy: String(issued + 900),
        responderTimeout: String(issued + 1501),
        initiatorTimeout: String(issued + 3002),
      },
      {
        respondBy: String(issued + 900),
        responderTimeout: String(issued + 1500),
        initiatorTimeout: String(issued + 3000),
      },
      {
        responderTimeout: String(issued + 3600),
        initiatorTimeout: String(issued + 7199),
      },
      {
        responderTimeout: String(issued + 7200),
        initiatorTimeout: String(issued + 14400),
      },
      {
        responderTimeout: String(issued + 7201),
        initiatorTimeout: String(issued + 14402),
      },
      {
        responderTimeout: String(issued + 3600),
        initiatorTimeout: String(issued + 14401),
      },
      {
        issuedAt: String(T0 + 99),
        respondBy: String(T0 + 99 + 900),
        responderTimeout: String(T0 + 99 + 3600),
        initiatorTimeout: String(T0 + 99 + 7200),
      },
      {
        issuedAt: String(T0 + 200),
        respondBy: String(T0 + 200 + 900),
        responderTimeout: String(T0 + 200 + 3600),
        initiatorTimeout: String(T0 + 200 + 7200),
      },
    ];
    const registryOrder = heldOrder(order);
    const registryIntent = verifyIntentPosted(
      intentEvent(intent, order),
      registryOrder,
      T0 + 120,
    );
    for (const variant of variants) {
      const terms = fillTerms(order, intent, variant);
      const fillAuth = {
        version: "2",
        scheme: "qrl-sign-message-v2",
        issuedAt: Number(terms.issuedAt),
        expiresAt: Number(terms.respondBy),
        nonce: terms.fillNonce,
        ...sign(buildFillV1Payload(terms, "qrl-sign-message-v2"), makerKey),
      };
      const fillBody = {
        orderDigest: terms.orderDigest,
        intentDigest: terms.intentDigest,
        takerEthAccount: terms.takerEthAccount.split(":")[2],
        takerQrlAccount: terms.takerQrlAccount,
        releaseCommitment: terms.releaseCommitment,
        hashlock: terms.hashlock,
        initiatorTimeout: Number(terms.initiatorTimeout),
        responderTimeout: Number(terms.responderTimeout),
      };
      const signed = outcome(() =>
        verifyFillV1(fillBody, fillAuth, verifiedOrder, verifiedIntent, {
          now,
        }),
      );
      const unsigned = outcome(() =>
        verifyOrderFilled(fillEvent(terms, order), now, {
          order: registryOrder,
          intent: registryIntent,
        }),
      );
      assert.equal(unsigned, signed, JSON.stringify(variant));
    }
  });
});

// --- real RC1 logs ----------------------------------------------------------

const fixtureUrl = new URL(
  "./registry-rc1-fixture.json",
  import.meta.url.replace("/dist/", "/src/"),
);

void describe(
  "registry logs of the RC1 smoke run",
  { skip: !existsSync(fixtureUrl) },
  () => {
    void it("decodes each event by its 64-byte topics and passes the reader checks", () => {
      const fixture: unknown = JSON.parse(readFileSync(fixtureUrl, "utf8"));
      assert.ok(
        typeof fixture === "object" && fixture !== null && "logs" in fixture,
      );
      const logs = fixture.logs;
      assert.ok(Array.isArray(logs));
      const kinds = logs.map((log: unknown) => {
        assert.ok(
          typeof log === "object" &&
            log !== null &&
            "topics" in log &&
            "data" in log,
        );
        const { topics, data } = log;
        assert.ok(Array.isArray(topics) && typeof data === "string");
        return decodeRegistryLog({ topics: topics.map(String), data }).kind;
      });
      assert.deepEqual(kinds, [
        "OrderPosted",
        "IntentPosted",
        "OrderFilled",
        "OrderPosted",
        "OrderCancelled",
        "MakerEndpoint",
      ]);
      assert.equal(
        registryEventTopic("OrderPosted").slice(0, 18),
        "0x1b6173979128c3e0",
      );
      assert.equal(deriveRegistryOrderId(MAKER, bytes32(1)).length, 66);
    });
  },
);

// --- one shared file -----------------------------------------------------------

const sharedSources = [
  new URL("./registry-payload.ts", import.meta.url.replace("/dist/", "/src/")),
  new URL(
    "../../marketmaker/src/registry-payload.ts",
    import.meta.url.replace("/dist/", "/src/"),
  ),
];

void it(
  "keeps the server and market maker copies of the registry verifier byte-identical",
  { skip: !sharedSources.every((source) => existsSync(source)) },
  () => {
    const [server, maker] = sharedSources.map((source) => readFileSync(source));
    assert.ok(server !== undefined && maker !== undefined);
    assert.equal(Buffer.compare(server, maker), 0);
  },
);
