// End-to-end test against a running relay (e.g. `npx wrangler dev`).
// Skipped unless RELAY_URL is set:
//   RELAY_URL=ws://127.0.0.1:8787/ RELAY_NETWORK=office RELAY_SECRET=hunter2 npx vitest run test/e2e.test.ts

import { describe, expect, it } from "vitest";

import { networkSecretDigest } from "../src/digest.js";
import { buildPacket, parseHeader, payloadOf, PacketType } from "../src/packet.js";
import {
  decodeHandshake,
  decodeRoutePeerInfoSummary,
  decodeRpcPacket,
  decodeRpcRequest,
  encodeHandshake,
  encodeRpcRequest,
  encodeRpcResponse,
  encodeSyncRouteInfoRequest,
  encodeSyncRouteInfoResponse,
  decodeSyncRouteInfoRequest,
  HANDSHAKE_MAGIC,
} from "../src/proto/messages.js";
import { Writer } from "../src/proto/wire.js";
import { buildRpcPackets, ospfDescriptor, RpcMerger } from "../src/rpc.js";

const URL_ = process.env.RELAY_URL;
const NET = process.env.RELAY_NETWORK ?? "office";
const SECRET = process.env.RELAY_SECRET ?? "hunter2";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class WsPeer {
  ws!: WebSocket;
  relayPeerId = 0;
  readonly learned = new Set<number>();
  readonly forwarded: Uint8Array[] = [];
  pongs = 0;
  closed: { code: number; reason: string } | undefined;
  private merger = new RpcMerger();
  private handshakeWaiter: ((b: Uint8Array) => void) | undefined;

  constructor(readonly peerId: number) {}

  async connect(secret = SECRET): Promise<void> {
    this.ws = new WebSocket(URL_!);
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
    });
    this.ws.addEventListener("message", (e) => this.onMessage(new Uint8Array(e.data as ArrayBuffer)));
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    const reply = new Promise<Uint8Array>((r) => (this.handshakeWaiter = r));
    this.ws.send(
      buildPacket(
        this.peerId,
        0,
        PacketType.HandShake,
        encodeHandshake({
          magic: HANDSHAKE_MAGIC,
          myPeerId: this.peerId,
          version: 1,
          features: [],
          networkName: NET,
          networkSecretDigest: networkSecretDigest(NET, secret),
        }),
      ),
    );
    const pkt = await Promise.race([reply, sleep(3000).then(() => undefined)]);
    if (!pkt) return;
    this.relayPeerId = decodeHandshake(payloadOf(pkt)).myPeerId;
  }

  private onMessage(pkt: Uint8Array) {
    const hdr = parseHeader(pkt)!;
    if (this.handshakeWaiter && hdr.packetType === PacketType.HandShake) {
      this.handshakeWaiter(pkt);
      this.handshakeWaiter = undefined;
      return;
    }
    if (hdr.packetType === PacketType.Pong) {
      this.pongs++;
      return;
    }
    if (hdr.fromPeerId !== this.relayPeerId) {
      this.forwarded.push(pkt);
      return;
    }
    if (hdr.packetType !== PacketType.RpcReq) return;
    const merged = this.merger.feed(decodeRpcPacket(payloadOf(pkt)), Date.now());
    if (!merged) return;
    const req = decodeSyncRouteInfoRequest(decodeRpcRequest(merged.body).request);
    for (const raw of req.peerInfos ?? []) this.learned.add(decodeRoutePeerInfoSummary(raw).peerId);
    const response = encodeSyncRouteInfoResponse({
      isInitiator: true,
      sessionId: BigInt(this.peerId),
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
      this.ws.send(out);
    }
  }

  syncToRelay() {
    const info = new Writer().uint32(1, this.peerId).string(6, `e2e-${this.peerId}`).uint32(9, 1).finish();
    const body = encodeSyncRouteInfoRequest({
      myPeerId: this.peerId,
      mySessionId: BigInt(this.peerId),
      isInitiator: true,
      peerInfos: [info],
      connInfo: { kind: "list", rows: [{ peerId: this.peerId, version: 1, connectedPeerIds: [this.relayPeerId] }] },
    });
    for (const pkt of buildRpcPackets({
      fromPeer: this.peerId,
      toPeer: this.relayPeerId,
      descriptor: ospfDescriptor(NET),
      transactionId: 1n,
      isRequest: true,
      body: encodeRpcRequest({ request: body, timeoutMs: 3000 }),
      traceId: 0,
    })) {
      this.ws.send(pkt);
    }
  }
}

describe.skipIf(!URL_)("relay over real WebSockets", () => {
  it("introduces peers, forwards control and drops data", async () => {
    const a = new WsPeer(0x1111);
    const b = new WsPeer(0x2222);
    await a.connect();
    await b.connect();
    expect(a.relayPeerId).not.toBe(0);
    a.syncToRelay();
    b.syncToRelay();
    for (let i = 0; i < 30 && !(a.learned.has(b.peerId) && b.learned.has(a.peerId)); i++) await sleep(200);
    expect(a.learned.has(b.peerId)).toBe(true);
    expect(b.learned.has(a.peerId)).toBe(true);

    a.ws.send(buildPacket(a.peerId, a.relayPeerId, PacketType.Ping, new Uint8Array(8)));
    a.ws.send(buildPacket(a.peerId, b.peerId, PacketType.Data, new Uint8Array(1000)));
    a.ws.send(buildPacket(a.peerId, b.peerId, PacketType.RpcReq, new Uint8Array([1, 2, 3])));
    await sleep(500);
    expect(a.pongs).toBe(1);
    expect(b.forwarded.map((p) => parseHeader(p)!.packetType)).toEqual([PacketType.RpcReq]);

    const bad = new WsPeer(0x3333);
    await bad.connect("wrong-secret");
    await sleep(300);
    expect(bad.closed?.reason).toMatch(/secret/);

    a.ws.close();
    b.ws.close();
  }, 20_000);
});
