import AppKit
import PDFKit

// PDF rendering: page metadata + rasterisation to cached PNGs so the web layer
// can implement its own zoom / pan instead of relying on the system PDF plugin.

enum PDFService {
    static let cacheDir: String = {
        // 必须落在 AllowedRoots 认识的目录里：网页层通过 betternotebook:// 读图片，
        // 未授权的路径会被 WKWebView 直接 403，表现为「页面框有、内容是空的」。
        // 之前用的是 NSTemporaryDirectory()（/var/folders/...），不在白名单里，PDF 就全白。
        let d = Paths.caches + "/pdf"
        try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
        AllowedRoots.allow(d)
        // 顺手清理几天前的缓存页，避免看几百页的书攒出几百 MB
        if let files = try? FileManager.default.contentsOfDirectory(atPath: d) {
            let cutoff = Date().addingTimeInterval(-3 * 24 * 3600)
            for f in files {
                let full = d + "/" + f
                if let attrs = try? FileManager.default.attributesOfItem(atPath: full),
                   let m = attrs[.modificationDate] as? Date, m < cutoff {
                    try? FileManager.default.removeItem(atPath: full)
                }
            }
        }
        return d
    }()

    static func info(path: String) -> [String: Any]? {
        guard let real = VaultIO.materialize(path),
              let doc = PDFDocument(url: URL(fileURLWithPath: real)) else { return nil }
        var pages: [[String: Any]] = []
        for i in 0..<doc.pageCount {
            guard let page = doc.page(at: i) else { continue }
            let b = page.bounds(for: .mediaBox)
            pages.append(["width": Double(b.width), "height": Double(b.height)])
        }
        return ["count": doc.pageCount, "pages": pages]
    }

    static func render(path: String, page: Int, width: Double) -> [String: Any]? {
        guard let real = VaultIO.materialize(path),
              let doc = PDFDocument(url: URL(fileURLWithPath: real)),
              page >= 0, page < doc.pageCount,
              let p = doc.page(at: page) else { return nil }

        let bounds = p.bounds(for: .mediaBox)
        let w = max(80, min(3000, width))
        let scale = w / Double(bounds.width)
        let h = Double(bounds.height) * scale
        let size = NSSize(width: w, height: h)

        let attrs = try? FileManager.default.attributesOfItem(atPath: path)
        let mtime = (attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let key = "\(abs(path.hashValue))-\(Int(mtime))-\(page)-\(Int(w))"
        let out = cacheDir + "/\(key).png"

        if !FileManager.default.fileExists(atPath: out) {
            let image = p.thumbnail(of: size, for: .mediaBox)
            guard let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { return nil }
            try? png.write(to: URL(fileURLWithPath: out))
        }
        return ["file": out, "width": w, "height": h]
    }
}
