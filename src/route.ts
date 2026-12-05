// OSPF-style route synchronisation, as spoken by EasyTier peers
// (easytier-core/src/peers/route/peer_ospf_route.rs), implemented for a
// relay that only ever acts as a public server for one network.
//
// Every node owns one RoutePeerInfo (identity, NAT type, feature flags...)
// and one connection row (the set of peers it is directly connected to),
// each with a monotonically increasing version. Nodes exchange
// SyncRouteInfo RPCs over "sessions" with their direct neighbours and only
// send entries whose version the other side has not acknowledged yet.
//
// The relay stores every peer's RoutePeerInfo as the original protobuf bytes
// and forwards them unchanged, so fields this implementation does not know
// about survive the hop.

import {
  buildBitmap,
  bitmapRows,
  decodeRoutePeerInfoSummary,
  decodeSyncRouteInfoRequest,
  encodeSelfRoutePeerInfo,
  encodeSyncRouteInfoRequest,
  encodeSyncRouteInfoResponse,
  SyncRouteInfoError,
  type ConnInfo,
  type ConnRow,
  type ForeignNetworkItem,
  type RoutePeerInfoSummary,
  type SyncRouteInfoRequest,
  type SyncRouteInfoResponse,
} from "./proto/messages.js";

export const UPDATE_SELF_INFO_PERIOD_MS = 30 * 60_000;
export const REMOVE_DEAD_PEER_INFO_AFTER_MS = 3660_000;
export const REMOVE_UNREACHABLE_PEER_INFO_AFTER_MS = 90_000;
export const INITIATOR_SESSION_LIVENESS_TIMEOUT_MS = 45_000;
export const INITIATOR_RESYNC_INTERVAL_MS = 10_000;
export const MISSING_PEER_TTL_MS = 120_000;
const RETRY_BASE_MS = 50;
const RETRY_MAX_MS = 5000;

/** Versions are seconds since 2024-01-01 so they keep increasing across relay restarts. */
const VERSION_EPOCH_MS = Date.UTC(2024, 0, 1);

const NAT_OPEN_INTERNET = 1;
const NAT_NO_PAT = 2;

export interface RouteIdentity {
  myPeerId: number;
  peerRouteId: bigint;
  instId: [number, number, number, number];
  hostname: string;
  networkName: string;
  easytierVersion: string;
  /** Advertise avoid_relay_data so peers do not route user traffic through us (default true). */
  avoidRelayData?: boolean;
}

export type SyncResult =
  | { ok: true; response: SyncRouteInfoResponse }
  | { ok: false; reason: string };

export interface RouteTransport {
  /** Send a SyncRouteInfo request; `done` must eventually be called exactly once. */
  callSyncRouteInfo(dstPeerId: number, request: Uint8Array, done: (result: SyncResult) => void): void;
}

interface PeerInfoEntry {
  raw: Uint8Array;
  summary: RoutePeerInfoSummary;
  lastUpdate: number;
}

interface ConnEntry {
  connected: number[];
  version: number;
  lastUpdate: number;
}

interface ForeignEntry {
  item: ForeignNetworkItem;
  lastUpdate: number;
}

interface SentSnapshot {
  peerInfos: Array<[number, number]>;
  connRows: Array<[number, number]>;
  foreign: Array<[string, number]>;
  isInitiator: boolean;
  mySessionId: bigint;
  revision: number;
  expectedDstSessionId: bigint;
}

class Session {
  mySessionId: bigint = randomSessionId();
  dstSessionId = 0n;
  weAreInitiator = false;
  dstIsInitiator = false;
  revision = 0;
  needSyncInitiatorInfo = false;
  savedPeer = new Map<number, number>();
  savedConn = new Map<number, number>();
  savedForeign = new Map<string, number>();
  /** Peers referenced by the remote whose data we still lack, with first-seen time. */
  missing = new Map<number, number>();
  lastContact: number;
  lastInitiatorSync: number;
  inflight = false;
  retryDelay = RETRY_BASE_MS;
  nextAttemptAt = 0;
  closed = false;

  constructor(readonly dstPeerId: number, now: number) {
    this.lastContact = now;
    this.lastInitiatorSync = now;
  }

  updateRemoteState(sessionId: bigint, isInitiator: boolean): void {
    const sessionChanged = sessionId !== this.dstSessionId;
    const initiatorChanged = isInitiator !== this.dstIsInitiator;
    if (sessionChanged) {
      this.dstSessionId = sessionId;
      this.savedPeer.clear();
      this.savedConn.clear();
      this.savedForeign.clear();
      this.missing.clear();
    }
    if (initiatorChanged) this.dstIsInitiator = isInitiator;
    if (sessionChanged || initiatorChanged) this.revision++;
  }

  admitInbound(sessionId: bigint, isInitiator: boolean): boolean {
    if (sessionId === this.dstSessionId) {
      this.updateRemoteState(sessionId, isInitiator);
      return true;
    }
    if (this.dstSessionId === 0n && !isInitiator && this.weAreInitiator) {
      // The responder may send its first reverse sync before our initiating
      // RPC response teaches us its session id.
      this.updateRemoteState(sessionId, false);
      return true;
    }
    if (!isInitiator || this.dstIsInitiator) return false;
    this.updateRemoteState(sessionId, true);
    return true;
  }

  updateInitiatorFlag(isInitiator: boolean): void {
    if (this.weAreInitiator !== isInitiator) {
      this.weAreInitiator = isInitiator;
      this.revision++;
    }
    this.needSyncInitiatorInfo = true;
  }
}

function randomSessionId(): bigint {
  const b = new Uint32Array(2);
  crypto.getRandomValues(b);
  const v = (BigInt(b[0]!) << 32n) | BigInt(b[1]!);
  return v === 0n ? 1n : v;
}

function foreignKey(item: { peerId: number; networkName: string }): string {
  return `${item.peerId}\u0000${item.networkName}`;
}

export class RouteState {
  private readonly peerInfos = new Map<number, PeerInfoEntry>();
  private readonly connMap = new Map<number, ConnEntry>();
  private readonly foreign = new Map<string, ForeignEntry>();
  private readonly sessions = new Map<number, Session>();

  private selfVersion: number;
  private selfLastUpdate: number;
  private selfRaw: Uint8Array;
  private selfConn: ConnEntry;
  private directPeers: number[] = [];
  private currentInitiatorTarget: number | undefined;

  private reachableCache: Map<number, number> | undefined; // peer -> next hop
  private dirty = true;
  private lastMaintain = 0;

  constructor(
    private readonly id: RouteIdentity,
    private readonly transport: RouteTransport,
    private readonly now: () => number = Date.now,
  ) {
    const t = this.now();
    this.selfVersion = this.timeVersion(0);
    this.selfLastUpdate = t;
    this.selfRaw = this.encodeSelf();
    this.selfConn = { connected: [], version: this.timeVersion(0), lastUpdate: t };
  }

  get myPeerId(): number {
    return this.id.myPeerId;
  }

  private timeVersion(prev: number): number {
    const t = Math.floor((this.now() - VERSION_EPOCH_MS) / 1000);
    return Math.max(prev + 1, t, 1) >>> 0;
  }

  private encodeSelf(): Uint8Array {
    return encodeSelfRoutePeerInfo({
      peerId: this.id.myPeerId,
      instId: this.id.instId,
      hostname: this.id.hostname,
      version: this.selfVersion,
      easytierVersion: this.id.easytierVersion,
      peerRouteId: this.id.peerRouteId,
      lastUpdateMs: this.selfLastUpdate,
      avoidRelayData: this.id.avoidRelayData,
    });
  }

  // -------------------------------------------------------------------------
  // Topology

  /** Set the peers currently connected to the relay over WebSocket. */
  setDirectPeers(peers: Iterable<number>): void {
    const next = [...new Set(peers)].filter((p) => p !== this.id.myPeerId).sort((a, b) => a - b);
    if (next.length === this.directPeers.length && next.every((p, i) => p === this.directPeers[i])) return;
    this.directPeers = next;
    this.selfConn = {
      connected: next,
      version: this.timeVersion(this.selfConn.version),
      lastUpdate: this.now(),
    };
    for (const [peerId, s] of this.sessions) if (!next.includes(peerId)) this.removeSession(s);
    this.invalidate();
  }

  isDirect(peerId: number): boolean {
    return this.directPeers.includes(peerId);
  }

  private invalidate(): void {
    this.reachableCache = undefined;
    this.dirty = true;
  }

  /** Map of reachable peers to the direct neighbour used to reach them (BFS on connection rows). */
  private reachability(): Map<number, number> {
    if (this.reachableCache) return this.reachableCache;
    const me = this.id.myPeerId;
    const nextHop = new Map<number, number>();
    const queue: number[] = [];
    for (const p of this.directPeers) {
      nextHop.set(p, p);
      queue.push(p);
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const row = this.connMap.get(cur);
      if (!row) continue;
      for (const n of row.connected) {
        if (n === me || nextHop.has(n)) continue;
        nextHop.set(n, nextHop.get(cur)!);
        queue.push(n);
      }
    }
    this.reachableCache = nextHop;
    return nextHop;
  }

  isReachable(peerId: number): boolean {
    return peerId === this.id.myPeerId || this.reachability().has(peerId);
  }

  nextHop(peerId: number): number | undefined {
    return this.reachability().get(peerId);
  }

  /** Peers known through route sync (excluding the relay itself). */
  knownPeers(): Array<{ peerId: number; hostname?: string; reachable: boolean; direct: boolean }> {
    return [...this.peerInfos.values()].map((e) => ({
      peerId: e.summary.peerId,
      hostname: e.summary.hostname,
      reachable: this.isReachable(e.summary.peerId),
      direct: this.isDirect(e.summary.peerId),
    }));
  }

  // -------------------------------------------------------------------------
  // Inbound SyncRouteInfo (we are the RPC server)

  handleSyncRouteInfo(requestBytes: Uint8Array): Uint8Array {
    const req = decodeSyncRouteInfoRequest(requestBytes);
    return encodeSyncRouteInfoResponse(this.doSyncRouteInfo(req));
  }

  private errorResponse(error: SyncRouteInfoError): SyncRouteInfoResponse {
    return { isInitiator: false, sessionId: 0n, error, missingPeerIds: [], missingConnPeerIds: [] };
  }

  private doSyncRouteInfo(req: SyncRouteInfoRequest): SyncRouteInfoResponse {
    const from = req.myPeerId;
    const now = this.now();
    if (!this.isDirect(from)) return this.errorResponse(SyncRouteInfoError.Stopped);

    let session = this.sessions.get(from);
    if (!session) {
      if (!req.isInitiator) return this.errorResponse(SyncRouteInfoError.Stopped);
      session = this.createSession(from);
    }
    if (!session.admitInbound(req.mySessionId, req.isInitiator)) {
      return this.errorResponse(SyncRouteInfoError.Stopped);
    }
    session.lastContact = now;

    let changed = false;
    if (req.peerInfos) {
      const parsed: Array<{ raw: Uint8Array; summary: RoutePeerInfoSummary }> = [];
      for (const raw of req.peerInfos) parsed.push({ raw, summary: decodeRoutePeerInfoSummary(raw) });
      // Duplicate peer id detection for the sender's own entry (check_duplicate_peer_id).
      for (const { summary } of parsed) {
        if (summary.peerId !== from) continue;
        const old = this.peerInfos.get(from);
        if (old && old.summary.peerRouteId !== summary.peerRouteId && summary.version < old.summary.version) {
          return this.errorResponse(SyncRouteInfoError.DuplicatePeerId);
        }
      }
      for (const { raw, summary } of parsed) {
        if (summary.peerId === this.id.myPeerId || summary.peerId === 0) continue;
        const old = this.peerInfos.get(summary.peerId);
        if (!old || summary.version > old.summary.version) {
          this.peerInfos.set(summary.peerId, { raw, summary, lastUpdate: now });
          changed = true;
        }
        if (summary.peerId !== from) {
          session.savedPeer.set(summary.peerId, Math.max(session.savedPeer.get(summary.peerId) ?? 0, summary.version));
        }
      }
    }

    const referenced: number[] = [];
    if (req.connInfo) {
      const rows = connRows(req.connInfo);
      for (const row of rows) {
        referenced.push(row.peerId, ...row.connectedPeerIds);
        if (row.peerId === this.id.myPeerId) continue;
        const old = this.connMap.get(row.peerId);
        if (!old || row.version > old.version) {
          this.connMap.set(row.peerId, { connected: [...row.connectedPeerIds], version: row.version, lastUpdate: now });
          changed = true;
        }
        if (row.peerId !== from) {
          session.savedConn.set(row.peerId, Math.max(session.savedConn.get(row.peerId) ?? 0, row.version));
        }
      }
    }

    if (req.foreignNetworkInfos) {
      for (const item of req.foreignNetworkInfos) {
        const key = foreignKey(item);
        const old = this.foreign.get(key);
        if (!old || item.version > old.item.version) {
          this.foreign.set(key, { item, lastUpdate: now });
          changed = true;
        }
        if (item.peerId !== from) {
          session.savedForeign.set(key, Math.max(session.savedForeign.get(key) ?? 0, item.version));
        }
      }
    }

    if (changed) this.invalidate();

    // collect_missing_peer_ids
    for (const p of referenced) if (!session.missing.has(p)) session.missing.set(p, now);
    const missingPeerIds: number[] = [];
    const missingConnPeerIds: number[] = [];
    for (const [p, firstSeen] of session.missing) {
      const missingInfo = !this.peerInfos.has(p) || this.peerInfos.get(p)!.summary.version === 0;
      const missingConn = !this.connMap.has(p) || this.connMap.get(p)!.version === 0;
      if (p === this.id.myPeerId || (!missingInfo && !missingConn) || now - firstSeen > MISSING_PEER_TTL_MS) {
        session.missing.delete(p);
        continue;
      }
      if (missingInfo) missingPeerIds.push(p);
      if (missingConn) missingConnPeerIds.push(p);
    }

    return {
      isInitiator: session.weAreInitiator,
      sessionId: session.mySessionId,
      missingPeerIds,
      missingConnPeerIds,
    };
  }

  // -------------------------------------------------------------------------
  // Sessions

  private createSession(peerId: number): Session {
    const s = new Session(peerId, this.now());
    this.sessions.set(peerId, s);
    return s;
  }

  private removeSession(s: Session): void {
    s.closed = true;
    this.sessions.delete(s.dstPeerId);
    if (this.currentInitiatorTarget === s.dstPeerId) this.currentInitiatorTarget = undefined;
  }

  /** Session bookkeeping, mirrors RouteSessionManager::maintain_sessions. */
  private maintainSessions(): void {
    const now = this.now();
    for (const s of [...this.sessions.values()]) {
      if (!this.isDirect(s.dstPeerId)) {
        this.removeSession(s);
        continue;
      }
      if (s.dstIsInitiator && !s.weAreInitiator && now - s.lastContact >= INITIATOR_SESSION_LIVENESS_TIMEOUT_MS) {
        s.updateRemoteState(s.dstSessionId, false);
      }
    }

    const candidates = this.directPeers.filter((p) => {
      const s = this.sessions.get(p);
      return !s || !s.dstIsInitiator;
    });
    if (candidates.length > 0) {
      let target = candidates.find((p) => {
        const nat = this.peerInfos.get(p)?.summary.udpNatType;
        return nat === NAT_NO_PAT || nat === NAT_OPEN_INTERNET;
      });
      target ??= candidates[0]!;
      if (target !== this.currentInitiatorTarget) {
        if (this.currentInitiatorTarget !== undefined) {
          this.sessions.get(this.currentInitiatorTarget)?.updateInitiatorFlag(false);
        }
        this.currentInitiatorTarget = target;
        const s = this.sessions.get(target) ?? this.createSession(target);
        s.updateInitiatorFlag(true);
        this.dirty = true;
      }
    }

    for (const s of [...this.sessions.values()]) {
      if (s.dstIsInitiator || s.weAreInitiator || s.needSyncInitiatorInfo || s.inflight) continue;
      this.removeSession(s);
    }
  }

  private clearExpired(): void {
    const now = this.now();
    const expired = (peerId: number, lastUpdate: number): boolean => {
      const age = now - lastUpdate;
      return (
        age > REMOVE_DEAD_PEER_INFO_AFTER_MS ||
        (age > REMOVE_UNREACHABLE_PEER_INFO_AFTER_MS && !this.isReachable(peerId))
      );
    };
    // Like upstream, a peer's liveness is judged by its RoutePeerInfo (peers
    // refresh it hourly); connection rows only change when topology changes.
    const removed: number[] = [];
    for (const [peerId, e] of this.peerInfos) if (expired(peerId, e.lastUpdate)) removed.push(peerId);
    for (const [peerId, e] of this.connMap) {
      if (!this.peerInfos.has(peerId) && expired(peerId, e.lastUpdate)) removed.push(peerId);
    }
    for (const p of removed) {
      this.peerInfos.delete(p);
      this.connMap.delete(p);
    }
    for (const [k, e] of this.foreign) {
      if (removed.includes(e.item.peerId) || now - e.lastUpdate > REMOVE_DEAD_PEER_INFO_AFTER_MS) this.foreign.delete(k);
    }
    if (removed.length > 0) this.invalidate();
  }

  // -------------------------------------------------------------------------
  // Outbound SyncRouteInfo (we are the RPC client)

  private allPeerInfos(): Array<[number, number, Uint8Array]> {
    const out: Array<[number, number, Uint8Array]> = [[this.id.myPeerId, this.selfVersion, this.selfRaw]];
    for (const [p, e] of this.peerInfos) out.push([p, e.summary.version, e.raw]);
    return out;
  }

  private allConnRows(): ConnRow[] {
    const rows: ConnRow[] = [
      { peerId: this.id.myPeerId, version: this.selfConn.version, connectedPeerIds: this.selfConn.connected },
    ];
    for (const [p, e] of this.connMap) rows.push({ peerId: p, version: e.version, connectedPeerIds: e.connected });
    return rows;
  }

  private buildSyncRequest(s: Session, asInitiatorKeepalive: boolean): { req: SyncRouteInfoRequest; sent: SentSnapshot } | undefined {
    const dst = s.dstPeerId;
    const sent: SentSnapshot = {
      peerInfos: [],
      connRows: [],
      foreign: [],
      isInitiator: s.weAreInitiator,
      mySessionId: s.mySessionId,
      revision: s.revision,
      expectedDstSessionId: s.dstSessionId,
    };

    const peerInfos: Uint8Array[] = [];
    for (const [p, version, raw] of this.allPeerInfos()) {
      if (p === dst || version === 0) continue;
      if ((s.savedPeer.get(p) ?? -1) >= version) continue;
      if (!this.isReachable(p)) continue;
      peerInfos.push(raw);
      sent.peerInfos.push([p, version]);
    }

    let connInfo: ConnInfo | undefined;
    const reachableRows = this.allConnRows().filter((r) => this.isReachable(r.peerId));
    const changedRows = reachableRows.filter(
      (r) => r.peerId !== dst && r.version !== 0 && (s.savedConn.get(r.peerId) ?? -1) < r.version,
    );
    if (changedRows.length > 0) {
      const dstSupportsList = this.peerInfos.get(dst)?.summary.featureFlag?.supportConnListSync ?? false;
      if (dstSupportsList) {
        connInfo = { kind: "list", rows: changedRows };
        for (const r of changedRows) sent.connRows.push([r.peerId, r.version]);
      } else {
        const { peerIds, bitmap } = buildBitmap(reachableRows);
        connInfo = { kind: "bitmap", peerIds, bitmap };
        for (const p of peerIds) if (p.peerId !== dst) sent.connRows.push([p.peerId, p.version]);
      }
    }

    const foreign: ForeignNetworkItem[] = [];
    for (const [k, e] of this.foreign) {
      if (e.item.peerId === dst || e.item.version === 0) continue;
      if ((s.savedForeign.get(k) ?? -1) >= e.item.version) continue;
      foreign.push(e.item);
      sent.foreign.push([k, e.item.version]);
    }

    if (
      peerInfos.length === 0 &&
      !connInfo &&
      foreign.length === 0 &&
      !s.needSyncInitiatorInfo &&
      !(asInitiatorKeepalive && s.weAreInitiator)
    ) {
      return undefined;
    }

    return {
      req: {
        myPeerId: this.id.myPeerId,
        mySessionId: s.mySessionId,
        isInitiator: s.weAreInitiator,
        peerInfos: peerInfos.length > 0 ? peerInfos : undefined,
        connInfo,
        foreignNetworkInfos: foreign.length > 0 ? foreign : undefined,
      },
      sent,
    };
  }

  private trySync(s: Session): void {
    const now = this.now();
    if (s.inflight || s.closed || now < s.nextAttemptAt) return;
    let keepalive = false;
    if (now - s.lastInitiatorSync > INITIATOR_RESYNC_INTERVAL_MS) {
      s.lastInitiatorSync = now;
      keepalive = true;
    }
    const built = this.buildSyncRequest(s, keepalive);
    if (!built) return;
    s.needSyncInitiatorInfo = false;
    s.inflight = true;
    this.transport.callSyncRouteInfo(s.dstPeerId, encodeSyncRouteInfoRequest(built.req), (result) => {
      s.inflight = false;
      this.onSyncResult(s, built.sent, result);
    });
  }

  private onSyncResult(s: Session, sent: SentSnapshot, result: SyncResult): void {
    if (s.closed || this.sessions.get(s.dstPeerId) !== s) return;
    const current =
      sent.mySessionId === s.mySessionId && sent.revision === s.revision && sent.isInitiator === s.weAreInitiator;
    if (!current) {
      // Stale response: the session changed while the request was in flight.
      this.dirty = true;
      return;
    }
    if (!result.ok) {
      s.needSyncInitiatorInfo = true;
      this.backoff(s);
      return;
    }
    const resp = result.response;
    if (resp.error !== undefined) {
      if (resp.error === SyncRouteInfoError.Stopped && !sent.isInitiator) {
        if (s.dstSessionId === sent.expectedDstSessionId) s.updateRemoteState(sent.expectedDstSessionId, false);
      } else if (resp.error !== SyncRouteInfoError.DuplicatePeerId) {
        s.needSyncInitiatorInfo = true;
      }
      this.backoff(s);
      return;
    }

    s.lastContact = this.now();
    s.updateRemoteState(resp.sessionId, resp.isInitiator);
    for (const [p, v] of sent.peerInfos) s.savedPeer.set(p, Math.max(s.savedPeer.get(p) ?? 0, v));
    for (const [p, v] of sent.connRows) s.savedConn.set(p, Math.max(s.savedConn.get(p) ?? 0, v));
    for (const [k, v] of sent.foreign) s.savedForeign.set(k, Math.max(s.savedForeign.get(k) ?? 0, v));
    // request_missing_peer_infos: forget acknowledgements the remote says it lacks.
    for (const p of resp.missingPeerIds) if (p !== s.dstPeerId) s.savedPeer.delete(p);
    for (const p of resp.missingConnPeerIds) if (p !== s.dstPeerId) s.savedConn.delete(p);
    s.retryDelay = Math.max(RETRY_BASE_MS, Math.floor(s.retryDelay / 2));
    s.nextAttemptAt = 0;
    // There may be more to send (e.g. data that changed meanwhile).
    this.dirty = true;
  }

  private backoff(s: Session): void {
    s.nextAttemptAt = this.now() + s.retryDelay;
    s.retryDelay = Math.min(RETRY_MAX_MS, s.retryDelay * 2);
  }

  // -------------------------------------------------------------------------
  // Driving

  /**
   * Run periodic work and push pending updates. Cheap to call often; call it
   * after every inbound packet and from a timer/alarm.
   */
  tick(): void {
    const now = this.now();
    if (now - this.lastMaintain >= 1000) {
      this.lastMaintain = now;
      if (now - this.selfLastUpdate > UPDATE_SELF_INFO_PERIOD_MS) {
        this.selfVersion = this.timeVersion(this.selfVersion);
        this.selfLastUpdate = now;
        this.selfRaw = this.encodeSelf();
      }
      this.clearExpired();
      this.maintainSessions();
      // Periodic pass so that keepalives and backoff retries happen.
      this.dirty = true;
    }
    if (!this.dirty) return;
    this.dirty = false;
    for (const s of [...this.sessions.values()]) this.trySync(s);
  }

  /** Whether any session is waiting for a retry/keepalive (used to schedule wake-ups). */
  hasSessions(): boolean {
    return this.sessions.size > 0;
  }

  debugSessions(): Array<{ peerId: number; weAreInitiator: boolean; dstIsInitiator: boolean }> {
    return [...this.sessions.values()].map((s) => ({
      peerId: s.dstPeerId,
      weAreInitiator: s.weAreInitiator,
      dstIsInitiator: s.dstIsInitiator,
    }));
  }
}

function connRows(info: ConnInfo): ConnRow[] {
  return info.kind === "bitmap" ? bitmapRows(info.peerIds, info.bitmap) : info.rows;
}
