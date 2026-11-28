# xbox_hdr_converter

`hdr-convert` turns Xbox HDR screenshots (`.jxr`, JPEG XR) into HDR images that a Mac or iPhone can open and show in HDR. It does no tone mapping, so the highlights are kept.

- **HEIC** (main output): 10-bit, Rec.2020 primaries, PQ (SMPTE ST 2084), tagged ITU-R BT.2100 PQ
- **AVIF** (optional, `--avif`): 10-bit 4:4:4, full range, CICP 9/16/9 (BT.2020 / PQ / BT.2020 NCL), with a CLLI box
- **SDR preview PNG** (optional, `--png`): `*-sdr-preview.png`, a simple tone-mapped sRGB image for quick comparison. It is only a preview.

Everything runs on your machine. No image is uploaded anywhere.

## Why `.jxr` screenshots look washed out

An Xbox HDR capture holds linear light with values far above SDR white. The usual JPEG XR float format is scRGB: linear, Rec.709 primaries, where 1.0 = 80 nits, so a 1000-nit highlight is stored as 12.5. A viewer that treats this as an SDR image clips everything above 1.0 and shows the rest without the PQ/HDR signalling the display needs. The result looks flat and grey.

This tool converts the linear data into a real HDR signal (Rec.2020 + PQ) inside a format that Apple's Photos, Preview and Quick Look understand.

## Install

Requirements: macOS 12 or later (needs Core Image `writeHEIF10Representation`), Xcode command-line tools (`swiftc`), Node.js 18 or later.

```bash
git clone https://github.com/rmchorgh/xbox_hdr_converter.git
```

```bash
cd xbox_hdr_converter && npm install
```

Optional, for `--avif` and for the verification tools:

```bash
brew install libavif exiftool
```

The Swift helper (`bin/hdrenc`) is compiled automatically on first run.

## Usage

```bash
./hdr-convert ./samples --out ./out --avif
```

```
./hdr-convert <input-folder> [--out ./out] [--avif] [--png] [--black-point N|auto] [--max-nits N]
```

| Option | Meaning |
|---|---|
| `--out DIR` | Output folder (default `./out`) |
| `--avif` | Also write a 10-bit AVIF |
| `--png` | Also write an SDR preview PNG |
| `--max-nits N` | Hard-limit peak luminance to N nits before encoding. Default: no limit |
| `--black-point N\|auto` | Remove a raised black floor of N nits (default **60**; `0` = off; `auto` = estimate per image from the darkest 0.1% of pixels) |
| `--force` | Re-convert even if the outputs are up to date (rarely needed) |

`IMG_001.jxr` becomes `IMG_001.heic` (plus `IMG_001.avif` with `--avif` and `IMG_001-sdr-preview.png` with `--png`). The tool shows `[3 of 12]`-style progress and each image's MaxCLL/MaxFALL. A file that fails to decode is reported and skipped, and a summary is printed at the end (the exit code is 1 if anything failed).

A file is skipped only if it was already converted from the same source with the same settings. If you change `--black-point` or `--max-nits`, or add `--avif` or `--png`, just run the command again and the files are re-converted.

## How it works

| Step | Tool |
|---|---|
| Decode `.jxr` | [`jpegxr`](https://github.com/brion/jpegxr) npm package: Microsoft's jxrlib compiled to WebAssembly |
| Pixel math | `src/hdr.js`: float32 throughout |
| HEIC encode | `swift/hdrenc.swift`: `CIContext.writeHEIF10Representation(of:to:colorSpace:options:)` with `CGColorSpace.itur_2100_PQ`, float working format |
| AVIF encode | `avifenc -d 10 -y 444 -r full --cicp 9/16/9 --clli MaxCLL,MaxFALL -q 90` from a 16-bit PQ PNG |

The conversion for scRGB input:

1. Read RGB as linear scRGB (float32, half float, or s2.13 / s7.24 fixed point). Alpha is ignored; premultiplied alpha is un-premultiplied.
2. Multiply by 80 to get nits.
3. Convert Rec.709 to Rec.2020 with the BT.2087 matrix.
4. Clamp negatives to 0, and apply the `--max-nits` limit if one is given.
5. **Black point** (on by default, see below): `L' = max(0, L − B) × 10000 / (10000 − B)` per channel, in linear light.
6. Compute MaxCLL (brightest channel of any pixel) and MaxFALL (frame average of each pixel's max channel), in nits.
7. Apply the ST 2084 inverse EOTF (normalised to 10,000 nits).
8. Quantize to 10 bits only in the encoder.

### Black point correction

Xbox HDR captures come out with a raised black floor. In the GTA VI sample, the darkest objects in the scene (tyres, the grille, the shadow under the car) are stored at about 45–60 nits, and almost nothing is below about 40 nits. The console's own SDR rendering shows the same veil, so this is in the saved file, not caused by decoding. It looks like a bug in how the capture is saved.

By default `hdr-convert` subtracts 60 nits in linear light and rescales so that 10,000 nits stays fixed; a 1939-nit highlight ends up at about 1890 nits. This is a deliberate correction, not a pure conversion. Use `--black-point 0` to get the stored signal unchanged.

The default of 60 was chosen by eye. A series from 0 to 60 nits was viewed on an HDR iPhone, and 60 was the closest match to how the game looks in play. At 60, about 1.5% of the pixels in the sample (the deepest shadows) become pure black. It has only been checked against this one capture.

### Supported pixel formats

| JPEG XR format | Handling |
|---|---|
| **`RGB101010` (32 bpp, 10-bit integer) + embedded ICC "Rec2020 ST.2084"** (what the Xbox writes) | Already Rec.2020 PQ code values: passed through unchanged, only the bit depth changes (10-bit → float → 10-bit) |
| RGB/RGBA `32Float`, `16Float` (half), `16Fixed`, `32Fixed` | Treated as linear scRGB and converted as above |
| Anything else (8/16-bit integer, `RGB101010` without a PQ profile, CMYK, gray...) | Refused with an error that names the format |

JPEG XR pixel formats carry no transfer-function tag. For `RGB101010` the tool reads the ICC profile from the JXR container (tag `0x8773`). It accepts PQ only when the profile's description names ST 2084/PQ **and** its matrix columns are BT.2020. In the decoded 32-bit words, B is in bits 0–9, G in bits 10–19 and R in bits 20–29. This was confirmed by comparing against the console's own rendering of a real capture: the opposite order swaps red and blue.

The tone curve inside the Xbox's ICC profile is not the pure ST 2084 curve (at 0.5 it gives 0.055 where PQ gives 0.009). It appears to be a DisplayCAL rendering curve meant for SDR colour-managed apps. The pixel values themselves are treated as true PQ, which matches what the console outputs over HDMI.

**Pixel format confirmed on a real Xbox sample** (GTA VI photo mode, 1920×1080): `RGB101010`, no alpha, ICC "Rec2020 ST.2084". MaxCLL was 1939 nits and MaxFALL 219 nits. In the HEIC, the pixels sampled from 105 to 1922 nits came back within 2.2 ten-bit code values of the source (AVIF: within 6). Apple's own HDR→SDR rendering of the HEIC (`sips`) matches the tool's SDR preview. That means the file carries the decoded data faithfully. It does not show what the HDR looks like on a real HDR screen.

## Verification

### What was measured (synthetic data)

`npm test` (`test/synthetic.js`) builds images in the `32Float` RGBA, `16Float` RGBA and `16Fixed` RGB/BGR layouts that `jpegxr` returns, including a 4000-nit sun, a 1000-nit halo, an out-of-gamut red and a 0–2000-nit ramp. It converts them, decodes the outputs again with ImageIO/Core Image, and checks:

- **PQ maths** against ST 2084 reference values (100 nits → 0.5081, 1000 → 0.7518, 4000 → 0.9026) and the inverse round trip.
- **Size** matches, and the decoded colour space is `kCGColorSpaceITUR_2100_PQ`.
- **Tags.** For the HEIC, `sips` reports 10 bits per sample and the profile "Rec. ITU-R BT.2100 PQ". `exiftool` reports luma/chroma bit depth 10, BT.2020 primaries, SMPTE ST 2084 transfer and full range. For the AVIF, `avifdec --info` reports 10-bit YUV444, full range, CICP 9/16/9 and CLLI.
- **Pixel round trip.** PQ values sampled at 7 points (including the 4000-nit highlight) match the source to within about 1–2 ten-bit code values (worst 0.0018 in PQ). For example, the 4000-nit sun decodes back at 3988 nits.
- **`--max-nits 1000`** gives MaxCLL exactly 1000.
- Bad or non-JXR files fail cleanly and the batch keeps going.

The SDR preview of the synthetic scene was checked by eye and looks like a normal, well-exposed image:

![Synthetic SDR preview](docs/synthetic-sdr-preview.png)

### What only you can verify (real HDR display)

A terminal can't show HDR, so nobody has seen these files on an HDR screen yet. To check:

1. AirDrop one `.heic` from `out/` to an iPhone with an HDR screen (iPhone 12 or later; Pro models are brightest), or open it on a MacBook Pro with a Liquid Retina XDR display.
2. Open it in **Photos** (iPhone) or **Preview** / **Photos** (Mac). Turn up screen brightness and make sure Low Power Mode is off.
3. Bright parts (sun, lights, neon, specular glints) should be clearly brighter than the white of the surrounding UI and menus. The image should not look washed out. Compare it with `*-sdr-preview.png`, where the highlights are rolled off.
4. On iPhone, Photos shows an **HDR** badge in the info panel for HDR images.

## Limitations

- **Tested on one real Xbox capture** (1080p, `RGB101010`). 4K captures and other games or modes haven't been seen yet. The float scRGB path has only been tested with synthetic data.
- **The SDR preview of HDR captures can look flat.** Xbox HDR captures put mid-tones at about 100–200 nits, which a simple SDR preview shows as light grey. Judge the HEIC on an HDR display, not the preview.
- **HEIC has no MaxCLL/MaxFALL metadata.** Core Image's HEIF10 writer has no option for content light level info. The values are printed and are written into the AVIF only.
- **HEIC YCbCr matrix.** Apple's encoder writes `MatrixCoefficients = BT.709` with BT.2020 primaries and PQ transfer. This is valid and decodes correctly (see the round-trip numbers above), but it is not the BT.2020 NCL matrix.
- **Lossy compression.** HEIC uses quality 0.9 and AVIF uses `-q 90`. Expect errors of about 1–2 ten-bit code values. Neither is lossless.
- **16-bit fixed-point** (`16Fixed`) scRGB can only hold values up to about 320 nits, a limit of the format itself.
- **The SDR preview is a simple tone map:** 203-nit reference white, extended Reinhard rolling off at 2000 nits, and a gamut clip to sRGB. It is not a colorimetric rendition.
- **macOS only** (Core Image HEIF10 encoder).
- **Memory:** a 4K frame takes a few hundred MB while it is being converted.

## License

MIT for this code, see [LICENSE](LICENSE). Third-party components and their licenses are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
