// Encoders/decoders for the EasyTier protobuf messages the relay touches.
// Field numbers follow easytier-proto/proto/{common,peer_rpc,error}.proto.

import {
  Writer,
  WireType,
  bool,
  fields,
  i32,
  i64,
  pushUint32,
  str,
  u32,
  u64,
  ProtoError,
  type Field,
} from "./wire.js";

// ---------------------------------------------------------------------------
// peer_rpc.HandshakeRequest

export const HANDSHAKE_MAGIC = 0xd1e1a5e1;
export const HANDSHAKE_VERSION = 1;

export interface HandshakeRequest {
  magic: number;
  myPeerId: number;
  version: number;
  features: string[];
  networkName: string;
  networkSecretDigest: Uint8Array;
}

export function encodeHandshake(h: HandshakeRequest): Uint8Array {
  const w = new Writer();
  w.uint32(1, h.magic).uint32(2, h.myPeerId).uint32(3, h.version);
  for (const f of h.features) w.bytesAlways(4, new TextEncoder().encode(f));
  w.string(5, h.networkName).bytes(6, h.networkSecretDigest);
  return w.finish();
}

export function decodeHandshake(buf: Uint8Array): HandshakeRequest {
  const h: HandshakeRequest = {
    magic: 0,
    myPeerId: 0,
    version: 0,
    features: [],
    networkName: "",
    networkSecretDigest: new Uint8Array(0),
  };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: h.magic = u32(f); break;
      case 2: h.myPeerId = u32(f); break;
      case 3: h.version = u32(f); break;
      case 4: h.features.push(str(f)); break;
      case 5: h.networkName = str(f); break;
      case 6: h.networkSecretDigest = f.bytes.slice(); break;
    }
  }
  return h;
}

// ---------------------------------------------------------------------------
// common.RpcDescriptor / RpcPacket / RpcRequest / RpcResponse

export interface RpcDescriptor {
  domainName: string;
  protoName: string;
  serviceName: string;
  methodIndex: number;
}

export function encodeDescriptor(d: RpcDescriptor): Uint8Array {
  return new Writer()
    .string(1, d.domainName)
    .string(2, d.protoName)
    .string(3, d.serviceName)
    .uint32(4, d.methodIndex)
    .finish();
}

export function decodeDescriptor(buf: Uint8Array): RpcDescriptor {
  const d: RpcDescriptor = { domainName: "", protoName: "", serviceName: "", methodIndex: 0 };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: d.domainName = str(f); break;
      case 2: d.protoName = str(f); break;
      case 3: d.serviceName = str(f); break;
      case 4: d.methodIndex = u32(f); break;
    }
  }
  return d;
}

export const enum CompressionAlgo {
  Invalid = 0,
  None = 1,
  Zstd = 2,
  Lzo = 3,
}

export interface RpcCompressionInfo {
  algo: number;
  acceptedAlgo: number;
}

export interface RpcPacket {
  fromPeer: number;
  toPeer: number;
  transactionId: bigint;
  descriptor?: RpcDescriptor;
  body: Uint8Array;
  isRequest: boolean;
  totalPieces: number;
  pieceIdx: number;
  traceId: number;
  compressionInfo?: RpcCompressionInfo;
}

export function encodeRpcPacket(p: RpcPacket): Uint8Array {
  const w = new Writer(p.body.length + 64);
  w.uint32(1, p.fromPeer).uint32(2, p.toPeer).int64(3, p.transactionId);
  if (p.descriptor) w.message(4, encodeDescriptor(p.descriptor));
  w.bytes(5, p.body).bool(6, p.isRequest).uint32(7, p.totalPieces).uint32(8, p.pieceIdx);
  w.int32(9, p.traceId);
  if (p.compressionInfo) {
    w.message(
      10,
      new Writer().uint32(1, p.compressionInfo.algo).uint32(2, p.compressionInfo.acceptedAlgo).finish(),
    );
  }
  return w.finish();
}

export function decodeRpcPacket(buf: Uint8Array): RpcPacket {
  const p: RpcPacket = {
    fromPeer: 0,
    toPeer: 0,
    transactionId: 0n,
    body: new Uint8Array(0),
    isRequest: false,
    totalPieces: 0,
    pieceIdx: 0,
    traceId: 0,
  };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: p.fromPeer = u32(f); break;
      case 2: p.toPeer = u32(f); break;
      case 3: p.transactionId = i64(f); break;
      case 4: p.descriptor = decodeDescriptor(f.bytes); break;
      case 5: p.body = f.bytes.slice(); break;
      case 6: p.isRequest = bool(f); break;
      case 7: p.totalPieces = u32(f); break;
      case 8: p.pieceIdx = u32(f); break;
      case 9: p.traceId = i32(f); break;
      case 10: {
        const ci: RpcCompressionInfo = { algo: 0, acceptedAlgo: 0 };
        for (const g of fields(f.bytes)) {
          if (g.field === 1) ci.algo = u32(g);
          else if (g.field === 2) ci.acceptedAlgo = u32(g);
        }
        p.compressionInfo = ci;
        break;
      }
    }
  }
  return p;
}

export interface RpcRequest {
  request: Uint8Array;
  timeoutMs: number;
}

export function encodeRpcRequest(r: RpcRequest): Uint8Array {
  return new Writer(r.request.length + 16).bytes(2, r.request).int32(3, r.timeoutMs).finish();
}

export function decodeRpcRequest(buf: Uint8Array): RpcRequest {
  const r: RpcRequest = { request: new Uint8Array(0), timeoutMs: 0 };
  for (const f of fields(buf)) {
    if (f.field === 2) r.request = f.bytes.slice();
    else if (f.field === 3) r.timeoutMs = i32(f);
  }
  return r;
}

/** error.Error, flattened to the variants the relay produces or inspects. */
export type RpcError =
  | { kind: "other"; message: string }
  | { kind: "invalid_method_index"; serviceName: string; methodIndex: number }
  | { kind: "invalid_service"; serviceName: string }
  | { kind: "prost_decode" }
  | { kind: "prost_encode" }
  | { kind: "execute"; message: string }
  | { kind: "malformat"; message: string }
  | { kind: "timeout"; message: string }
  | { kind: "unknown" };

function encodeRpcError(e: RpcError): Uint8Array {
  const w = new Writer();
  switch (e.kind) {
    case "other": w.message(1, new Writer().string(1, e.message).finish()); break;
    case "invalid_method_index":
      w.message(2, new Writer().string(1, e.serviceName).uint32(2, e.methodIndex).finish());
      break;
    case "invalid_service": w.message(3, new Writer().string(1, e.serviceName).finish()); break;
    case "prost_decode": w.message(4, new Uint8Array(0)); break;
    case "prost_encode": w.message(5, new Uint8Array(0)); break;
    case "execute": w.message(6, new Writer().string(1, e.message).finish()); break;
    case "malformat": w.message(7, new Writer().string(1, e.message).finish()); break;
    case "timeout": w.message(8, new Writer().string(1, e.message).finish()); break;
    case "unknown": break;
  }
  return w.finish();
}

function firstString(buf: Uint8Array): string {
  for (const f of fields(buf)) if (f.field === 1 && f.wireType === WireType.LengthDelimited) return str(f);
  return "";
}

function decodeRpcError(buf: Uint8Array): RpcError {
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: return { kind: "other", message: firstString(f.bytes) };
      case 3: return { kind: "invalid_service", serviceName: firstString(f.bytes) };
      case 4: return { kind: "prost_decode" };
      case 6: return { kind: "execute", message: firstString(f.bytes) };
      case 7: return { kind: "malformat", message: firstString(f.bytes) };
      case 8: return { kind: "timeout", message: firstString(f.bytes) };
    }
  }
  return { kind: "unknown" };
}

export interface RpcResponse {
  response: Uint8Array;
  error?: RpcError;
  runtimeUs: bigint;
}

export function encodeRpcResponse(r: RpcResponse): Uint8Array {
  const w = new Writer(r.response.length + 16).bytes(1, r.response);
  if (r.error) w.message(2, encodeRpcError(r.error));
  w.int64(3, r.runtimeUs);
  return w.finish();
}

export function decodeRpcResponse(buf: Uint8Array): RpcResponse {
  const r: RpcResponse = { response: new Uint8Array(0), runtimeUs: 0n };
  for (const f of fields(buf)) {
    if (f.field === 1) r.response = f.bytes.slice();
    else if (f.field === 2) r.error = decodeRpcError(f.bytes);
    else if (f.field === 3) r.runtimeUs = u64(f);
  }
  return r;
}

// ---------------------------------------------------------------------------
// peer_rpc.RoutePeerInfo (summary decode; the raw bytes are kept for forwarding)

export interface FeatureFlags {
  isPublicServer: boolean;
  avoidRelayData: boolean;
  supportConnListSync: boolean;
}

export interface RoutePeerInfoSummary {
  peerId: number;
  version: number;
  peerRouteId: bigint;
  udpNatType: number;
  hostname?: string;
  featureFlag?: FeatureFlags;
}

function decodeFeatureFlags(buf: Uint8Array, into?: FeatureFlags): FeatureFlags {
  const ff = into ?? { isPublicServer: false, avoidRelayData: false, supportConnListSync: false };
  for (const f of fields(buf)) {
    if (f.field === 1) ff.isPublicServer = bool(f);
    else if (f.field === 2) ff.avoidRelayData = bool(f);
    else if (f.field === 5) ff.supportConnListSync = bool(f);
  }
  return ff;
}

export function decodeRoutePeerInfoSummary(buf: Uint8Array): RoutePeerInfoSummary {
  const s: RoutePeerInfoSummary = { peerId: 0, version: 0, peerRouteId: 0n, udpNatType: 0 };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: s.peerId = u32(f); break;
      case 6: s.hostname = str(f); break;
      case 7: s.udpNatType = u32(f); break;
      case 9: s.version = u32(f); break;
      // Singular message fields merge when repeated on the wire.
      case 11: s.featureFlag = decodeFeatureFlags(f.bytes, s.featureFlag); break;
      case 12: s.peerRouteId = u64(f); break;
    }
  }
  return s;
}

export interface SelfRoutePeerInfo {
  peerId: number;
  instId: [number, number, number, number];
  hostname: string;
  version: number;
  easytierVersion: string;
  peerRouteId: bigint;
  /** Unix time in milliseconds. */
  lastUpdateMs: number;
  /** Ask peers not to route user traffic through us (default true). */
  avoidRelayData?: boolean;
}

export function encodeTimestamp(ms: number): Uint8Array {
  const seconds = BigInt(Math.floor(ms / 1000));
  const nanos = (ms % 1000) * 1_000_000;
  return new Writer().int64(1, seconds).int32(2, nanos).finish();
}

/** RoutePeerInfo advertised by the relay itself (a public server, by default one that avoids relaying data). */
export function encodeSelfRoutePeerInfo(info: SelfRoutePeerInfo): Uint8Array {
  const uuid = new Writer()
    .uint32(1, info.instId[0])
    .uint32(2, info.instId[1])
    .uint32(3, info.instId[2])
    .uint32(4, info.instId[3])
    .finish();
  const featureFlag = new Writer()
    .bool(1, true) // is_public_server
    .bool(2, info.avoidRelayData ?? true) // avoid_relay_data
    .bool(5, true) // support_conn_list_sync
    .finish();
  return new Writer()
    .uint32(1, info.peerId)
    .message(2, uuid)
    .string(6, info.hostname)
    .message(8, encodeTimestamp(info.lastUpdateMs))
    .uint32(9, info.version)
    .string(10, info.easytierVersion)
    .message(11, featureFlag)
    .int64(12, info.peerRouteId)
    .uint32(13, 24) // network_length
    .finish();
}

// ---------------------------------------------------------------------------
// Route sync messages

export interface PeerIdVersion {
  peerId: number;
  version: number;
}

function encodePeerIdVersion(p: PeerIdVersion): Uint8Array {
  return new Writer().uint32(1, p.peerId).uint32(2, p.version).finish();
}

function decodePeerIdVersion(buf: Uint8Array): PeerIdVersion {
  const p: PeerIdVersion = { peerId: 0, version: 0 };
  for (const f of fields(buf)) {
    if (f.field === 1) p.peerId = u32(f);
    else if (f.field === 2) p.version = u32(f);
  }
  return p;
}

export interface ConnRow {
  peerId: number;
  version: number;
  connectedPeerIds: number[];
}

export type ConnInfo =
  | { kind: "bitmap"; peerIds: PeerIdVersion[]; bitmap: Uint8Array }
  | { kind: "list"; rows: ConnRow[] };

/** Expand a RouteConnBitmap into rows (mirrors RouteConnBitmap::get_connected_peers). */
export function bitmapRows(peerIds: PeerIdVersion[], bitmap: Uint8Array): ConnRow[] {
  const n = peerIds.length;
  const rows: ConnRow[] = [];
  for (let i = 0; i < n; i++) {
    const connected: number[] = [];
    for (let j = 0; j < n; j++) {
      const bit = i * n + j;
      const byte = bitmap[bit >> 3];
      if (byte !== undefined && ((byte >> (bit & 7)) & 1) === 1) connected.push(peerIds[j]!.peerId);
    }
    rows.push({ peerId: peerIds[i]!.peerId, version: peerIds[i]!.version, connectedPeerIds: connected });
  }
  return rows;
}

/** Build a RouteConnBitmap from rows; peers only referenced as neighbours get version 0. */
export function buildBitmap(rows: readonly ConnRow[]): { peerIds: PeerIdVersion[]; bitmap: Uint8Array } {
  const versions = new Map<number, number>();
  for (const row of rows) {
    versions.set(row.peerId, Math.max(versions.get(row.peerId) ?? 0, row.version));
    for (const p of row.connectedPeerIds) if (!versions.has(p)) versions.set(p, 0);
  }
  const ids = [...versions.keys()].sort((a, b) => a - b);
  const index = new Map(ids.map((id, i) => [id, i]));
  const n = ids.length;
  const bitmap = new Uint8Array(Math.ceil((n * n) / 8));
  for (const row of rows) {
    const i = index.get(row.peerId)!;
    for (const p of row.connectedPeerIds) {
      const bit = i * n + index.get(p)!;
      bitmap[bit >> 3]! |= 1 << (bit & 7);
    }
  }
  return { peerIds: ids.map((peerId) => ({ peerId, version: versions.get(peerId)! })), bitmap };
}

function encodeConnBitmap(peerIds: PeerIdVersion[], bitmap: Uint8Array): Uint8Array {
  const w = new Writer();
  for (const p of peerIds) w.message(1, encodePeerIdVersion(p));
  w.bytes(2, bitmap);
  return w.finish();
}

function encodeConnPeerList(rows: ConnRow[]): Uint8Array {
  const w = new Writer();
  for (const row of rows) {
    const inner = new Writer()
      .message(1, encodePeerIdVersion({ peerId: row.peerId, version: row.version }))
      .packedUint32(2, row.connectedPeerIds)
      .finish();
    w.message(1, inner);
  }
  return w.finish();
}

function decodeConnInfoField(f: Field): ConnInfo {
  if (f.field === 5) {
    const peerIds: PeerIdVersion[] = [];
    let bitmap = new Uint8Array(0);
    for (const g of fields(f.bytes)) {
      if (g.field === 1) peerIds.push(decodePeerIdVersion(g.bytes));
      else if (g.field === 2) bitmap = g.bytes.slice();
    }
    return { kind: "bitmap", peerIds, bitmap };
  }
  const rows: ConnRow[] = [];
  for (const g of fields(f.bytes)) {
    if (g.field !== 1) continue;
    let pv: PeerIdVersion | undefined;
    const connected: number[] = [];
    for (const h of fields(g.bytes)) {
      if (h.field === 1) pv = decodePeerIdVersion(h.bytes);
      else if (h.field === 2) pushUint32(connected, h);
    }
    if (pv) rows.push({ peerId: pv.peerId, version: pv.version, connectedPeerIds: connected });
  }
  return { kind: "list", rows };
}

export interface ForeignNetworkItem {
  peerId: number;
  networkName: string;
  version: number;
  /** Raw RouteForeignNetworkInfos.Info bytes, forwarded unchanged. */
  raw: Uint8Array;
}

function decodeForeignNetworkInfos(buf: Uint8Array): ForeignNetworkItem[] {
  const items: ForeignNetworkItem[] = [];
  for (const f of fields(buf)) {
    if (f.field !== 1) continue;
    let peerId = 0;
    let networkName = "";
    let version = 0;
    let hasKey = false;
    let hasValue = false;
    for (const g of fields(f.bytes)) {
      if (g.field === 1) {
        hasKey = true;
        for (const h of fields(g.bytes)) {
          if (h.field === 1) peerId = u32(h);
          else if (h.field === 2) networkName = str(h);
        }
      } else if (g.field === 2) {
        hasValue = true;
        for (const h of fields(g.bytes)) if (h.field === 3) version = u32(h);
      }
    }
    if (hasKey && hasValue) items.push({ peerId, networkName, version, raw: f.bytes.slice() });
  }
  return items;
}

export interface SyncRouteInfoRequest {
  myPeerId: number;
  mySessionId: bigint;
  isInitiator: boolean;
  /** Raw RoutePeerInfo messages; undefined when the field is absent. */
  peerInfos?: Uint8Array[];
  connInfo?: ConnInfo;
  foreignNetworkInfos?: ForeignNetworkItem[];
}

export function encodeSyncRouteInfoRequest(r: SyncRouteInfoRequest): Uint8Array {
  const w = new Writer(256);
  w.uint32(1, r.myPeerId).int64(2, r.mySessionId).bool(3, r.isInitiator);
  if (r.peerInfos) {
    const items = new Writer();
    for (const raw of r.peerInfos) items.message(1, raw);
    w.message(4, items.finish());
  }
  if (r.connInfo) {
    if (r.connInfo.kind === "bitmap") w.message(5, encodeConnBitmap(r.connInfo.peerIds, r.connInfo.bitmap));
    else w.message(7, encodeConnPeerList(r.connInfo.rows));
  }
  if (r.foreignNetworkInfos) {
    const infos = new Writer();
    for (const item of r.foreignNetworkInfos) infos.message(1, item.raw);
    w.message(6, infos.finish());
  }
  return w.finish();
}

export function decodeSyncRouteInfoRequest(buf: Uint8Array): SyncRouteInfoRequest {
  const r: SyncRouteInfoRequest = { myPeerId: 0, mySessionId: 0n, isInitiator: false };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: r.myPeerId = u32(f); break;
      case 2: r.mySessionId = u64(f); break;
      case 3: r.isInitiator = bool(f); break;
      case 4: {
        r.peerInfos ??= [];
        for (const g of fields(f.bytes)) if (g.field === 1) r.peerInfos.push(g.bytes.slice());
        break;
      }
      case 5:
      case 7:
        r.connInfo = decodeConnInfoField(f);
        break;
      case 6:
        r.foreignNetworkInfos = [...(r.foreignNetworkInfos ?? []), ...decodeForeignNetworkInfos(f.bytes)];
        break;
    }
  }
  return r;
}

export const enum SyncRouteInfoError {
  DuplicatePeerId = 0,
  Stopped = 1,
}

export interface SyncRouteInfoResponse {
  isInitiator: boolean;
  sessionId: bigint;
  error?: number;
  missingPeerIds: number[];
  missingConnPeerIds: number[];
}

export function encodeSyncRouteInfoResponse(r: SyncRouteInfoResponse): Uint8Array {
  const w = new Writer().bool(1, r.isInitiator).int64(2, r.sessionId);
  // `optional` enum: presence matters, so emit even the zero value.
  if (r.error !== undefined) w.uint32Always(3, r.error);
  w.packedUint32(4, r.missingPeerIds).packedUint32(5, r.missingConnPeerIds);
  return w.finish();
}

export function decodeSyncRouteInfoResponse(buf: Uint8Array): SyncRouteInfoResponse {
  const r: SyncRouteInfoResponse = { isInitiator: false, sessionId: 0n, missingPeerIds: [], missingConnPeerIds: [] };
  for (const f of fields(buf)) {
    switch (f.field) {
      case 1: r.isInitiator = bool(f); break;
      case 2: r.sessionId = u64(f); break;
      case 3: r.error = u32(f); break;
      case 4: pushUint32(r.missingPeerIds, f); break;
      case 5: pushUint32(r.missingConnPeerIds, f); break;
    }
  }
  return r;
}

export { ProtoError };
