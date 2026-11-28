'use strict';
// Reads the embedded ICC profile from a JPEG XR container (TIFF-like IFD,
// tag 0x8773 = ICC_PROFILE) and decides whether it describes Rec.2020 + PQ.

const TAG_ICC = 0x8773;

function readIccProfile(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 8 || buf[0] !== 0x49 || buf[1] !== 0x49 || buf[2] !== 0xbc) return null; // "II" 0xBC
  const ifd = buf.readUInt32LE(4);
  if (ifd + 2 > buf.length) return null;
  const n = buf.readUInt16LE(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > buf.length) break;
    if (buf.readUInt16LE(e) !== TAG_ICC) continue;
    const count = buf.readUInt32LE(e + 4);
    const off = count <= 4 ? e + 8 : buf.readUInt32LE(e + 8);
    if (off + count > buf.length) return null;
    return buf.subarray(off, off + count);
  }
  return null;
}

function iccTags(icc) {
  const tags = {};
  if (!icc || icc.length < 132) return tags;
  const n = icc.readUInt32BE(128);
  for (let i = 0; i < n; i++) {
    const p = 132 + i * 12;
    if (p + 12 > icc.length) break;
    const sig = icc.toString('latin1', p, p + 4);
    const off = icc.readUInt32BE(p + 4), size = icc.readUInt32BE(p + 8);
    if (off + size <= icc.length) tags[sig] = icc.subarray(off, off + size);
  }
  return tags;
}

function iccDescription(icc) {
  const d = iccTags(icc).desc;
  if (!d) return null;
  const type = d.toString('latin1', 0, 4);
  if (type === 'desc') { const len = d.readUInt32BE(8); return d.toString('latin1', 12, 12 + len).replace(/\0+$/, ''); }
  if (type === 'mluc') { // first record, UTF-16BE
    const len = d.readUInt32BE(20), off = d.readUInt32BE(24);
    const s = d.subarray(off, off + len); const out = [];
    for (let i = 0; i + 1 < s.length; i += 2) out.push(String.fromCharCode(s.readUInt16BE(i)));
    return out.join('');
  }
  return null;
}

function xyz(tag) {
  if (!tag || tag.toString('latin1', 0, 4) !== 'XYZ ') return null;
  return [0, 1, 2].map((i) => tag.readInt32BE(8 + i * 4) / 65536);
}

// BT.2020 primaries, Bradford-adapted to D50 (ICC PCS).
const BT2020_D50 = { rXYZ: [0.6734, 0.2790, -0.0019], gXYZ: [0.1656, 0.6753, 0.0300], bXYZ: [0.1251, 0.0456, 0.7968] };

/**
 * Returns { description, primaries: 'bt2020'|'other'|null, pq: bool }.
 * PQ is accepted only if the description names ST 2084 / PQ AND the matrix
 * columns are BT.2020 (so a mislabeled profile is not trusted blindly).
 */
function analyzeIcc(bytes) {
  const icc = readIccProfile(bytes);
  if (!icc) return { description: null, primaries: null, pq: false };
  const tags = iccTags(icc);
  const description = iccDescription(icc);
  let primaries = null;
  const cols = ['rXYZ', 'gXYZ', 'bXYZ'].map((k) => xyz(tags[k]));
  if (cols.every(Boolean)) {
    const ok = ['rXYZ', 'gXYZ', 'bXYZ'].every((k, i) => cols[i].every((v, j) => Math.abs(v - BT2020_D50[k][j]) < 0.01));
    primaries = ok ? 'bt2020' : 'other';
  }
  const namesPQ = /2084|\bPQ\b/i.test(description || '');
  return { description, primaries, pq: namesPQ && primaries === 'bt2020' };
}

module.exports = { readIccProfile, iccDescription, analyzeIcc };
