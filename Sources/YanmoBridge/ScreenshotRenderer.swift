import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import YanmoNative

enum ScreenshotRenderer {
    enum Detail: String, Sendable {
        case thumbnail
        case standard
        case full
    }

    struct Crop: Sendable {
        let x: Double
        let y: Double
        let width: Double
        let height: Double
    }

    private static let fullPngMaxBytes = 1_200_000

    static func encodeAVIF(pngBase64: String) -> String? {
        transcode(pngBase64, to: "public.avif")
    }

    static func decodePNG(avifBase64: String) -> String? {
        transcode(avifBase64, to: "public.png")
    }

    static func parseAndRender(args: [String: Any]) async throws -> [String: Any] {
        guard let imageBase64 = args["imageBase64"] as? String, !imageBase64.isEmpty else {
            throw EngineError(message: "缺少截图数据。")
        }
        let rawDetail = args["detail"] as? String ?? "standard"
        guard let detail = Detail(rawValue: rawDetail) else {
            throw EngineError(message: "不支持的截图清晰度档位。")
        }
        var crop: Crop?
        if let cropObj = args["crop"] as? [String: Any] {
            guard let x = (cropObj["x"] as? NSNumber)?.doubleValue,
                  let y = (cropObj["y"] as? NSNumber)?.doubleValue,
                  let width = (cropObj["width"] as? NSNumber)?.doubleValue,
                  let height = (cropObj["height"] as? NSNumber)?.doubleValue,
                  x.isFinite, y.isFinite, width.isFinite, height.isFinite,
                  x >= 0, x < 1, y >= 0, y < 1, width > 0, width <= 1, height > 0, height <= 1 else {
                throw EngineError(message: "裁剪区域参数无效。")
            }
            crop = Crop(x: x, y: y, width: width, height: height)
        }
        let renderedOpt = await Task.detached(priority: .utility) {
            render(imageBase64: imageBase64, detail: detail, crop: crop)
        }.value
        guard let rendered = renderedOpt else {
            throw EngineError(message: "截图转码失败。")
        }
        return rendered
    }

    static func render(imageBase64: String, detail: Detail, crop: Crop?) -> [String: Any]? {
        guard let input = Data(base64Encoded: imageBase64),
              let source = CGImageSourceCreateWithData(input as CFData, nil),
              let sourceImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }

        let originalWidth = sourceImage.width
        let originalHeight = sourceImage.height
        guard originalWidth > 0, originalHeight > 0 else { return nil }

        var workingImage = sourceImage
        if let crop {
            guard crop.x.isFinite, crop.y.isFinite, crop.width.isFinite, crop.height.isFinite,
                  crop.x >= 0, crop.x < 1, crop.y >= 0, crop.y < 1, crop.width > 0, crop.height > 0 else { return nil }
            let clampedW = min(crop.width, 1.0 - crop.x)
            let clampedH = min(crop.height, 1.0 - crop.y)
            guard clampedW > 0, clampedH > 0 else { return nil }

            let pixelRect = CGRect(
                x: floor(crop.x * Double(originalWidth)),
                y: floor(crop.y * Double(originalHeight)),
                width: max(2.0, round(clampedW * Double(originalWidth))),
                height: max(2.0, round(clampedH * Double(originalHeight)))
            ).intersection(CGRect(x: 0, y: 0, width: originalWidth, height: originalHeight))
            guard pixelRect.width >= 2, pixelRect.height >= 2,
                  let cropped = sourceImage.cropping(to: pixelRect) else { return nil }
            workingImage = cropped
        }

        let maxEdge: Int = switch detail {
        case .thumbnail: 640
        case .standard: 1280
        case .full: 1920
        }

        if max(workingImage.width, workingImage.height) > maxEdge {
            guard let scaled = downscale(workingImage, maxEdge: maxEdge) else { return nil }
            workingImage = scaled
        }

        let encodedData: Data
        let mimeType: String
        switch detail {
        case .thumbnail:
            guard let jpeg = encode(workingImage, type: UTType.jpeg.identifier, quality: 0.65) else { return nil }
            encodedData = jpeg
            mimeType = "image/jpeg"
        case .standard:
            guard let jpeg = encode(workingImage, type: UTType.jpeg.identifier, quality: 0.78) else { return nil }
            encodedData = jpeg
            mimeType = "image/jpeg"
        case .full:
            if let png = encode(workingImage, type: UTType.png.identifier, quality: nil), png.count <= fullPngMaxBytes {
                encodedData = png
                mimeType = "image/png"
            } else if let jpeg = encode(workingImage, type: UTType.jpeg.identifier, quality: 0.90) {
                encodedData = jpeg
                mimeType = "image/jpeg"
            } else {
                return nil
            }
        }

        return [
            "dataBase64": encodedData.base64EncodedString(),
            "mimeType": mimeType,
            "originalWidth": originalWidth,
            "originalHeight": originalHeight,
            "width": workingImage.width,
            "height": workingImage.height,
        ]
    }

    private static func transcode(_ encoded: String, to format: String) -> String? {
        guard let input = Data(base64Encoded: encoded),
              let source = CGImageSourceCreateWithData(input as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let isAVIF = format == "public.avif"
        // ImageIO's odd-sized AVIF output can render transparent in Chromium.
        if isAVIF && !(image.width.isMultiple(of: 2) && image.height.isMultiple(of: 2)) { return nil }
        let quality: Double? = isAVIF ? 0.60 : nil
        guard let output = encode(image, type: format, quality: quality) else { return nil }
        return output.base64EncodedString()
    }

    private static func downscale(_ image: CGImage, maxEdge: Int) -> CGImage? {
        let srcW = image.width
        let srcH = image.height
        let longest = max(srcW, srcH)
        guard longest > maxEdge, longest > 0 else { return image }
        let ratio = Double(maxEdge) / Double(longest)
        let dstW = max(2, Int((Double(srcW) * ratio).rounded()))
        let dstH = max(2, Int((Double(srcH) * ratio).rounded()))

        func makeContext(_ space: CGColorSpace) -> CGContext? {
            CGContext(
                data: nil,
                width: dstW,
                height: dstH,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: space,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            )
        }
        guard let ctx = image.colorSpace.flatMap(makeContext) ?? makeContext(CGColorSpaceCreateDeviceRGB()) else {
            return nil
        }

        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: dstW, height: dstH))
        return ctx.makeImage()
    }

    private static func encode(_ image: CGImage, type: String, quality: Double?) -> Data? {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type as CFString, 1, nil) else { return nil }
        let options = quality.map { [kCGImageDestinationLossyCompressionQuality: $0] as CFDictionary }
        CGImageDestinationAddImage(destination, image, options)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }
}
