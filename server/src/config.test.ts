import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { readConfig } from "./config.js";

const ONION_HOST = `${"a".repeat(56)}.onion`;

describe("order-book runtime configuration", () => {
  it("keeps the loopback-safe native defaults", () => {
    const config = readConfig({});
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.port, 8091);
    assert.equal(config.proxyTrust, "loopback");
    assert.equal(config.presenceTtlS, 90);
    assert.equal(config.maxInflightMutations, 32);
    assert.deepEqual(config.federationPeers, []);
    assert.deepEqual(config.federationPeerIds, []);
    assert.deepEqual(config.federationPeerTokens, []);
    assert.equal(config.federationReadToken, null);
    assert.equal(config.federationAllowInsecurePeerTokens, false);
    assert.equal(config.federationOnionOnly, false);
    assert.equal(config.federationOnionProxy, null);
    assert.deepEqual(config.corsOrigins, []);
    assert.equal(config.federationDataFile, `${config.dataFile}.federation`);
  });

  it("accepts the explicit container boundary", () => {
    const config = readConfig({
      ORDERBOOK_HOST: "0.0.0.0",
      ORDERBOOK_DATA: "/var/lib/quantaswap-orderbook/orders.json",
      ORDERBOOK_TRUST_PROXY: "none",
      ORDERBOOK_FEDERATION_DATA:
        "/var/lib/quantaswap-orderbook/federation.json",
      ORDERBOOK_FEDERATION_PEERS:
        "https://book-a.example/api,https://book-b.example/api/",
      ORDERBOOK_FEDERATION_PEER_IDS: "foundation,community-1",
      ORDERBOOK_FEDERATION_PEER_TOKENS: `${"11".repeat(32)},${"22".repeat(32)}`,
      ORDERBOOK_FEDERATION_READ_TOKEN: "33".repeat(32),
      ORDERBOOK_CORS_ORIGINS: "https://swap.example,http://127.0.0.1:5173",
      PORT: "9000",
    });
    assert.equal(config.host, "0.0.0.0");
    assert.equal(config.port, 9000);
    assert.equal(config.proxyTrust, "none");
    assert.equal(
      config.federationDataFile,
      "/var/lib/quantaswap-orderbook/federation.json",
    );
    assert.deepEqual(config.federationPeers, [
      "https://book-a.example/api",
      "https://book-b.example/api",
    ]);
    assert.deepEqual(config.federationPeerIds, ["foundation", "community-1"]);
    assert.deepEqual(config.federationPeerTokens, [
      "11".repeat(32),
      "22".repeat(32),
    ]);
    assert.equal(config.federationReadToken, "33".repeat(32));
    assert.equal(config.federationAllowInsecurePeerTokens, false);
    assert.equal(config.federationOnionOnly, false);
    assert.equal(config.federationOnionProxy, null);
    assert.deepEqual(config.corsOrigins, [
      "https://swap.example",
      "http://127.0.0.1:5173",
    ]);
  });

  it("bounds the in-flight mutation gate", () => {
    const defaults = readConfig({});
    assert.equal(defaults.maxInflightMutations, 32);
    assert.equal(defaults.reservedMakerMutations, 8);
    assert.equal(defaults.maxInflightBodyReads, 256);
    assert.equal(defaults.bodyReadTimeoutMs, 3000);
    assert.equal(
      readConfig({ ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "16" })
        .maxInflightMutations,
      16,
    );
    assert.equal(
      readConfig({
        ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "4",
        ORDERBOOK_RESERVED_MAKER_MUTATIONS: "1",
      }).reservedMakerMutations,
      1,
    );
    // Reserving the whole bound would leave takers nothing.
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "8",
          ORDERBOOK_RESERVED_MAKER_MUTATIONS: "8",
        }),
      /ORDERBOOK_RESERVED_MAKER_MUTATIONS must be below/,
    );
    assert.equal(readConfig({}).reservedMakerBodyReads, 32);
    assert.equal(
      readConfig({
        ORDERBOOK_MAX_INFLIGHT_BODY_READS: "16",
        ORDERBOOK_RESERVED_MAKER_BODY_READS: "4",
      }).reservedMakerBodyReads,
      4,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_MAX_INFLIGHT_BODY_READS: "4" }),
      /ORDERBOOK_MAX_INFLIGHT_BODY_READS must be between 8 and 4096/,
    );
    // The same rule as the mutation reservation: a reservation that takes the
    // whole bound would leave every other caller nothing.
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_MAX_INFLIGHT_BODY_READS: "16",
          ORDERBOOK_RESERVED_MAKER_BODY_READS: "16",
        }),
      /ORDERBOOK_RESERVED_MAKER_BODY_READS must be below/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_BODY_READ_TIMEOUT_MS: "100" }),
      /ORDERBOOK_BODY_READ_TIMEOUT_MS must be between 250 and 60000/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "0" }),
      /ORDERBOOK_MAX_INFLIGHT_MUTATIONS must be between 1 and 1024/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "1025" }),
      /ORDERBOOK_MAX_INFLIGHT_MUTATIONS must be between 1 and 1024/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_MAX_INFLIGHT_MUTATIONS: "many" }),
      /must be an integer/,
    );
  });

  it("fails fast on ambiguous or unsafe values", () => {
    assert.throws(() => readConfig({ PORT: "0" }), /PORT must be between/);
    assert.throws(
      () => readConfig({ PRESENCE_TTL_S: "NaN" }),
      /must be an integer/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_TRUST_PROXY: "true" }),
      /must be none, loopback, or all/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_DATA: "  " }),
      /non-empty value/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_DATA: "./data/orders.json",
          ORDERBOOK_FEDERATION_DATA: "data/../data/orders.json",
        }),
      /must be different files/,
    );
    // The single-writer lease owns "<data file>.lock", so a data path with
    // that suffix would collide with another path's lease.
    assert.throws(
      () => readConfig({ ORDERBOOK_DATA: "./data/orders.lock" }),
      /ORDERBOOK_DATA must not end with \.lock/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_DATA: "./data/orders.json",
          ORDERBOOK_FEDERATION_DATA: "./data/orders.json.lock",
        }),
      /ORDERBOOK_FEDERATION_DATA must not end with \.lock/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_FEDERATION_PEERS: "file:///tmp/book" }),
      /plain HTTP\(S\)/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: "https://user:pass@example.com/api",
        }),
      /plain HTTP\(S\)/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS:
            "https://book.example/api,https://book.example/api/",
        }),
      /equivalent duplicate URLs/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS:
            "https://book-a.example/api,https://book-b.example/api",
          ORDERBOOK_FEDERATION_PEER_IDS: "only-one",
        }),
      /one id for every peer/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: "https://book.example/api",
          ORDERBOOK_FEDERATION_PEER_IDS: "Internal Host",
        }),
      /lowercase letters/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS:
            "https://book-a.example/api,https://book-b.example/api",
          ORDERBOOK_FEDERATION_PEER_IDS: "community,community",
        }),
      /contains duplicates/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS:
            "https://book-a.example/api,https://book-b.example/api",
          ORDERBOOK_FEDERATION_PEER_TOKENS: "11".repeat(32),
        }),
      /one token for every peer/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_FEDERATION_READ_TOKEN: "secret" }),
      /32 bytes of lowercase hex/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: "http://book.example/api",
          ORDERBOOK_FEDERATION_PEER_TOKENS: "11".repeat(32),
        }),
      /require HTTPS peers/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_ALLOW_INSECURE_PEER_TOKENS: "1",
        }),
      /must be true or false/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: Array.from(
            { length: 17 },
            (_value, index) => `https://book-${index}.example/api`,
          ).join(","),
        }),
      /more than 16 peers/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_CORS_ORIGINS: "https://swap.example/path" }),
      /exact HTTP\(S\) origins/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_CORS_ORIGINS: "https://a.example,,https://b.example",
        }),
      /without empty entries/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: `http://${"a".repeat(16)}.onion/api`,
        }),
      /canonical v3 hostnames/,
    );
    assert.throws(
      () =>
        readConfig({ ORDERBOOK_FEDERATION_PEERS: `http://${ONION_HOST}./api` }),
      /canonical v3 hostnames/,
    );
    assert.throws(
      () =>
        readConfig({ ORDERBOOK_FEDERATION_PEERS: `http://${ONION_HOST}/api` }),
      /require ORDERBOOK_FEDERATION_ONION_PROXY/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_ONION_PROXY: "socks5://127.0.0.1:9050",
        }),
      /plain socks5h URL/,
    );
    assert.throws(
      () =>
        readConfig({ ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1" }),
      /explicit port/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://user@127.0.0.1:9050",
        }),
      /plain socks5h URL/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1:9050/path",
        }),
      /plain socks5h URL/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://proxy.example:9050",
        }),
      /plain socks5h URL/,
    );
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: "https://book.example/api",
          ORDERBOOK_FEDERATION_ONION_ONLY: "true",
        }),
      /requires every peer to use a v3 onion URL/,
    );
  });

  it("allows authenticated HTTP only with the explicit disposable-lab opt-in", () => {
    const config = readConfig({
      ORDERBOOK_FEDERATION_PEERS: "http://book:8091/api",
      ORDERBOOK_FEDERATION_PEER_TOKENS: "11".repeat(32),
      ORDERBOOK_FEDERATION_ALLOW_INSECURE_PEER_TOKENS: "true",
    });
    assert.deepEqual(config.federationPeers, ["http://book:8091/api"]);
    assert.deepEqual(config.federationPeerTokens, ["11".repeat(32)]);
    assert.equal(config.federationAllowInsecurePeerTokens, true);
  });

  it("requires a strict remote-DNS SOCKS route for canonical v3 onion peers", () => {
    const config = readConfig({
      ORDERBOOK_FEDERATION_PEERS: `http://${ONION_HOST}/api`,
      ORDERBOOK_FEDERATION_ONION_ONLY: "true",
      ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1:9050",
    });
    assert.deepEqual(config.federationPeers, [`http://${ONION_HOST}/api`]);
    assert.deepEqual(config.federationPeerTokens, [null]);
    assert.equal(config.federationOnionOnly, true);
    assert.equal(config.federationOnionProxy, "socks5h://127.0.0.1:9050");
  });

  it("allows mixed authenticated HTTPS and public onion peers with a null sentinel", () => {
    const token = "11".repeat(32);
    const config = readConfig({
      ORDERBOOK_FEDERATION_PEERS: `https://book.example/api,http://${ONION_HOST}/api`,
      ORDERBOOK_FEDERATION_PEER_TOKENS: `${token},-`,
      ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1:9050",
    });
    assert.deepEqual(config.federationPeerTokens, [token, null]);
  });

  it("never treats the disposable HTTP-token flag as an onion exception", () => {
    assert.throws(
      () =>
        readConfig({
          ORDERBOOK_FEDERATION_PEERS: `http://${ONION_HOST}/api`,
          ORDERBOOK_FEDERATION_PEER_TOKENS: "11".repeat(32),
          ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1:9050",
          ORDERBOOK_FEDERATION_ALLOW_INSECURE_PEER_TOKENS: "true",
        }),
      /cannot be sent over HTTP onion peers/,
    );
  });

  it("allows authenticated HTTPS onion peers through the explicit SOCKS route", () => {
    const token = "22".repeat(32);
    const config = readConfig({
      ORDERBOOK_FEDERATION_PEERS: `https://${ONION_HOST}/api`,
      ORDERBOOK_FEDERATION_PEER_TOKENS: token,
      ORDERBOOK_FEDERATION_ONION_PROXY: "socks5h://127.0.0.1:9050",
    });
    assert.deepEqual(config.federationPeerTokens, [token]);
  });

  void it("reads the reserved quote accounts and refuses malformed ones", () => {
    const account = `Q${"a".repeat(128)}`;
    assert.deepEqual(readConfig({}).quoteReservedAccounts, []);
    assert.deepEqual(
      readConfig({ ORDERBOOK_QUOTE_RESERVED: account }).quoteReservedAccounts,
      [account],
    );
    for (const bad of ["Q12", `Q${"A".repeat(128)}`, `${account},${account}`]) {
      assert.throws(() => readConfig({ ORDERBOOK_QUOTE_RESERVED: bad }));
    }
    const many = Array.from(
      { length: 17 },
      (_, index) => `Q${index.toString(16).padStart(128, "0")}`,
    ).join(",");
    assert.throws(() => readConfig({ ORDERBOOK_QUOTE_RESERVED: many }));
  });

  void it("leaves the registry index off unless an address is set", () => {
    assert.equal(readConfig({}).registry, null);
    assert.throws(
      () => readConfig({ ORDERBOOK_REGISTRY_RPC_URLS: "https://rpc.example" }),
      /require ORDERBOOK_REGISTRY_ADDRESS/,
    );
    assert.throws(
      () => readConfig({ ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS: "true" }),
      /require ORDERBOOK_REGISTRY_ADDRESS/,
    );
  });

  void it("reads the registry index settings with their defaults", () => {
    const address = `Q${"Ab".repeat(64)}`;
    const config = readConfig({
      ORDERBOOK_DATA: "/data/orders.json",
      ORDERBOOK_REGISTRY_ADDRESS: address,
      ORDERBOOK_REGISTRY_RPC_URLS:
        "https://rpc-a.example/rc1,http://rpc-b.example:8545",
    });
    assert.deepEqual(config.registry, {
      address,
      rpcUrls: ["https://rpc-a.example/rc1", "http://rpc-b.example:8545"],
      confirmations: 3,
      startBlock: null,
      pollMs: 15_000,
      withdrawSignedOrders: false,
      dataFile: "/data/orders.json.registry",
    });
    const tuned = readConfig({
      ORDERBOOK_REGISTRY_ADDRESS: address,
      ORDERBOOK_REGISTRY_RPC_URLS: "https://rpc-a.example",
      ORDERBOOK_REGISTRY_CONFIRMATIONS: "6",
      ORDERBOOK_REGISTRY_START_BLOCK: "3682",
      ORDERBOOK_REGISTRY_POLL_MS: "5000",
      ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS: "true",
    }).registry;
    assert.ok(tuned !== null);
    assert.equal(tuned.confirmations, 6);
    assert.equal(tuned.startBlock, 3682);
    assert.equal(tuned.pollMs, 5000);
    assert.equal(tuned.withdrawSignedOrders, true);
  });

  void it("refuses malformed registry index settings", () => {
    const address = `Q${"ab".repeat(64)}`;
    const rpc = "https://rpc.example";
    const bad: Record<string, string>[] = [
      { ORDERBOOK_REGISTRY_ADDRESS: "Q12", ORDERBOOK_REGISTRY_RPC_URLS: rpc },
      { ORDERBOOK_REGISTRY_ADDRESS: address },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: "ftp://rpc.example",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: "https://user:secret@rpc.example",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS:
          "https://a.example,https://b.example,https://c.example,https://d.example,https://e.example",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: rpc,
        ORDERBOOK_REGISTRY_CONFIRMATIONS: "0",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: rpc,
        ORDERBOOK_REGISTRY_POLL_MS: "4999",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: rpc,
        ORDERBOOK_DATA: "/data/orders.json",
        ORDERBOOK_FEDERATION_DATA: "/data/orders.json.registry",
      },
      {
        ORDERBOOK_REGISTRY_ADDRESS: address,
        ORDERBOOK_REGISTRY_RPC_URLS: rpc,
        ORDERBOOK_FEDERATION_ONION_ONLY: "true",
      },
    ];
    for (const env of bad) assert.throws(() => readConfig(env));
  });
});
