'use strict';
// Converts one decoded frame to HEIC (+ optional AVIF) and an SDR preview PNG.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const hdr = require('./hdr');

const ROOT = path.resolve(__dirname, '..');
const HDRENC = path.join(ROOT, 'bin', 'hdrenc');
const HDRENC_SRC = path.join(ROOT, 'swift', 'hdrenc.swift');

/** Build the Swift helper if it is missing or older than its source. */
function ensureHelper() {
  const fresh = fs.existsSync(HDRENC) && fs.statSync(HDRENC).mtimeMs >= fs.statSync(HDRENC_SRC).mtimeMs;
  if (fresh) return HDRENC;
  fs.mkdirSync(path.dirname(HDRENC), { recursive: true });
  execFileSync('swiftc', ['-O', HDRENC_SRC, '-o', HDRENC], { stdio: 'inherit' });
  return HDRENC;
}

function hasAvifenc() {
  try { execFileSync('avifenc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function probe(file, points = []) {
  const out = execFileSync(ensureHelper(), ['probe', file, ...points.map(([x, y]) => `${x},${y}`)]);
  return JSON.parse(out.toString());
}

/**
 * frame: from hdr.toFrame: { kind: 'scrgb', scrgb } (linear scRGB RGB) or
 *        { kind: 'pq2020', pq } (Rec.2020 PQ code values 0..1, RGB).
 * Returns stats and written paths.
 */
function convertFrame(frame, outBase, opts = {}) {
  const { avif = false, png = false, maxNits = null, blackPoint = 0, quality = 0.9, avifQuality = 90 } = opts;
  const { width: w, height: h } = frame;
  const sig = hdr.frameToSignal(frame, { maxNits, blackPoint });
  const written = {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-convert-'));
  try {
    // HEIC via Core Image (float RGBA PQ in, 10-bit Rec.2100 PQ out).
    const raw = path.join(tmp, 'frame.f32');
    fs.writeFileSync(raw, Buffer.from(sig.pq.buffer, sig.pq.byteOffset, sig.pq.byteLength));
    written.heic = `${outBase}.heic`;
    execFileSync(ensureHelper(), ['encode', raw, String(w), String(h), written.heic, String(quality)],
      { stdio: ['ignore', 'ignore', 'pipe'] });

    if (avif) {
      const pq16 = path.join(tmp, 'frame-pq16.png');
      fs.writeFileSync(pq16, hdr.pqPNG16(w, h, sig.pq));
      written.avif = `${outBase}.avif`;
      const clli = `${Math.min(65535, Math.round(sig.maxCLL))},${Math.min(65535, Math.round(sig.maxFALL))}`;
      execFileSync('avifenc', [
        '-d', '10', '-y', '444', '-r', 'full', '--cicp', '9/16/9', '--clli', clli,
        '-q', String(avifQuality), '--ignore-icc', pq16, written.avif,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
    }

    if (png) {
      written.preview = `${outBase}-sdr-preview.png`;
      fs.writeFileSync(written.preview, hdr.encodePNG(w, h, hdr.sdrPreview(w, h, sig.nits), 8,
        [['sRGB', Buffer.from([0])]]));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Quick self-check of the main output.
  const info = probe(written.heic);
  if (info.width !== w || info.height !== h) throw new Error(`HEIC size ${info.width}x${info.height} != ${w}x${h}`);
  if (!info.isPQ) throw new Error(`HEIC is not tagged PQ (color space: ${info.colorSpace})`);

  return { written, blackPoint: sig.blackPoint, maxCLL: sig.maxCLL, maxFALL: sig.maxFALL, pq: sig.pq, nits: sig.nits, heicInfo: info };
}

module.exports = { convertFrame, ensureHelper, hasAvifenc, probe };
