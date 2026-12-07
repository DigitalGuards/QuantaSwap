// Settings, state files and the narrow entry points of the request mode.

import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  configWith,
  DEPLOYMENT,
  MAKER_SEED,
  TAKER_SEED,
} from "./maker-test-harness.js";
import { stateModeFor } from "./config.js";
import { OrderBookClient } from "./orderbook.js";
import {
  ProtocolSigner,
  allowedTakerOf,
  verifyFillIntentV1,
  computeOrderDigest,
} from "./protocol-signing.js";
import { StateFile } from "./state.js";

const STATE = join(mkdtempSync(join(tmpdir(), "quantaswap-config-")), "s.json");
const NOW = 1_800_000_000;

void describe("request mode settings", () => {
  void it("is off by default and a ladder maker is unchanged", () => {
    const cfg = configWith({});
    assert.equal(cfg.requestMode, null);
    assert.equal(cfg.tickMs, 15_000);
    assert.equal(cfg.initiatorWindowS, 7200);
    assert.equal(cfg.responderWindowS, 3600);
  });

  void it("turns on with the defaults of the contract", () => {
    const cfg = configWith({ MM_REQUEST_MODE: "true", MM_STATE_FILE: STATE });
    const rm = cfg.requestMode;
    assert.ok(rm !== null);
    assert.equal(rm.maxInflight, 2);
    assert.equal(rm.maxUnanswered, 4);
    assert.equal(rm.dayMaxSwaps, 40);
    assert.equal(rm.spreadBps, 100n);
    assert.equal(rm.orderLifetimeS, 480);
    assert.equal(rm.cooldownS, 86_400);
    assert.equal(rm.earlyReleaseCooldownS, 600);
    assert.equal(rm.maxMidAgeS, 600);
    assert.equal(rm.qrlFloorWei, 5n * 10n ** 18n);
    const eth = rm.assetLimits.get("ETH");
    assert.ok(eth !== undefined);
    assert.equal(eth.perOrderMin, 10n ** 15n);
    assert.equal(eth.perOrderMax, 10n ** 17n);
    assert.equal(eth.hourBudget, 3n * 10n ** 17n);
    assert.equal(eth.floor, 5n * 10n ** 16n);
    assert.equal(cfg.tickMs, 5_000);
    assert.equal(cfg.initiatorWindowS, 4500);
    assert.equal(cfg.responderWindowS, 1800);
  });

  void it("reads the USDC limits in human units", () => {
    const cfg = configWith({
      MM_REQUEST_MODE: "true",
      MM_STATE_FILE: STATE,
      MM_ASSETS: "ETH,USDC",
    });
    const usdc = cfg.requestMode?.assetLimits.get("USDC");
    assert.ok(usdc !== undefined);
    assert.equal(usdc.perOrderMin, 1_000_000n);
    assert.equal(usdc.perOrderMax, 200_000_000n);
    assert.equal(usdc.hourBudget, 600_000_000n);
  });

  void it("refuses a limit that is no positive number", () => {
    for (const [name, value] of [
      ["MM_REQUEST_MAX_INFLIGHT", "0"],
      ["MM_REQUEST_MAX_INFLIGHT", "-1"],
      ["MM_REQUEST_MAX_UNANSWERED", "abc"],
      ["MM_REQUEST_DAY_MAX_SWAPS", "NaN"],
      ["MM_REQUEST_DAY_MAX_SWAPS", "1001"],
      ["MM_REQUEST_MAX_INFLIGHT", "0.5"],
      ["MM_REQUEST_MAX_INFLIGHT", "1.5"],
      ["MM_REQUEST_MAX_UNANSWERED", "2.5"],
      ["MM_REQUEST_ETH_MAX", "0"],
      ["MM_REQUEST_ETH_MIN", "0"],
      ["MM_REQUEST_ETH_HOUR_BUDGET", "0"],
      ["MM_REQUEST_SPREAD_BPS", "0"],
      ["MM_REQUEST_SPREAD_BPS", "10000"],
      ["MM_REQUEST_ORDER_LIFETIME_S", "100"],
      ["MM_REQUEST_MAX_MID_AGE_S", "0"],
      ["MM_REQUEST_COOLDOWN_S", "0"],
      ["MM_REQUEST_SPONSOR_FEE_QRL_WEI", "0"],
    ] as const) {
      assert.throws(
        () =>
          configWith({
            MM_REQUEST_MODE: "true",
            MM_STATE_FILE: STATE,
            [name]: value,
          }),
        new RegExp(name),
        `${name}=${value}`,
      );
    }
  });

  void it("refuses a minimum above the maximum", () => {
    assert.throws(
      () =>
        configWith({
          MM_REQUEST_MODE: "true",
          MM_STATE_FILE: STATE,
          MM_REQUEST_ETH_MIN: "0.5",
        }),
      /MM_REQUEST_ETH_MIN/,
    );
  });

  void it("refuses to start without its own state file, or on the ladder's", () => {
    assert.throws(
      () => configWith({ MM_REQUEST_MODE: "true" }),
      /MM_STATE_FILE is required/,
    );
    const ladderDefault = configWith({}).stateFile;
    // Another spelling of the same file is the same file.
    assert.throws(
      () =>
        configWith({
          MM_REQUEST_MODE: "true",
          MM_STATE_FILE: join(
            dirname(ladderDefault),
            "..",
            "data",
            basename(ladderDefault),
          ),
        }),
      /ladder maker's default state file/,
    );
    assert.throws(
      () =>
        configWith({ MM_REQUEST_MODE: "true", MM_STATE_FILE: ladderDefault }),
      /ladder maker's default state file/,
    );
  });
});

void describe("a state file belongs to one kind of maker", () => {
  const dir = mkdtempSync(join(tmpdir(), "quantaswap-mode-"));

  void it("a request maker's file is refused by a ladder maker", () => {
    const file = join(dir, "request.json");
    const requestState = new StateFile(
      file,
      DEPLOYMENT,
      undefined,
      undefined,
      "request",
    );
    requestState.addCooldown(`Q${"1".repeat(128)}`, NOW + 100);
    assert.throws(
      () => new StateFile(file, DEPLOYMENT, undefined, undefined, "ladder"),
      /belongs to a request maker/,
    );
    // The same maker opens it again.
    const again = new StateFile(
      file,
      DEPLOYMENT,
      undefined,
      undefined,
      "request",
    );
    assert.equal(again.all().length, 0);
  });

  void it("a ladder file with orders is refused by a request maker", () => {
    const file = join(dir, "ladder.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        deployment: DEPLOYMENT,
        orders: [
          {
            id: "a".repeat(64),
            token: "b".repeat(64),
            direction: "eth->qrl",
            asset: "ETH",
            fromAmount: "1",
            toAmount: "1",
            preimage: null,
            hashlock: null,
            initiatorTimeout: null,
            responderTimeout: null,
            takerEthAccount: null,
            takerQrlAccount: null,
            lockSentAt: null,
            claimSentAt: null,
            refundSentAt: null,
            createdAt: NOW,
            deployment: DEPLOYMENT,
          },
        ],
        admissions: [],
      }),
    );
    assert.throws(
      () => new StateFile(file, DEPLOYMENT, undefined, undefined, "request"),
      /belongs to a ladder maker/,
    );
  });

  void it("the credits tool opens a request maker's file in the mode its settings give", () => {
    const cfg = configWith({
      MM_REQUEST_MODE: "true",
      MM_STATE_FILE: join(dir, "credits.json"),
    });
    assert.equal(stateModeFor(cfg), "request");
    assert.equal(stateModeFor(configWith({})), "ladder");
    const file = join(dir, "credits.json");
    new StateFile(
      file,
      DEPLOYMENT,
      undefined,
      undefined,
      "request",
    ).addCooldown(`q${"1".repeat(128)}`, NOW + 100);
    // With the mode the tool passes, the file opens; in the ladder mode it
    // would be refused.
    new StateFile(file, DEPLOYMENT, undefined, undefined, stateModeFor(cfg));
    assert.throws(
      () => new StateFile(file, DEPLOYMENT, undefined, undefined, "ladder"),
      /belongs to a request maker/,
    );
  });

  void it("a ladder file with no orders but admissions or parked credits is not taken over", () => {
    for (const extra of [
      { admissions: [{ id: "a".repeat(64), retainUntil: NOW + 9_999_999 }] },
      {
        admissions: [],
        strandedCredits: [
          {
            orderId: "a".repeat(64),
            leg: "eth",
            token: `0x${"0".repeat(40)}`,
            account: `0x${"1".repeat(40)}`,
            hashlock: `0x${"2".repeat(64)}`,
            amount: "1",
            parkedAt: NOW,
            owner: "maker",
          },
        ],
      },
    ]) {
      const file = join(dir, `ladder-extra-${String(Math.random())}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          deployment: DEPLOYMENT,
          orders: [],
          ...extra,
        }),
      );
      assert.throws(
        () => new StateFile(file, DEPLOYMENT, undefined, undefined, "request"),
        /belongs to a ladder maker/,
      );
    }
  });

  void it("an empty ladder file is taken over by a request maker", () => {
    const file = join(dir, "empty.json");
    new StateFile(file, DEPLOYMENT, undefined, undefined, "ladder").delete("x");
    const state = new StateFile(
      file,
      DEPLOYMENT,
      undefined,
      undefined,
      "request",
    );
    assert.equal(state.all().length, 0);
  });
});

void describe("the private-row entry points stay narrow", () => {
  const maker = new ProtocolSigner(MAKER_SEED);
  const taker = new ProtocolSigner(TAKER_SEED);
  const ethMaker = `0x${"a".repeat(40)}`;
  const ethTaker = `0x${"c".repeat(40)}`;

  void it("the ladder's order signing still refuses a private order", () => {
    assert.throws(
      () =>
        maker.signOrderV1(
          {
            direction: "qrl->eth",
            asset: "ETH",
            fromAmount: "1000000000000000",
            toAmount: "1000000000000000",
            makerEthAccount: ethMaker,
            makerQrlAccount: maker.address,
            visibility: "private",
            allowedTakerEth: ethTaker,
            allowedTakerQrl: taker.address,
          },
          { makerToken: "1".repeat(64), issuedAt: NOW, expiresAt: NOW + 300 },
        ),
      /public signed orders only/,
    );
  });

  void it("the ladder's create call still refuses a private order", async () => {
    const book = new OrderBookClient("http://book.invalid/api", 100);
    const signed = maker.signMadeToSizeOrder(
      {
        direction: "qrl->eth",
        asset: "ETH",
        fromAmount: "1000000000000000",
        toAmount: "1000000000000000",
        makerEthAccount: ethMaker,
        makerQrlAccount: maker.address,
        visibility: "private",
        allowedTakerEth: ethTaker,
        allowedTakerQrl: taker.address,
      },
      {
        issuedAt: NOW,
        expiresAt: NOW + 480,
        nonce: `0x${"2".repeat(64)}`,
        makerTokenCommitment: `0x${"3".repeat(64)}`,
        shareTokenCommitment: `0x${"4".repeat(64)}`,
      },
    );
    await assert.rejects(
      () => book.createSigned(signed, "1".repeat(64)),
      /public signed orders only/,
    );
  });

  void it("made-to-size signing refuses a public order and one that names a single taker", () => {
    const auth = {
      issuedAt: NOW,
      expiresAt: NOW + 480,
      nonce: `0x${"2".repeat(64)}`,
      makerTokenCommitment: `0x${"3".repeat(64)}`,
      shareTokenCommitment: `0x${"4".repeat(64)}`,
    };
    const base = {
      direction: "qrl->eth" as const,
      asset: "ETH" as const,
      fromAmount: "1000000000000000",
      toAmount: "1000000000000000",
      makerEthAccount: ethMaker,
      makerQrlAccount: maker.address,
    };
    assert.throws(
      () => maker.signMadeToSizeOrder({ ...base, visibility: "public" }, auth),
      /private and taker-restricted/,
    );
    assert.throws(
      () =>
        maker.signMadeToSizeOrder(
          { ...base, visibility: "private", allowedTakerEth: ethTaker },
          auth,
        ),
      /private and taker-restricted/,
    );
    assert.throws(
      () =>
        maker.signMadeToSizeOrder(
          {
            ...base,
            visibility: "private",
            allowedTakerEth: ethTaker,
            allowedTakerQrl: taker.address,
          },
          { ...auth, shareTokenCommitment: `0x${"0".repeat(64)}` },
        ),
      /both capability commitments/,
    );
  });

  void it("a restricted fill is refused unless the caller says so", () => {
    const signed = maker.signMadeToSizeOrder(
      {
        direction: "qrl->eth",
        asset: "ETH",
        fromAmount: "1000000000000000",
        toAmount: "1000000000000000",
        makerEthAccount: ethMaker,
        makerQrlAccount: maker.address,
        visibility: "private",
        allowedTakerEth: ethTaker,
        allowedTakerQrl: taker.address,
      },
      {
        issuedAt: NOW,
        expiresAt: NOW + 480,
        nonce: `0x${"2".repeat(64)}`,
        makerTokenCommitment: `0x${"3".repeat(64)}`,
        shareTokenCommitment: `0x${"4".repeat(64)}`,
      },
    );
    assert.throws(
      () =>
        taker.signFillIntentV1({
          order: signed,
          orderDigest: computeOrderDigest(signed.order, signed.auth),
          takerEthAccount: ethTaker,
          releaseSecret: `0x${"5".repeat(64)}`,
          issuedAt: NOW,
        }),
      /public signed orders only/,
    );
    // A signer that is not the named taker is refused even with the flag.
    assert.throws(
      () =>
        maker.signFillIntentV1({
          order: signed,
          orderDigest: computeOrderDigest(signed.order, signed.auth),
          takerEthAccount: ethTaker,
          releaseSecret: `0x${"5".repeat(64)}`,
          restricted: true,
          issuedAt: NOW,
        }),
      /public signed orders only/,
    );
  });

  void it("the proposal check refuses any account but the two the order names", () => {
    const order = maker.signOrderV1(
      {
        direction: "qrl->eth",
        asset: "ETH",
        fromAmount: "1000000000000000",
        toAmount: "1000000000000000",
        makerEthAccount: ethMaker,
        makerQrlAccount: maker.address,
      },
      { makerToken: "1".repeat(64), issuedAt: NOW, expiresAt: NOW + 480 },
    );
    const digest = computeOrderDigest(order.order, order.auth);
    const proposal = taker.signFillIntentV1({
      order,
      orderDigest: digest,
      takerEthAccount: ethTaker,
      releaseSecret: `0x${"5".repeat(64)}`,
      issuedAt: NOW,
    });
    const options = { now: NOW, orderIssuedAt: NOW, orderExpiresAt: NOW + 480 };
    assert.equal(
      verifyFillIntentV1(proposal.intent, proposal.auth, digest, options),
      true,
      "valid without a restriction",
    );
    assert.equal(
      verifyFillIntentV1(proposal.intent, proposal.auth, digest, {
        ...options,
        allowedTaker: { eth: ethTaker, qrl: taker.address },
      }),
      true,
      "valid for the named pair",
    );
    for (const allowedTaker of [
      { eth: ethTaker, qrl: maker.address },
      { eth: `0x${"d".repeat(40)}`, qrl: taker.address },
    ]) {
      assert.equal(
        verifyFillIntentV1(proposal.intent, proposal.auth, digest, {
          ...options,
          allowedTaker,
        }),
        false,
        "refused for another pair",
      );
    }
    assert.throws(() => allowedTakerOf(order.order), /does not name/);
  });
});
