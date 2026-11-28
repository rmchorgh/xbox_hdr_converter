'use strict';
// Pixel math for hdr-convert: JPEG XR pixel formats -> linear light ->
// Rec.2020 + PQ (SMPTE ST 2084), plus small PNG writer helpers.

const zlib = require('zlib');

// ---------- JPEG XR pixel interpretation ----------

const halfTable = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    if (e === 0) t[h] = s * m * 2 ** -24;
    else if (e === 31) t[h] = m ? NaN : s * Infinity;
    else t[h] = s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

// Linear scRGB formats (Rec.709 primaries, linear, 1.0 = 80 nits) as defined
// for JPEG XR / WIC. bitDepth strings come from the jpegxr package.
const SCRGB_FORMATS = {
  '32Float': { bytes: 4, read: (dv, o) => dv.getFloat32(o, true) },
  '16Float': { bytes: 2, read: (dv, o) => halfTable[dv.getUint16(o, true)] },
  '16Fixed': { bytes: 2, read: (dv, o) => dv.getInt16(o, true) / 8192 }, // s2.13
  '32Fixed': { bytes: 4, read: (dv, o) => dv.getInt32(o, true) / 16777216 }, // s7.24
};

function describeFormat(pi) {
  return `${pi.colorFormat} ${pi.bitDepth}, ${pi.channels} channel(s), ${pi.bitsPerPixel} bpp` +
    `${pi.hasAlpha ? ', alpha' : ''}${pi.premultipledAlpha || pi.premultipliedAlpha ? ' (premultiplied)' : ''}` +
    `${pi.bgr ? ', BGR order' : ''}`;
}

/**
 * Turn a jpegxr decode result into linear scRGB floats (RGB, 3 per pixel).
 * Throws with the format name for anything that is not a known HDR format.
 */
function toLinearScRGB(img) {
  const pi = img.pixelInfo;
  const fmt = SCRGB_FORMATS[pi.bitDepth];
  if (pi.colorFormat !== 'RGB' || !fmt) {
    throw new Error(`unsupported JPEG XR pixel format: ${describeFormat(pi)}. ` +
      'Only linear scRGB float/fixed-point formats are supported; integer formats carry no ' +
      'HDR transfer information in JPEG XR, so they are refused rather than guessed.');
  }
  const pixelBytes = pi.bitsPerPixel / 8;
  const used = pi.channels * fmt.bytes;
  if (!Number.isInteger(pixelBytes) || used > pixelBytes || pi.channels < 3) {
    throw new Error(`inconsistent pixel layout: ${describeFormat(pi)}`);
  }
  const { width: w, height: h } = img;
  const bytes = img.bytes;
  if (bytes.length < w * h * pixelBytes) {
    throw new Error(`decoded buffer too small (${bytes.length} < ${w * h * pixelBytes})`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(w * h * 3);
  const premul = !!(pi.premultipledAlpha || pi.premultipliedAlpha) && pi.hasAlpha;
  const [ri, bi] = pi.bgr ? [2, 0] : [0, 2];
  for (let p = 0, o = 0; p < w * h; p++, o += pixelBytes) {
    let r = fmt.read(dv, o + ri * fmt.bytes);
    let g = fmt.read(dv, o + fmt.bytes);
    let b = fmt.read(dv, o + bi * fmt.bytes);
    if (premul) {
      const a = fmt.read(dv, o + 3 * fmt.bytes);
      if (a > 0) { r /= a; g /= a; b /= a; }
    }
    out[p * 3] = Number.isFinite(r) ? r : 0;
    out[p * 3 + 1] = Number.isFinite(g) ? g : 0;
    out[p * 3 + 2] = Number.isFinite(b) ? b : 0;
  }
  return { kind: 'scrgb', width: w, height: h, scrgb: out, format: describeFormat(pi) };
}

/**
 * 32bpp RGB101010 integer (what Xbox writes). The decoded words hold B in
 * bits 0-9, G in 10-19, R in 20-29 (confirmed against the console's own
 * rendering of a real capture; the inverse is assumed when the BGR flag is
 * set). JPEG XR has
 * no transfer tag, so this is only accepted when the embedded ICC profile
 * says Rec.2020 + ST 2084 (see jxrmeta.analyzeIcc); the values are then PQ
 * code values and are passed through unchanged.
 */
function fromRGB101010PQ(img) {
  const { width: w, height: h } = img;
  const dv = new DataView(img.bytes.buffer, img.bytes.byteOffset, img.bytes.byteLength);
  if (img.bytes.length < w * h * 4) throw new Error('decoded buffer too small');
  const out = new Float32Array(w * h * 3);
  const [rs, bs] = img.pixelInfo.bgr ? [0, 20] : [20, 0];
  for (let p = 0; p < w * h; p++) {
    const v = dv.getUint32(p * 4, true);
    out[p * 3] = ((v >>> rs) & 1023) / 1023;
    out[p * 3 + 1] = ((v >>> 10) & 1023) / 1023;
    out[p * 3 + 2] = ((v >>> bs) & 1023) / 1023;
  }
  return { kind: 'pq2020', width: w, height: h, pq: out, format: describeFormat(img.pixelInfo) };
}

/**
 * Pick the interpretation for a decoded image. `icc` is the result of
 * jxrmeta.analyzeIcc on the source file bytes.
 */
function toFrame(img, icc = {}) {
  const pi = img.pixelInfo;
  if (pi.colorFormat === 'RGB' && pi.bitDepth === '10' && pi.bitsPerPixel === 32 && pi.channels === 3) {
    if (!icc.pq) {
      throw new Error(`unsupported JPEG XR pixel format: ${describeFormat(pi)} without a Rec.2020 ST 2084 ICC profile ` +
        `(embedded profile: ${icc.description ? `"${icc.description}", primaries ${icc.primaries}` : 'none'}). ` +
        'Refusing to guess the transfer function.');
    }
    const f = fromRGB101010PQ(img);
    f.format += `, ICC "${icc.description}" (Rec.2020 PQ)`;
    return f;
  }
  return toLinearScRGB(img);
}

// ---------- Color math ----------

const SCRGB_NITS = 80;
// BT.709 -> BT.2020 linear RGB (ITU-R BT.2087).
const M709_2020 = [
  0.6274039, 0.3292830, 0.0433131,
  0.0690973, 0.9195404, 0.0113623,
  0.0163914, 0.0880133, 0.8955953,
];

const PQ = { m1: 2610 / 16384, m2: 2523 / 4096 * 128, c1: 3424 / 4096, c2: 2413 / 4096 * 32, c3: 2392 / 4096 * 32 };

/** ST 2084 inverse EOTF: absolute nits -> PQ signal 0..1. */
function pqEncode(nits) {
  const y = Math.min(Math.max(nits / 10000, 0), 1);
  const ym = Math.pow(y, PQ.m1);
  return Math.pow((PQ.c1 + PQ.c2 * ym) / (1 + PQ.c3 * ym), PQ.m2);
}

/** ST 2084 EOTF: PQ signal 0..1 -> absolute nits. */
function pqDecode(e) {
  const ep = Math.pow(Math.min(Math.max(e, 0), 1), 1 / PQ.m2);
  return 10000 * Math.pow(Math.max(ep - PQ.c1, 0) / (PQ.c2 - PQ.c3 * ep), 1 / PQ.m1);
}

/** scRGB linear -> Rec.2020 absolute nits (RGB), negatives clamped to 0. */
function scrgbToNits2020(frame) {
  const n = frame.width * frame.height;
  const src = frame.scrgb;
  const nits = new Float32Array(n * 3);
  const m = M709_2020;
  for (let p = 0; p < n; p++) {
    const r = src[p * 3] * SCRGB_NITS, g = src[p * 3 + 1] * SCRGB_NITS, b = src[p * 3 + 2] * SCRGB_NITS;
    nits[p * 3] = Math.max(m[0] * r + m[1] * g + m[2] * b, 0);
    nits[p * 3 + 1] = Math.max(m[3] * r + m[4] * g + m[5] * b, 0);
    nits[p * 3 + 2] = Math.max(m[6] * r + m[7] * g + m[8] * b, 0);
  }
  return nits;
}

/** Rec.2020 PQ code values (0..1) -> absolute nits. */
function pq2020ToNits(frame) {
  const src = frame.pq;
  const nits = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) nits[i] = pqDecode(src[i]);
  return nits;
}

/**
 * Black point to remove, in nits: 0.1th percentile of each pixel's darkest
 * channel (so a few stray black pixels don't pin it to 0).
 */
function autoBlackPoint(nits, percentile = 0.001) {
  const hist = new Uint32Array(4096);
  const n = nits.length / 3;
  for (let p = 0; p < n; p++) {
    const mn = Math.min(nits[p * 3], nits[p * 3 + 1], nits[p * 3 + 2]);
    hist[Math.min(4095, Math.floor(pqEncode(mn) * 4095))]++;
  }
  let acc = 0;
  for (let i = 0; i < 4096; i++) { acc += hist[i]; if (acc >= percentile * n) return pqDecode(i / 4095); }
  return 0;
}

/**
 * Nits -> final PQ signal. Steps, in order:
 *  1. black point: L' = max(0, L - B) * 10000 / (10000 - B), per channel in
 *     linear light (removes a constant veil; 10,000 nits stays 10,000 and a
 *     2000-nit highlight moves down by ~B)
 *  2. --max-nits hard limit
 *  3. MaxCLL / MaxFALL, ST 2084 encode
 * With blackPoint 0 and no limit, PQ input is passed through unchanged.
 */
function finalizeSignal(nitsIn, srcPQ, { maxNits = null, blackPoint = 0 } = {}) {
  const n = nitsIn.length / 3;
  const pq = new Float32Array(n * 4);
  const nits = new Float32Array(n * 3);
  const limit = maxNits && maxNits > 0 ? Math.min(maxNits, 10000) : 10000;
  const B = Math.min(Math.max(blackPoint || 0, 0), 9999);
  const k = 10000 / (10000 - B);
  const passthrough = srcPQ && B === 0 && limit === 10000;
  let maxCLL = 0, sumMax = 0;
  for (let p = 0; p < n; p++) {
    let mx = 0;
    for (let c = 0; c < 3; c++) {
      let L = nitsIn[p * 3 + c];
      if (B > 0) L = Math.max(L - B, 0) * k;
      if (L > limit) L = limit;
      nits[p * 3 + c] = L;
      pq[p * 4 + c] = passthrough ? srcPQ[p * 3 + c] : pqEncode(L);
      if (L > mx) mx = L;
    }
    pq[p * 4 + 3] = 1;
    if (mx > maxCLL) maxCLL = mx;
    sumMax += mx;
  }
  return { pq, nits, maxCLL, maxFALL: n ? sumMax / n : 0 };
}

/**
 * Frame (scrgb or pq2020) -> PQ signal + stats.
 * opts.blackPoint: nits to remove, or 'auto'. The value used is returned.
 */
function frameToSignal(frame, opts = {}) {
  const isPQ = frame.kind === 'pq2020';
  const nits = isPQ ? pq2020ToNits(frame) : scrgbToNits2020(frame);
  const blackPoint = opts.blackPoint === 'auto' ? autoBlackPoint(nits) : Number(opts.blackPoint || 0);
  const sig = finalizeSignal(nits, isPQ ? frame.pq : null, { ...opts, blackPoint });
  sig.blackPoint = blackPoint;
  return sig;
}

/** Back-compat helpers used by tests. */
const scrgbToPQ2020 = (frame, opts) => frameToSignal(frame, { blackPoint: 0, ...opts });
const pq2020ToSignal = (frame, opts) => frameToSignal(frame, { blackPoint: 0, ...opts });

// ---------- SDR preview tone map ----------

const M2020_709 = [
  1.6604910, -0.5876411, -0.0728499,
  -0.1245505, 1.1328999, -0.0083494,
  -0.0181508, -0.1005789, 1.1187297,
];

function srgbOETF(x) {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

/**
 * Simple preview: Rec.2020 nits -> Rec.709, luminance Reinhard (extended,
 * 203-nit reference white maps to ~0.8, highlights roll off to white at
 * whiteNits), sRGB OETF, 8 bit. Not colorimetrically exact; preview only.
 */
function sdrPreview(width, height, nits2020, { refWhite = 203, whiteNits = 2000 } = {}) {
  const n = width * height;
  const out = Buffer.alloc(n * 3);
  const lw = whiteNits / refWhite;
  const m = M2020_709;
  for (let p = 0; p < n; p++) {
    const R = nits2020[p * 3] / refWhite, G = nits2020[p * 3 + 1] / refWhite, B = nits2020[p * 3 + 2] / refWhite;
    let r = Math.max(m[0] * R + m[1] * G + m[2] * B, 0);
    let g = Math.max(m[3] * R + m[4] * G + m[5] * B, 0);
    let b = Math.max(m[6] * R + m[7] * G + m[8] * B, 0);
    const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (L > 0) {
      const Ld = (L * (1 + L / (lw * lw))) / (1 + L);
      const s = Ld / L;
      r *= s; g *= s; b *= s;
    }
    out[p * 3] = Math.round(Math.min(srgbOETF(Math.min(r, 1)), 1) * 255);
    out[p * 3 + 1] = Math.round(Math.min(srgbOETF(Math.min(g, 1)), 1) * 255);
    out[p * 3 + 2] = Math.round(Math.min(srgbOETF(Math.min(b, 1)), 1) * 255);
  }
  return out;
}

// ---------- PNG writer ----------

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/**
 * Encode an RGB PNG. `pixels` is a Buffer of 8-bit RGB (bitDepth 8) or a
 * Uint16Array of RGB samples (bitDepth 16). `extraChunks` = [[type, Buffer]].
 */
function encodePNG(width, height, pixels, bitDepth, extraChunks = []) {
  const bpp = bitDepth === 16 ? 6 : 3;
  const raw = Buffer.alloc((width * bpp + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * bpp + 1);
    raw[row] = 0; // filter: none
    if (bitDepth === 16) {
      for (let i = 0; i < width * 3; i++) raw.writeUInt16BE(pixels[y * width * 3 + i], row + 1 + i * 2);
    } else {
      pixels.copy(raw, row + 1, y * width * 3, (y + 1) * width * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...extraChunks.map(([t, d]) => chunk(t, d)),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 16-bit PQ PNG with a cICP chunk (BT.2020 / PQ / RGB, full range). */
function pqPNG16(width, height, pqRGBA) {
  const n = width * height;
  const px = new Uint16Array(n * 3);
  for (let p = 0; p < n; p++) {
    px[p * 3] = Math.round(pqRGBA[p * 4] * 65535);
    px[p * 3 + 1] = Math.round(pqRGBA[p * 4 + 1] * 65535);
    px[p * 3 + 2] = Math.round(pqRGBA[p * 4 + 2] * 65535);
  }
  return encodePNG(width, height, px, 16, [['cICP', Buffer.from([9, 16, 0, 1])]]);
}

module.exports = {
  toLinearScRGB, toFrame, fromRGB101010PQ, scrgbToPQ2020, pq2020ToSignal, frameToSignal, autoBlackPoint, pqEncode, pqDecode, sdrPreview, encodePNG, pqPNG16,
  describeFormat, M709_2020, SCRGB_NITS, halfTable,
};
