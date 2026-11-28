// png-squeeze: lossless PNG re-encoder that shrinks 1280x720 RGBA screenshots.
//
// Method, per instance (all choices are functions of the pixels alone, so the
// two graded executions agree byte for byte, and the work is bounded by the
// image size, never by a clock):
//   1. Decode the stored input PNG to RGBA pixels.
//   2. Build the candidate forms that hold the image exactly:
//      - a palette (type 3) when it has at most 256 colours, entries ordered
//        two ways (transparent entries first, then by count; or by
//        luminance), with a short tRNS;
//      - grey (0), grey+alpha (4), RGB (2) or RGBA (6) by whether every
//        pixel is grey and whether alpha is opaque — including the tRNS-key
//        form: when every non-opaque pixel is fully transparent in one
//        colour no opaque pixel uses, that colour is keyed by tRNS and the
//        alpha channel is dropped.
//   3. Screen every (form, filter choice) pair with a real zlib run at
//      level 6: filter choices are each fixed filter 0 and 4, per-row
//      minimum-sum (the PNG spec's heuristic), and per-row fewest distinct
//      byte pairs; palette forms are screened unfiltered and by minimum
//      sum. The best two streams are re-deflated at level 9 and the
//      smallest file wins, PLTE and tRNS chunk bytes counted.
//   4. The PNG is written with only IHDR, PLTE, tRNS, IDAT, IEND chunks.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ------------------------------------------------------------------ CRC32
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ------------------------------------------------------------------ decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode a PNG (bit depth 8, non-interlaced, any colour type) to RGBA bytes. */
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows = new Uint8Array(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    for (let i = 0; i < stride; i++) {
      const v = raw[rp++];
      const left = i >= channels ? rows[rowOff + i - channels] : 0;
      const up = y > 0 ? rows[upOff + i] : 0;
      const upLeft = y > 0 && i >= channels ? rows[upOff + i - channels] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = (v + left) & 0xff;
      else if (filter === 2) out = (v + up) & 0xff;
      else if (filter === 3) out = (v + ((left + up) >> 1)) & 0xff;
      else out = (v + paeth(left, up, upLeft)) & 0xff;
      rows[rowOff + i] = out;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colourType === 6) {
      rgba[p] = rows[i * 4];
      rgba[p + 1] = rows[i * 4 + 1];
      rgba[p + 2] = rows[i * 4 + 2];
      rgba[p + 3] = rows[i * 4 + 3];
    } else if (colourType === 2) {
      rgba[p] = rows[i * 3];
      rgba[p + 1] = rows[i * 3 + 1];
      rgba[p + 2] = rows[i * 3 + 2];
      rgba[p + 3] = 255;
    } else if (colourType === 4) {
      rgba[p] = rgba[p + 1] = rgba[p + 2] = rows[i * 2];
      rgba[p + 3] = rows[i * 2 + 1];
    } else if (colourType === 0) {
      rgba[p] = rgba[p + 1] = rgba[p + 2] = rows[i];
      rgba[p + 3] = 255;
    } else {
      const idx = rows[i];
      rgba[p] = palette[idx * 3];
      rgba[p + 1] = palette[idx * 3 + 1];
      rgba[p + 2] = palette[idx * 3 + 2];
      rgba[p + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------------ filters
/** One row filtered with the given filter type (bpp = bytes per pixel of the format), written into out. */
function filterRow(filter, row, prev, bpp, out) {
  const n = row.length;
  if (filter === 0) {
    out.set(row);
  } else if (filter === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  } else if (filter === 2) {
    if (prev === null) out.set(row);
    else for (let i = 0; i < n; i++) out[i] = (row[i] - prev[i]) & 0xff;
  } else if (filter === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = (row[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      out[i] = (row[i] - paeth(left, up, upLeft)) & 0xff;
    }
  }
}

function signedSum(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The filtered scanline stream of `samples` under one choice: a fixed filter
 * number, 'minsum' (per-row minimum signed sum) or 'pairs' (per-row fewest
 * distinct neighbouring byte pairs). The lower filter type wins a tie.
 */
function filteredStream(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, row, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    stamp++;
    for (let t = 0; t < 5; t++) {
      filterRow(t, row, prev, bpp, trials[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trials[t]);
      } else {
        cost = 0;
        const tr = trials[t];
        for (let i = 1; i < stride; i++) {
          const pair = (tr[i - 1] << 8) | tr[i];
          if (seen[pair] !== stamp + t * 100000) {
            seen[pair] = stamp + t * 100000;
            cost++;
          }
        }
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out[at] = type;
    out.set(trials[type], at + 1);
  }
  return out;
}

/**
 * The brute-force filtered stream: each row's filter is the one whose trial
 * row deflates smallest against the 32 KiB of stream written before it
 * (zlib level 4 with that dictionary), the reference screen's own method.
 */
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  const rowBuf = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    const before = out.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    let bestRow = null;
    for (let t = 0; t < 5; t++) {
      filterRow(t, row, prev, bpp, rowBuf);
      trial[0] = t;
      trial.set(rowBuf, 1);
      const z = before.length === 0
        ? deflateSync(trial, { level: 4, memLevel: 9 })
        : deflateSync(trial, { level: 4, memLevel: 9, dictionary: Buffer.from(before) });
      if (z.length < best) {
        best = z.length;
        type = t;
        bestRow = Uint8Array.from(rowBuf);
      }
    }
    out[at] = type;
    out.set(bestRow, at + 1);
  }
  return out;
}

// ------------------------------------------------------------------ forms
/** What the image holds: opaque?, grey?, and its colours with counts when at most 256. */
function analyse(rgba) {
  const px = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, p = 0; i < px; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const a = rgba[p + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  return { opaque, grey, counts: many ? null : counts };
}

/** The one fully transparent colour value keyable by tRNS, or -1 (grey: the grey value; else r<<16|g<<8|b). */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let p = 0; p < rgba.length; p += 4) {
    const a = rgba[p + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[p] : (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let p = 0; p < rgba.length; p += 4) {
    if (rgba[p + 3] !== 255) continue;
    const v = grey ? rgba[p] : (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    if (v === key) return -1;
  }
  return key;
}

/** A palette form: transparent entries first (by alpha), then by count or by luminance. */
function paletteForm(rgba, counts, order) {
  const entries = [...counts.entries()].map(([key, count]) => ({
    key,
    count,
    r: (key >>> 24) & 0xff,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
  }));
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') {
      const d = 299 * x.r + 587 * x.g + 114 * x.b - (299 * y.r + 587 * y.g + 114 * y.b);
      return d !== 0 ? d : x.key - y.key;
    }
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((e, i) => [e.key, i]));
  const plte = Buffer.alloc(entries.length * 3);
  let transparent = 0;
  entries.forEach((e, i) => {
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Buffer.from(entries.slice(0, transparent).map((e) => e.a));
  const px = rgba.length >>> 2;
  const indices = new Uint8Array(px);
  for (let i = 0, p = 0; i < px; i++, p += 4) {
    const key = ((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    choices: order === 'count' ? [0] : [0, 'minsum', 'brute'],
  };
}

/** The channel form (grey / grey+alpha / RGB / RGBA, with the tRNS key when one applies). */
function channelForm(rgba, grey, opaque) {
  const key = opaque ? -1 : transparentKey(rgba, grey);
  const px = rgba.length >>> 2;
  let colourType;
  let bpp;
  let trns = null;
  if (grey) {
    if (opaque || key !== -1) {
      colourType = 0;
      bpp = 1;
      if (key !== -1) trns = Buffer.from([0, key]);
    } else {
      colourType = 4;
      bpp = 2;
    }
  } else if (opaque || key !== -1) {
    colourType = 2;
    bpp = 3;
    if (key !== -1) trns = Buffer.from([0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff]);
  } else {
    colourType = 6;
    bpp = 4;
  }
  let samples;
  if (colourType === 6) {
    samples = rgba;
  } else {
    samples = new Uint8Array(px * bpp);
    for (let i = 0, p = 0, q = 0; i < px; i++, p += 4, q += bpp) {
      samples[q] = rgba[p];
      if (bpp >= 2 && colourType === 4) samples[q + 1] = rgba[p + 3];
      else if (bpp === 3) {
        samples[q + 1] = rgba[p + 1];
        samples[q + 2] = rgba[p + 2];
      }
    }
  }
  return { colourType, bpp, samples, plte: null, trns, choices: [0, 4, 'minsum', 'pairs', 'brute'] };
}

// ------------------------------------------------------------------ encode
function pngOf(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function squeeze(rgba, width, height) {
  const { opaque, grey, counts } = analyse(rgba);
  const forms = [];
  if (counts !== null) {
    forms.push(paletteForm(rgba, counts, 'count'));
    forms.push(paletteForm(rgba, counts, 'luminance'));
    if (!grey) return finishSqueeze(width, height, forms);
  }
  forms.push(channelForm(rgba, grey, opaque));
  return finishSqueeze(width, height, forms);
}

/** Screen all (form, choice) pairs at zlib level 6; the best two streams are re-deflated at level 9 (default and Z_FILTERED strategies); smallest file wins. */
function finishSqueeze(width, height, forms) {
  const screened = [];
  for (const form of forms) {
    const chunkBytes = (form.plte !== null ? 12 + form.plte.length : 0) + (form.trns !== null ? 12 + form.trns.length : 0);
    for (const choice of form.choices) {
      const stream = choice === 'brute'
        ? filteredBrute(form.samples, width, height, form.bpp)
        : filteredStream(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(stream, { level: 6, memLevel: 8 });
      screened.push({ form, stream, bytes: z.length + chunkBytes });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  for (const cand of screened.slice(0, 2)) {
    for (const strategy of [undefined, 1]) {
      const opts = { level: 9, memLevel: 9 };
      if (strategy !== undefined) opts.strategy = strategy;
      const z = deflateSync(cand.stream, opts);
      const png = pngOf(width, height, cand.form, z);
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

// ------------------------------------------------------------------ driver
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(readFileSync(join(I, id, 'image.png')));
  const png = squeeze(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
