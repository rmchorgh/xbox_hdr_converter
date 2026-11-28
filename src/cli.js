'use strict';
// hdr-convert <input-folder> [--out ./out] [--avif] [--max-nits N] [--force]

const fs = require('fs');
const path = require('path');
const hdr = require('./hdr');
const { analyzeIcc } = require('./jxrmeta');
const { convertFrame, ensureHelper, hasAvifenc } = require('./convert');

// Xbox captures come out with a raised black floor (darkest objects ~40-60
// nits). This much is removed by default; --black-point 0 disables it.
// 55 was picked by comparing a 0-55 series on an HDR iPhone against the game.
const DEFAULT_BLACK_POINT = 55;

const USAGE = `usage: hdr-convert <input-folder> [--out ./out] [--avif] [--max-nits N]
                   [--black-point N|auto] [--suffix S] [--force]

  --out DIR            output folder (default: ./out)
  --avif               also write 10-bit AVIF (needs avifenc: brew install libavif)
  --max-nits N         hard-limit peak luminance to N nits before encoding (default: no limit)
  --black-point N      remove a raised black floor of N nits, in linear light
                       (default: ${DEFAULT_BLACK_POINT}; 0 = off; auto = estimate per image)
  --suffix S           append S to output names (e.g. -bp30)
  --force              re-convert files whose outputs already exist`;

function parseArgs(argv) {
  const o = { out: 'out', avif: false, maxNits: null, blackPoint: DEFAULT_BLACK_POINT, suffix: '', force: false, input: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = argv[++i];
    else if (a === '--avif') o.avif = true;
    else if (a === '--force') o.force = true;
    else if (a === '--suffix') o.suffix = argv[++i] ?? '';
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

  const codec = await require('jpegxr')();
  const summary = { converted: [], skipped: [], failed: [] };

  for (const [i, file] of files.entries()) {
    const tag = `[${i + 1} of ${files.length}]`;
    const base = path.join(opts.out, path.basename(file, path.extname(file)) + opts.suffix);
    const wanted = [`${base}.heic`, `${base}-sdr-preview.png`, ...(opts.avif ? [`${base}.avif`] : [])];
    if (!opts.force && wanted.every((f) => fs.existsSync(f))) {
      console.log(`${tag} ${file}: already converted, skipping`);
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
