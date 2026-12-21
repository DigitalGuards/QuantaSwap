import { resolve } from "node:path";

export type ProxyTrust = "none" | "loopback" | "all";

/** Optional index of the on-chain OrderRegistry. Off unless an address is set. */
export interface RegistryConfig {
  address: string;
  rpcUrls: string[];
  confirmations: number;
  startBlock: number | null;
  pollMs: number;
  /** Cross-effect: a confirmed registry cancel or fill closes the same
   *  maker's open signed book order with the same id. */
  withdrawSignedOrders: boolean;
  /** Index snapshot, always `<ORDERBOOK_DATA>.registry`. */
  dataFile: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  dataFile: string;
  federationDataFile: string;
  federationPeers: string[];
  federationPeerIds: string[];
  federationPeerTokens: Array<string | null>;
  federationReadToken: string | null;
  federationAllowInsecurePeerTokens: boolean;
  federationOnionOnly: boolean;
  federationOnionProxy: string | null;
  federationSyncMs: number;
  federationRequestTimeoutMs: number;
  corsOrigins: string[];
  /** Signer accounts whose made-to-size quotes bypass the table bound. */
  quoteReservedAccounts: string[];
  presenceTtlS: number;
  proxyTrust: ProxyTrust;
  requestTimeoutMs: number;
  maxInflightMutations: number;
  reservedMakerMutations: number;
  maxInflightBodyReads: number;
  reservedMakerBodyReads: number;
  bodyReadTimeoutMs: number;
  shutdownTimeoutMs: number;
  streamBackpressureMs: number;
  registry: RegistryConfig | null;
}

const MAX_FEDERATION_PEERS = 16;
const FEDERATION_PEER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const FEDERATION_TOKEN_RE = /^[0-9a-f]{64}$/;
export const V3_ONION_HOST_RE = /^[a-z2-7]{56}\.onion$/;

export function isLocalOnionProxyHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "tor";
}

function booleanEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function integerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function nonEmptyEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const value = env[name] ?? fallback;
  if (value.trim() !== value || value.length === 0) {
    throw new Error(
      `${name} must be a non-empty value without surrounding whitespace`,
    );
  }
  return value;
}

function csvEnv(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name];
  if (raw === undefined || raw === "") return [];
  const values = raw.split(",").map((value) => value.trim());
  if (values.some((value) => value.length === 0)) {
    throw new Error(
      `${name} must be a comma-separated list without empty entries`,
    );
  }
  if (new Set(values).size !== values.length)
    throw new Error(`${name} contains duplicates`);
  return values;
}

function federationPeers(env: NodeJS.ProcessEnv): string[] {
  const configured = csvEnv(env, "ORDERBOOK_FEDERATION_PEERS");
  if (configured.length > MAX_FEDERATION_PEERS) {
    throw new Error(
      `ORDERBOOK_FEDERATION_PEERS cannot contain more than ${MAX_FEDERATION_PEERS} peers`,
    );
  }
  const peers = configured.map((raw) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("ORDERBOOK_FEDERATION_PEERS contains an invalid URL");
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw new Error(
        "ORDERBOOK_FEDERATION_PEERS URLs must be plain HTTP(S) base URLs",
      );
    }
    if (
      (url.hostname.endsWith(".onion") || url.hostname.endsWith(".onion.")) &&
      !V3_ONION_HOST_RE.test(url.hostname)
    ) {
      throw new Error(
        "ORDERBOOK_FEDERATION_PEERS onion URLs must use canonical v3 hostnames",
      );
    }
    url.pathname = url.pathname.replace(/\/$/, "");
    return url.toString().replace(/\/$/, "");
  });
  if (new Set(peers).size !== peers.length) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEERS contains equivalent duplicate URLs",
    );
  }
  return peers;
}

function federationPeerIds(
  env: NodeJS.ProcessEnv,
  peers: readonly string[],
): string[] {
  const configured = csvEnv(env, "ORDERBOOK_FEDERATION_PEER_IDS");
  if (configured.length === 0)
    return peers.map((_peer, index) => `peer-${index + 1}`);
  if (configured.length !== peers.length) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_IDS must contain one id for every peer",
    );
  }
  if (configured.some((id) => !FEDERATION_PEER_ID_RE.test(id))) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_IDS entries must be lowercase letters, numbers, or internal hyphens",
    );
  }
  return configured;
}

function federationPeerTokens(
  env: NodeJS.ProcessEnv,
  peers: readonly string[],
): Array<string | null> {
  const raw = env["ORDERBOOK_FEDERATION_PEER_TOKENS"];
  if (raw === undefined || raw === "") return peers.map(() => null);
  const rawTokens = raw.split(",");
  if (rawTokens.length !== peers.length) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_TOKENS must contain one token for every peer",
    );
  }
  if (
    rawTokens.some((token) => token !== "-" && !FEDERATION_TOKEN_RE.test(token))
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_TOKENS entries must be 32 bytes of lowercase hex or -",
    );
  }
  return rawTokens.map((token) => (token === "-" ? null : token));
}

function federationOnionProxy(env: NodeJS.ProcessEnv): string | null {
  const raw = env["ORDERBOOK_FEDERATION_ONION_PROXY"];
  if (raw === undefined || raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("ORDERBOOK_FEDERATION_ONION_PROXY contains an invalid URL");
  }
  if (
    url.protocol !== "socks5h:" ||
    url.hostname === "" ||
    !isLocalOnionProxyHost(url.hostname) ||
    url.port === "" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_ONION_PROXY must be a plain socks5h URL with an explicit port",
    );
  }
  return url.toString().replace(/\/$/, "");
}

function federationReadToken(env: NodeJS.ProcessEnv): string | null {
  const raw = env["ORDERBOOK_FEDERATION_READ_TOKEN"];
  if (raw === undefined || raw === "") return null;
  if (!FEDERATION_TOKEN_RE.test(raw)) {
    throw new Error(
      "ORDERBOOK_FEDERATION_READ_TOKEN must be 32 bytes of lowercase hex",
    );
  }
  return raw;
}

function quoteReservedAccounts(env: NodeJS.ProcessEnv): string[] {
  const accounts = csvEnv(env, "ORDERBOOK_QUOTE_RESERVED");
  if (accounts.length > 16)
    throw new Error("ORDERBOOK_QUOTE_RESERVED lists at most 16 accounts");
  for (const account of accounts) {
    if (!/^Q[0-9a-f]{128}$/.test(account))
      throw new Error(
        "ORDERBOOK_QUOTE_RESERVED entries must be lower-case 64-byte QRL accounts",
      );
  }
  return accounts;
}

function corsOrigins(env: NodeJS.ProcessEnv): string[] {
  return csvEnv(env, "ORDERBOOK_CORS_ORIGINS").map((raw) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("ORDERBOOK_CORS_ORIGINS contains an invalid origin");
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.origin !== raw ||
      url.username !== "" ||
      url.password !== ""
    ) {
      throw new Error(
        "ORDERBOOK_CORS_ORIGINS entries must be exact HTTP(S) origins",
      );
    }
    return raw;
  });
}

const MAX_REGISTRY_RPC_URLS = 4;

function registryConfig(
  env: NodeJS.ProcessEnv,
  dataFile: string,
  federationDataFile: string,
  onionOnly: boolean,
): RegistryConfig | null {
  const address = env.ORDERBOOK_REGISTRY_ADDRESS ?? "";
  const withdraw = booleanEnv(
    env,
    "ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS",
    false,
  );
  if (address === "") {
    if (withdraw || (env.ORDERBOOK_REGISTRY_RPC_URLS ?? "") !== "") {
      throw new Error(
        "ORDERBOOK_REGISTRY_RPC_URLS and ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS require ORDERBOOK_REGISTRY_ADDRESS",
      );
    }
    return null;
  }
  if (!/^Q[0-9a-fA-F]{128}$/.test(address)) {
    throw new Error(
      "ORDERBOOK_REGISTRY_ADDRESS must be Q followed by 128 hex characters",
    );
  }
  if (onionOnly) {
    // The registry RPC client has no Tor route, so it would reach its
    // endpoints over the clearnet that an onion-only mirror promises to avoid.
    throw new Error(
      "ORDERBOOK_REGISTRY_ADDRESS cannot be combined with ORDERBOOK_FEDERATION_ONION_ONLY=true",
    );
  }
  const rpcUrls = csvEnv(env, "ORDERBOOK_REGISTRY_RPC_URLS");
  if (rpcUrls.length === 0) {
    throw new Error(
      "ORDERBOOK_REGISTRY_ADDRESS requires ORDERBOOK_REGISTRY_RPC_URLS",
    );
  }
  if (rpcUrls.length > MAX_REGISTRY_RPC_URLS) {
    throw new Error(
      `ORDERBOOK_REGISTRY_RPC_URLS lists at most ${MAX_REGISTRY_RPC_URLS} endpoints`,
    );
  }
  for (const raw of rpcUrls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("ORDERBOOK_REGISTRY_RPC_URLS contains an invalid URL");
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      throw new Error(
        "ORDERBOOK_REGISTRY_RPC_URLS entries must be HTTP(S) URLs without credentials or fragments",
      );
    }
  }
  const rawStart = env.ORDERBOOK_REGISTRY_START_BLOCK;
  const startBlock =
    rawStart === undefined || rawStart === ""
      ? null
      : integerEnv(
          env,
          "ORDERBOOK_REGISTRY_START_BLOCK",
          0,
          0,
          Number.MAX_SAFE_INTEGER,
        );
  const registryFile = `${dataFile}.registry`;
  if (resolve(registryFile) === resolve(federationDataFile)) {
    throw new Error(
      "ORDERBOOK_FEDERATION_DATA cannot be the registry index file <ORDERBOOK_DATA>.registry",
    );
  }
  return {
    address,
    rpcUrls,
    confirmations: integerEnv(
      env,
      "ORDERBOOK_REGISTRY_CONFIRMATIONS",
      3,
      1,
      64,
    ),
    startBlock,
    pollMs: integerEnv(
      env,
      "ORDERBOOK_REGISTRY_POLL_MS",
      15_000,
      5000,
      600_000,
    ),
    withdrawSignedOrders: withdraw,
    dataFile: registryFile,
  };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawProxyTrust = env["ORDERBOOK_TRUST_PROXY"] ?? "loopback";
  const inflightMutations = integerEnv(
    env,
    "ORDERBOOK_MAX_INFLIGHT_MUTATIONS",
    32,
    1,
    1024,
  );
  const reservedMakerMutations = integerEnv(
    env,
    "ORDERBOOK_RESERVED_MAKER_MUTATIONS",
    8,
    0,
    1023,
  );
  // Reserving the whole bound would leave takers nothing, so the reservation is
  // strictly smaller than the bound it sits inside.
  if (reservedMakerMutations >= inflightMutations) {
    throw new Error(
      "ORDERBOOK_RESERVED_MAKER_MUTATIONS must be below ORDERBOOK_MAX_INFLIGHT_MUTATIONS",
    );
  }
  const inflightBodyReads = integerEnv(
    env,
    "ORDERBOOK_MAX_INFLIGHT_BODY_READS",
    256,
    8,
    4096,
  );
  const reservedMakerBodyReads = integerEnv(
    env,
    "ORDERBOOK_RESERVED_MAKER_BODY_READS",
    32,
    0,
    4095,
  );
  if (reservedMakerBodyReads >= inflightBodyReads) {
    throw new Error(
      "ORDERBOOK_RESERVED_MAKER_BODY_READS must be below ORDERBOOK_MAX_INFLIGHT_BODY_READS",
    );
  }
  if (
    rawProxyTrust !== "none" &&
    rawProxyTrust !== "loopback" &&
    rawProxyTrust !== "all"
  ) {
    throw new Error("ORDERBOOK_TRUST_PROXY must be none, loopback, or all");
  }

  const dataFile = nonEmptyEnv(
    env,
    "ORDERBOOK_DATA",
    new URL("../data/orders.json", import.meta.url).pathname,
  );
  const peers = federationPeers(env);
  const federationDataFile = nonEmptyEnv(
    env,
    "ORDERBOOK_FEDERATION_DATA",
    `${dataFile}.federation`,
  );
  if (resolve(dataFile) === resolve(federationDataFile)) {
    throw new Error(
      "ORDERBOOK_DATA and ORDERBOOK_FEDERATION_DATA must be different files",
    );
  }
  // The single-writer lease lives at "<data file>.lock" beside each protected
  // file, so a data path with that suffix would collide with another path's
  // lease. The ".lock.recovery" guard and ".lock.next.*" staging names are
  // covered by the same rule.
  for (const [name, file] of [
    ["ORDERBOOK_DATA", dataFile],
    ["ORDERBOOK_FEDERATION_DATA", federationDataFile],
  ] as const) {
    if (file.endsWith(".lock")) {
      throw new Error(
        `${name} must not end with .lock, which names the single-writer lease file`,
      );
    }
  }
  const peerTokens = federationPeerTokens(env, peers);
  const onionProxy = federationOnionProxy(env);
  const onionOnly = booleanEnv(env, "ORDERBOOK_FEDERATION_ONION_ONLY", false);
  if (
    onionOnly &&
    peers.some((peer) => !V3_ONION_HOST_RE.test(new URL(peer).hostname))
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_ONION_ONLY requires every peer to use a v3 onion URL",
    );
  }
  if (
    onionProxy === null &&
    peers.some((peer) => V3_ONION_HOST_RE.test(new URL(peer).hostname))
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEERS onion URLs require ORDERBOOK_FEDERATION_ONION_PROXY",
    );
  }
  const allowInsecurePeerTokens = booleanEnv(
    env,
    "ORDERBOOK_FEDERATION_ALLOW_INSECURE_PEER_TOKENS",
    false,
  );
  if (
    peers.some(
      (peer, index) =>
        peerTokens[index] !== null &&
        new URL(peer).protocol === "http:" &&
        V3_ONION_HOST_RE.test(new URL(peer).hostname),
    )
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_TOKENS cannot be sent over HTTP onion peers",
    );
  }
  if (
    !allowInsecurePeerTokens &&
    peers.some(
      (peer, index) =>
        peerTokens[index] !== null && new URL(peer).protocol !== "https:",
    )
  ) {
    throw new Error(
      "ORDERBOOK_FEDERATION_PEER_TOKENS require HTTPS peers unless insecure lab mode is enabled",
    );
  }
  return {
    host: nonEmptyEnv(env, "ORDERBOOK_HOST", "127.0.0.1"),
    port: integerEnv(env, "PORT", 8091, 1, 65_535),
    dataFile,
    federationDataFile,
    federationPeers: peers,
    federationPeerIds: federationPeerIds(env, peers),
    federationPeerTokens: peerTokens,
    federationReadToken: federationReadToken(env),
    federationAllowInsecurePeerTokens: allowInsecurePeerTokens,
    federationOnionOnly: onionOnly,
    federationOnionProxy: onionProxy,
    federationSyncMs: integerEnv(
      env,
      "ORDERBOOK_FEDERATION_SYNC_MS",
      5000,
      1000,
      300_000,
    ),
    federationRequestTimeoutMs: integerEnv(
      env,
      "ORDERBOOK_FEDERATION_REQUEST_TIMEOUT_MS",
      10_000,
      1000,
      120_000,
    ),
    corsOrigins: corsOrigins(env),
    quoteReservedAccounts: quoteReservedAccounts(env),
    presenceTtlS: integerEnv(env, "PRESENCE_TTL_S", 90, 1, 3600),
    proxyTrust: rawProxyTrust,
    requestTimeoutMs: integerEnv(
      env,
      "ORDERBOOK_REQUEST_TIMEOUT_MS",
      15_000,
      1000,
      120_000,
    ),
    // Concurrent mutating requests admitted once their body is in hand.
    // Mutations are the expensive class: each one verifies an ML-DSA-87 proof
    // and joins a group commit, and the book is one process, so past a small
    // number of them in flight extra concurrency only lengthens the queue. The
    // default admits far more than a live deployment offers while keeping the
    // worst queueing delay under a second, so a rush is refused honestly and
    // well before it reaches the request timeout.
    maxInflightMutations: inflightMutations,
    // Headroom inside that bound that only maker-authenticated routes may use.
    // A maker must be able to cancel or fill a stale-priced order during a
    // taker rush, and a taker rush is exactly what fills the bound.
    reservedMakerMutations,
    // Concurrent request bodies being read, with its own short deadline below.
    // Reading a body is cheap, so this bound is wide; the deadline is what
    // stops a client that promises a body and never sends it from holding
    // anything. A mutation slot is taken only once the body is in hand.
    maxInflightBodyReads: inflightBodyReads,
    // The same two-tier idea as the mutation bound. Without it, enough sources
    // holding half-open bodies fill the global body-read bound and refuse every
    // writer, the maker's reserved mutation lane included, because a request
    // that cannot read its body never reaches that lane.
    reservedMakerBodyReads,
    bodyReadTimeoutMs: integerEnv(
      env,
      "ORDERBOOK_BODY_READ_TIMEOUT_MS",
      3000,
      250,
      60_000,
    ),
    shutdownTimeoutMs: integerEnv(
      env,
      "ORDERBOOK_SHUTDOWN_TIMEOUT_MS",
      10_000,
      1000,
      60_000,
    ),
    streamBackpressureMs: integerEnv(
      env,
      "ORDERBOOK_STREAM_BACKPRESSURE_MS",
      10_000,
      1000,
      60_000,
    ),
    registry: registryConfig(env, dataFile, federationDataFile, onionOnly),
  };
}
