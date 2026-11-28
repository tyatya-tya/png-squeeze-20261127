// main.ts — Squeeze screenshots into the smallest PNG (make.fun)
// Node 22, TypeScript run as-is (no install step). Pure node:zlib + node:fs.
// Strategy: decode the stored input PNG (unfiltered rows), then try several
// lossless encodings and keep the smallest: RGBA / RGB / grey / grey+alpha /
// palette, each with adaptive per-row filtering, deflated at level 9.
// Reward bar: strictly beat make.fun's fixed-paeth 1.0.0 house baseline.
//
// NOTE (wire up from the kit before submitting): the kit defines the exact
// input/output paths and the main.ts entry contract. This draft reads the
// input path from argv[2] (default "image.png") and writes argv[3]
// (default "output.png"); adjust to the kit README when assembling the repo.
// The encoder core (encodePng) is path-independent.
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// ---------- CRC32 (PNG chunk checksums) ----------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])), 8 + data.length);
  return out;
}

// ---------- PNG decode (stored input: colour type 6, filter byte 0 rows) ----------
interface Decoded { width: number; height: number; rgba: Buffer }

function decodePng(buf: Buffer): Decoded {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG");
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error(`unsupported input ${bitDepth}/${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    if (raw[rowStart] !== 0) throw new Error("expected unfiltered input rows");
    raw.copy(rgba, y * stride, rowStart + 1, rowStart + 1 + stride);
  }
  return { width, height, rgba };
}

// ---------- Filters ----------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter one row; returns the filtered row (filter byte + data).
function filterRow(row: Buffer, prev: Buffer | null, bpp: number, type: number): Buffer {
  const out = Buffer.alloc(row.length + 1);
  out[0] = type;
  const d = out.subarray(1);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (type === 1) v = (v - a) & 0xff;
    else if (type === 2) v = (v - b) & 0xff;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else if (type === 4) v = (v - paeth(a, b, c)) & 0xff;
    d[i] = v;
  }
  return out;
}

function scoreRow(filtered: Buffer): number {
  let s = 0;
  for (let i = 1; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter all rows; per-row pick the best of the 5 filters (cheap heuristic),
// then also try the single best fixed filter for the whole image.
function filterImage(data: Buffer, width: number, height: number, bpp: number): Buffer[] {
  const stride = width * bpp;
  const adaptive: Buffer[] = [];
  const fixed: Buffer[][] = [[], [], [], [], []];
  let prev: Buffer | null = null;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let best: Buffer | null = null, bestScore = Infinity;
    for (let t = 0; t < 5; t++) {
      const f = filterRow(row, prev, bpp, t);
      fixed[t].push(f);
      const s = scoreRow(f);
      if (s < bestScore) { bestScore = s; best = f; }
    }
    adaptive.push(best!);
    prev = row;
  }
  return [Buffer.concat(adaptive), ...fixed.map((rows) => Buffer.concat(rows))];
}

function deflateBest(raw: Buffer): Buffer {
  const a = zlib.deflateSync(raw, { level: 9 });
  const b = zlib.deflateSync(raw, { level: 9, strategy: zlib.constants.Z_FILTERED });
  return a.length <= b.length ? a : b;
}

// ---------- Candidate encodings ----------
interface Candidate { colorType: number; plte: Buffer | null; trns: Buffer | null; bpp: number; data: Buffer }

function buildCandidates(dec: Decoded): Candidate[] {
  const { width, height, rgba } = dec;
  const px = width * height;
  const cands: Candidate[] = [];

  let allOpaque = true, allGrey = true;
  for (let i = 0; i < px; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (!(r === g && g === b)) allGrey = false;
  }

  // Palette (<=256 unique RGBA colours): usually the big win on flat themes.
  const map = new Map<number, number>();
  const palette: number[] = [];
  let palOk = true;
  for (let i = 0; i < px; i++) {
    const key = rgba.readUInt32BE(i * 4);
    if (!map.has(key)) {
      if (palette.length >= 256) { palOk = false; break; }
      map.set(key, palette.length);
      palette.push(key);
    }
  }
  if (palOk) {
    const idx = Buffer.alloc(px);
    const plte = Buffer.alloc(palette.length * 3);
    const alphas: number[] = [];
    let needTrns = false;
    for (let i = 0; i < palette.length; i++) {
      const k = palette[i];
      plte[i * 3] = (k >>> 24) & 0xff; plte[i * 3 + 1] = (k >>> 16) & 0xff; plte[i * 3 + 2] = (k >>> 8) & 0xff;
      const a = k & 0xff;
      alphas.push(a);
      if (a !== 255) needTrns = true;
    }
    for (let i = 0; i < px; i++) idx[i] = map.get(rgba.readUInt32BE(i * 4))!;
    let trns: Buffer | null = null;
    if (needTrns) {
      let last = alphas.length - 1;
      while (last > 0 && alphas[last] === 255) last--;
      trns = Buffer.from(alphas.slice(0, last + 1));
    }
    cands.push({ colorType: 3, plte, trns, bpp: 1, data: idx });
  }

  if (allGrey && allOpaque) {
    const grey = Buffer.alloc(px);
    for (let i = 0; i < px; i++) grey[i] = rgba[i * 4];
    cands.push({ colorType: 0, plte: null, trns: null, bpp: 1, data: grey });
  } else if (allGrey) {
    const ga = Buffer.alloc(px * 2);
    for (let i = 0; i < px; i++) { ga[i * 2] = rgba[i * 4]; ga[i * 2 + 1] = rgba[i * 4 + 3]; }
    cands.push({ colorType: 4, plte: null, trns: null, bpp: 2, data: ga });
  }
  if (allOpaque && !allGrey) {
    const rgb = Buffer.alloc(px * 3);
    for (let i = 0; i < px; i++) {
      rgb[i * 3] = rgba[i * 4]; rgb[i * 3 + 1] = rgba[i * 4 + 1]; rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    cands.push({ colorType: 2, plte: null, trns: null, bpp: 3, data: rgb });
  }
  // Always a fallback: full RGBA.
  cands.push({ colorType: 6, plte: null, trns: null, bpp: 4, data: rgba });
  return cands;
}

function encodePng(dec: Decoded): Buffer {
  let best: Buffer | null = null;
  for (const cand of buildCandidates(dec)) {
    for (const filtered of filterImage(cand.data, dec.width, dec.height, cand.bpp)) {
      const idat = deflateBest(filtered);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(dec.width, 0); ihdr.writeUInt32BE(dec.height, 4);
      ihdr[8] = 8; ihdr[9] = cand.colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
      const parts: Buffer[] = [
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
      ];
      if (cand.plte) parts.push(chunk("PLTE", cand.plte));
      if (cand.trns) parts.push(chunk("tRNS", cand.trns));
      parts.push(chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0)));
      const png = Buffer.concat(parts);
      if (!best || png.length < best.length) best = png;
    }
  }
  return best!;
}

// ---------- main ----------
// Kit contract: for every <id> in MAKEFUN_INPUT_DIR (default /input), read
// <id>/image.png and write the squeezed PNG to MAKEFUN_OUTPUT_DIR/<id>/image.png.
function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  for (const id of fs.readdirSync(I).sort()) {
    const dec = decodePng(fs.readFileSync(path.join(I, id, "image.png")));
    fs.mkdirSync(path.join(O, id), { recursive: true });
    const out = encodePng(dec);
    // Verify the encoding before writing: PNG signature up front, IEND last.
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < 8; i++) {
      if (out[i] !== sig[i]) throw new Error("bad PNG signature for " + id);
    }
    if (out.toString("latin1", out.length - 8, out.length - 4) !== "IEND") {
      throw new Error("missing IEND chunk for " + id);
    }
    fs.writeFileSync(path.join(O, id, "image.png"), out);
  }
}

main();
