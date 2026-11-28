// png-squeeze: a lossless PNG re-encoder that squeezes screenshots into the smallest
// valid PNGs it can. Pure Node 22 standard library, no dependencies, fully deterministic
// (fixed work budgets only — never the wall clock, never the process working directory).
//
// Pipeline per image: decode the stored input PNG -> analyse its pixels (opaque / grey /
// at most 256 colours) -> try each colour form (palette by count, palette by luminance,
// grey / RGB / grey+alpha / RGBA, with a tRNS key when one exists) and each filter choice
// (fixed 0/1/2/4, per-row minsum, per-row fewest-distinct-pairs, per-row brute force with
// a zlib-4 cost) -> rank the candidates with zlib level 6 -> re-encode the winner with an
// optimal-parsing DEFLATE (hash-chain match finder + shortest-path parse + length-limited
// dynamic Huffman, fixed 256 KiB blocks) and keep whichever of that or zlib level 9 is
// smaller (both validated by re-inflating). The output PNG holds exactly the chunks the
// scorer allows: IHDR, PLTE (palette only), tRNS, one IDAT, IEND.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding (input is a stored, colour-type-6, unfiltered PNG)
// ---------------------------------------------------------------------------

function decodePng(buf) {
  // Walk the chunks, collect IHDR and the concatenated IDAT payload.
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  const idatParts = [];
  let pos = 8; // skip the 8-byte signature
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (colourType !== 6 || bitDepth !== 8) throw new Error('expected an 8-bit RGBA input PNG');
  const total = idatParts.reduce((s, p) => s + p.length, 0);
  const idat = new Uint8Array(total);
  let at = 0;
  for (const p of idatParts) {
    idat.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(idat);
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  // Unfilter each row (the input rows are unfiltered, but handle all five types).
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    unfilterRow(filter, row, prev, 4, out);
  }
  return { width, height, rgba };
}

function paethPredictor(left, above, upperLeft) {
  const p = left + above - upperLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upperLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upperLeft;
}

function unfilterRow(filter, row, prev, bpp, out) {
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const above = prev !== null ? prev[i] : 0;
    const upperLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = above;
    else if (filter === 3) pred = (left + above) >> 1;
    else if (filter === 4) pred = paethPredictor(left, above, upperLeft);
    out[i] = (row[i] + pred) & 0xff;
  }
}

// ---------------------------------------------------------------------------
// Image analysis
// ---------------------------------------------------------------------------

// What an image holds: whether every pixel is opaque, whether every pixel is grey
// (R == G == B), and its distinct colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((w) => {
      const bytes = new Uint8Array(new Uint32Array([w]).buffer);
      return { r: bytes[0], g: bytes[1], b: bytes[2], a: bytes[3], word: w, count: counts.get(w) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead of an
// alpha channel: every pixel is opaque or exactly that value at alpha 0, and no opaque
// pixel holds the same value. Returns null when there is no such key.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Colour forms
// ---------------------------------------------------------------------------

// A palette's entries in the order a trial writes them: the transparent ones first
// (by alpha), then by `order` ('count' = most frequent first, 'luminance' = darkest
// first). Ties break on the raw word so the order is deterministic.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

// The samples of an image in a channel colour type: grey (1 byte), RGB (3), grey+alpha
// (2) or RGBA (4) per pixel.
function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : 2;
  const out = new Uint8Array(n * bpp);
  for (let i = 0, d = 0, o = 0; i < n; i++, d += 4) {
    if (colourType === 0) {
      out[o++] = rgba[d];
    } else if (colourType === 2) {
      out[o++] = rgba[d];
      out[o++] = rgba[d + 1];
      out[o++] = rgba[d + 2];
    } else {
      out[o++] = rgba[d];
      out[o++] = rgba[d + 3];
    }
  }
  return out;
}

// The forms to try for an image: each { colourType, bpp, samples, plte, trns, filters }.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({ colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------------------
// PNG filters
// ---------------------------------------------------------------------------

// Filter one row of samples into `out` (same length as the row), by filter `type`.
function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const above = prev !== null ? prev[i] : 0;
    const upperLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = above;
    else if (type === 3) pred = (left + above) >> 1;
    else if (type === 4) pred = paethPredictor(left, above, upperLeft);
    out[i] = (cur[i] - pred) & 0xff;
  }
}

// The sum of the absolute values of a row's bytes read as signed (-128..127).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i] >= 128 ? row[i] - 256 : row[i];
    s += v < 0 ? -v : v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds (a cheap proxy
// for how well LZ77 will compress it: fewer distinct pairs, more repetition).
function distinctPairs(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw scanline data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for every row, or
// 'minsum' (per row, the filter with the smallest signed sum), 'pairs' (per row, the
// filter with the fewest distinct neighbouring pairs) or 'brute' (per row, the filter
// whose zlib-4 stream after the previous 32 KiB is smallest). Ties go to the lower type.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = distinctPairs(trial[t].subarray(1), seen, ++stamp);
      else {
        const opts = before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before };
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// DEFLATE: optimal-parsing encoder (hash chains + shortest-path parse +
// length-limited dynamic Huffman), with zlib level 9 as a fallback.
// ---------------------------------------------------------------------------

// Length and distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymOf(length) {
  for (let s = 0; s < 29; s++) {
    if (length <= LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1) return 257 + s;
  }
  return 285;
}

function distSymOf(dist) {
  for (let s = 0; s < 30; s++) {
    if (dist <= DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1) return s;
  }
  return 29;
}

// Fixed Huffman costs (bits), used as the first cost model.
const FIXED_LIT_COST = new Float64Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_COST[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_LEN_COST = new Float64Array(29);
for (let s = 0; s < 29; s++) FIXED_LEN_COST[s] = s < 23 ? 7 : 8;
const FIXED_DIST_COST = new Float64Array(30).fill(5);

// ---- Bit writer (DEFLATE packs data bits LSB-first; Huffman codes MSB-first) ----

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >>> i) & 1);
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  grow(need) {
    if (this.pos + need + 8 > this.buf.length) {
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + need + 1024));
      next.set(this.buf.subarray(0, this.pos));
      this.buf = next;
    }
  }
  // Write `count` bits of `value`, least-significant bit first.
  bits(value, count) {
    this.grow(1);
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Write a Huffman code (most-significant bit first).
  code(code, len) {
    this.bits(reverseBits(code, len), len);
  }
  align() {
    if (this.nbits > 0) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    this.align();
    return this.buf.subarray(0, this.pos);
  }
}

// ---- Huffman code lengths from frequencies, capped at maxLen ----
// Builds the optimal (unlimited) tree with a heap, then clamps any code longer than
// maxLen and repairs the Kraft sum to exactly 1 (a complete prefix code) with integer
// arithmetic in units of 2^-maxLen. Completeness matters: inflate rejects incomplete
// code-length codes, so "Kraft <= 1" is not enough.
function huffLengths(freqs, maxLen) {
  const n = freqs.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) syms.push(s);
  if (syms.length === 0) return len;
  if (syms.length === 1) {
    len[syms[0]] = 1;
    return len;
  }
  // Min-heap of tree nodes, ties broken by insertion order (deterministic).
  const heap = [];
  let tie = 0;
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f < heap[i].f || (heap[p].f === heap[i].f && heap[p].tie <= heap[i].tie)) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l].f < heap[m].f || (heap[l].f === heap[m].f && heap[l].tie < heap[m].tie))) m = l;
        if (r < heap.length && (heap[r].f < heap[m].f || (heap[r].f === heap[m].f && heap[r].tie < heap[m].tie))) m = r;
        if (m === i) break;
        const tmp = heap[m];
        heap[m] = heap[i];
        heap[i] = tmp;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ f: freqs[s], tie: tie++, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ f: a.f + b.f, tie: tie++, sym: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) {
      len[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(pop(), 0);
  let maxL = 0;
  for (const s of syms) if (len[s] > maxL) maxL = len[s];
  if (maxL <= maxLen) return len;
  const bl = new Int32Array(maxLen + 2);
  for (const s of syms) bl[len[s]]++;
  for (let l = maxLen + 1; l <= maxL; l++) {
    bl[maxLen] += bl[l];
    bl[l] = 0;
  }
  const FULL = 1 << maxLen;
  let kraft = 0;
  for (let l = 1; l <= maxLen; l++) kraft += bl[l] * (1 << (maxLen - l));
  while (kraft > FULL) {
    let m = maxLen - 1;
    while (m > 0 && bl[m] === 0) m--;
    if (m === 0) break;
    bl[m]--;
    bl[m + 1]++;
    kraft -= 1 << (maxLen - (m + 1));
  }
  let deficit = FULL - kraft;
  while (deficit > 0) {
    let l = maxLen;
    while (l >= 2 && (bl[l] === 0 || (1 << (maxLen - l)) > deficit)) l--;
    if (l < 2) break;
    bl[l]--;
    bl[l - 1]++;
    deficit -= 1 << (maxLen - l);
  }
  // Assign the lengths to symbols: shortest lengths to the highest frequencies.
  const order = syms.slice().sort((a, b) => freqs[b] - freqs[a]);
  let idx = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let c = 0; c < bl[l]; c++) len[order[idx++]] = l;
  }
  return len;
}

// Canonical Huffman codes for a set of code lengths.
function canonicalCodes(len) {
  const bl = new Int32Array(16);
  for (let s = 0; s < len.length; s++) if (len[s] > 0) bl[len[s]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + bl[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint16Array(len.length);
  for (let s = 0; s < len.length; s++) {
    const l = len[s];
    if (l > 0) {
      codes[s] = next[l];
      next[l]++;
    }
  }
  return codes;
}

// The fixed Huffman tables (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// ---- LZ77 match finder (hash chains, bounded fixed work) ----

function findMatches(data, maxChain) {
  const n = data.length;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  for (let i = 0; i + 3 <= n; i++) {
    const h = ((data[i] << 8) ^ (data[i + 1] << 4) ^ data[i + 2]) & 0xffff;
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    const maxLen = Math.min(258, n - i);
    let chain = 0;
    let sinceImprove = 0;
    while (cand >= 0 && chain < maxChain) {
      const dist = i - cand;
      if (dist > 32768) break;
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        sinceImprove = 0;
        if (len >= 258) break;
      } else {
        sinceImprove++;
        if (sinceImprove >= 96 && bestLen >= 4) break;
      }
      cand = prev[cand];
      chain++;
      if (bestLen >= 48) break;
    }
    if (bestLen >= 3) {
      matchLen[i] = bestLen;
      matchDist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist };
}

// Length values the shortest-path parse tries at a match: every short length, then the
// length-symbol starts, then the longest match.
const LEN_CANDIDATES = [17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// The cheapest parse of one block (data[start..end)) as a shortest path: at each
// position, either emit a literal or a match (any tried length at the found distance),
// with costs in bits from `litCost` / `lenCostPart` / `distCost`.
function parseBlock(data, start, end, matchLen, matchDist, litCost, lenCostPart, distCost) {
  const size = end - start;
  const dp = new Float64Array(size + 1).fill(Infinity);
  const choice = new Int16Array(size + 1);
  const distAt = new Int32Array(size + 1);
  dp[0] = 0;
  for (let i = 0; i < size; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const pos = start + i;
    const litCostHere = base + litCost[data[pos]];
    if (litCostHere < dp[i + 1]) {
      dp[i + 1] = litCostHere;
      choice[i + 1] = 1;
    }
    let ml = matchLen[pos];
    const room = size - i;
    if (ml > room) ml = room;
    if (ml >= 3) {
      const md = matchDist[pos];
      const ds = distSymOf(md);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      const maxL = Math.min(ml, 258);
      const small = Math.min(maxL, 16);
      for (let L = 3; L <= small; L++) {
        const c = base + dc + lenCostPart[L];
        if (c < dp[i + L]) {
          dp[i + L] = c;
          choice[i + L] = L;
          distAt[i + L] = md;
        }
      }
      for (let b = 0; b < LEN_CANDIDATES.length; b++) {
        const L = LEN_CANDIDATES[b];
        if (L <= 16 || L > maxL) continue;
        const c = base + dc + lenCostPart[L];
        if (c < dp[i + L]) {
          dp[i + L] = c;
          choice[i + L] = L;
          distAt[i + L] = md;
        }
      }
      if (maxL > 16) {
        const c = base + dc + lenCostPart[maxL];
        if (c < dp[i + maxL]) {
          dp[i + maxL] = c;
          choice[i + maxL] = maxL;
          distAt[i + maxL] = md;
        }
      }
    }
  }
  const lits = [];
  const dists = [];
  let j = size;
  while (j > 0) {
    const L = choice[j];
    if (L === 1) {
      lits.push(data[start + j - 1]);
      dists.push(0);
      j -= 1;
    } else {
      lits.push(L);
      dists.push(distAt[j]);
      j -= L;
    }
  }
  lits.reverse();
  dists.reverse();
  return { lits, dists };
}

// ---- Emitting one DEFLATE block (fixed or dynamic Huffman, whichever is smaller) ----

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode a sequence of code lengths into code-length-code tokens.
function rleCodeLengths(seq) {
  const tokens = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        tokens.push({ sym: 18, extra: take - 11, ebits: 7 });
        r -= take;
      }
      if (r >= 3) {
        tokens.push({ sym: 17, extra: r - 3, ebits: 3 });
        r = 0;
      }
      while (r-- > 0) tokens.push({ sym: 0, extra: 0, ebits: 0 });
    } else {
      tokens.push({ sym: v, extra: 0, ebits: 0 });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        tokens.push({ sym: 16, extra: take - 3, ebits: 2 });
        r -= take;
      }
      while (r-- > 0) tokens.push({ sym: v, extra: 0, ebits: 0 });
    }
    i += run;
  }
  return tokens;
}

function emitBlock(bw, lits, dists, isFinal) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < lits.length; i++) {
    const v = lits[i];
    const d = dists[i];
    if (d === 0) litFreq[v]++;
    else {
      litFreq[lenSymOf(v)]++;
      distFreq[distSymOf(d)]++;
    }
  }
  litFreq[256]++;
  // Cost in bits with fixed Huffman codes.
  let fixedBits = 3;
  for (let i = 0; i < lits.length; i++) {
    const v = lits[i];
    const d = dists[i];
    if (d === 0) {
      fixedBits += FIXED_LIT_LEN[v];
    } else {
      const ls = lenSymOf(v);
      fixedBits += FIXED_LIT_LEN[ls] + LEN_EXTRA[ls - 257] + 5 + DIST_EXTRA[distSymOf(d)];
    }
  }
  fixedBits += FIXED_LIT_LEN[256];
  // Dynamic Huffman lengths.
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const tokens = rleCodeLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const t of tokens) clFreq[t.sym]++;
  const clLen = huffLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const t of tokens) dynBits += clLen[t.sym] + t.ebits;
  for (let i = 0; i < lits.length; i++) {
    const v = lits[i];
    const d = dists[i];
    if (d === 0) {
      dynBits += litLen[v];
    } else {
      const ls = lenSymOf(v);
      dynBits += litLen[ls] + LEN_EXTRA[ls - 257] + distLen[distSymOf(d)] + DIST_EXTRA[distSymOf(d)];
    }
  }
  dynBits += litLen[256];
  if (fixedBits <= dynBits) {
    bw.bits(isFinal ? 1 : 0, 1);
    bw.bits(1, 2);
    for (let i = 0; i < lits.length; i++) {
      const v = lits[i];
      const d = dists[i];
      if (d === 0) {
        bw.code(FIXED_LIT_CODE[v], FIXED_LIT_LEN[v]);
      } else {
        const ls = lenSymOf(v);
        bw.code(FIXED_LIT_CODE[ls], FIXED_LIT_LEN[ls]);
        if (LEN_EXTRA[ls - 257] > 0) bw.bits(v - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
        const ds = distSymOf(d);
        bw.code(FIXED_DIST_CODE[ds], 5);
        if (DIST_EXTRA[ds] > 0) bw.bits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.code(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
    return;
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(clLen);
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2);
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clLen[CL_ORDER[i]], 3);
  for (const t of tokens) {
    bw.code(clCode[t.sym], clLen[t.sym]);
    if (t.ebits > 0) bw.bits(t.extra, t.ebits);
  }
  for (let i = 0; i < lits.length; i++) {
    const v = lits[i];
    const d = dists[i];
    if (d === 0) {
      bw.code(litCode[v], litLen[v]);
    } else {
      const ls = lenSymOf(v);
      bw.code(litCode[ls], litLen[ls]);
      if (LEN_EXTRA[ls - 257] > 0) bw.bits(v - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = distSymOf(d);
      bw.code(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.bits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.code(litCode[256], litLen[256]);
}

// ---- Top-level optimal DEFLATE: returns a zlib stream ----

function deflateOptimal(data) {
  const BLOCK = 262144;
  const MAX_CHAIN = 128;
  const { matchLen, matchDist } = findMatches(data, MAX_CHAIN);
  const bw = new BitWriter(data.length + 1024);
  bw.bits(0x78, 8);
  bw.bits(0xda, 8);
  const nBlocks = Math.ceil(data.length / BLOCK);
  for (let b = 0; b < nBlocks; b++) {
    const start = b * BLOCK;
    const end = Math.min(data.length, start + BLOCK);
    const isFinal = b === nBlocks - 1;
    let litCost = FIXED_LIT_COST;
    let distCost = FIXED_DIST_COST;
    const lenCostPart = new Float64Array(259);
    const rebuild = (lc) => {
      for (let L = 3; L <= 258; L++) {
        const ls = lenSymOf(L);
        lenCostPart[L] = (lc === FIXED_LIT_COST ? FIXED_LEN_COST[ls - 257] : lc[ls]) + LEN_EXTRA[ls - 257];
      }
    };
    rebuild(FIXED_LIT_COST);
    let parsed = null;
    // Two passes: parse with fixed costs, then re-parse once with the costs implied by
    // the first parse's symbol frequencies (one refinement step; a fixed amount of work).
    for (let it = 0; it <= 1; it++) {
      parsed = parseBlock(data, start, end, matchLen, matchDist, litCost, lenCostPart, distCost);
      if (it === 1) break;
      const litFreq = new Uint32Array(288);
      const distFreq = new Uint32Array(30);
      for (let i = 0; i < parsed.lits.length; i++) {
        const v = parsed.lits[i];
        const d = parsed.dists[i];
        if (d === 0) litFreq[v]++;
        else {
          litFreq[lenSymOf(v)]++;
          distFreq[distSymOf(d)]++;
        }
      }
      litFreq[256]++;
      const ll = huffLengths(litFreq, 15);
      const dl = huffLengths(distFreq, 15);
      litCost = new Float64Array(288);
      for (let s = 0; s < 288; s++) litCost[s] = ll[s] === 0 ? 15 : ll[s];
      distCost = new Float64Array(30);
      for (let s = 0; s < 30; s++) distCost[s] = dl[s] === 0 ? 15 : dl[s];
      rebuild(litCost);
    }
    emitBlock(bw, parsed.lits, parsed.dists, isFinal);
  }
  bw.align();
  const body = bw.bytes();
  const ad = adler32(data);
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  out[body.length] = (ad >>> 24) & 0xff;
  out[body.length + 1] = (ad >>> 16) & 0xff;
  out[body.length + 2] = (ad >>> 8) & 0xff;
  out[body.length + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// PNG writing
// ---------------------------------------------------------------------------

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  out[0] = (data.length >>> 24) & 0xff;
  out[1] = (data.length >>> 16) & 0xff;
  out[2] = (data.length >>> 8) & 0xff;
  out[3] = data.length & 0xff;
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out[8 + data.length] = (crc >>> 24) & 0xff;
  out[8 + data.length + 1] = (crc >>> 16) & 0xff;
  out[8 + data.length + 2] = (crc >>> 8) & 0xff;
  out[8 + data.length + 3] = crc & 0xff;
  return out;
}

function writePng(width, height, form, zlibStream) {
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

// Encode one image: pick the best (form, filter) by zlib level 6, then re-encode with
// the optimal DEFLATE and keep whichever of it or zlib level 9 is smaller (both are
// validated by re-inflating, so an invalid stream can never be shipped).
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const size = deflateSync(data, { level: 6, memLevel: 8 }).length + chunks;
      if (best === null || size < best.size) best = { form, data, size };
    }
  }
  const zlib9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  let stream = zlib9;
  try {
    const optimal = deflateOptimal(best.data);
    const roundtrip = inflateSync(optimal);
    if (roundtrip.length === best.data.length && Buffer.compare(Buffer.from(roundtrip), Buffer.from(best.data)) === 0 && optimal.length < zlib9.length) {
      stream = optimal;
    }
  } catch (e) {
    // Fall through to zlib level 9.
  }
  return writePng(width, height, best.form, stream);
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? process.env.PNG_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? process.env.PNG_OUTPUT_DIR ?? '/output';
  for (const id of IDS) {
    const buf = readFileSync(`${inputDir}/${id}/image.png`);
    const { width, height, rgba } = decodePng(buf);
    const png = encodeImage(rgba, width, height);
    mkdirSync(`${outputDir}/${id}`, { recursive: true });
    writeFileSync(`${outputDir}/${id}/image.png`, png);
  }
}

main();
