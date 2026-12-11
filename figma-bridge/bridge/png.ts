// Minimal PNG reader / writer, no dependencies.
//
// Reads 8-bit, non-interlaced PNGs: greyscale, grey+alpha, RGB, RGBA and palette (what Figma and
// Unity write). Writes 8-bit RGBA. Enough for pixel comparisons; not a general image library.

import { deflateSync, inflateSync } from 'zlib';

export type Image = { w: number; h: number; data: Uint8Array }; // data: RGBA, row-major

/** Pixel size from the IHDR chunk, without decoding. */
export function pngSize(buf: Uint8Array): { w: number; h: number } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 24 || dv.getUint32(0) !== 0x89504e47 || String.fromCharCode(...buf.slice(12, 16)) !== 'IHDR') {
    throw new Error('not a PNG file');
  }
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

export function decodePng(buf: Uint8Array): Image {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const { w, h } = pngSize(buf);
  let off = 8, depth = 0, ctype = 0, interlace = 0;
  let palette: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off < buf.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(...buf.slice(off + 4, off + 8));
    const body = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { depth = body[8]; ctype = body[9]; interlace = body[12]; }
    else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8) throw new Error(`PNG bit depth ${depth} is not supported (only 8)`);
  if (interlace) throw new Error('interlaced PNGs are not supported');
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ctype];
  if (!channels) throw new Error(`PNG colour type ${ctype} is not supported`);
  const total = idat.reduce((n, c) => n + c.length, 0);
  const joined = new Uint8Array(total);
  let p = 0;
  for (const c of idat) { joined.set(c, p); p += c.length; }
  const raw = new Uint8Array(inflateSync(joined));
  const stride = w * channels;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[x] = v & 255;
    }
  }
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const s = i * channels, d = i * 4;
    if (ctype === 6) { data[d] = px[s]; data[d + 1] = px[s + 1]; data[d + 2] = px[s + 2]; data[d + 3] = px[s + 3]; }
    else if (ctype === 2) { data[d] = px[s]; data[d + 1] = px[s + 1]; data[d + 2] = px[s + 2]; data[d + 3] = 255; }
    else if (ctype === 0) { data[d] = data[d + 1] = data[d + 2] = px[s]; data[d + 3] = 255; }
    else if (ctype === 4) { data[d] = data[d + 1] = data[d + 2] = px[s]; data[d + 3] = px[s + 1]; }
    else {
      const k = px[s];
      data[d] = palette![k * 3]; data[d + 1] = palette![k * 3 + 1]; data[d + 2] = palette![k * 3 + 2];
      data[d + 3] = trns && k < trns.length ? trns[k] : 255;
    }
  }
  return { w, h, data };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

export function encodePng(img: Image): Uint8Array {
  const { w, h, data } = img;
  const raw = new Uint8Array(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) raw.set(data.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = 6;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(deflateSync(raw))),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let p = 0;
  for (const x of parts) { out.set(x, p); p += x.length; }
  return out;
}

/** Nearest-neighbour resize (only used to compare images of different sizes). */
export function resize(img: Image, w: number, h: number): Image {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.h - 1, Math.floor(((y + 0.5) * img.h) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.w - 1, Math.floor(((x + 0.5) * img.w) / w));
      data.set(img.data.subarray((sy * img.w + sx) * 4, (sy * img.w + sx) * 4 + 4), (y * w + x) * 4);
    }
  }
  return { w, h, data };
}

export type Diff = {
  w: number; h: number; resized: boolean;
  differing: number; percent: number;
  box: { x: number; y: number; w: number; h: number } | null;
  maxDelta: number;
  image: Image; // dimmed A with differing pixels in red
};

/**
 * Compares two images pixel by pixel. A pixel differs when any channel (alpha included) differs by more than
 * `tolerance` (0-255). Colours are compared premultiplied by alpha, so fully transparent pixels match whatever
 * colour they carry. B is resized to A's size when they differ.
 */
export function diffImages(a: Image, b: Image, tolerance = 8): Diff {
  const resized = a.w !== b.w || a.h !== b.h;
  if (resized) b = resize(b, a.w, a.h);
  const out = new Uint8Array(a.w * a.h * 4);
  let differing = 0, maxDelta = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let i = 0; i < a.w * a.h; i++) {
    const p = i * 4;
    const aa = a.data[p + 3], ba = b.data[p + 3];
    let d = Math.abs(aa - ba);
    for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs((a.data[p + c] * aa - b.data[p + c] * ba) / 255));
    if (d > maxDelta) maxDelta = d;
    if (d > tolerance) {
      differing++;
      const x = i % a.w, y = (i / a.w) | 0;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      out[p] = 255; out[p + 1] = 0; out[p + 2] = 0; out[p + 3] = 255;
    } else {
      const g = ((a.data[p] + a.data[p + 1] + a.data[p + 2]) / 3) | 0;
      out[p] = out[p + 1] = out[p + 2] = 255 - ((255 - g) * aa) / 255 / 3;
      out[p + 3] = 255;
    }
  }
  return {
    w: a.w, h: a.h, resized, differing, percent: (differing * 100) / (a.w * a.h), maxDelta: Math.round(maxDelta),
    box: differing ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null,
    image: { w: a.w, h: a.h, data: out },
  };
}
