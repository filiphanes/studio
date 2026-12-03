// The on-screen windows of one process, as JSON: [{ name, x, y, width, height, layer }] (macOS).
// ext/gst/test/gst-workflow.test.mjs runs it to see that a screen output opened its window:
//   swift ext/gst/test/helpers/windows.swift <pid>
import CoreGraphics
import Foundation
let pid = Int(CommandLine.arguments[1]) ?? 0
let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
var out: [[String: Any]] = []
for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid {
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  out.append(["name": w[kCGWindowName as String] as? String ?? "", "x": b["X"] ?? 0, "y": b["Y"] ?? 0, "width": b["Width"] ?? 0, "height": b["Height"] ?? 0, "layer": w[kCGWindowLayer as String] ?? 0])
}
print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
