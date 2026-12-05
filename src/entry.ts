// Request routing shared by the Worker entry point and the Pages Function.
// Both hand relay traffic to the single Durable Object that hosts the relay.

export const RELAY_OBJECT_NAME = "relay";

export interface EntryEnv {
  RELAY: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  /** Only accept WebSocket upgrades on this path (default: any path). */
  WS_PATH?: string;
}

/**
 * Returns the relay's response for WebSocket upgrades, /health and /status,
 * or undefined when the request is not for the relay.
 */
export function routeToRelay(request: Request, env: EntryEnv): Promise<Response> | undefined {
  const url = new URL(request.url);
  const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (isUpgrade) {
    const path = env.WS_PATH?.trim();
    if (path && url.pathname !== path) return undefined;
  } else if (url.pathname !== "/health" && url.pathname !== "/status") {
    return undefined;
  }
  return env.RELAY.getByName(RELAY_OBJECT_NAME).fetch(request);
}
