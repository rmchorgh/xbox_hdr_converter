'use strict';
// Synthetic end-to-end test: builds fake jpegxr decode results in each
// supported pixel format, converts them, decodes the HEIC/AVIF again and
// compares PQ values at sample points (including bright highlights).
//
//   node test/synthetic.js [outDir]

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const hdr = require('../src/hdr');
const { convertFrame, probe, hasAvifenc } = require('../src/convert');

const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'out', 'synthetic'));
fs.mkdirSync(outDir, { recursive: true });
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };

// --- 1. PQ curve reference values (ST 2084) ---
for (const [nits, want] of [[0, 0], [100, 0.5081], [203, 0.5807], [1000, 0.7518], [4000, 0.9026], [10000, 1]]) {
  const got = hdr.pqEncode(nits);
  check(Math.abs(got - want) < 5e-4, `PQ(${nits} nits) = ${got.toFixed(4)} (expect ${want})`);
  check(Math.abs(hdr.pqDecode(got) - nits) < 1e-6 * Math.max(nits, 1) + 1e-6, `PQ^-1 round trip at ${nits} nits`);
}
// White point preserved by 709->2020 matrix (rows sum to 1).
const m = hdr.M709_2020;
check([0, 3, 6].every((i) => Math.abs(m[i] + m[i + 1] + m[i + 2] - 1) < 1e-6), 'BT.709->BT.2020 matrix preserves white');

// --- 2. Synthetic scene in linear scRGB (1.0 = 80 nits) ---
const W = 640, H = 360;
function scene(x, y) {
  const u = x / (W - 1), v = y / (H - 1);
  // sky: ~150-300 nits blue gradient; ground: ~40-120 nits warm
  let r, g, b;
  if (v < 0.6) { const k = 1 - v / 0.6; r = 1.2 + 1.0 * k; g = 1.8 + 1.2 * k; b = 2.6 + 1.4 * k; }
  else { const k = (v - 0.6) / 0.4; r = 1.4 - 0.8 * k; g = 1.0 - 0.6 * k; b = 0.5 - 0.3 * k; }
  // sun: 4000-nit core with 1000-nit halo
  const d = Math.hypot(x - W * 0.72, y - H * 0.25);
  if (d < 18) { r = g = b = 50; } else if (d < 40) { const k = 1 - (d - 18) / 22; r += 12 * k; g += 11 * k; b += 9 * k; }
  // neon sign: saturated, out-of-709 red (negative G/B in scRGB) at 600 nits
  if (x > 60 && x < 160 && y > 250 && y < 300) { r = 9; g = -0.3; b = -0.2; }
  // left-to-right exposure strip at bottom: 0..2000 nits
  if (y > 340) { r = g = b = u * 25; }
  return [r, g, b];
}

const formats = {
  '32Float': { bytes: 4, write: (dv, o, v) => dv.setFloat32(o, v, true) },
  '16Float': { bytes: 2, write: (dv, o, v) => dv.setUint16(o, toHalf(v), true) },
  '16Fixed': { bytes: 2, write: (dv, o, v) => dv.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(v * 8192))), true) },
};
function toHalf(v) {
  // nearest half via table search (fine for a test)
  const f = new Float32Array([v]); const i = new Uint32Array(f.buffer)[0];
  const s = (i >>> 16) & 0x8000; let e = ((i >>> 23) & 0xff) - 127 + 15; let mnt = i & 0x7fffff;
  if (e <= 0) return s; if (e >= 31) return s | 0x7c00;
  let h = s | (e << 10) | (mnt >> 13); if (mnt & 0x1000) h++; return h;
}
function fakeDecode(bitDepth, { channels = 4, bgr = false } = {}) {
  const f = formats[bitDepth];
  const bpp = channels * f.bytes;
  const bytes = new Uint8Array(W * H * bpp);
  const dv = new DataView(bytes.buffer);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [r, g, b] = scene(x, y); const o = (y * W + x) * bpp;
    const vals = bgr ? [b, g, r] : [r, g, b];
    vals.forEach((v, c) => f.write(dv, o + c * f.bytes, v));
    if (channels === 4) f.write(dv, o + 3 * f.bytes, 1);
  }
  return { width: W, height: H, bytes, pixelInfo: { channels, colorFormat: 'RGB', bitDepth, bitsPerPixel: bpp * 8, hasAlpha: channels === 4, premultipledAlpha: false, bgr } };
}

// Unsupported format must be refused with its name.
try {
  hdr.toLinearScRGB({ width: 1, height: 1, bytes: new Uint8Array(4), pixelInfo: { channels: 3, colorFormat: 'RGB', bitDepth: '10', bitsPerPixel: 32, hasAlpha: false, bgr: false } });
  check(false, 'RGB101010 integer format refused');
} catch (e) { check(/unsupported JPEG XR pixel format: RGB 10,/.test(e.message), `RGB101010 refused: "${e.message.slice(0, 70)}..."`); }

// RGB101010 (Xbox format): refused without a PQ ICC profile, passed through with one.
{
  const px = new Uint8Array(8); const dv = new DataView(px.buffer);
  dv.setUint32(0, 100 | (200 << 10) | (842 << 20), true); dv.setUint32(4, 1023 | (0 << 10) | (512 << 20), true);
  const img = { width: 2, height: 1, bytes: px, pixelInfo: { channels: 3, colorFormat: 'RGB', bitDepth: '10', bitsPerPixel: 32, hasAlpha: false, bgr: false } };
  let msg = ''; try { hdr.toFrame(img, { pq: false, description: null }); } catch (e) { msg = e.message; }
  check(/without a Rec\.2020 ST 2084 ICC profile/.test(msg), 'RGB101010 without PQ ICC refused');
  const f = hdr.toFrame(img, { pq: true, description: 'Rec2020 ST.2084', primaries: 'bt2020' });
  const codes = Array.from(f.pq, (v) => Math.round(v * 1023));
  check(f.kind === 'pq2020' && codes.join() === '842,200,100,512,0,1023', `RGB101010 unpack R=bits20-29 G=10-19 B=0-9: ${codes}`);
  const sig = hdr.pq2020ToSignal(f, { maxNits: 1000 });
  check(Math.abs(sig.maxCLL - 1000) < 0.5 && Math.abs(sig.pq[2] - 100 / 1023) < 1e-7, 'PQ pass-through unchanged below --max-nits, clamped above');
}

// Black point: removes a constant veil in linear light, keeps 10,000 nits fixed.
{
  const frame = { kind: 'pq2020', width: 3, height: 1,
    pq: Float32Array.from([40, 40, 40, 100, 50, 40, 1000, 1000, 1000].map(hdr.pqEncode)) };
  const s = hdr.frameToSignal(frame, { blackPoint: 40 });
  const got = Array.from(s.nits, (v) => +v.toFixed(2));
  const k = 10000 / 9960;
  const want = [0, 0, 0, 60 * k, 10 * k, 0, 960 * k, 960 * k, 960 * k].map((v) => +v.toFixed(2));
  check(got.join() === want.join(), `--black-point 40: ${got.join(', ')}`);
  const pass = hdr.frameToSignal(frame, { blackPoint: 0 });
  check(pass.pq.filter((_, i) => i % 4 !== 3).every((v, i) => v === frame.pq[i]), '--black-point 0 leaves PQ input untouched');
  const veiled = { kind: 'pq2020', width: 1000, height: 1, pq: new Float32Array(3000) };
  for (let i = 0; i < 1000; i++) veiled.pq.fill(hdr.pqEncode(50 + i), i * 3, i * 3 + 3);
  const auto = hdr.frameToSignal(veiled, { blackPoint: 'auto' }).blackPoint;
  check(auto > 48 && auto < 52, `--black-point auto finds the 50-nit floor (${auto.toFixed(1)})`);
}

// Real decoder rejects garbage cleanly.
(async () => {
  const codec = await require('jpegxr')();
  let threw = false; try { codec.decode(new Uint8Array(1000).fill(7)); } catch { threw = true; }
  check(threw, 'jpegxr decoder throws on non-JXR bytes');

  const points = [[W * 0.72, H * 0.25], [W * 0.72 + 30, H * 0.25], [110, 275], [320, 50], [320, 300], [600, 350], [5, 350]]
    .map(([x, y]) => [Math.round(x), Math.round(y)]);
  const avif = hasAvifenc();

  for (const [name, dec] of [['f32-rgba', fakeDecode('32Float')], ['f16-rgba', fakeDecode('16Float')],
    ['fixed16-rgb-bgr', fakeDecode('16Fixed', { channels: 3, bgr: true })]]) {
    console.log(`\n== ${name} (${hdr.describeFormat(dec.pixelInfo)}) ==`);
    const frame = hdr.toLinearScRGB(dec);
    const res = convertFrame(frame, path.join(outDir, name), { avif, png: true });
    console.log(`MaxCLL ${res.maxCLL.toFixed(1)} nits, MaxFALL ${res.maxFALL.toFixed(1)} nits`);
    // 16Fixed (s2.13) can only hold values < 4.0, i.e. 320 nits; the sun clips there by format.
    const expectCLL = dec.pixelInfo.bitDepth === '16Fixed' ? 320 : 4000;
    check(Math.abs(res.maxCLL - expectCLL) < 5, `MaxCLL ~ ${expectCLL} nits (sun core)`);

    for (const [label, file] of Object.entries(res.written).filter(([k]) => k !== 'preview')) {
      const info = probe(file, points);
      check(info.width === W && info.height === H, `${label}: size ${info.width}x${info.height}`);
      check(info.isPQ, `${label}: color space ${info.colorSpace} (PQ)`);
      let worst = 0;
      for (const s of info.samples) {
        const i = (s.y * W + s.x) * 4;
        const want = [res.pq[i], res.pq[i + 1], res.pq[i + 2]];
        const err = Math.max(...want.map((w, c) => Math.abs(w - s.pq[c])));
        worst = Math.max(worst, err);
        const nitsWant = Math.max(...want.map(hdr.pqDecode)), nitsGot = Math.max(...s.pq.map(hdr.pqDecode));
        console.log(`   (${s.x},${s.y}) src PQ ${want.map((v) => v.toFixed(4)).join(' ')}  -> out ${s.pq.map((v) => v.toFixed(4)).join(' ')}` +
          `   peak ${nitsWant.toFixed(0)} -> ${nitsGot.toFixed(0)} nits`);
      }
      // 1 code value at 10 bits = 0.00098; allow lossy-compression slack.
      check(worst < 0.01, `${label}: worst PQ error at samples ${worst.toFixed(4)} (${(worst * 1023).toFixed(1)} 10-bit codes)`);
    }
  }

  // --max-nits hard limit
  const lim = convertFrame(hdr.toLinearScRGB(fakeDecode('32Float')), path.join(outDir, 'f32-limit1000'), { maxNits: 1000 });
  check(Math.abs(lim.maxCLL - 1000) < 0.01, `--max-nits 1000 -> MaxCLL ${lim.maxCLL.toFixed(1)}`);

  // Bit depth / tags from external tools
  console.log('\n== external tool reports ==');
  const sips = execFileSync('sips', ['-g', 'all', path.join(outDir, 'f32-rgba.heic')]).toString();
  console.log(sips.split('\n').filter((l) => /pixel|bitsPer|profile|space|format/i.test(l)).join('\n'));
  try {
    const ex = execFileSync('exiftool', ['-a', '-G1', '-s', '-BitDepth*', '-ColorPrimaries', '-TransferCharacteristics',
      '-MatrixCoefficients', '-VideoFullRangeFlag', '-ImageSpatialExtent', '-ProfileDescription', path.join(outDir, 'f32-rgba.heic')]).toString();
    console.log(ex);
    check(/ITU-R BT\.2020|BT\.2020/.test(ex) && /SMPTE ST 2084|PQ/i.test(ex), 'HEIC exiftool: BT.2020 primaries + PQ transfer');
    check(/BitDepth\w*\s*:\s*10/.test(ex) || /: 10 10 10/.test(ex), 'HEIC exiftool: 10-bit');
  } catch (e) { check(false, `exiftool: ${e.message}`); }
  if (avif) {
    const ai = execFileSync('avifdec', ['--info', path.join(outDir, 'f32-rgba.avif')]).toString();
    console.log(ai);
    check(/Bit Depth\s*:\s*10/.test(ai), 'AVIF: 10-bit');
    check(/Color Primaries:\s*9\b/.test(ai) && /Transfer Char\.\s*:\s*16\b/.test(ai) && /Matrix Coeffs\.\s*:\s*9\b/.test(ai),
      'AVIF: CICP 9/16/9 (BT.2020 / PQ / BT.2020 NCL)');
    check(/444/.test(ai), 'AVIF: 4:4:4');
    check(/Range\s*: Full/i.test(ai), 'AVIF: full range');
    check(/CLLI\s*: 4000, \d+/.test(ai), 'AVIF: CLLI MaxCLL 4000');
  }

  console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}  (outputs in ${outDir})`);
  process.exitCode = failures ? 1 : 0;
})();
