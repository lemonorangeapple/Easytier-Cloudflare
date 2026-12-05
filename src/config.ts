import { fromHex, networkSecretDigest } from "./digest.js";
import type { RelayConfig } from "./relay.js";

export interface RelayEnv {
  /** Name of the single EasyTier network this relay serves (required). */
  NETWORK_NAME?: string;
  /** Hex network secret digest (64 hex chars); `npm run digest -- <name> <secret>` prints it. */
  NETWORK_SECRET_DIGEST?: string;
  /** Alternative to NETWORK_SECRET_DIGEST: the plain secret (stored on Cloudflare). */
  NETWORK_SECRET?: string;
  /** Hostname advertised to peers (shown in `easytier-cli peer`). */
  RELAY_HOSTNAME?: string;
  /** Maximum simultaneous WebSocket connections. */
  MAX_CONNECTIONS?: string;
  /** Per-connection budget for forwarded control packets, bytes per second. */
  CONTROL_BYTES_PER_SECOND?: string;
  /** "true" to forward user data between peers when P2P fails (default "false": drop it). */
  FORWARD_DATA?: string;
  /** Per-connection budget for forwarded data packets, bytes per second; "0" = unlimited. */
  DATA_BYTES_PER_SECOND?: string;
  /** Only accept WebSocket upgrades on this path (default: any path). */
  WS_PATH?: string;
  /** Bearer token that unlocks GET /status (peer list); /status is disabled when unset. */
  STATUS_TOKEN?: string;
}

export const DEFAULT_MAX_CONNECTIONS = 64;
export const DEFAULT_CONTROL_BYTES_PER_SECOND = 64 * 1024;
export const DEFAULT_DATA_BYTES_PER_SECOND = 1024 * 1024;

function bool(value: string | undefined, fallback: boolean, name: string): boolean {
  const v = value?.trim().toLowerCase();
  if (v === undefined || v === "") return fallback;
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  throw new Error(`${name} must be true or false`);
}

function nonNegativeInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

export function relayConfigFromEnv(env: RelayEnv): RelayConfig {
  const networkName = env.NETWORK_NAME?.trim();
  if (!networkName) throw new Error("NETWORK_NAME is not configured");

  let expectedSecretDigest: Uint8Array | undefined;
  if (env.NETWORK_SECRET_DIGEST?.trim()) {
    expectedSecretDigest = fromHex(env.NETWORK_SECRET_DIGEST);
    if (expectedSecretDigest.length !== 32) throw new Error("NETWORK_SECRET_DIGEST must be 64 hex characters");
  } else if (env.NETWORK_SECRET !== undefined && env.NETWORK_SECRET !== "") {
    expectedSecretDigest = networkSecretDigest(networkName, env.NETWORK_SECRET);
  }

  return {
    networkName,
    expectedSecretDigest,
    maxConnections: positiveInt(env.MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS, "MAX_CONNECTIONS"),
    controlBytesPerSecond: positiveInt(
      env.CONTROL_BYTES_PER_SECOND,
      DEFAULT_CONTROL_BYTES_PER_SECOND,
      "CONTROL_BYTES_PER_SECOND",
    ),
    forwardData: bool(env.FORWARD_DATA, false, "FORWARD_DATA"),
    dataBytesPerSecond: nonNegativeInt(env.DATA_BYTES_PER_SECOND, DEFAULT_DATA_BYTES_PER_SECOND, "DATA_BYTES_PER_SECOND"),
  };
}
