// EasyTier peer RPC framing (easytier-core/src/rpc/packet.rs).
//
// A call is an RpcPacket carried in a RpcReq/RpcResp peer packet. Large bodies
// are split into pieces; the receiver merges them by (from_peer, transaction).
// The relay never compresses and always advertises `None` as the accepted
// algorithm, so well-behaved peers never send it compressed bodies either.

import { buildPacket, PacketType } from "./packet.js";
import {
  CompressionAlgo,
  encodeRpcPacket,
  type RpcCompressionInfo,
  type RpcDescriptor,
  type RpcPacket,
} from "./proto/messages.js";
import { concatBytes } from "./proto/wire.js";

/** Bytes of RPC body per piece; keeps every piece comfortably below a UDP MTU like upstream. */
export const RPC_PIECE_BODY_SIZE = 1000;

export const NO_COMPRESSION: RpcCompressionInfo = {
  algo: CompressionAlgo.None,
  acceptedAlgo: CompressionAlgo.None,
};

export const OSPF_ROUTE_SERVICE = "OspfRouteRpc";
export const SYNC_ROUTE_INFO_METHOD = 1; // method indices are 1-based

export function ospfDescriptor(networkName: string): RpcDescriptor {
  return {
    domainName: networkName,
    protoName: OSPF_ROUTE_SERVICE,
    serviceName: OSPF_ROUTE_SERVICE,
    methodIndex: SYNC_ROUTE_INFO_METHOD,
  };
}

export interface BuildRpcArgs {
  fromPeer: number;
  toPeer: number;
  descriptor: RpcDescriptor;
  transactionId: bigint;
  isRequest: boolean;
  body: Uint8Array;
  traceId: number;
}

/** Split an RPC body into wire packets (RpcReq / RpcResp). */
export function buildRpcPackets(args: BuildRpcArgs): Uint8Array[] {
  const total = Math.max(1, Math.ceil(args.body.length / RPC_PIECE_BODY_SIZE));
  const packetType = args.isRequest ? PacketType.RpcReq : PacketType.RpcResp;
  const out: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const piece: RpcPacket = {
      fromPeer: args.fromPeer,
      toPeer: args.toPeer,
      transactionId: args.transactionId,
      // Upstream repeats the descriptor in every piece of an uncompressed call.
      descriptor: args.descriptor,
      body: args.body.subarray(i * RPC_PIECE_BODY_SIZE, (i + 1) * RPC_PIECE_BODY_SIZE),
      isRequest: args.isRequest,
      totalPieces: total,
      pieceIdx: i,
      traceId: args.traceId,
      compressionInfo: i === 0 ? NO_COMPRESSION : undefined,
    };
    out.push(buildPacket(args.fromPeer, args.toPeer, packetType, encodeRpcPacket(piece)));
  }
  return out;
}

const MAX_PIECES = 32 * 1024;
const MAX_MERGED_BYTES = 4 * 1024 * 1024;
const MERGER_TTL_MS = 10_000;

interface PendingMerge {
  first: RpcPacket;
  pieces: (RpcPacket | undefined)[];
  received: number;
  bytes: number;
  updatedAt: number;
}

export class RpcMergeError extends Error {}

/** Re-assembles RPC pieces (mirrors PacketMerger). */
export class RpcMerger {
  private pending = new Map<string, PendingMerge>();

  feed(p: RpcPacket, now: number): RpcPacket | undefined {
    if (p.totalPieces === 0 && p.pieceIdx === 0) return p;
    if (p.totalPieces === 0 || p.totalPieces > MAX_PIECES) {
      throw new RpcMergeError(`invalid total_pieces ${p.totalPieces}`);
    }
    if (p.pieceIdx >= p.totalPieces) throw new RpcMergeError("piece_idx >= total_pieces");
    if (p.pieceIdx === 0 && !p.descriptor) throw new RpcMergeError("descriptor is missing");
    if (p.totalPieces === 1) return p;

    const key = `${p.fromPeer}:${p.isRequest ? "q" : "r"}:${p.transactionId}`;
    let m = this.pending.get(key);
    if (!m || m.pieces.length !== p.totalPieces) {
      m = { first: p, pieces: new Array(p.totalPieces), received: 0, bytes: 0, updatedAt: now };
      this.pending.set(key, m);
    }
    if (!m.pieces[p.pieceIdx]) {
      m.received++;
      m.bytes += p.body.length;
    }
    m.pieces[p.pieceIdx] = p;
    m.updatedAt = now;
    if (m.bytes > MAX_MERGED_BYTES) {
      this.pending.delete(key);
      throw new RpcMergeError("merged rpc body too large");
    }
    if (m.received < p.totalPieces) return undefined;

    this.pending.delete(key);
    const pieces = m.pieces as RpcPacket[];
    const head = pieces[0]!;
    return {
      ...head,
      totalPieces: 1,
      pieceIdx: 0,
      body: concatBytes(pieces.map((x) => x.body)),
    };
  }

  gc(now: number): void {
    for (const [k, m] of this.pending) if (now - m.updatedAt > MERGER_TTL_MS) this.pending.delete(k);
  }

  get size(): number {
    return this.pending.size;
  }
}
