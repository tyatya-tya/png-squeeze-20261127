// main.ts — Squeeze screenshots into the smallest PNG (make.fun bounty).
//
// Node 22, no dependencies: only node:fs, node:path and node:zlib.
//
// Contract: for every subdirectory <id> of MAKEFUN_INPUT_DIR (default
// "/input"), read <id>/image.png and write a losslessly re-encoded, smaller
// PNG to MAKEFUN_OUTPUT_DIR (default "/output")/<id>/image.png.
//
// Inputs are 1280x720 RGBA PNGs (colour type 6, bit depth 8, non-interlaced,
// a single IDAT, zlib stored, every row filter byte 0). Outputs use only the
// chunks IHDR, PLTE, tRNS, IDAT and IEND, a single IDAT, bit depth 8,
// non-interlaced, and are pixel-identical to the inputs.
//
// Method: try several lossless colour-type encodings of the same pixels,
// filter each one several ways, deflate every variant at zlib level 9 under
// both the default and the filtered strategy, and keep the smallest result.
// The output is a pure function of the input bytes.

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// ------------------------------------------------------------------ CRC32

const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crc]);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ------------------------------------------------------------- input decode

interface Decoded {
  width: number;
  height: number;
  rgba: Buffer; // height * width * 4 bytes, no filter bytes
}

function decodeInput(buf: Buffer): Decoded {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("input is not a PNG");
  }
  let off = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error("unexpected input IHDR");
      }
    } else if (type === "IDAT") {
      idatParts.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * 4;
  if (raw.length !== height * (stride + 1)) {
    throw new Error("unexpected inflated size");
  }
  const rgba = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    if (raw[rowStart] !== 0) {
      throw new Error("unexpected filter byte " + raw[rowStart]);
    }
    raw.copy(rgba, y * stride, rowStart + 1, rowStart + 1 + stride);
  }
  return { width, height, rgba };
}

// ----------------------------------------------------------------- filters

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Write filter `filter` applied to `row` into `out` (same length as row;
// `prev` is the previous unfiltered row, or null for the first row), and
// return the sum of the absolute values of the filtered bytes read as
// signed (-128..127) — the usual heuristic for picking a row filter. The
// filtered bytes are always written in full; only the scoring is
// abandoned (returning -1) as soon as the running sum reaches `cap`,
// since the row then cannot be the best-scoring one.
function filterRowFull(filter: number, row: Buffer, prev: Buffer | null, bpp: number, out: Buffer, cap: number): number {
  let s = 0;
  let capped = false;
  for (let i = 0; i < row.length; i++) {
    const x = row[i];
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v: number;
    if (filter === 0) v = x;
    else if (filter === 1) v = x - a;
    else if (filter === 2) v = x - b;
    else if (filter === 3) v = x - ((a + b) >> 1);
    else v = x - paeth(a, b, c);
    const byte = v & 0xff;
    out[i] = byte;
    if (!capped) {
      s += byte < 128 ? byte : 256 - byte;
      if (s >= cap) capped = true;
    }
  }
  return capped ? -1 : s;
}

// --------------------------------------------------------------- candidates

interface Candidate {
  colorType: number;
  bpp: number; // bytes per pixel in this encoding (the filter offset)
  rows: Buffer; // height * width * bpp unfiltered bytes
  plte: Buffer | null;
  trns: Buffer | null;
}

function buildCandidates(img: Decoded): Candidate[] {
  const { width, height, rgba } = img;
  const npix = width * height;

  const colorIndex = new Map<number, number>();
  const palette: number[] = []; // r,g,b triples in first-seen order
  const paletteAlpha: number[] = [];
  let allGrey = true;
  let anyAlpha = false;

  const indexRows = Buffer.alloc(npix);
  const greyRows = Buffer.alloc(npix);
  const greyAlphaRows = Buffer.alloc(npix * 2);
  const rgbRows = Buffer.alloc(npix * 3);

  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) anyAlpha = true;

    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    let idx = colorIndex.get(key);
    if (idx === undefined) {
      idx = colorIndex.size;
      colorIndex.set(key, idx);
      palette.push(r, g, b);
      paletteAlpha.push(a);
    }
    indexRows[i] = idx;
    greyRows[i] = r;
    greyAlphaRows[i * 2] = r;
    greyAlphaRows[i * 2 + 1] = a;
    rgbRows[i * 3] = r;
    rgbRows[i * 3 + 1] = g;
    rgbRows[i * 3 + 2] = b;
  }

  const candidates: Candidate[] = [];

  if (colorIndex.size <= 256) {
    let trns: Buffer | null = null;
    if (anyAlpha) {
      let last = paletteAlpha.length - 1;
      while (last > 0 && paletteAlpha[last] === 255) last--;
      trns = Buffer.from(paletteAlpha.slice(0, last + 1));
    }
    candidates.push({
      colorType: 3,
      bpp: 1,
      rows: indexRows,
      plte: Buffer.from(palette),
      trns,
    });
  }
  if (allGrey && !anyAlpha) {
    candidates.push({ colorType: 0, bpp: 1, rows: greyRows, plte: null, trns: null });
  }
  if (allGrey) {
    candidates.push({ colorType: 4, bpp: 2, rows: greyAlphaRows, plte: null, trns: null });
  }
  if (!anyAlpha) {
    candidates.push({ colorType: 2, bpp: 3, rows: rgbRows, plte: null, trns: null });
  }
  candidates.push({ colorType: 6, bpp: 4, rows: rgba, plte: null, trns: null });

  return candidates;
}

// ------------------------------------------------------------ encode search

// Produce all six filtered byte streams for one candidate in a single
// pass over the rows: index 0 uses the per-row best filter, index f + 1
// uses filter f for every row. Each row is filtered once per filter type
// and the result is shared between the adaptive stream and the matching
// fixed stream, instead of re-filtering the image for every stream.
function filteredStreams(cand: Candidate, width: number, height: number): Buffer[] {
  const rowLen = width * cand.bpp;
  const streams: Buffer[] = [];
  for (let i = 0; i < 6; i++) streams.push(Buffer.alloc(height * (rowLen + 1)));
  for (let y = 0; y < height; y++) {
    const row = cand.rows.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y > 0 ? cand.rows.subarray((y - 1) * rowLen, y * rowLen) : null;
    let bestFilter = 0;
    let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const fixedStream = streams[f + 1];
      fixedStream[y * (rowLen + 1)] = f;
      const outRow = fixedStream.subarray(y * (rowLen + 1) + 1, (y + 1) * (rowLen + 1));
      // A filter whose running score reaches bestSum cannot win the row
      // (the comparison is strict); filterRowFull notes that and stops
      // scoring, but the bytes are still written in full for this stream.
      const s = filterRowFull(f, row, prev, cand.bpp, outRow, bestSum);
      if (s >= 0) {
        bestSum = s;
        bestFilter = f;
      }
    }
    const adaptive = streams[0];
    adaptive[y * (rowLen + 1)] = bestFilter;
    const bestStream = streams[bestFilter + 1];
    bestStream.copy(
      adaptive,
      y * (rowLen + 1) + 1,
      y * (rowLen + 1) + 1,
      (y + 1) * (rowLen + 1),
    );
  }
  return streams;
}

function ihdr(width: number, height: number, colorType: number): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = 8; // bit depth
  data[9] = colorType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // interlace
  return chunk("IHDR", data);
}

function assemblePng(width: number, height: number, cand: Candidate, idat: Buffer): Buffer {
  const parts: Buffer[] = [PNG_SIG, ihdr(width, height, cand.colorType)];
  if (cand.plte) parts.push(chunk("PLTE", cand.plte));
  if (cand.trns) parts.push(chunk("tRNS", cand.trns));
  parts.push(chunk("IDAT", idat));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Deflate `stream` at level 9 under `strategy`, exactly as deflateSync
// would (same bytes), but give up and resolve to null as soon as the
// compressed output reaches `limit` bytes: the final length can only be
// greater, so such a variant can never beat the incumbent best and its
// exact size is irrelevant. With limit = Infinity this never gives up.
function deflateCapped(stream: Buffer, strategy: number, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const zip = zlib.createDeflate({ level: 9, strategy });
    const parts: Buffer[] = [];
    let total = 0;
    let settled = false;
    zip.on("data", (part: Buffer) => {
      if (settled) return;
      parts.push(part);
      total += part.length;
      if (total >= limit) {
        settled = true;
        zip.destroy();
        resolve(null);
      }
    });
    zip.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(parts));
      }
    });
    zip.on("error", (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    zip.end(stream);
  });
}

async function encodeSmallest(img: Decoded): Promise<Buffer> {
  let best: Buffer | null = null;
  for (const cand of buildCandidates(img)) {
    // Cheap size bookkeeping: PNG size is fixed overhead + IDAT length, so
    // comparing (overhead + deflated length) picks the smallest file.
    let overhead = 8 + 25 + 12 + 12; // signature + IHDR + IDAT header/crc + IEND
    if (cand.plte) overhead += 12 + cand.plte.length;
    if (cand.trns) overhead += 12 + cand.trns.length;
    const streams = filteredStreams(cand, img.width, img.height);
    for (const fixed of [-1, 0, 1, 2, 3, 4]) {
      const stream = streams[fixed + 1];
      for (const strategy of [zlib.constants.Z_DEFAULT_STRATEGY, zlib.constants.Z_FILTERED]) {
        // The variant only matters if overhead + its deflated length is
        // strictly below the incumbent's length; cap the deflate there.
        const limit = best === null ? Infinity : best.length - overhead;
        if (limit <= 0) continue;
        const deflated = await deflateCapped(stream, strategy, limit);
        if (deflated === null) continue;
        if (best === null || overhead + deflated.length < best.length) {
          best = assemblePng(img.width, img.height, cand, deflated);
        }
      }
    }
  }
  if (best === null) throw new Error("no encoding produced");
  return best;
}

// --------------------------------------------------------------------- main

async function main(): Promise<void> {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const entries = fs
    .readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of entries) {
    const src = path.join(inputDir, id, "image.png");
    const img = decodeInput(fs.readFileSync(src));
    const out = await encodeSmallest(img);
    // Structural self-check before writing anything: the buffer must start
    // with the PNG signature, and its last chunk must be IEND (a chunk's
    // type field sits at bytes length-8..length-4 of the file's tail).
    if (out.length < 20 || !out.subarray(0, 8).equals(PNG_SIG)) {
      throw new Error("encoded output for " + id + " lacks the PNG signature");
    }
    if (out.toString("ascii", out.length - 8, out.length - 4) !== "IEND") {
      throw new Error("encoded output for " + id + " does not end with IEND");
    }
    const destDir = path.join(outputDir, id);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "image.png"), out);
  }
}

main();
