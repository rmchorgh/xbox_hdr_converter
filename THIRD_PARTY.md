# Third-party software

hdr-convert itself is MIT-licensed (see `LICENSE`). It relies on the
components below. None of their source code is vendored in this repository.

| Component | Role | How it reaches you | License |
|---|---|---|---|
| `jpegxr` npm package (Brion Vibber) | JPEG XR (.jxr) decoding, WebAssembly | Installed by `npm install` from the npm registry into `node_modules/`; not committed here | npm metadata: `BSD-3-Clause`; the shipped `license.md` is a 2-clause BSD text (see below) |
| jxrlib (Microsoft) | The JPEG XR codec compiled into the `jpegxr` WebAssembly build | Inside the `jpegxr` package's `wasm/jpegxr.js` | BSD, 2-clause text (see below) |
| libavif (`avifenc`) | Optional AVIF encoding | Not bundled or redistributed. Invoked as an external command if you have installed it yourself (e.g. `brew install libavif`) | BSD-2-Clause (main license; see below) |
| Apple Core Image / ImageIO | HEIC encoding in the Swift helper | System frameworks that ship with macOS; not redistributed | Apple SDK terms |

## jpegxr (npm) and jxrlib

- Package: <https://www.npmjs.com/package/jpegxr> (version 0.3.0 at time of writing)
- Source: <https://github.com/brion/jpegxr>
- Author: Brion Vibber
- The package wraps Microsoft's jxrlib, which its repository vendors in-tree
  under `jxrlib/` (originally published by Microsoft on CodePlex).

License facts as checked:

- `npm view jpegxr license` reports `BSD-3-Clause`.
- The `license.md` actually shipped in the package (and in the repository
  root) is titled "New BSD License (BSD)" and reads:

  > Copyright (c) 2009, Microsoft
  > All rights reserved.

  Its text has only **two** conditions (retain the notice in source; reproduce
  it in binary documentation). It has no non-endorsement clause, so the text
  matches BSD-2-Clause even though the title and the npm field say
  "New BSD" / BSD-3-Clause.
- jxrlib source file headers (e.g. `jxrlib/image/sys/strcodec.c` in the
  `brion/jpegxr` repository) carry `Copyright © Microsoft Corp.` and
  `All rights reserved.` with the same two-condition BSD text.
- The package readme describes its license as "BSD-style" and points to
  `license.md` and the source file headers.
- No separate copyright line was found for Brion Vibber's wrapper code in
  `license.md` or in the published `wasm/jpegxr.js`. Copyright for the wrapper
  code specifically is **unverified**; the package's declared license
  (BSD-3-Clause) is assumed to cover it.

Because `jpegxr` is fetched from npm rather than committed here, this
repository does not itself redistribute jxrlib. Anyone who distributes a
bundle that includes `node_modules/jpegxr` must keep its `license.md` notice.

## libavif

- Source: <https://github.com/AOMediaCodec/libavif>
- Used only as the external `avifenc` command, and only when AVIF output is
  requested. hdr-convert does not bundle, link, or redistribute libavif.
- Its `LICENSE` file opens with:

  > Copyright 2019 Joe Drago. All rights reserved.

  followed by a 2-clause BSD license (BSD-2-Clause). The same file lists
  additional notices for bundled third-party code (e.g. `src/obu.c`:
  "Copyright © 2018-2019, VideoLAN and dav1d authors", plus libyuv, iccjpeg
  and others). Those cover libavif's own distribution, not this repository.
  GitHub's license detection reports `NOASSERTION` for the file because of
  these multiple notices.

## Where these facts came from

Checked on 2026-11-28:

- `npm view jpegxr license repository homepage`
- `node_modules/jpegxr/license.md`, `license.json`, `package.json`, `readme.md`
- `gh api repos/brion/jpegxr/contents/jxrlib/image/sys/strcodec.c`
- `gh api repos/AOMediaCodec/libavif/contents/LICENSE`
