// Network secret digest, compatible with easytier-core's
// `network_secret_digest(network_name, network_secret)`:
//
//   hasher = std DefaultHasher (SipHash-1-3, keys 0/0)
//   hasher.write(name); hasher.write(secret)
//   for each 8-byte shard i:
//     digest[i*8..] = hasher.finish().to_be_bytes()
//     hasher.write(digest[..(i+1)*8])
//
// Writes to a SipHasher are equivalent to hashing their concatenation, and
// finish() does not reset the state, so each shard is the SipHash of the
// concatenation of everything written so far.

const MASK = (1n << 64n) - 1n;

function rotl(x: bigint, b: bigint): bigint {
  return ((x << b) | (x >> (64n - b))) & MASK;
}

function sipRound(v: bigint[]): void {
  v[0] = (v[0]! + v[1]!) & MASK;
  v[1] = rotl(v[1]!, 13n);
  v[1] ^= v[0]!;
  v[0] = rotl(v[0]!, 32n);
  v[2] = (v[2]! + v[3]!) & MASK;
  v[3] = rotl(v[3]!, 16n);
  v[3] ^= v[2]!;
  v[0] = (v[0]! + v[3]!) & MASK;
  v[3] = rotl(v[3]!, 21n);
  v[3] ^= v[0]!;
  v[2] = (v[2]! + v[1]!) & MASK;
  v[1] = rotl(v[1]!, 17n);
  v[1] ^= v[2]!;
  v[2] = rotl(v[2]!, 32n);
}

/** SipHash-1-3 with zero keys (Rust's `DefaultHasher::new()`). */
export function sipHash13(data: Uint8Array): bigint {
  const v = [0x736f6d6570736575n, 0x646f72616e646f6dn, 0x6c7967656e657261n, 0x7465646279746573n];
  const full = data.length - (data.length % 8);
  for (let i = 0; i < full; i += 8) {
    let m = 0n;
    for (let j = 7; j >= 0; j--) m = (m << 8n) | BigInt(data[i + j]!);
    v[3]! ^= m;
    sipRound(v);
    v[0]! ^= m;
  }
  let b = BigInt(data.length & 0xff) << 56n;
  for (let j = data.length - 1; j >= full; j--) b |= BigInt(data[j]!) << BigInt((j - full) * 8);
  v[3]! ^= b;
  sipRound(v);
  v[0]! ^= b;
  v[2]! ^= 0xffn;
  sipRound(v);
  sipRound(v);
  sipRound(v);
  return (v[0]! ^ v[1]! ^ v[2]! ^ v[3]!) & MASK;
}

export function networkSecretDigest(networkName: string, networkSecret: string): Uint8Array {
  const enc = new TextEncoder();
  let written = Uint8Array.from([...enc.encode(networkName), ...enc.encode(networkSecret)]);
  const digest = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let h = sipHash13(written);
    for (let j = 7; j >= 0; j--) {
      digest[i * 8 + j] = Number(h & 0xffn);
      h >>= 8n;
    }
    const prefix = digest.subarray(0, (i + 1) * 8);
    const next = new Uint8Array(written.length + prefix.length);
    next.set(written);
    next.set(prefix, written.length);
    written = next;
  }
  return digest;
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (!/^([0-9a-f]{2})*$/.test(clean)) throw new Error("invalid hex string");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
