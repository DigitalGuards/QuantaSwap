// Read-only QRL JSON-RPC for the registry index. Every answer is untrusted:
// numbers, hashes and logs are parsed strictly, response bodies are bounded,
// and an endpoint is used only after its chain id and block 0 hash match the
// pinned deployment profile.

import { isArray, isRecord } from "./guards.js";

export interface RegistryBlock {
  number: number;
  hash: string;
  timestamp: number;
}

export interface RegistryRpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  logIndex: number;
  removed: boolean;
}

/** The calls the index makes. One instance talks to one endpoint. */
export interface RegistryRpc {
  chainId(): Promise<bigint>;
  blockNumber(): Promise<number>;
  getBlock(number: number): Promise<RegistryBlock | null>;
  getLogs(filter: {
    address: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<RegistryRpcLog[]>;
}

export class RegistryRpcError extends Error {
  override readonly name = "RegistryRpcError";
}

/** An answer over the byte or log bound: the caller may ask for less. */
export class RegistryRpcBoundError extends RegistryRpcError {}

const QUANTITY_RE = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
const HASH_RE = /^0x[0-9a-f]{128}$/;
const ADDRESS_RE = /^Q[0-9a-fA-F]{128}$/;
const DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

function fail(message: string): never {
  throw new RegistryRpcError(message);
}

export function parseQuantity(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !QUANTITY_RE.test(raw.toLowerCase())) {
    fail(`${what} is not a quantity`);
  }
  const value = Number(BigInt(raw));
  if (!Number.isSafeInteger(value)) fail(`${what} is out of range`);
  return value;
}

function parseHash(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !HASH_RE.test(raw.toLowerCase())) {
    fail(`${what} is not a 64-byte hash`);
  }
  return raw.toLowerCase();
}

export function parseBlock(raw: unknown): RegistryBlock | null {
  if (raw === null) return null;
  if (!isRecord(raw)) fail("block is not an object");
  return {
    number: parseQuantity(raw.number, "block number"),
    hash: parseHash(raw.hash, "block hash"),
    timestamp: parseQuantity(raw.timestamp, "block timestamp"),
  };
}

export function parseLog(raw: unknown): RegistryRpcLog {
  if (!isRecord(raw)) fail("log is not an object");
  const address = raw.address;
  if (typeof address !== "string" || !ADDRESS_RE.test(address)) {
    fail("log address is invalid");
  }
  const topics = raw.topics;
  if (!isArray(topics) || topics.length > 4) fail("log topics are invalid");
  const parsedTopics = topics.map((topic) => parseHash(topic, "log topic"));
  const data = raw.data;
  if (typeof data !== "string" || !DATA_RE.test(data)) {
    fail("log data is invalid");
  }
  const removed = raw.removed ?? false;
  if (typeof removed !== "boolean") fail("log removed flag is invalid");
  return {
    address: `Q${address.slice(1).toLowerCase()}`,
    topics: parsedTopics,
    data: data.toLowerCase(),
    blockNumber: parseQuantity(raw.blockNumber, "log block number"),
    blockHash: parseHash(raw.blockHash, "log block hash"),
    transactionHash: parseHash(raw.transactionHash, "log transaction hash"),
    logIndex: parseQuantity(raw.logIndex, "log index"),
    removed,
  };
}

function toQuantity(value: number): string {
  return `0x${value.toString(16)}`;
}

export interface HttpRegistryRpcOptions {
  timeoutMs: number;
  /** Largest response body read, in bytes. */
  maxResponseBytes: number;
  /** Largest number of logs one getLogs answer may hold. */
  maxLogs: number;
  fetch?: typeof fetch;
}

async function readBounded(response: Response, max: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    throw new RegistryRpcBoundError("response body exceeds the bound");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new RegistryRpcBoundError("response body exceeds the bound");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

/** JSON-RPC over HTTP(S) to one endpoint. Error messages never carry the URL,
 *  which may hold an access key. */
export class HttpRegistryRpc implements RegistryRpc {
  private nextId = 1;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly url: string,
    private readonly options: HttpRegistryRpcOptions,
  ) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
        redirect: "error",
      });
    } catch {
      fail(`${method} request failed or timed out`);
    }
    if (!response.ok) fail(`${method} answered HTTP ${response.status}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        await readBounded(response, this.options.maxResponseBytes),
      );
    } catch (error) {
      if (error instanceof RegistryRpcError) throw error;
      fail(`${method} answered invalid JSON`);
    }
    if (!isRecord(parsed) || parsed.id !== id) {
      fail(`${method} answered a malformed response`);
    }
    if (parsed.error !== undefined) fail(`${method} returned an error`);
    if (!("result" in parsed)) fail(`${method} returned no result`);
    return parsed.result;
  }

  async chainId(): Promise<bigint> {
    const raw = await this.call("qrl_chainId", []);
    return BigInt(parseQuantity(raw, "chain id"));
  }

  async blockNumber(): Promise<number> {
    return parseQuantity(await this.call("qrl_blockNumber", []), "head");
  }

  async getBlock(number: number): Promise<RegistryBlock | null> {
    const raw = await this.call("qrl_getBlockByNumber", [
      toQuantity(number),
      false,
    ]);
    const block = parseBlock(raw);
    if (block !== null && block.number !== number) {
      fail("block answer names another height");
    }
    return block;
  }

  async getLogs(filter: {
    address: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<RegistryRpcLog[]> {
    const raw = await this.call("qrl_getLogs", [
      {
        address: filter.address,
        fromBlock: toQuantity(filter.fromBlock),
        toBlock: toQuantity(filter.toBlock),
      },
    ]);
    if (!isArray(raw)) fail("getLogs answer is not a list");
    if (raw.length > this.options.maxLogs) {
      throw new RegistryRpcBoundError("getLogs answer exceeds the log bound");
    }
    return raw.map(parseLog);
  }
}
