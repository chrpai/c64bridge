import { VIC_PALETTE } from "./vicBitmap.js";

export interface GifFrame {
  readonly width: number;
  readonly height: number;
  /** One palette index per byte; only the low four bits are used. */
  readonly pixels: Uint8Array;
}

/** LZW-compresses 4-bit indices the way GIF wants them (minimum code size 4). */
function lzw(indices: Uint8Array): Uint8Array {
  const minCode = 4;
  const clear = 1 << minCode;
  const end = clear + 1;
  const out: number[] = [];
  let bits = 0;
  let bitCount = 0;
  let codeSize = minCode + 1;
  const emit = (code: number) => {
    bits |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(bits & 0xff);
      bits >>>= 8;
      bitCount -= 8;
    }
  };
  let dict = new Map<number, number>();
  let next = end + 1;
  emit(clear);
  let prefix = indices[0]! & 0x0f;
  for (let i = 1; i < indices.length; i += 1) {
    const k = indices[i]! & 0x0f;
    const key = (prefix << 4) | k; // prefix is a code up to 4095: key = prefix*16+k
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next);
      if (next === 1 << codeSize && codeSize < 12) codeSize += 1;
      next += 1;
    } else {
      emit(clear);
      dict = new Map();
      next = end + 1;
      codeSize = minCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(end);
  if (bitCount > 0) out.push(bits & 0xff);
  return Uint8Array.from(out);
}

/** Encodes frames of equal size as a looping animated GIF using the C64 palette. */
export function encodeGif(frames: readonly GifFrame[], delayCs: number): Buffer {
  if (frames.length === 0) throw new Error("encodeGif needs at least one frame");
  const { width, height } = frames[0]!;
  const parts: number[] = [];
  const u16 = (v: number) => parts.push(v & 0xff, (v >> 8) & 0xff);
  for (const c of "GIF89a") parts.push(c.charCodeAt(0));
  u16(width);
  u16(height);
  parts.push(0xf3, 0, 0); // global table, 16 colours
  for (let i = 0; i < 16; i += 1) parts.push(...VIC_PALETTE[i]!);
  parts.push(0x21, 0xff, 11);
  for (const c of "NETSCAPE2.0") parts.push(c.charCodeAt(0));
  parts.push(3, 1, 0, 0, 0); // loop forever
  for (const frame of frames) {
    if (frame.width !== width || frame.height !== height) continue;
    parts.push(0x21, 0xf9, 4, 0x04);
    u16(Math.max(2, Math.round(delayCs)));
    parts.push(0, 0);
    parts.push(0x2c);
    u16(0);
    u16(0);
    u16(width);
    u16(height);
    parts.push(0, 4);
    const data = lzw(frame.pixels.subarray(0, width * height));
    for (let at = 0; at < data.length; at += 255) {
      const chunk = data.subarray(at, at + 255);
      parts.push(chunk.length, ...chunk);
    }
    parts.push(0);
  }
  parts.push(0x3b);
  return Buffer.from(parts);
}
