// The registry block of the maker's /health, kept apart so the health
// module does not load the publisher and its chain client.

/** The registry block of /health. Counts and reason codes only. */
export interface RegistryHealth {
  enabled: boolean;
  posting: boolean;
  recordingFills: boolean;
  /** Confirmed transactions since this process started. */
  posted: number;
  cancelled: number;
  filled: number;
  failures: number;
  /** Status inferred without a receipt at the required depth. */
  observed: number;
  /** Successful empty sends confirmed at the configured depth. */
  cleared: number;
  /** Actions waiting to be sent, and transactions sent but not confirmed. */
  queued: number;
  pending: number;
  recovering: number;
  recoveryLimited: number;
  oldestUnresolvedNonce: string | null;
  gasReserved: number;
  gasSpentLastHour: number;
  weiSpentLastHour: string;
  gasLimitPerHour: number;
  guardTripped: boolean;
  lastError: string | null;
  lastErrorAt: string | null;
}

export const DISABLED_REGISTRY_HEALTH: RegistryHealth = {
  enabled: false,
  posting: false,
  recordingFills: false,
  posted: 0,
  cancelled: 0,
  filled: 0,
  failures: 0,
  cleared: 0,
  observed: 0,
  recovering: 0,
  recoveryLimited: 0,
  oldestUnresolvedNonce: null,
  gasReserved: 0,
  queued: 0,
  pending: 0,
  gasSpentLastHour: 0,
  weiSpentLastHour: "0",
  gasLimitPerHour: 0,
  guardTripped: false,
  lastError: null,
  lastErrorAt: null,
};
