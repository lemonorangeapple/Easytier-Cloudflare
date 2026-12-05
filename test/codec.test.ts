import { describe, expect, it } from "vitest";

import { networkSecretDigest, toHex } from "../src/digest.js";
import { buildPacket, parseHeader, payloadOf, PacketType } from "../src/packet.js";
import {
  bitmapRows,
  buildBitmap,
  decodeHandshake,
  decodeRoutePeerInfoSummary,
  decodeRpcPacket,
  decodeSyncRouteInfoRequest,
  decodeSyncRouteInfoResponse,
  encodeHandshake,
  encodeRpcPacket,
  encodeSelfRoutePeerInfo,
  encodeSyncRouteInfoRequest,
  encodeSyncRouteInfoResponse,
} from "../src/proto/messages.js";
import { Writer, fields } from "../src/proto/wire.js";
import { buildRpcPackets, RpcMerger, ospfDescriptor } from "../src/rpc.js";

describe("network secret digest", () => {
  // Reference values computed with Rust's std DefaultHasher using the same
  // algorithm as easytier-core's generate_digest_from_str.
  it.each([
    ["default", "", "02e2bcd8739ae03985d61303fbec09210289c243231b1dcaa5bbb1f191f9b993"],
    ["office", "s3cret-密码", "81df8e36e1fb41ad7b1d257a5e5f25097ac23afddd923551d2c4deb4e2a0856f"],
    ["n", "0123456789abcdefXYZ", "cbe1234d3fbac7cf486b0f7738b731b35abd870c44fe3ead2163e66211fcaaad"],
  ])("matches easytier for %s", (name, secret, hex) => {
    expect(toHex(networkSecretDigest(name, secret))).toBe(hex);
  });
});

describe("packet header", () => {
  it("round-trips little-endian header", () => {
    const pkt = buildPacket(0x01020304, 0xa0b0c0d0, PacketType.RpcReq, new Uint8Array([9, 8, 7]), 1);
    expect([...pkt.subarray(0, 16)]).toEqual([4, 3, 2, 1, 0xd0, 0xc0, 0xb0, 0xa0, 8, 1, 0, 0, 3, 0, 0, 0]);
    const h = parseHeader(pkt)!;
    expect(h).toMatchObject({ fromPeerId: 0x01020304, toPeerId: 0xa0b0c0d0, packetType: 8, flags: 1, len: 3 });
    expect([...payloadOf(pkt)]).toEqual([9, 8, 7]);
  });
});

describe("protobuf messages", () => {
  it("encodes HandshakeRequest like prost", () => {
    const bytes = encodeHandshake({
      magic: 0xd1e1a5e1,
      myPeerId: 1,
      version: 1,
      features: ["a"],
      networkName: "n",
      networkSecretDigest: new Uint8Array([7]),
    });
    // field1 varint 0xd1e1a5e1, field2=1, field3=1, field4="a", field5="n", field6=[7]
    expect(toHex(bytes)).toBe("08e1cb868f0d10011801220161" + "2a016e" + "320107");
    expect(decodeHandshake(bytes)).toMatchObject({ magic: 0xd1e1a5e1, myPeerId: 1, features: ["a"], networkName: "n" });
  });

  it("round-trips RpcPacket including negative int64/int32", () => {
    const p = {
      fromPeer: 5,
      toPeer: 6,
      transactionId: -42n,
      descriptor: ospfDescriptor("net"),
      body: new Uint8Array([1, 2, 3]),
      isRequest: true,
      totalPieces: 1,
      pieceIdx: 0,
      traceId: -7,
      compressionInfo: { algo: 1, acceptedAlgo: 1 },
    };
    expect(decodeRpcPacket(encodeRpcPacket(p))).toEqual(p);
  });

  it("keeps unknown RoutePeerInfo fields when re-encoding a sync request", () => {
    const raw = new Writer().uint32(1, 77).uint32(9, 3).string(1000, "future-field").finish();
    const req = encodeSyncRouteInfoRequest({ myPeerId: 1, mySessionId: 2n, isInitiator: true, peerInfos: [raw] });
    const decoded = decodeSyncRouteInfoRequest(req);
    expect(toHex(decoded.peerInfos![0]!)).toBe(toHex(raw));
    expect(decodeRoutePeerInfoSummary(raw)).toMatchObject({ peerId: 77, version: 3 });
  });

  it("decodes packed and unpacked repeated uint32", () => {
    const packed = encodeSyncRouteInfoResponse({
      isInitiator: true,
      sessionId: 9n,
      missingPeerIds: [1, 300, 70000],
      missingConnPeerIds: [],
    });
    expect(decodeSyncRouteInfoResponse(packed).missingPeerIds).toEqual([1, 300, 70000]);
    const unpacked = new Writer().uint32(4, 1).uint32(4, 300).finish();
    expect(decodeSyncRouteInfoResponse(unpacked).missingPeerIds).toEqual([1, 300]);
  });

  it("emits an explicit zero for the optional error enum", () => {
    const bytes = encodeSyncRouteInfoResponse({
      isInitiator: false,
      sessionId: 0n,
      error: 0,
      missingPeerIds: [],
      missingConnPeerIds: [],
    });
    expect(decodeSyncRouteInfoResponse(bytes).error).toBe(0);
  });

  it("round-trips the connection bitmap", () => {
    const rows = [
      { peerId: 10, version: 5, connectedPeerIds: [20, 30] },
      { peerId: 20, version: 6, connectedPeerIds: [10] },
    ];
    const { peerIds, bitmap } = buildBitmap(rows);
    expect(peerIds).toEqual([
      { peerId: 10, version: 5 },
      { peerId: 20, version: 6 },
      { peerId: 30, version: 0 },
    ]);
    expect(bitmapRows(peerIds, bitmap)).toEqual([
      { peerId: 10, version: 5, connectedPeerIds: [20, 30] },
      { peerId: 20, version: 6, connectedPeerIds: [10] },
      { peerId: 30, version: 0, connectedPeerIds: [] },
    ]);
  });

  it("advertises the relay as a public server that avoids relaying data", () => {
    const raw = encodeSelfRoutePeerInfo({
      peerId: 9,
      instId: [1, 2, 3, 4],
      hostname: "relay",
      version: 12,
      easytierVersion: "x",
      peerRouteId: 99n,
      lastUpdateMs: 1_700_000_000_123,
    });
    const s = decodeRoutePeerInfoSummary(raw);
    expect(s).toMatchObject({ peerId: 9, version: 12, peerRouteId: 99n, hostname: "relay" });
    expect(s.featureFlag).toEqual({ isPublicServer: true, avoidRelayData: true, supportConnListSync: true });
    const tags = [...fields(raw)].map((f) => f.field);
    expect(tags).toEqual([1, 2, 6, 8, 9, 10, 11, 12, 13]);
  });
});

describe("rpc pieces", () => {
  it("splits and merges large bodies", () => {
    const body = new Uint8Array(4500).map((_, i) => i & 0xff);
    const packets = buildRpcPackets({
      fromPeer: 1,
      toPeer: 2,
      descriptor: ospfDescriptor("n"),
      transactionId: 77n,
      isRequest: true,
      body,
      traceId: 0,
    });
    expect(packets.length).toBe(5);
    const merger = new RpcMerger();
    let merged;
    // Deliver out of order.
    for (const i of [3, 0, 4, 1, 2]) merged = merger.feed(decodeRpcPacket(payloadOf(packets[i]!)), 0);
    expect(merged).toBeDefined();
    expect([...merged!.body]).toEqual([...body]);
    expect(merged!.compressionInfo).toEqual({ algo: 1, acceptedAlgo: 1 });
    expect(merger.size).toBe(0);
  });
});
