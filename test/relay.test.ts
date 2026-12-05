import { beforeEach, describe, expect, it } from "vitest";

import { networkSecretDigest, toHex } from "../src/digest.js";
import { buildPacket, parseHeader, payloadOf, PacketType } from "../src/packet.js";
import {
  bitmapRows,
  decodeHandshake,
  decodeRoutePeerInfoSummary,
  decodeRpcPacket,
  decodeRpcRequest,
  decodeRpcResponse,
  decodeSyncRouteInfoRequest,
  decodeSyncRouteInfoResponse,
  encodeHandshake,
  encodeRpcRequest,
  encodeRpcResponse,
  encodeSyncRouteInfoRequest,
  encodeSyncRouteInfoResponse,
  HANDSHAKE_MAGIC,
  type ConnRow,
  type SyncRouteInfoResponse,
} from "../src/proto/messages.js";
import { Writer } from "../src/proto/wire.js";
import { relayConfigFromEnv } from "../src/config.js";
import { CLOSE_POLICY, RelayCore, type Connection, type RelayConfig } from "../src/relay.js";
import { buildRpcPackets, ospfDescriptor, RpcMerger } from "../src/rpc.js";

const NET = "office";
const SECRET = "hunter2";
const RELAY_ID = 1000;

class Clock {
  t = Date.UTC(2026, 11, 1);
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

/**
 * A minimal stand-in for an easytier-core peer connected to the relay:
 * it performs the handshake, initiates an OSPF session to the relay, answers
 * the relay's reverse syncs and records what it learns.
 */
class FakePeer {
  readonly conn: Connection;
  readonly inbox: Uint8Array[] = [];
  closed: { code: number; reason: string } | undefined;
  relayPeerId = 0;
  handshakeReply: ReturnType<typeof decodeHandshake> | undefined;
  readonly sessionId: bigint;
  infoVersion = 1;
  connVersion = 1;
  connected: number[] = [];
  extraPeerInfos: Uint8Array[] = [];
  extraConnRows: ConnRow[] = [];
  readonly learnedInfos = new Map<number, Uint8Array>();
  readonly learnedConn = new Map<number, ConnRow>();
  readonly forwarded: Uint8Array[] = [];
  readonly responses: SyncRouteInfoResponse[] = [];
  pongs = 0;
  relaySessionId = 0n;
  private merger = new RpcMerger();
  private tx = 1n;

  constructor(
    readonly core: RelayCore,
    readonly peerId: number,
    readonly hostname = `peer-${peerId}`,
    connId = `conn-${peerId}`,
  ) {
    this.sessionId = BigInt(peerId) * 1_000_003n;
    this.conn = {
      id: connId,
      send: (d) => this.inbox.push(d.slice()),
      close: (code, reason) => {
        this.closed = { code, reason };
      },
    };
    core.onOpen(this.conn);
  }

  send(pkt: Uint8Array) {
    this.core.onMessage(this.conn.id, pkt);
  }

  handshake(network = NET, secret = SECRET) {
    const req = encodeHandshake({
      magic: HANDSHAKE_MAGIC,
      myPeerId: this.peerId,
      version: 1,
      features: ["liveness-echo-v1"],
      networkName: network,
      networkSecretDigest: networkSecretDigest(network, secret),
    });
    this.send(buildPacket(this.peerId, 0, PacketType.HandShake, req));
    const reply = this.inbox.shift();
    if (!reply) return;
    const hdr = parseHeader(reply)!;
    expect(hdr.packetType).toBe(PacketType.HandShake);
    this.handshakeReply = decodeHandshake(payloadOf(reply));
    this.relayPeerId = this.handshakeReply.myPeerId;
    this.connected = [this.relayPeerId];
  }

  myInfo(): Uint8Array {
    return new Writer()
      .uint32(1, this.peerId)
      .string(6, this.hostname)
      .uint32(7, 3) // udp nat type FullCone
      .uint32(9, this.infoVersion)
      .message(11, new Writer().bool(5, true).finish()) // support_conn_list_sync
      .int64(12, BigInt(this.peerId) * 7n)
      .string(999, "unknown-future-field")
      .finish();
  }

  /** Initiator sync to the relay with our own info and connection row. */
  syncToRelay(opts: { isInitiator?: boolean; includeInfo?: boolean } = {}) {
    const body = encodeSyncRouteInfoRequest({
      myPeerId: this.peerId,
      mySessionId: this.sessionId,
      isInitiator: opts.isInitiator ?? true,
      peerInfos: opts.includeInfo === false ? undefined : [this.myInfo(), ...this.extraPeerInfos],
      connInfo: {
        kind: "list",
        rows: [{ peerId: this.peerId, version: this.connVersion, connectedPeerIds: this.connected }, ...this.extraConnRows],
      },
    });
    this.rpcToRelay(body);
  }

  rpcToRelay(syncBody: Uint8Array, serviceOverride?: string) {
    const desc = ospfDescriptor(NET);
    if (serviceOverride) desc.serviceName = desc.protoName = serviceOverride;
    for (const pkt of buildRpcPackets({
      fromPeer: this.peerId,
      toPeer: this.relayPeerId,
      descriptor: desc,
      transactionId: this.tx++,
      isRequest: true,
      body: encodeRpcRequest({ request: syncBody, timeoutMs: 3000 }),
      traceId: 0,
    })) {
      this.send(pkt);
    }
  }

  /** Handle everything the relay sent us. */
  process() {
    while (this.inbox.length > 0) {
      const pkt = this.inbox.shift()!;
      const hdr = parseHeader(pkt)!;
      if (hdr.packetType === PacketType.Pong) {
        this.pongs++;
        continue;
      }
      if (hdr.fromPeerId !== this.relayPeerId) {
        this.forwarded.push(pkt);
        continue;
      }
      if (hdr.packetType !== PacketType.RpcReq && hdr.packetType !== PacketType.RpcResp) continue;
      const merged = this.merger.feed(decodeRpcPacket(payloadOf(pkt)), 0);
      if (!merged) continue;
      expect(merged.compressionInfo?.algo).toBe(1);
      if (!merged.isRequest) {
        const rsp = decodeRpcResponse(merged.body);
        expect(rsp.error).toBeUndefined();
        const r = decodeSyncRouteInfoResponse(rsp.response);
        this.relaySessionId = r.sessionId;
        this.responses.push(r);
        continue;
      }
      // Reverse sync from the relay.
      expect(merged.descriptor).toEqual(ospfDescriptor(NET));
      const req = decodeSyncRouteInfoRequest(decodeRpcRequest(merged.body).request);
      expect(req.myPeerId).toBe(this.relayPeerId);
      for (const raw of req.peerInfos ?? []) this.learnedInfos.set(decodeRoutePeerInfoSummary(raw).peerId, raw);
      if (req.connInfo) {
        const rows = req.connInfo.kind === "list" ? req.connInfo.rows : bitmapRows(req.connInfo.peerIds, req.connInfo.bitmap);
        for (const row of rows) this.learnedConn.set(row.peerId, row);
      }
      const response = encodeSyncRouteInfoResponse({
        isInitiator: true,
        sessionId: this.sessionId,
        missingPeerIds: [],
        missingConnPeerIds: [],
      });
      for (const out of buildRpcPackets({
        fromPeer: this.peerId,
        toPeer: this.relayPeerId,
        descriptor: merged.descriptor!,
        transactionId: merged.transactionId,
        isRequest: false,
        body: encodeRpcResponse({ response, runtimeUs: 1n }),
        traceId: merged.traceId,
      })) {
        this.send(out);
      }
    }
  }
}

function makeCore(clock: Clock, overrides: Partial<RelayConfig> = {}) {
  return new RelayCore(
    {
      myPeerId: RELAY_ID,
      peerRouteId: 42n,
      instId: [1, 2, 3, 4],
      hostname: "PublicServer_test",
      networkName: NET,
      easytierVersion: "test",
    },
    {
      networkName: NET,
      expectedSecretDigest: networkSecretDigest(NET, SECRET),
      maxConnections: 8,
      controlBytesPerSecond: 64 * 1024,
      ...overrides,
    },
    clock.now,
  );
}

/** Let the relay and peers exchange messages until things settle. */
function settle(clock: Clock, core: RelayCore, peers: FakePeer[], rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    clock.advance(1100);
    core.tick();
    for (const p of peers) p.process();
  }
}

describe("handshake", () => {
  let clock: Clock;
  let core: RelayCore;
  beforeEach(() => {
    clock = new Clock();
    core = makeCore(clock);
  });

  it("answers like a public server for a foreign network", () => {
    const a = new FakePeer(core, 11);
    a.handshake();
    expect(a.closed).toBeUndefined();
    expect(a.handshakeReply).toMatchObject({
      magic: HANDSHAKE_MAGIC,
      myPeerId: RELAY_ID,
      version: 1,
      features: [],
      networkName: `fg-${NET}`,
    });
    expect(toHex(a.handshakeReply!.networkSecretDigest)).toBe("00".repeat(32));
    expect(core.route.isDirect(11)).toBe(true);
  });

  it("rejects a wrong secret", () => {
    const a = new FakePeer(core, 11);
    a.handshake(NET, "wrong");
    expect(a.closed?.code).toBe(CLOSE_POLICY);
    expect(a.closed?.reason).toMatch(/secret/);
    expect(core.connectionCount).toBe(0);
  });

  it("rejects other networks", () => {
    const a = new FakePeer(core, 11);
    a.handshake("other-net", SECRET);
    expect(a.closed?.reason).toMatch(/network not served/);
  });

  it("accepts any secret when no digest is configured", () => {
    const open = makeCore(clock, { expectedSecretDigest: undefined });
    const a = new FakePeer(open, 11);
    a.handshake(NET, "whatever");
    expect(a.closed).toBeUndefined();
  });

  it("rejects secure-mode (noise) clients and handshake timeouts", () => {
    const a = new FakePeer(core, 11);
    a.send(buildPacket(11, 0, PacketType.NoiseHandshakeMsg1, new Uint8Array(4)));
    expect(a.closed?.reason).toMatch(/noise/);
    const b = new FakePeer(core, 12);
    clock.advance(6000);
    core.tick();
    expect(b.closed?.reason).toMatch(/handshake timeout/);
  });

  it("answers pings", () => {
    const a = new FakePeer(core, 11);
    a.handshake();
    a.send(buildPacket(11, RELAY_ID, PacketType.Ping, new Uint8Array([1, 2, 3])));
    a.process();
    expect(a.pongs).toBe(1);
  });
});

describe("route sync and forwarding", () => {
  let clock: Clock;
  let core: RelayCore;
  let a: FakePeer;
  let b: FakePeer;

  beforeEach(() => {
    clock = new Clock();
    core = makeCore(clock);
    a = new FakePeer(core, 11);
    b = new FakePeer(core, 22);
    a.handshake();
    b.handshake();
    a.syncToRelay();
    b.syncToRelay();
    settle(clock, core, [a, b]);
  });

  it("establishes sessions and introduces peers to each other", () => {
    expect(a.responses.length).toBeGreaterThan(0);
    expect(a.responses[0]!.error).toBeUndefined();
    expect(a.relaySessionId).not.toBe(0n);

    // A learned B's RoutePeerInfo byte-for-byte (unknown fields preserved) and the relay's own info.
    expect(toHex(a.learnedInfos.get(22)!)).toBe(toHex(b.myInfo()));
    expect(toHex(b.learnedInfos.get(11)!)).toBe(toHex(a.myInfo()));
    const relayInfo = decodeRoutePeerInfoSummary(a.learnedInfos.get(RELAY_ID)!);
    expect(relayInfo.featureFlag).toMatchObject({ isPublicServer: true, avoidRelayData: true });
    // A never receives its own info back.
    expect(a.learnedInfos.has(11)).toBe(false);

    // Topology: relay <-> A, relay <-> B.
    expect(a.learnedConn.get(RELAY_ID)!.connectedPeerIds).toEqual([11, 22]);
    expect(a.learnedConn.get(22)!.connectedPeerIds).toEqual([RELAY_ID]);
    expect(core.route.knownPeers().map((p) => p.peerId).sort()).toEqual([11, 22]);
  });

  it("does not resend data that was acknowledged", () => {
    const before = a.learnedInfos.size;
    a.learnedInfos.clear();
    settle(clock, core, [a, b], 5);
    expect(a.learnedInfos.size).toBe(0);
    expect(before).toBeGreaterThan(0);
  });

  it("propagates updates of a peer to the others", () => {
    b.infoVersion = 2;
    b.syncToRelay();
    settle(clock, core, [a, b], 3);
    expect(decodeRoutePeerInfoSummary(a.learnedInfos.get(22)!).version).toBe(2);
  });

  it("forwards control packets between peers", () => {
    const rpc = buildPacket(11, 22, PacketType.RpcReq, new Uint8Array([1, 2, 3, 4]), 1);
    a.send(rpc);
    b.process();
    expect(b.forwarded.map(toHex)).toEqual([toHex(rpc)]);
    expect(core.stats.forwardedControlPackets).toBe(1);
  });

  it("never relays user traffic", () => {
    for (const t of [PacketType.Data, PacketType.KcpSrc, PacketType.QuicDst, PacketType.ForeignNetworkPacket]) {
      a.send(buildPacket(11, 22, t, new Uint8Array(1200)));
    }
    b.process();
    expect(b.forwarded).toEqual([]);
    expect(core.stats.droppedDataPackets).toBe(4);
  });

  it("rate-limits forwarded control traffic", () => {
    for (let i = 0; i < 200; i++) a.send(buildPacket(11, 22, PacketType.RpcReq, new Uint8Array(1200)));
    expect(core.stats.droppedRateLimited).toBeGreaterThan(0);
    expect(core.stats.forwardedControlBytes).toBeLessThanOrEqual(2 * 64 * 1024);
  });

  it("tells remaining peers when a peer leaves", () => {
    core.onClose(b.conn.id);
    settle(clock, core, [a], 3);
    expect(a.learnedConn.get(RELAY_ID)!.connectedPeerIds).toEqual([11]);
    // B's info expires once it has been unreachable for a while.
    settle(clock, core, [a], 100);
    expect(core.route.knownPeers().map((p) => p.peerId)).toEqual([11]);
  });

  it("routes through a peer to peers it reaches directly", () => {
    // C is connected to B by P2P but not to the relay.
    b.connVersion = 2;
    b.connected = [RELAY_ID, 33];
    b.extraPeerInfos = [new Writer().uint32(1, 33).uint32(9, 1).string(6, "peer-33").finish()];
    b.extraConnRows = [{ peerId: 33, version: 1, connectedPeerIds: [22] }];
    b.syncToRelay();
    settle(clock, core, [a, b], 3);
    expect(a.learnedInfos.has(33)).toBe(true);
    expect(core.route.nextHop(33)).toBe(22);
    const rpc = buildPacket(11, 33, PacketType.RpcReq, new Uint8Array([5]));
    a.send(rpc);
    b.process();
    expect(b.forwarded.map(toHex)).toContain(toHex(rpc));
  });

  it("initiates a session to a peer that does not initiate itself", () => {
    const c = new FakePeer(core, 33);
    c.handshake();
    settle(clock, core, [a, b, c], 5);
    expect(core.route.debugSessions().find((s) => s.peerId === 33)?.weAreInitiator).toBe(true);
    expect(c.learnedInfos.has(11)).toBe(true);
    expect(c.learnedInfos.has(22)).toBe(true);
    expect(a.learnedConn.get(RELAY_ID)!.connectedPeerIds).toEqual([11, 22, 33]);
  });

  it("answers unknown services with an error instead of hanging", () => {
    a.rpcToRelay(new Uint8Array(0), "PeerCenterRpc");
    const pkt = a.inbox.find((p) => parseHeader(p)!.packetType === PacketType.RpcResp)!;
    const rsp = decodeRpcResponse(decodeRpcPacket(payloadOf(pkt)).body);
    expect(rsp.error?.kind).toBe("invalid_service");
  });

  it("recovers after losing its in-memory state (hibernation)", () => {
    const core2 = makeCore(clock);
    // Sockets survive; the new core re-attaches them with their peer ids.
    core2.restore(a.conn, 11);
    core2.restore(b.conn, 22);
    const a2 = Object.assign(Object.create(FakePeer.prototype), a, { core: core2, learnedInfos: new Map() });
    const b2 = Object.assign(Object.create(FakePeer.prototype), b, { core: core2, learnedInfos: new Map() });
    // Peers keep initiating with their existing session ids.
    a2.syncToRelay();
    b2.syncToRelay();
    settle(clock, core2, [a2, b2]);
    expect(a2.learnedInfos.has(22)).toBe(true);
    expect(b2.learnedInfos.has(11)).toBe(true);
  });
});

describe("data forwarding (FORWARD_DATA)", () => {
  let clock: Clock;

  function setup(overrides: Partial<RelayConfig>) {
    clock = new Clock();
    const core = makeCore(clock, { forwardData: true, ...overrides });
    const a = new FakePeer(core, 11);
    const b = new FakePeer(core, 22);
    a.handshake();
    b.handshake();
    a.syncToRelay();
    b.syncToRelay();
    settle(clock, core, [a, b]);
    return { core, a, b };
  }

  it("advertises that peers may relay data through it", () => {
    const { a } = setup({});
    const relayInfo = decodeRoutePeerInfoSummary(a.learnedInfos.get(RELAY_ID)!);
    expect(relayInfo.featureFlag).toMatchObject({ isPublicServer: true, avoidRelayData: false });
  });

  it("forwards user traffic but never foreign-network packets", () => {
    const { core, a, b } = setup({ dataBytesPerSecond: 0 });
    const sent = [PacketType.Data, PacketType.KcpSrc, PacketType.QuicDst, PacketType.DataWithKcpSrcModified].map((t) =>
      buildPacket(11, 22, t, new Uint8Array(1200)),
    );
    for (const p of sent) a.send(p);
    a.send(buildPacket(11, 22, PacketType.ForeignNetworkPacket, new Uint8Array(1200)));
    b.process();
    expect(b.forwarded.map(toHex)).toEqual(sent.map(toHex));
    expect(core.stats).toMatchObject({ forwardedDataPackets: 4, droppedDataPackets: 1, forwardedControlPackets: 0 });
  });

  it("drops data for unknown peers", () => {
    const { core, a } = setup({});
    a.send(buildPacket(11, 99, PacketType.Data, new Uint8Array(100)));
    expect(core.stats).toMatchObject({ forwardedDataPackets: 0, droppedNoRoute: 1 });
  });

  it("rate-limits data separately from control traffic", () => {
    const { core, a, b } = setup({ dataBytesPerSecond: 16 * 1024 });
    for (let i = 0; i < 100; i++) a.send(buildPacket(11, 22, PacketType.Data, new Uint8Array(1200)));
    expect(core.stats.droppedRateLimited).toBeGreaterThan(0);
    expect(core.stats.forwardedDataBytes).toBeLessThanOrEqual(2 * 16 * 1024);
    // Control traffic still has its own budget.
    const rpc = buildPacket(11, 22, PacketType.RpcReq, new Uint8Array(100));
    a.send(rpc);
    b.process();
    expect(b.forwarded.map(toHex)).toContain(toHex(rpc));
    // The budget refills over time.
    const before = core.stats.forwardedDataPackets;
    clock.advance(1000);
    a.send(buildPacket(11, 22, PacketType.Data, new Uint8Array(1200)));
    expect(core.stats.forwardedDataPackets).toBe(before + 1);
  });
});

describe("relayConfigFromEnv", () => {
  it("keeps data forwarding off by default and parses the options", () => {
    expect(relayConfigFromEnv({ NETWORK_NAME: "n" })).toMatchObject({ forwardData: false, dataBytesPerSecond: 1024 * 1024 });
    expect(relayConfigFromEnv({ NETWORK_NAME: "n", FORWARD_DATA: "true", DATA_BYTES_PER_SECOND: "0" })).toMatchObject({
      forwardData: true,
      dataBytesPerSecond: 0,
    });
    expect(relayConfigFromEnv({ NETWORK_NAME: "n", FORWARD_DATA: " Off " }).forwardData).toBe(false);
    expect(() => relayConfigFromEnv({ NETWORK_NAME: "n", FORWARD_DATA: "maybe" })).toThrow(/FORWARD_DATA/);
    expect(() => relayConfigFromEnv({ NETWORK_NAME: "n", DATA_BYTES_PER_SECOND: "-1" })).toThrow(/DATA_BYTES_PER_SECOND/);
  });
});
