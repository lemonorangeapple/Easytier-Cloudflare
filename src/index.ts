// Cloudflare Worker entry point + the Durable Object hosting the relay.
//
// One Durable Object instance serves the configured network. It uses the
// WebSocket Hibernation API: when the object is evicted, its in-memory route
// state is lost, but the sockets stay open and carry their peer id in the
// attachment. On the next event the relay rebuilds its connection table, and
// peers re-send their route information when they notice the new session id.

import { DurableObject } from "cloudflare:workers";

import { relayConfigFromEnv, type RelayEnv } from "./config.js";
import { routeToRelay } from "./entry.js";
import { CLOSE_FULL, RelayCore, type Connection } from "./relay.js";
import type { RouteIdentity } from "./route.js";

export interface Env extends RelayEnv {
  RELAY: DurableObjectNamespace<EasyTierRelay>;
}

const TICK_INTERVAL_MS = 5_000;
const IDENTITY_KEY = "identity.v1";
const RELAY_VERSION = "2.7.1-cloudflare-relay";

interface StoredIdentity {
  peerId: number;
  peerRouteId: string;
  instId: [number, number, number, number];
}

interface SocketAttachment {
  id: string;
  peerId?: number;
  addr?: string;
}

function randomU32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

function newIdentity(): StoredIdentity {
  const parts = crypto.getRandomValues(new Uint32Array(6));
  return {
    peerId: randomU32() || 1,
    peerRouteId: ((BigInt(parts[0]!) << 32n) | BigInt(parts[1]!)).toString(),
    instId: [parts[2]!, parts[3]!, parts[4]!, parts[5]!],
  };
}

export class EasyTierRelay extends DurableObject<Env> {
  private stored: StoredIdentity | undefined;
  private core: RelayCore | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      let id = await ctx.storage.get<StoredIdentity>(IDENTITY_KEY);
      if (!id) {
        id = newIdentity();
        await ctx.storage.put(IDENTITY_KEY, id);
      }
      this.stored = id;
    });
  }

  private wrap(ws: WebSocket, id: string): Connection {
    return {
      id,
      send: (data) => ws.send(data),
      close: (code, reason) => ws.close(code, reason.slice(0, 120)),
    };
  }

  private getCore(): RelayCore {
    if (this.core) return this.core;
    const config = relayConfigFromEnv(this.env);
    const stored = this.stored!;
    const identity: RouteIdentity = {
      myPeerId: stored.peerId,
      peerRouteId: BigInt(stored.peerRouteId),
      instId: stored.instId,
      hostname: this.env.RELAY_HOSTNAME?.trim() || `PublicServer_cloudflare-${config.networkName}`,
      networkName: config.networkName,
      easytierVersion: RELAY_VERSION,
    };
    const core = new RelayCore(identity, config, Date.now, (event, data) =>
      console.log(JSON.stringify({ event, ...data })),
    );
    // Re-attach sockets that survived hibernation.
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att) continue;
      core.restore(this.wrap(ws, att.id), att.peerId, att.addr);
    }
    this.core = core;
    return core;
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + TICK_INTERVAL_MS);
    }
  }

  override async fetch(request: Request): Promise<Response> {
    let core: RelayCore;
    try {
      core = this.getCore();
    } catch (e) {
      return new Response(`relay misconfigured: ${(e as Error).message}\n`, { status: 500 });
    }
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      if (url.pathname === "/health") {
        return Response.json({ ok: true, network: core.config.networkName, connections: core.connectionCount });
      }
      if (url.pathname === "/status") {
        const token = this.env.STATUS_TOKEN;
        if (!token || request.headers.get("Authorization") !== `Bearer ${token}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        return Response.json(core.status());
      }
      return new Response("Not found", { status: 404 });
    }

    if (!core.canAccept()) {
      return new Response("connection limit reached", { status: 503 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const att: SocketAttachment = {
      id: crypto.randomUUID(),
      addr: request.headers.get("CF-Connecting-IP") ?? undefined,
    };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(att);
    core.onOpen(this.wrap(server, att.id), att.addr);
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const core = this.getCore();
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) {
      ws.close(CLOSE_FULL, "unknown connection");
      return;
    }
    if (!core.hasConnection(att.id)) core.restore(this.wrap(ws, att.id), att.peerId, att.addr);
    if (typeof message === "string") {
      ws.close(4002, "text frames are not supported");
      core.onClose(att.id);
      return;
    }
    core.onMessage(att.id, new Uint8Array(message));
    const peerId = core.peerIdOf(att.id);
    if (peerId !== att.peerId && core.hasConnection(att.id)) {
      ws.serializeAttachment({ ...att, peerId } satisfies SocketAttachment);
    }
    await this.ensureAlarm();
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.socketGone(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.socketGone(ws);
  }

  private socketGone(ws: WebSocket): void {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (att) this.getCore().onClose(att.id);
  }

  override async alarm(): Promise<void> {
    const core = this.getCore();
    core.tick();
    if (core.connectionCount > 0) {
      await this.ctx.storage.setAlarm(Date.now() + TICK_INTERVAL_MS);
    }
  }
}

/** Plain-text page at GET / so a dashboard-only deployment can be checked in a browser. */
function infoPage(request: Request, env: Env): Response {
  const headers = { "Content-Type": "text/plain; charset=utf-8" };
  let config;
  try {
    config = relayConfigFromEnv(env);
  } catch (e) {
    return new Response(
      `EasyTier relay: not configured (${(e as Error).message}).\n` +
        "中继尚未配置：请在 Cloudflare 控制台的 Worker > Settings > Variables and Secrets 中设置 NETWORK_NAME 等变量。\n",
      { status: 503, headers },
    );
  }
  const url = new URL(request.url);
  const scheme = url.protocol === "https:" ? "wss" : "ws";
  const path = env.WS_PATH?.trim() || "/";
  const lines = [
    "EasyTier relay (Cloudflare Workers)",
    "",
    `network:       ${config.networkName}`,
    `secret check:  ${config.expectedSecretDigest ? "on" : "off (any peer of this network may join)"}`,
    `data forward:  ${config.forwardData ? "on" : "off (control plane only, peers must connect P2P)"}`,
    "",
    "client:",
    `  easytier-core --network-name ${config.networkName} --network-secret <secret> -p ${scheme}://${url.host}${path}`,
    "",
  ];
  return new Response(lines.join("\n"), { headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const relayed = routeToRelay(request, env);
    if (relayed) return relayed;
    if (request.method === "GET" && new URL(request.url).pathname === "/") return infoPage(request, env);
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
