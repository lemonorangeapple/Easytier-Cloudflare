// Transport-independent relay core.
//
// Speaks the EasyTier peer protocol over message-oriented connections
// (WebSockets in production, in-memory fakes in tests):
//
//   * plain (non-Noise) handshake, answering as a public server
//     ("fg-<network>", zero secret digest), so clients treat the relay as a
//     foreign-network gateway;
//   * Ping -> Pong;
//   * OspfRouteRpc.SyncRouteInfo, so peers learn about each other;
//   * forwarding of control packets (RPC, hole-punch signalling, relay
//     handshakes) between peers;
//   * dropping every data packet, so user traffic must go peer-to-peer,
//     unless `forwardData` is enabled: then data packets are forwarded too
//     (with their own per-connection rate limit) and the relay stops
//     advertising avoid_relay_data.

import {
  buildPacket,
  FLAG_ENCRYPTED,
  isDataPacketType,
  parseHeader,
  payloadOf,
  PacketType,
  setPacketType,
} from "./packet.js";
import {
  CompressionAlgo,
  decodeHandshake,
  decodeRpcPacket,
  decodeRpcRequest,
  decodeRpcResponse,
  decodeSyncRouteInfoResponse,
  encodeHandshake,
  encodeRpcRequest,
  encodeRpcResponse,
  HANDSHAKE_MAGIC,
  HANDSHAKE_VERSION,
  type RpcError,
  type RpcPacket,
} from "./proto/messages.js";
import { bytesEqual } from "./proto/wire.js";
import { RouteState, type RouteIdentity, type SyncResult } from "./route.js";
import { buildRpcPackets, OSPF_ROUTE_SERVICE, ospfDescriptor, RpcMerger, SYNC_ROUTE_INFO_METHOD } from "./rpc.js";

export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const IDLE_TIMEOUT_MS = 120_000;
export const RPC_TIMEOUT_MS = 3_000;
const SECRET_DIGEST_LEN = 32;

/** WebSocket close codes (application range, accepted by every runtime's close()). */
export const CLOSE_PROTOCOL = 4002;
export const CLOSE_POLICY = 4003;
export const CLOSE_IDLE = 4008;
export const CLOSE_FULL = 4009;

export interface RelayConfig {
  networkName: string;
  /** When set, peers must present this network secret digest. */
  expectedSecretDigest?: Uint8Array;
  maxConnections: number;
  /** Per-connection budget for forwarded control packets (bytes per second). */
  controlBytesPerSecond: number;
  /** Forward user data packets between peers (default false: drop them). */
  forwardData?: boolean;
  /** Per-connection budget for forwarded data packets (bytes per second); 0 = unlimited. */
  dataBytesPerSecond?: number;
}

export interface Connection {
  readonly id: string;
  send(data: Uint8Array): void;
  close(code: number, reason: string): void;
}

interface ConnState {
  conn: Connection;
  peerId: number | undefined;
  openedAt: number;
  lastRecv: number;
  control: TokenBucket;
  data: TokenBucket;
  remoteAddr?: string;
}

/** Token bucket holding up to two seconds of budget; a rate of 0 means unlimited. */
class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly rate: number,
    now: number,
  ) {
    this.tokens = rate * 2;
    this.last = now;
  }

  take(bytes: number, now: number): boolean {
    if (this.rate === 0) return true;
    this.tokens = Math.min(this.rate * 2, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < bytes) return false;
    this.tokens -= bytes;
    return true;
  }
}

interface InflightRpc {
  dstPeerId: number;
  deadline: number;
  done: (r: SyncResult) => void;
}

export interface RelayStats {
  forwardedControlPackets: number;
  forwardedControlBytes: number;
  forwardedDataPackets: number;
  forwardedDataBytes: number;
  droppedDataPackets: number;
  droppedDataBytes: number;
  droppedRateLimited: number;
  droppedNoRoute: number;
}

export class RelayCore {
  readonly route: RouteState;
  private readonly conns = new Map<string, ConnState>();
  private readonly merger = new RpcMerger();
  private readonly inflight = new Map<bigint, InflightRpc>();
  readonly stats: RelayStats = {
    forwardedControlPackets: 0,
    forwardedControlBytes: 0,
    forwardedDataPackets: 0,
    forwardedDataBytes: 0,
    droppedDataPackets: 0,
    droppedDataBytes: 0,
    droppedRateLimited: 0,
    droppedNoRoute: 0,
  };

  constructor(
    readonly identity: RouteIdentity,
    readonly config: RelayConfig,
    private readonly now: () => number = Date.now,
    private readonly log: (event: string, data?: Record<string, unknown>) => void = () => {},
  ) {
    this.route = new RouteState({ ...identity, avoidRelayData: !config.forwardData }, { callSyncRouteInfo: (d, r, done) => this.callSyncRouteInfo(d, r, done) }, now);
  }

  get myPeerId(): number {
    return this.identity.myPeerId;
  }

  get connectionCount(): number {
    return this.conns.size;
  }

  canAccept(): boolean {
    return this.conns.size < this.config.maxConnections;
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle

  onOpen(conn: Connection, remoteAddr?: string): void {
    const t = this.now();
    this.conns.set(conn.id, {
      conn,
      peerId: undefined,
      openedAt: t,
      lastRecv: t,
      control: new TokenBucket(this.config.controlBytesPerSecond, t),
      data: new TokenBucket(this.config.dataBytesPerSecond ?? 0, t),
      remoteAddr,
    });
  }

  /** Re-attach a connection whose handshake completed before the relay state was lost. */
  restore(conn: Connection, peerId: number | undefined, remoteAddr?: string): void {
    this.onOpen(conn, remoteAddr);
    if (peerId !== undefined) {
      this.conns.get(conn.id)!.peerId = peerId;
      this.refreshDirectPeers();
    }
  }

  hasConnection(id: string): boolean {
    return this.conns.has(id);
  }

  peerIdOf(id: string): number | undefined {
    return this.conns.get(id)?.peerId;
  }

  onClose(connId: string): void {
    const st = this.conns.get(connId);
    if (!st) return;
    this.conns.delete(connId);
    if (st.peerId !== undefined) {
      this.log("peer_disconnected", { peerId: st.peerId });
      this.refreshDirectPeers();
      this.route.tick();
    }
  }

  private drop(st: ConnState, code: number, reason: string): void {
    this.log("connection_rejected", { reason, peerId: st.peerId, remoteAddr: st.remoteAddr });
    this.conns.delete(st.conn.id);
    try {
      st.conn.close(code, reason);
    } catch {
      // already closed
    }
    if (st.peerId !== undefined) this.refreshDirectPeers();
  }

  private refreshDirectPeers(): void {
    const peers: number[] = [];
    for (const st of this.conns.values()) if (st.peerId !== undefined) peers.push(st.peerId);
    this.route.setDirectPeers(peers);
  }

  private connForPeer(peerId: number): ConnState | undefined {
    // Prefer the most recently active connection of that peer.
    let best: ConnState | undefined;
    for (const st of this.conns.values()) {
      if (st.peerId === peerId && (!best || st.lastRecv > best.lastRecv)) best = st;
    }
    return best;
  }

  private sendToPeer(peerId: number, data: Uint8Array): boolean {
    const hop = this.route.nextHop(peerId);
    if (hop === undefined) return false;
    const st = this.connForPeer(hop);
    if (!st) return false;
    try {
      st.conn.send(data);
      return true;
    } catch (e) {
      this.log("send_failed", { peerId, error: String(e) });
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound packets

  onMessage(connId: string, data: Uint8Array): void {
    const st = this.conns.get(connId);
    if (!st) return;
    st.lastRecv = this.now();
    const hdr = parseHeader(data);
    if (!hdr) {
      this.drop(st, CLOSE_PROTOCOL, "malformed packet");
      return;
    }

    if (st.peerId === undefined) {
      this.handleHandshake(st, hdr.packetType, payloadOf(data));
      this.route.tick();
      return;
    }

    switch (hdr.packetType) {
      case PacketType.Ping: {
        const pong = data.slice();
        setPacketType(pong, PacketType.Pong);
        st.conn.send(pong);
        return;
      }
      case PacketType.Pong:
      case PacketType.HandShake:
        return;
    }

    if (hdr.toPeerId === this.myPeerId) {
      if (hdr.packetType === PacketType.RpcReq || hdr.packetType === PacketType.RpcResp) {
        if ((hdr.flags & FLAG_ENCRYPTED) !== 0) return; // we hold no keys; peers never encrypt RPC to public servers
        this.handleRpcPacket(payloadOf(data));
      }
      // Other packet types addressed to the relay (noise / relay handshakes,
      // data) are not supported and silently ignored, like upstream does.
      this.route.tick();
      return;
    }

    this.forward(st, hdr.packetType, hdr.toPeerId, data);
    this.route.tick();
  }

  private forward(src: ConnState, packetType: number, toPeerId: number, data: Uint8Array): void {
    const isData = isDataPacketType(packetType);
    if (isData && (!this.config.forwardData || packetType === PacketType.ForeignNetworkPacket)) {
      this.stats.droppedDataPackets++;
      this.stats.droppedDataBytes += data.length;
      return;
    }
    if (this.route.nextHop(toPeerId) === undefined) {
      this.stats.droppedNoRoute++;
      return;
    }
    // Token bucket per source connection, separate for control and data.
    if (!(isData ? src.data : src.control).take(data.length, this.now())) {
      this.stats.droppedRateLimited++;
      return;
    }
    if (!this.sendToPeer(toPeerId, data)) {
      this.stats.droppedNoRoute++;
      return;
    }
    if (isData) {
      this.stats.forwardedDataPackets++;
      this.stats.forwardedDataBytes += data.length;
    } else {
      this.stats.forwardedControlPackets++;
      this.stats.forwardedControlBytes += data.length;
    }
  }

  private handleHandshake(st: ConnState, packetType: number, payload: Uint8Array): void {
    if (packetType === PacketType.NoiseHandshakeMsg1) {
      this.drop(st, CLOSE_POLICY, "secure mode (noise) handshake is not supported by this relay");
      return;
    }
    if (packetType !== PacketType.HandShake) {
      this.drop(st, CLOSE_PROTOCOL, `unexpected packet type ${packetType} during handshake`);
      return;
    }
    let req;
    try {
      req = decodeHandshake(payload);
    } catch {
      this.drop(st, CLOSE_PROTOCOL, "invalid handshake");
      return;
    }
    if (req.magic !== HANDSHAKE_MAGIC || req.networkSecretDigest.length !== SECRET_DIGEST_LEN) {
      this.drop(st, CLOSE_PROTOCOL, "invalid handshake");
      return;
    }
    if (req.networkName !== this.config.networkName) {
      this.drop(st, CLOSE_POLICY, "network not served by this relay");
      return;
    }
    if (this.config.expectedSecretDigest && !bytesEqual(this.config.expectedSecretDigest, req.networkSecretDigest)) {
      this.drop(st, CLOSE_POLICY, "network secret mismatch");
      return;
    }
    if (req.myPeerId === 0 || req.myPeerId === this.myPeerId) {
      this.drop(st, CLOSE_POLICY, "peer id conflict");
      return;
    }

    const rsp = encodeHandshake({
      magic: HANDSHAKE_MAGIC,
      myPeerId: this.myPeerId,
      version: HANDSHAKE_VERSION,
      features: [],
      // Same as an upstream public server answering a foreign network.
      networkName: `fg-${req.networkName}`,
      networkSecretDigest: new Uint8Array(SECRET_DIGEST_LEN),
    });
    st.conn.send(buildPacket(this.myPeerId, 0, PacketType.HandShake, rsp));
    st.peerId = req.myPeerId;
    this.log("peer_connected", { peerId: req.myPeerId, remoteAddr: st.remoteAddr });
    this.refreshDirectPeers();
  }

  // -------------------------------------------------------------------------
  // RPC

  private handleRpcPacket(payload: Uint8Array): void {
    let merged: RpcPacket | undefined;
    try {
      merged = this.merger.feed(decodeRpcPacket(payload), this.now());
    } catch (e) {
      this.log("rpc_malformed", { error: String(e) });
      return;
    }
    if (!merged) return;
    if (merged.isRequest) this.handleRpcRequest(merged);
    else this.handleRpcResponse(merged);
  }

  private handleRpcRequest(p: RpcPacket): void {
    const desc = p.descriptor!;
    const started = this.now();
    let response: Uint8Array = new Uint8Array(0);
    let error: RpcError | undefined;

    const algo = p.compressionInfo?.algo ?? CompressionAlgo.None;
    if (desc.domainName !== this.config.networkName || desc.serviceName !== OSPF_ROUTE_SERVICE) {
      error = { kind: "invalid_service", serviceName: desc.serviceName };
    } else if (desc.methodIndex !== SYNC_ROUTE_INFO_METHOD) {
      error = { kind: "invalid_method_index", serviceName: desc.serviceName, methodIndex: desc.methodIndex };
    } else if (algo !== CompressionAlgo.None) {
      error = { kind: "malformat", message: `compression algo ${algo} is not supported by this relay` };
    } else {
      try {
        const req = decodeRpcRequest(p.body);
        response = this.route.handleSyncRouteInfo(req.request);
      } catch (e) {
        this.log("sync_route_info_failed", { error: String(e), from: p.fromPeer });
        error = { kind: "prost_decode" };
      }
    }

    const body = encodeRpcResponse({
      response,
      error,
      runtimeUs: BigInt(Math.max(0, this.now() - started) * 1000),
    });
    for (const pkt of buildRpcPackets({
      fromPeer: this.myPeerId,
      toPeer: p.fromPeer,
      descriptor: desc,
      transactionId: p.transactionId,
      isRequest: false,
      body,
      traceId: p.traceId,
    })) {
      if (!this.sendToPeer(p.fromPeer, pkt)) break;
    }
  }

  private handleRpcResponse(p: RpcPacket): void {
    const call = this.inflight.get(p.transactionId);
    if (!call || call.dstPeerId !== p.fromPeer) return;
    this.inflight.delete(p.transactionId);
    let result: SyncResult;
    try {
      if ((p.compressionInfo?.algo ?? CompressionAlgo.None) !== CompressionAlgo.None) {
        throw new Error("compressed rpc response");
      }
      const rsp = decodeRpcResponse(p.body);
      result = rsp.error
        ? { ok: false, reason: `rpc error: ${rsp.error.kind}` }
        : { ok: true, response: decodeSyncRouteInfoResponse(rsp.response) };
    } catch (e) {
      result = { ok: false, reason: String(e) };
    }
    call.done(result);
  }

  private callSyncRouteInfo(dstPeerId: number, request: Uint8Array, done: (r: SyncResult) => void): void {
    const txId = randomTransactionId();
    const packets = buildRpcPackets({
      fromPeer: this.myPeerId,
      toPeer: dstPeerId,
      descriptor: ospfDescriptor(this.config.networkName),
      transactionId: txId,
      isRequest: true,
      body: encodeRpcRequest({ request, timeoutMs: RPC_TIMEOUT_MS }),
      traceId: 0,
    });
    for (const pkt of packets) {
      if (!this.sendToPeer(dstPeerId, pkt)) {
        done({ ok: false, reason: "no route to peer" });
        return;
      }
    }
    this.inflight.set(txId, { dstPeerId, deadline: this.now() + RPC_TIMEOUT_MS, done });
  }

  // -------------------------------------------------------------------------
  // Periodic work

  tick(): void {
    const t = this.now();
    for (const [txId, call] of this.inflight) {
      if (t >= call.deadline) {
        this.inflight.delete(txId);
        call.done({ ok: false, reason: "timeout" });
      }
    }
    this.merger.gc(t);
    for (const st of [...this.conns.values()]) {
      if (st.peerId === undefined && t - st.openedAt > HANDSHAKE_TIMEOUT_MS) {
        this.drop(st, CLOSE_POLICY, "handshake timeout");
      } else if (t - st.lastRecv > IDLE_TIMEOUT_MS) {
        this.drop(st, CLOSE_IDLE, "idle timeout");
      }
    }
    this.route.tick();
  }

  status(): Record<string, unknown> {
    return {
      network: this.config.networkName,
      relayPeerId: this.myPeerId,
      forwardData: !!this.config.forwardData,
      connections: this.conns.size,
      peers: this.route.knownPeers(),
      sessions: this.route.debugSessions(),
      stats: this.stats,
    };
  }
}

function randomTransactionId(): bigint {
  const b = new Uint32Array(2);
  crypto.getRandomValues(b);
  // Positive int64.
  return ((BigInt(b[0]! & 0x7fffffff) << 32n) | BigInt(b[1]!)) || 1n;
}
