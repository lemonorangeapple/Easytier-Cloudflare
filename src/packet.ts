// EasyTier peer-manager packet framing as carried over the WebSocket transport.
//
// Each binary WebSocket message is one packet: a 16-byte little-endian
// PeerManagerHeader followed by the payload (ZCPacketType::DummyTunnel).
//
//   from_peer_id: u32, to_peer_id: u32, packet_type: u8, flags: u8,
//   forward_counter: u8, reserved: u8, len: u32

export const HEADER_SIZE = 16;

export const enum PacketType {
  Invalid = 0,
  Data = 1,
  HandShake = 2,
  RoutePacket = 3,
  Ping = 4,
  Pong = 5,
  TaRpc = 6,
  Route = 7,
  RpcReq = 8,
  RpcResp = 9,
  ForeignNetworkPacket = 10,
  KcpSrc = 11,
  KcpDst = 12,
  NoiseHandshakeMsg1 = 13,
  NoiseHandshakeMsg2 = 14,
  NoiseHandshakeMsg3 = 15,
  QuicSrc = 16,
  QuicDst = 17,
  DataWithKcpSrcModified = 18,
  DataWithQuicSrcModified = 19,
  RelayHandshake = 20,
  RelayHandshakeAck = 21,
}

export const FLAG_ENCRYPTED = 0b0000_0001;
export const FLAG_COMPRESSED = 0b0001_0000;

export interface PacketHeader {
  fromPeerId: number;
  toPeerId: number;
  packetType: number;
  flags: number;
  forwardCounter: number;
  len: number;
}

export function parseHeader(buf: Uint8Array): PacketHeader | undefined {
  if (buf.length < HEADER_SIZE) return undefined;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    fromPeerId: dv.getUint32(0, true),
    toPeerId: dv.getUint32(4, true),
    packetType: buf[8]!,
    flags: buf[9]!,
    forwardCounter: buf[10]!,
    len: dv.getUint32(12, true),
  };
}

export function payloadOf(buf: Uint8Array): Uint8Array {
  return buf.subarray(HEADER_SIZE);
}

export function buildPacket(
  fromPeerId: number,
  toPeerId: number,
  packetType: number,
  payload: Uint8Array,
  flags = 0,
): Uint8Array {
  const out = new Uint8Array(HEADER_SIZE + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, fromPeerId >>> 0, true);
  dv.setUint32(4, toPeerId >>> 0, true);
  out[8] = packetType;
  out[9] = flags;
  out[10] = 0;
  out[11] = 0;
  dv.setUint32(12, payload.length, true);
  out.set(payload, HEADER_SIZE);
  return out;
}

/** Rewrite the packet type in place (used to turn a Ping into a Pong). */
export function setPacketType(buf: Uint8Array, packetType: number): void {
  buf[8] = packetType;
}

/**
 * Packet types that carry user traffic. The relay drops these unless data
 * forwarding is enabled (ForeignNetworkPacket is always dropped: it only
 * travels between public servers serving several networks).
 * Mirrors traffic_kind() / is_relay_data_packet_type() in easytier-core.
 */
export function isDataPacketType(t: number): boolean {
  return (
    t === PacketType.Data ||
    t === PacketType.KcpSrc ||
    t === PacketType.KcpDst ||
    t === PacketType.QuicSrc ||
    t === PacketType.QuicDst ||
    t === PacketType.DataWithKcpSrcModified ||
    t === PacketType.DataWithQuicSrcModified ||
    t === PacketType.ForeignNetworkPacket
  );
}
