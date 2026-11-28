// hdrenc: tiny Core Image helper for hdr-convert.
//
//   hdrenc encode <in.f32> <width> <height> <out.heic> [quality]
//       Reads raw little-endian float32 RGBA pixels that already hold
//       Rec.2020 + PQ (SMPTE ST 2084) signal values in 0...1 (top row first)
//       and writes a 10-bit HEIC tagged as ITU-R BT.2100 PQ.
//
//   hdrenc probe <image> [x,y ...]
//       Decodes an image with ImageIO / Core Image and prints JSON with its
//       size, bit depth, color space and the PQ signal values (Rec.2020 PQ,
//       0...1) at the given pixel coordinates (origin top-left).

import CoreImage
import Foundation
import ImageIO

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(("hdrenc: " + msg + "\n").data(using: .utf8)!)
    exit(1)
}

guard let pqSpace = CGColorSpace(name: CGColorSpace.itur_2100_PQ),
      let linear2020 = CGColorSpace(name: CGColorSpace.extendedLinearITUR_2020)
else { fail("Rec.2100 PQ color space unavailable on this macOS") }

// Full float pipeline so nothing is quantized before the 10-bit encode.
let context = CIContext(options: [
    .workingFormat: CIFormat.RGBAf,
    .workingColorSpace: linear2020,
    .cacheIntermediates: false,
])

func encode(_ args: [String]) {
    guard args.count >= 4, let w = Int(args[1]), let h = Int(args[2]) else {
        fail("usage: hdrenc encode <in.f32> <width> <height> <out.heic> [quality]")
    }
    let quality = args.count > 4 ? (Double(args[4]) ?? 0.9) : 0.9
    guard let data = FileManager.default.contents(atPath: args[0]) else { fail("cannot read \(args[0])") }
    guard data.count == w * h * 16 else { fail("raw size \(data.count) != \(w)x\(h)x16") }
    let image = CIImage(bitmapData: data, bytesPerRow: w * 16,
                        size: CGSize(width: w, height: h), format: .RGBAf, colorSpace: pqSpace)
    let url = URL(fileURLWithPath: args[3])
    let opts: [CIImageRepresentationOption: Any] = [
        CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality,
    ]
    do {
        try context.writeHEIF10Representation(of: image, to: url, colorSpace: pqSpace, options: opts)
    } catch {
        fail("HEIF10 write failed: \(error)")
    }
}

func probe(_ args: [String]) {
    guard let path = args.first else { fail("usage: hdrenc probe <image> [x,y ...]") }
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any],
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else { fail("cannot decode \(path)") }

    var out: [String: Any] = [
        "width": cg.width,
        "height": cg.height,
        "depth": props[kCGImagePropertyDepth as String] ?? NSNull(),
        "bitsPerComponent": cg.bitsPerComponent,
        "colorSpace": (cg.colorSpace?.name as String?) ?? NSNull(),
        "profileName": props[kCGImagePropertyProfileName as String] ?? NSNull(),
        "isPQ": cg.colorSpace.map { CGColorSpaceUsesITUR_2100TF($0) } ?? false,
    ]

    let ci = CIImage(cgImage: cg)
    var samples: [[String: Any]] = []
    for spec in args.dropFirst() {
        let parts = spec.split(separator: ",").compactMap { Int($0) }
        guard parts.count == 2 else { continue }
        let (x, y) = (parts[0], parts[1])
        var px = [Float](repeating: 0, count: 4)
        // Core Image origin is bottom-left.
        let rect = CGRect(x: x, y: cg.height - 1 - y, width: 1, height: 1)
        context.render(ci, toBitmap: &px, rowBytes: 16, bounds: rect, format: .RGBAf, colorSpace: pqSpace)
        samples.append(["x": x, "y": y, "pq": [px[0], px[1], px[2]]])
    }
    out["samples"] = samples
    let json = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    print(String(data: json, encoding: .utf8)!)
}

let argv = Array(CommandLine.arguments.dropFirst())
switch argv.first {
case "encode": encode(Array(argv.dropFirst()))
case "probe": probe(Array(argv.dropFirst()))
default: fail("usage: hdrenc encode|probe ...")
}
