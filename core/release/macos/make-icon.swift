// Draws Studio Hub.app's icon (the favicon's dark tile, blue ring and red dot: public/index.html) and writes it as
// an .icns. The release tool bundles the committed AppIcon.icns; run this only to change the icon:
//
//   swift core/release/macos/make-icon.swift core/release/macos/AppIcon.icns
import AppKit

let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.icns")

func png(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let s = CGFloat(px) / 1024
    // The macOS icon grid: an 824 pt rounded tile centred on the 1024 pt canvas.
    let tile = NSRect(x: 100 * s, y: 100 * s, width: 824 * s, height: 824 * s)
    NSColor(srgbRed: 0x17 / 255, green: 0x17 / 255, blue: 0x17 / 255, alpha: 1).setFill()
    NSBezierPath(roundedRect: tile, xRadius: 185 * s, yRadius: 185 * s).fill()
    // The favicon's 32-unit view box mapped onto the tile: ring r 11 (stroke 2), dot r 7, centred.
    let u = tile.width / 32
    let c = NSPoint(x: tile.midX, y: tile.midY)
    NSColor(srgbRed: 0x3b / 255, green: 0x82 / 255, blue: 0xf6 / 255, alpha: 1).setStroke()
    let ring = NSBezierPath(ovalIn: NSRect(x: c.x - 11 * u, y: c.y - 11 * u, width: 22 * u, height: 22 * u))
    ring.lineWidth = 2 * u
    ring.stroke()
    NSColor(srgbRed: 0xdc / 255, green: 0x26 / 255, blue: 0x26 / 255, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: c.x - 7 * u, y: c.y - 7 * u, width: 14 * u, height: 14 * u)).fill()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

let set = FileManager.default.temporaryDirectory.appendingPathComponent("AppIcon-\(getpid()).iconset")
try? FileManager.default.removeItem(at: set)
try! FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    try! png(size).write(to: set.appendingPathComponent("icon_\(size)x\(size).png"))
    try! png(size * 2).write(to: set.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", set.path, "-o", out.path]
try! iconutil.run()
iconutil.waitUntilExit()
try? FileManager.default.removeItem(at: set)
if iconutil.terminationStatus != 0 { fatalError("iconutil failed") }
print("▸ \(out.path)")
