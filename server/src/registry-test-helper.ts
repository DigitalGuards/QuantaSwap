// Test helper for the registry index: canonical unsigned payloads built with
// the book's own encoders, registry logs encoded in QRVM-512 words, and an
// in-memory chain that can reorg.

import {
  ORDER_V1_DEPLOYMENT,
  buildFillIntentV1Payload,
  buildFillV1Payload,
  buildOrderV1Payload,
  computeMakerTokenCommitment,
  computeReleaseCommitment,
  type FillIntentV1Terms,
  type FillV1Terms,
  type SignedOrderTerms,
} from "./order-signing.js";
import { protocolMessageBytes } from "./protocol-v2-wire.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  bytesToHex,
  deriveRegistryOrderId,
  registryAccountTopic,
  registryBytes32Topic,
  registryEventTopic,
  sha256Hex,
} from "./registry-payload.js";
import type {
  RegistryBlock,
  RegistryRpc,
  RegistryRpcLog,
} from "./registry-rpc.js";

export const REGISTRY = `Q${"fe".repeat(64)}`;
export const MAKER = `Q${"1a".repeat(64)}`;
export const OTHER_MAKER = `Q${"3c".repeat(64)}`;
export const TAKER = `Q${"2b".repeat(64)}`;
export const T0 = 1_797_235_000;
const ZERO = `0x${"00".repeat(32)}`;

export function bytes32(byte: number): string {
  return `0x${byte.toString(16).padStart(2, "0").repeat(32)}`;
}

export function orderTerms(
  overrides: Partial<SignedOrderTerms> = {},
): SignedOrderTerms {
  return {
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "50000000000000000",
    toAmount: "100000000000000000000",
    makerEthAccount: `eip155:11155111:0x${"11".repeat(20)}`,
    makerQrlAccount: MAKER,
    visibility: "public",
    allowedTakerEth: "",
    allowedTakerQrl: "",
    prelocked: false,
    hashlock: ZERO,
    initiatorTimeout: "0",
    issuedAt: String(T0 - 10),
    expiresAt: String(T0 + 1800),
    nonce: bytes32(0x41),
    makerTokenCommitment: computeMakerTokenCommitment("42".repeat(32)),
    shareTokenCommitment: ZERO,
    ...ORDER_V1_DEPLOYMENT,
    ...overrides,
  };
}

export function orderBytes(terms: SignedOrderTerms): Uint8Array {
  return protocolMessageBytes(
    buildOrderV1Payload(terms, "qrl-sign-message-v2"),
  );
}

export function orderIdOf(terms: SignedOrderTerms): string {
  return deriveRegistryOrderId(terms.makerQrlAccount, terms.nonce);
}

export function intentTerms(
  order: SignedOrderTerms,
  overrides: Partial<FillIntentV1Terms> = {},
): FillIntentV1Terms {
  const orderDigest = sha256Hex(orderBytes(order));
  const requestNonce = bytes32(0x51);
  return {
    orderDigest,
    requestNonce,
    takerEthAccount: `eip155:11155111:0x${"22".repeat(20)}`,
    takerQrlAccount: TAKER,
    releaseCommitment: computeReleaseCommitment(
      orderDigest,
      requestNonce,
      bytes32(0x52),
    ),
    issuedAt: String(T0 + 100),
    expiresAt: String(T0 + 200),
    ...ORDER_V1_DEPLOYMENT,
    ...overrides,
  };
}

export function intentBytes(terms: FillIntentV1Terms): Uint8Array {
  return protocolMessageBytes(
    buildFillIntentV1Payload(terms, "qrl-sign-message-v2"),
  );
}

export function fillTerms(
  order: SignedOrderTerms,
  intent: FillIntentV1Terms,
  overrides: Partial<FillV1Terms> = {},
): FillV1Terms {
  return {
    orderDigest: sha256Hex(orderBytes(order)),
    orderNonce: order.nonce,
    intentDigest: sha256Hex(intentBytes(intent)),
    fillNonce: bytes32(0x61),
    takerEthAccount: intent.takerEthAccount,
    takerQrlAccount: intent.takerQrlAccount,
    releaseCommitment: intent.releaseCommitment,
    hashlock: bytes32(0x62),
    initiatorTimeout: String(T0 + 150 + 7200),
    responderTimeout: String(T0 + 150 + 3600),
    issuedAt: String(T0 + 150),
    respondBy: String(T0 + 150 + 900),
    ...ORDER_V1_DEPLOYMENT,
    ...overrides,
  };
}

export function fillBytes(terms: FillV1Terms): Uint8Array {
  return protocolMessageBytes(buildFillV1Payload(terms, "qrl-sign-message-v2"));
}

// --- log encoding (QRVM-512: 64-byte words) --------------------------------

const WORD_HEX = 128;

function uintWord(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(WORD_HEX, "0");
}

function bytes32Word(value: string): string {
  return `${value.slice(2)}${"0".repeat(WORD_HEX / 2)}`;
}

function tail(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes).slice(2);
  const padded = Math.ceil(hex.length / WORD_HEX) * WORD_HEX;
  return uintWord(bytes.length) + hex.padEnd(padded, "0");
}

export interface EncodedLog {
  topics: string[];
  data: string;
}

export function orderPostedLog(
  maker: string,
  orderId: string,
  expiresAt: bigint | number,
  payload: Uint8Array,
): EncodedLog {
  return {
    topics: [
      registryEventTopic("OrderPosted"),
      registryAccountTopic(maker),
      registryBytes32Topic(orderId),
    ],
    data: `0x${uintWord(expiresAt)}${uintWord(128)}${tail(payload)}`,
  };
}

export function orderCancelledLog(maker: string, orderId: string): EncodedLog {
  return {
    topics: [
      registryEventTopic("OrderCancelled"),
      registryAccountTopic(maker),
      registryBytes32Topic(orderId),
    ],
    data: "0x",
  };
}

export function intentPostedLog(
  maker: string,
  orderId: string,
  taker: string,
  intentId: string,
  expiresAt: bigint | number,
  payload: Uint8Array,
): EncodedLog {
  return {
    topics: [
      registryEventTopic("IntentPosted"),
      registryAccountTopic(maker),
      registryBytes32Topic(orderId),
      registryAccountTopic(taker),
    ],
    data: `0x${bytes32Word(intentId)}${uintWord(expiresAt)}${uintWord(192)}${tail(payload)}`,
  };
}

export function orderFilledLog(
  maker: string,
  orderId: string,
  taker: string,
  intentId: string,
  hashlock: string,
  payload: Uint8Array,
): EncodedLog {
  return {
    topics: [
      registryEventTopic("OrderFilled"),
      registryAccountTopic(maker),
      registryBytes32Topic(orderId),
      registryAccountTopic(taker),
    ],
    data: `0x${bytes32Word(intentId)}${bytes32Word(hashlock)}${uintWord(192)}${tail(payload)}`,
  };
}

export function makerEndpointLog(
  maker: string,
  expiresAt: bigint | number,
  endpoint: string,
): EncodedLog {
  return {
    topics: [registryEventTopic("MakerEndpoint"), registryAccountTopic(maker)],
    data: `0x${uintWord(expiresAt)}${uintWord(128)}${tail(new TextEncoder().encode(endpoint))}`,
  };
}

// --- in-memory chain --------------------------------------------------------

interface FakeBlock {
  number: number;
  hash: string;
  timestamp: number;
  logs: EncodedLog[];
}

function blockHash(number: number, fork: number): string {
  const seed = `${number.toString(16).padStart(8, "0")}${fork
    .toString(16)
    .padStart(8, "0")}`;
  return `0x${seed.repeat(8)}`;
}

/** A chain of 60-second blocks starting at block 0. `fork` changes the hash
 *  of every block it builds, so a rebuilt suffix is a reorg. */
export class FakeChain implements RegistryRpc {
  blocks: FakeBlock[] = [];
  calls = 0;
  failNext = 0;
  chain = BigInt(protocolV2Config.qrlChainId);
  private fork = 0;

  constructor(
    length: number,
    private readonly address = REGISTRY,
    private readonly startTime = T0 - 600,
  ) {
    for (let number = 0; number < length; number += 1) this.append([]);
  }

  /** Appends a block carrying `logs`, in order. */
  append(logs: EncodedLog[], timestamp?: number): FakeBlock {
    const number = this.blocks.length;
    const block: FakeBlock = {
      number,
      hash:
        number === 0
          ? protocolV2Config.qrlGenesisHash.toLowerCase()
          : blockHash(number, this.fork),
      timestamp: timestamp ?? this.startTime + number * 60,
      logs,
    };
    this.blocks.push(block);
    return block;
  }

  /** Drops every block from `number` on; the next appends form a new fork. */
  reorgFrom(number: number): void {
    this.blocks = this.blocks.slice(0, number);
    this.fork += 1;
  }

  get head(): number {
    return this.blocks.length - 1;
  }

  private tick(): void {
    this.calls += 1;
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("injected RPC failure");
    }
  }

  chainId(): Promise<bigint> {
    this.tick();
    return Promise.resolve(this.chain);
  }

  blockNumber(): Promise<number> {
    this.tick();
    return Promise.resolve(this.head);
  }

  getBlock(number: number): Promise<RegistryBlock | null> {
    this.tick();
    const block = this.blocks[number];
    return Promise.resolve(
      block === undefined
        ? null
        : { number, hash: block.hash, timestamp: block.timestamp },
    );
  }

  getLogs(filter: {
    address: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<RegistryRpcLog[]> {
    this.tick();
    const out: RegistryRpcLog[] = [];
    if (filter.address.toLowerCase() !== this.address.toLowerCase()) {
      return Promise.resolve(out);
    }
    for (const block of this.blocks.slice(
      filter.fromBlock,
      filter.toBlock + 1,
    )) {
      block.logs.forEach((log, logIndex) => {
        out.push({
          address: `Q${this.address.slice(1).toLowerCase()}`,
          topics: log.topics,
          data: log.data,
          blockNumber: block.number,
          blockHash: block.hash,
          transactionHash: `0x${block.hash.slice(2, 66)}${logIndex
            .toString(16)
            .padStart(64, "0")}`,
          logIndex,
          removed: false,
        });
      });
    }
    return Promise.resolve(out);
  }
}
