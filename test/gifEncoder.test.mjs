import test from "#test/runner";
import assert from "#test/assert";
import { createRequire } from "node:module";
import { encodeGif } from "../src/gifEncoder.js";
import { VIC_PALETTE } from "../src/vicBitmap.js";

const require = createRequire(import.meta.url);

// Decodes one frame to palette indices by matching the RGBA the reader produces against the C64 palette.
function decode(reader, index, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  reader.decodeAndBlitFrameRGBA(index, rgba);
  const lookup = new Map(VIC_PALETTE.map((rgb, i) => [rgb.join(","), i]));
  const out = [];
  for (let i = 0; i < width * height; i += 1) out.push(lookup.get(`${rgba[i * 4]},${rgba[i * 4 + 1]},${rgba[i * 4 + 2]}`));
  return out;
}

function frame(width, height, fn) {
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = fn(i) & 0x0f;
  return { width, height, pixels };
}

test("GIF-001 encodes frames that an independent decoder reads back exactly", () => {
  const { GifReader } = require("omggif");
  const frames = [
    frame(40, 30, (i) => i % 16),
    frame(40, 30, (i) => (i * 7 + Math.floor(i / 40)) % 16),
    frame(40, 30, () => 6),
  ];
  const gif = encodeGif(frames, 5);
  assert.equal(gif.subarray(0, 6).toString("latin1"), "GIF89a");
  const reader = new GifReader(gif);
  assert.equal(reader.width, 40);
  assert.equal(reader.height, 30);
  assert.equal(reader.numFrames(), 3);
  for (const [index, source] of frames.entries()) {
    assert.deepEqual(decode(reader, index, 40, 30), Array.from(source.pixels));
  }
});

test("GIF-002 a large noisy frame survives the 12-bit dictionary reset", () => {
  const { GifReader } = require("omggif");
  let seed = 12345;
  const noisy = frame(384, 272, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed >> 16;
  });
  const reader = new GifReader(encodeGif([noisy], 4));
  assert.deepEqual(decode(reader, 0, 384, 272), Array.from(noisy.pixels));
});
