// The LP kit's copy of the registry verifier: byte-identical to the order
// book's, and usable with the kit's own asset table.

import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { it } from "node:test";
import { ASSETS, isAssetSymbol } from "./assets.js";
import { isArray, isRecord } from "./guards.js";
import {
  decodeRegistryLog,
  verifyOrderFilled,
  verifyOrderPosted,
  type RegistryTermPolicy,
} from "./registry-payload.js";

const source = (path: string): URL =>
  new URL(path, import.meta.url.replace("/dist/", "/src/"));

const copies = [
  source("./registry-payload.ts"),
  source("../../server/src/registry-payload.ts"),
];

void it(
  "keeps the market maker and order book copies of the registry verifier byte-identical",
  { skip: !copies.every((copy) => existsSync(copy)) },
  () => {
    const [kit, book] = copies.map((copy) => readFileSync(copy));
    assert.ok(kit !== undefined && book !== undefined);
    assert.equal(Buffer.compare(kit, book), 0);
  },
);

const policy: RegistryTermPolicy = {
  assetBounds(asset) {
    if (!isAssetSymbol(asset)) return undefined;
    return { min: ASSETS[asset].minBaseUnits, max: 10n ** 30n };
  },
  qrlBounds: { min: 10n ** 15n, max: 10n ** 30n },
};

const fixture = source("../../server/src/registry-rc1-fixture.json");

void it(
  "verifies the recorded RC1 order and fill with the kit's asset table",
  { skip: !existsSync(fixture) },
  () => {
    const raw: unknown = JSON.parse(readFileSync(fixture, "utf8"));
    assert.ok(isRecord(raw));
    const logs = raw.logs;
    const blocks = raw.blocks;
    assert.ok(isArray(logs) && isArray(blocks));
    const timestamps = new Map<string, number>();
    for (const block of blocks) {
      assert.ok(isRecord(block));
      timestamps.set(String(block.number), Number(block.timestamp));
    }
    const at = (log: Record<string, unknown>): number => {
      const value = timestamps.get(String(log.blockNumber));
      assert.ok(value !== undefined);
      return value;
    };
    const [postedLog, , filledLog] = logs;
    assert.ok(isRecord(postedLog) && isRecord(filledLog));
    const decode = (log: Record<string, unknown>) => {
      const topics = log.topics;
      assert.ok(isArray(topics));
      return decodeRegistryLog({
        topics: topics.map(String),
        data: String(log.data),
      });
    };
    const posted = decode(postedLog);
    assert.equal(posted.kind, "OrderPosted");
    const order = verifyOrderPosted(posted, policy, at(postedLog));
    const filled = decode(filledLog);
    assert.equal(filled.kind, "OrderFilled");
    const fill = verifyOrderFilled(filled, at(filledLog), { order });
    assert.equal(fill.orderChecked, true);
  },
);
