'use strict';
// hdr-convert <input-folder> [--out ./out] [--avif] [--png] [--black-point N|auto] [--max-nits N] [--force]

const fs = require('fs');
const path = require('path');
const hdr = require('./hdr');
const { analyzeIcc } = require('./jxrmeta');
const { convertFrame, ensureHelper, hasAvifenc } = require('./convert');

// Xbox captures come out with a raised black floor (darkest objects ~40-60
// nits). This much is removed by default; --black-point 0 disables it.
// 60 was picked by comparing a 0-60 series on an HDR iPhone against the game.
const DEFAULT_BLACK_POINT = 60;

// Settings each output was made with, so re-running with a different
// --black-point / --max-nits re-converts instead of skipping.
const MANIFEST = '.hdr-convert.json';

const USAGE = `usage: hdr-convert <input-folder> [--out ./out] [--avif] [--png] [--black-point N|auto] [--max-nits N]

  --out DIR            output folder (default: ./out)
  --avif               also write 10-bit AVIF (needs avifenc: brew install libavif)
  --png                also write an SDR preview PNG (*-sdr-preview.png)
  --max-nits N         hard-limit peak luminance to N nits before encoding (default: no limit)
  --black-point N      remove a raised black floor of N nits, in linear light
                       (default: ${DEFAULT_BLACK_POINT}; 0 = off; auto = estimate per image)
  --force              re-convert even if outputs are up to date

Files already converted from the same source with the same settings are skipped.`;

function parseArgs(argv) {
  const o = { out: 'out', avif: false, png: false, maxNits: null, blackPoint: DEFAULT_BLACK_POINT, force: false, input: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = argv[++i];
    else if (a === '--avif') o.avif = true;
    else if (a === '--png') o.png = true;
    else if (a === '--force') o.force = true;
    else if (a === '--black-point') {
      const v = argv[++i];
      o.blackPoint = v === 'auto' ? 'auto' : Number(v);
      if (o.blackPoint !== 'auto' && !(o.blackPoint >= 0 && o.blackPoint < 10000)) {
        throw new Error('--black-point needs a number of nits (0-9999) or "auto"');
      }
    }
    else if (a === '--max-nits') {
      o.maxNits = Number(argv[++i]);
      if (!(o.maxNits > 0)) throw new Error('--max-nits needs a positive number');
    } else if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (!o.input) o.input = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!o.input || !o.out) throw new Error('missing input folder');
  return o;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n\n${USAGE}`); process.exit(2); }
  if (!fs.existsSync(opts.input) || !fs.statSync(opts.input).isDirectory()) {
    console.error(`input folder not found: ${opts.input}`); process.exit(2);
  }
  if (opts.avif && !hasAvifenc()) { console.error('--avif needs avifenc (brew install libavif)'); process.exit(2); }
  ensureHelper();
  fs.mkdirSync(opts.out, { recursive: true });

  const files = fs.readdirSync(opts.input).filter((f) => /\.jxr$/i.test(f)).sort();
  if (!files.length) { console.log(`no .jxr files in ${opts.input}`); return; }

  const manifestPath = path.join(opts.out, MANIFEST);
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* none yet */ }
  const settings = { blackPoint: opts.blackPoint, maxNits: opts.maxNits };

  const codec = await require('jpegxr')();
  const summary = { converted: [], skipped: [], failed: [] };

  for (const [i, file] of files.entries()) {
    const tag = `[${i + 1} of ${files.length}]`;
    const base = path.join(opts.out, path.basename(file, path.extname(file)));
    const wanted = [`${base}.heic`, ...(opts.avif ? [`${base}.avif`] : []), ...(opts.png ? [`${base}-sdr-preview.png`] : [])];
    const st = fs.statSync(path.join(opts.input, file));
    const key = { ...settings, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    const prev = manifest[file];
    // Up to date only if the same source + settings produced every output we want now.
    const upToDate = prev && JSON.stringify(prev.key) === JSON.stringify(key) &&
      wanted.every((f) => (prev.outputs || []).includes(path.basename(f)) && fs.existsSync(f));
    if (!opts.force && upToDate) {
      console.log(`${tag} ${file}: already converted with these settings, skipping`);
      summary.skipped.push(file);
      continue;
    }
    try {
      const t0 = Date.now();
      const bytes = new Uint8Array(fs.readFileSync(path.join(opts.input, file)));
      const img = codec.decode(bytes);
      const frame = hdr.toFrame(img, analyzeIcc(bytes));
      const r = convertFrame(frame, base, opts);
      console.log(`${tag} ${file}: ${frame.width}x${frame.height}, ${frame.format} -> ` +
        `${Object.values(r.written).map((p) => path.basename(p)).join(', ')} ` +
        `| black point ${r.blackPoint.toFixed(1)} nits, MaxCLL ${Math.round(r.maxCLL)} nits, MaxFALL ${Math.round(r.maxFALL)} nits ` +
        `(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      manifest[file] = { key, outputs: Object.values(r.written).map((p) => path.basename(p)) };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      summary.converted.push(file);
    } catch (e) {
      console.error(`${tag} ${file}: FAILED - ${e.stderr ? e.stderr.toString().trim() || e.message : e.message}`);
      summary.failed.push(file);
    }
  }

  console.log(`\nDone: ${summary.converted.length} converted, ${summary.skipped.length} skipped, ` +
    `${summary.failed.length} failed.`);
  if (summary.failed.length) {
    console.log(`Failed: ${summary.failed.join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
