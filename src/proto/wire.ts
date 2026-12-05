// Minimal protobuf wire-format reader/writer.
//
// Only the subset needed by the relay is implemented: varint (u32/u64/i32/i64/
// bool/enum), length-delimited (bytes/string/sub-message) and skipping of
// fixed32/fixed64 fields. Unknown fields are skipped by the reader; callers
// that must preserve a message byte-for-byte keep the raw bytes instead.

export const enum WireType {
  Varint = 0,
  Fixed64 = 1,
  LengthDelimited = 2,
  StartGroup = 3,
  EndGroup = 4,
  Fixed32 = 5,
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class ProtoError extends Error {}

export class Writer {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialSize = 64) {
    this.buf = new Uint8Array(initialSize);
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  private rawVarint(value: bigint): void {
    this.ensure(10);
    let v = BigInt.asUintN(64, value);
    while (v >= 0x80n) {
      this.buf[this.len++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.buf[this.len++] = Number(v);
  }

  private rawVarint32(value: number): void {
    this.ensure(5);
    let v = value >>> 0;
    while (v >= 0x80) {
      this.buf[this.len++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.len++] = v;
  }

  private key(field: number, wireType: WireType): void {
    this.rawVarint32(((field << 3) | wireType) >>> 0);
  }

  /** uint32 / enum (non-negative). Zero values are omitted (proto3 default). */
  uint32(field: number, value: number | undefined): this {
    if (!value) return this;
    this.key(field, WireType.Varint);
    this.rawVarint32(value);
    return this;
  }

  /** int32 (negative values are sign-extended to 64 bits as protobuf requires). */
  int32(field: number, value: number | undefined): this {
    if (!value) return this;
    this.key(field, WireType.Varint);
    if (value < 0) this.rawVarint(BigInt(value));
    else this.rawVarint32(value);
    return this;
  }

  /** uint64 / int64. */
  int64(field: number, value: bigint | undefined): this {
    if (value === undefined || value === 0n) return this;
    this.key(field, WireType.Varint);
    this.rawVarint(value);
    return this;
  }

  bool(field: number, value: boolean | undefined): this {
    if (!value) return this;
    this.key(field, WireType.Varint);
    this.rawVarint32(1);
    return this;
  }

  /** Always emits the field, even when zero (used for explicit enum values). */
  uint32Always(field: number, value: number): this {
    this.key(field, WireType.Varint);
    this.rawVarint32(value);
    return this;
  }

  bytes(field: number, value: Uint8Array | undefined): this {
    if (!value || value.length === 0) return this;
    return this.bytesAlways(field, value);
  }

  bytesAlways(field: number, value: Uint8Array): this {
    this.key(field, WireType.LengthDelimited);
    this.rawVarint32(value.length);
    this.ensure(value.length);
    this.buf.set(value, this.len);
    this.len += value.length;
    return this;
  }

  string(field: number, value: string | undefined): this {
    if (!value) return this;
    return this.bytesAlways(field, textEncoder.encode(value));
  }

  /** Sub-message: always emitted (presence matters for message fields). */
  message(field: number, value: Uint8Array): this {
    return this.bytesAlways(field, value);
  }

  packedUint32(field: number, values: readonly number[]): this {
    if (values.length === 0) return this;
    const inner = new Writer(values.length * 5 + 1);
    for (const v of values) inner.rawVarint32(v);
    return this.bytesAlways(field, inner.finish());
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export interface Field {
  field: number;
  wireType: WireType;
  /** Varint value (for Varint fields). */
  varint: bigint;
  /** Payload (for LengthDelimited fields). */
  bytes: Uint8Array;
}

export class Reader {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  private readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.buf.length) throw new ProtoError("truncated varint");
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return BigInt.asUintN(64, result);
      shift += 7n;
    }
    throw new ProtoError("varint too long");
  }

  next(): Field {
    const key = this.readVarint();
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n) as WireType;
    if (field === 0) throw new ProtoError("invalid field number 0");
    switch (wireType) {
      case WireType.Varint:
        return { field, wireType, varint: this.readVarint(), bytes: EMPTY };
      case WireType.LengthDelimited: {
        const len = Number(this.readVarint());
        if (len > this.buf.length - this.pos) throw new ProtoError("truncated length-delimited field");
        const bytes = this.buf.subarray(this.pos, this.pos + len);
        this.pos += len;
        return { field, wireType, varint: 0n, bytes };
      }
      case WireType.Fixed64:
        this.skip(8);
        return { field, wireType, varint: 0n, bytes: EMPTY };
      case WireType.Fixed32:
        this.skip(4);
        return { field, wireType, varint: 0n, bytes: EMPTY };
      default:
        throw new ProtoError(`unsupported wire type ${wireType}`);
    }
  }

  private skip(n: number): void {
    if (this.pos + n > this.buf.length) throw new ProtoError("truncated fixed field");
    this.pos += n;
  }
}

const EMPTY = new Uint8Array(0);

/** Iterate over all fields of a message. */
export function* fields(buf: Uint8Array): Generator<Field> {
  const r = new Reader(buf);
  while (!r.done) yield r.next();
}

export function u32(f: Field): number {
  return Number(BigInt.asUintN(32, f.varint));
}

export function i32(f: Field): number {
  return Number(BigInt.asIntN(32, f.varint));
}

export function u64(f: Field): bigint {
  return BigInt.asUintN(64, f.varint);
}

export function i64(f: Field): bigint {
  return BigInt.asIntN(64, f.varint);
}

export function bool(f: Field): boolean {
  return f.varint !== 0n;
}

export function str(f: Field): string {
  return textDecoder.decode(f.bytes);
}

/** Decode a repeated uint32 field occurrence, accepting packed and unpacked encodings. */
export function pushUint32(out: number[], f: Field): void {
  if (f.wireType === WireType.Varint) {
    out.push(u32(f));
    return;
  }
  if (f.wireType === WireType.LengthDelimited) {
    // Packed encoding: a run of varints.
    let pos = 0;
    const b = f.bytes;
    while (pos < b.length) {
      let result = 0;
      let shift = 0;
      for (;;) {
        if (pos >= b.length) throw new ProtoError("truncated packed varint");
        const byte = b[pos++]!;
        if (shift < 32) result |= (byte & 0x7f) << shift;
        shift += 7;
        if ((byte & 0x80) === 0) break;
        if (shift > 63) throw new ProtoError("packed varint too long");
      }
      out.push(result >>> 0);
    }
    return;
  }
  throw new ProtoError("invalid wire type for repeated uint32");
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
