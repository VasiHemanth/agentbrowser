// A small GIF89a encoder: adaptive 255-colour palette per frame, LZW, looping.

function palette(rgba) {
  const count = new Uint32Array(32768);
  for (let i = 0; i < rgba.length; i += 4) {
    count[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)] += 1;
  }
  const used = [];
  for (let c = 0; c < 32768; c += 1) if (count[c]) used.push(c);
  used.sort((a, b) => count[b] - count[a]);
  const top = used.slice(0, 255).map((c) => [c >> 10, (c >> 5) & 31, c & 31]);
  const lookup = new Uint8Array(32768);
  for (const c of used) {
    const r = c >> 10, g = (c >> 5) & 31, b = c & 31;
    let best = 0, dist = Infinity;
    for (let i = 0; i < top.length && dist; i += 1) {
      const d = (top[i][0] - r) ** 2 + (top[i][1] - g) ** 2 + (top[i][2] - b) ** 2;
      if (d < dist) { dist = d; best = i; }
    }
    lookup[c] = best;
  }
  return { colors: top.map((c) => c.map((v) => (v << 3) | (v >> 2))), lookup };
}

function lzw(indexes, out) {
  const CLEAR = 256, END = 257;
  let width = 9, next = 258, dict = new Map();
  let acc = 0, bits = 0, block = [];
  const flush = () => { if (block.length) { out.push(block.length, ...block); block = []; } };
  const emit = (code) => {
    acc |= code << bits;
    bits += width;
    while (bits >= 8) {
      block.push(acc & 255);
      acc >>>= 8;
      bits -= 8;
      if (block.length === 255) flush();
    }
  };
  out.push(8);
  emit(CLEAR);
  let prefix = indexes[0];
  for (let i = 1; i < indexes.length; i += 1) {
    const k = indexes[i];
    const key = (prefix << 8) | k;
    const hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next < 4096) {
      if (next === (1 << width) && width < 12) width += 1;
      dict.set(key, next);
      next += 1;
    } else {
      emit(CLEAR);
      dict = new Map();
      next = 258;
      width = 9;
    }
    prefix = k;
  }
  emit(prefix);
  // The decoder adds one more entry on the final code, which can widen END.
  if (next === (1 << width) && width < 12) width += 1;
  emit(END);
  if (bits > 0) block.push(acc & 255);
  flush();
  out.push(0);
}

/** @param {{data:Uint8ClampedArray, delayMs:number}[]} frames all width x height */
export function encodeGif(frames, width, height) {
  const out = [];
  const u16 = (v) => out.push(v & 255, (v >> 8) & 255);
  const text = (s) => { for (const ch of s) out.push(ch.charCodeAt(0)); };
  text('GIF89a');
  u16(width); u16(height);
  out.push(0x70, 0, 0);
  out.push(0x21, 0xff, 11);
  text('NETSCAPE2.0');
  out.push(3, 1, 0, 0, 0);
  for (const frame of frames) {
    const { colors, lookup } = palette(frame.data);
    out.push(0x21, 0xf9, 4, 0);
    u16(Math.round(frame.delayMs / 10));
    out.push(0, 0);
    out.push(0x2c);
    u16(0); u16(0); u16(width); u16(height);
    out.push(0x87);
    for (let i = 0; i < 256; i += 1) out.push(...(colors[i] || [0, 0, 0]));
    const px = new Uint8Array(width * height);
    for (let i = 0, p = 0; p < px.length; i += 4, p += 1) {
      px[p] = lookup[((frame.data[i] >> 3) << 10) | ((frame.data[i + 1] >> 3) << 5) | (frame.data[i + 2] >> 3)];
    }
    lzw(px, out);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
