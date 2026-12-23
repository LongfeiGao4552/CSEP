import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Private CoreGraphics virtual display bridge (compiled via Obj-C runtime dispatch
// so no private SDK headers are needed).
private final class VirtualDisplayBridge {
    private var displayObject: AnyObject?
    private(set) var displayId: CGDirectDisplayID = 0
    private(set) var width: Int = 1280
    private(set) var height: Int = 800

    func create(width: Int, height: Int) -> Bool {
        guard
            let descriptorClass = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
            let settingsClass = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
            let modeClass = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type,
            let displayClass = NSClassFromString("CGVirtualDisplay") as? NSObject.Type
        else {
            return false
        }

        let descriptor = descriptorClass.init()
        descriptor.setValue("CSEP Virtual Desktop", forKey: "name")
        descriptor.setValue(NSNumber(value: width), forKey: "maxPixelsWide")
        descriptor.setValue(NSNumber(value: height), forKey: "maxPixelsHigh")
        descriptor.setValue(NSValue(size: NSSize(width: 340, height: 212)), forKey: "sizeInMillimeters")
        descriptor.setValue(NSNumber(value: 0x0001), forKey: "productID")
        descriptor.setValue(NSNumber(value: 0xC5E9), forKey: "vendorID")
        descriptor.setValue(NSNumber(value: 0x0001), forKey: "serialNum")
        descriptor.setValue(DispatchQueue.main, forKey: "queue")

        let initSel = NSSelectorFromString("initWithDescriptor:")
        guard let allocated = displayClass.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
              allocated.responds(to: initSel),
              let display = allocated.perform(initSel, with: descriptor)?.takeUnretainedValue() as? NSObject
        else {
            return false
        }

        let modeSel = NSSelectorFromString("initWithWidth:height:refreshRate:")
        guard let modeAlloc = modeClass.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
              modeAlloc.responds(to: modeSel)
        else {
            return false
        }

        typealias ModeInitIMP = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> AnyObject?
        let imp = unsafeBitCast(modeAlloc.method(for: modeSel), to: ModeInitIMP.self)
        guard let mode = imp(modeAlloc, modeSel, UInt(width), UInt(height), 60.0) else {
            return false
        }

        let settings = settingsClass.init()
        settings.setValue(NSNumber(value: 1), forKey: "hiDPI")
        settings.setValue([mode], forKey: "modes")

        let applySel = NSSelectorFromString("applySettings:")
        guard display.responds(to: applySel) else { return false }
        _ = display.perform(applySel, with: settings)

        if let idNum = display.value(forKey: "displayID") as? NSNumber, idNum.uint32Value != 0 {
            self.displayObject = display
            self.displayId = CGDirectDisplayID(idNum.uint32Value)
            self.width = width
            self.height = height
            return true
        }
        return false
    }

    func bounds() -> CGRect {
        if displayId != 0 {
            return CGDisplayBounds(displayId)
        }
        return CGRect(x: 0, y: 0, width: width, height: height)
    }

    func destroy() {
        displayObject = nil
        displayId = 0
    }
}

private func writeJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
}

private func checkPermissions() -> (screenRecording: Bool, accessibility: Bool) {
    let screenOk = CGPreflightScreenCaptureAccess()
    let axOk = AXIsProcessTrusted()
    return (screenOk, axOk)
}

@available(macOS 14.0, *)
private func captureDisplayJpeg(displayId: CGDirectDisplayID, width: Int, height: Int) async throws -> String {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    guard let display = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first else {
        throw NSError(domain: "CsepVirtualDesktop", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到可用的虚拟显示器。"])
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.showsCursor = true
    let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    let mutableData = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 2, userInfo: [NSLocalizedDescriptionKey: "JPEG 编码器初始化失败。"])
    }
    let options = [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary
    CGImageDestinationAddImage(destination, cgImage, options)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: "截图编码失败。"])
    }
    return (mutableData as Data).base64EncodedString()
}

private func keyCodeFor(_ raw: String) -> CGKeyCode? {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "a": return 0
    case "s": return 1
    case "d": return 2
    case "f": return 3
    case "h": return 4
    case "g": return 5
    case "z": return 6
    case "x": return 7
    case "c": return 8
    case "v": return 9
    case "b": return 11
    case "q": return 12
    case "w": return 13
    case "e": return 14
    case "r": return 15
    case "y": return 16
    case "t": return 17
    case "1": return 18
    case "2": return 19
    case "3": return 20
    case "4": return 21
    case "6": return 22
    case "5": return 23
    case "9": return 25
    case "7": return 26
    case "8": return 28
    case "0": return 29
    case "o": return 31
    case "u": return 32
    case "i": return 34
    case "p": return 35
    case "enter", "return": return 36
    case "l": return 37
    case "j": return 38
    case "k": return 40
    case "n": return 45
    case "m": return 46
    case "tab": return 48
    case "space", " ": return 49
    case "backspace": return 51
    case "escape", "esc": return 53
    case "delete", "del": return 117
    case "home": return 115
    case "end": return 119
    case "pageup", "page_up": return 116
    case "pagedown", "page_down": return 121
    case "left", "arrowleft": return 123
    case "right", "arrowright": return 124
    case "down", "arrowdown": return 125
    case "up", "arrowup": return 126
    case "f1": return 122
    case "f2": return 120
    case "f3": return 99
    case "f4": return 118
    case "f5": return 96
    case "f6": return 97
    case "f7": return 98
    case "f8": return 100
    case "f9": return 101
    case "f10": return 109
    case "f11": return 103
    case "f12": return 111
    default: return nil
    }
}

private func modifierFlagFor(_ raw: String) -> CGEventFlags? {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "cmd", "command", "meta", "super": return .maskCommand
    case "ctrl", "control": return .maskControl
    case "alt", "option": return .maskAlternate
    case "shift": return .maskShift
    default: return nil
    }
}

private func moveAppWindowsToDisplay(pid: pid_t, bounds: CGRect) {
    let appElement = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement],
          let first = windows.first
    else { return }
    var pos = CGPoint(x: bounds.origin.x + 20, y: bounds.origin.y + 20)
    var size = CGSize(width: max(600, bounds.width - 40), height: max(400, bounds.height - 40))
    if let axPos = AXValueCreate(.cgPoint, &pos) {
        AXUIElementSetAttributeValue(first, kAXPositionAttribute as CFString, axPos)
    }
    if let axSize = AXValueCreate(.cgSize, &size) {
        AXUIElementSetAttributeValue(first, kAXSizeAttribute as CFString, axSize)
    }
}

private var heldMouseButton: String? = nil

private func performAction(_ action: [String: Any], bounds: CGRect) {
    let kind = action["action"] as? String ?? ""
    let savedCursor = CGEvent(source: nil)?.location
    let toGlobal: (Int, Int) -> CGPoint = { x, y in
        CGPoint(x: bounds.origin.x + Double(x), y: bounds.origin.y + Double(y))
    }

    switch kind {
    case "move":
        let pt = toGlobal(action["x"] as? Int ?? 0, action["y"] as? Int ?? 0)
        let moveType: CGEventType = heldMouseButton == "left" ? .leftMouseDragged : (heldMouseButton == "right" ? .rightMouseDragged : .mouseMoved)
        let btn: CGMouseButton = heldMouseButton == "right" ? .right : .left
        CGEvent(mouseEventSource: nil, mouseType: moveType, mouseCursorPosition: pt, mouseButton: btn)?.post(tap: .cghidEventTap)
    case "mouse_down":
        let pt = toGlobal(action["x"] as? Int ?? 0, action["y"] as? Int ?? 0)
        let button = action["button"] as? String ?? "left"
        heldMouseButton = button
        let downType: CGEventType = button == "right" ? .rightMouseDown : (button == "middle" ? .otherMouseDown : .leftMouseDown)
        let btn: CGMouseButton = button == "right" ? .right : (button == "middle" ? .center : .left)
        CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn)?.post(tap: .cghidEventTap)
    case "mouse_up":
        let pt = toGlobal(action["x"] as? Int ?? 0, action["y"] as? Int ?? 0)
        let button = action["button"] as? String ?? "left"
        heldMouseButton = nil
        let upType: CGEventType = button == "right" ? .rightMouseUp : (button == "middle" ? .otherMouseUp : .leftMouseUp)
        let btn: CGMouseButton = button == "right" ? .right : (button == "middle" ? .center : .left)
        CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn)?.post(tap: .cghidEventTap)
    case "click", "double_click", "right_click":
        let pt = toGlobal(action["x"] as? Int ?? 0, action["y"] as? Int ?? 0)
        let right = kind == "right_click" || (action["button"] as? String) == "right"
        let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let btn: CGMouseButton = right ? .right : .left
        let clicks = kind == "double_click" ? 2 : 1
        for clickIndex in 1...clicks {
            let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn)
            let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn)
            down?.setIntegerValueField(.mouseEventClickState, value: Int64(clickIndex))
            up?.setIntegerValueField(.mouseEventClickState, value: Int64(clickIndex))
            down?.post(tap: .cghidEventTap)
            up?.post(tap: .cghidEventTap)
            if clickIndex < clicks { usleep(45_000) }
        }
        if let prev = savedCursor {
            CGWarpMouseCursorPosition(prev)
        }
    case "drag":
        let from = toGlobal(action["fromX"] as? Int ?? 0, action["fromY"] as? Int ?? 0)
        let to = toGlobal(action["toX"] as? Int ?? 0, action["toY"] as? Int ?? 0)
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left)?.post(tap: .cghidEventTap)
        for step in 1...10 {
            let t = Double(step) / 10.0
            let pt = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(12_000)
        }
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: to, mouseButton: .left)?.post(tap: .cghidEventTap)
        if let prev = savedCursor {
            CGWarpMouseCursorPosition(prev)
        }
    case "scroll":
        let pt = toGlobal(action["x"] as? Int ?? 0, action["y"] as? Int ?? 0)
        let deltaY = Int32(-(action["deltaY"] as? Int ?? 0) / 20)
        let deltaX = Int32((action["deltaX"] as? Int ?? 0) / 20)
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
        CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0)?.post(tap: .cghidEventTap)
        if let prev = savedCursor {
            CGWarpMouseCursorPosition(prev)
        }
    case "type_text":
        let text = action["text"] as? String ?? ""
        let utf16 = Array(text.utf16)
        if !utf16.isEmpty {
            let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
            let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            down?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            up?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            down?.post(tap: .cghidEventTap)
            up?.post(tap: .cghidEventTap)
        }
    case "press_key", "hotkey":
        let keys = kind == "press_key" ? [action["key"] as? String ?? ""] : (action["keys"] as? [String] ?? [])
        var flags: CGEventFlags = []
        var primaryCode: CGKeyCode?
        for item in keys {
            if let mod = modifierFlagFor(item) {
                flags.insert(mod)
            } else if let code = keyCodeFor(item) {
                primaryCode = code
            }
        }
        if let code = primaryCode {
            let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)
            let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
            down?.flags = flags
            up?.flags = flags
            down?.post(tap: .cghidEventTap)
            up?.post(tap: .cghidEventTap)
        }
    case "launch_app":
        let rawTarget = (action["target"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var launchArgs = action["args"] as? [String] ?? []
        if !rawTarget.isEmpty {
            let lower = rawTarget.lowercased()
            var appName = rawTarget
            var profileName: String? = nil
            var useNewInstance = false

            if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
                launchArgs.append(rawTarget)
                appName = FileManager.default.fileExists(atPath: "/Applications/Google Chrome.app")
                    ? "Google Chrome"
                    : (FileManager.default.fileExists(atPath: "/Applications/Microsoft Edge.app") ? "Microsoft Edge" : "Safari")
                if appName == "Google Chrome" { profileName = "chrome"; useNewInstance = true }
                else if appName == "Microsoft Edge" { profileName = "edge"; useNewInstance = true }
            } else if lower == "chrome" || lower == "google chrome" || lower == "browser" || lower == "浏览器" {
                appName = FileManager.default.fileExists(atPath: "/Applications/Google Chrome.app")
                    ? "Google Chrome"
                    : (FileManager.default.fileExists(atPath: "/Applications/Microsoft Edge.app") ? "Microsoft Edge" : "Safari")
                if appName == "Google Chrome" { profileName = "chrome"; useNewInstance = true }
                else if appName == "Microsoft Edge" { profileName = "edge"; useNewInstance = true }
            } else if lower == "edge" || lower == "msedge" || lower == "microsoft edge" {
                appName = "Microsoft Edge"
                profileName = "edge"
                useNewInstance = true
            } else if lower == "firefox" || lower == "mozilla firefox" {
                appName = "Firefox"
                useNewInstance = true
            } else if lower == "code" || lower == "vscode" || lower == "visual studio code" {
                appName = "Visual Studio Code"
                profileName = "vscode"
                useNewInstance = true
            }

            if let prof = profileName {
                let hasUserDataDir = launchArgs.contains { $0.lowercased().hasPrefix("--user-data-dir") }
                if !hasUserDataDir {
                    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
                        .appendingPathComponent("CSEP-VirtualDesktop/profiles/\(prof)", isDirectory: true)
                    try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
                    launchArgs.insert("--user-data-dir=\(base.path)", at: 0)
                }
                if !launchArgs.contains("--new-window") { launchArgs.append("--new-window") }
                if prof == "chrome" || prof == "edge" {
                    if !launchArgs.contains("--no-first-run") { launchArgs.append("--no-first-run") }
                    if !launchArgs.contains("--no-default-browser-check") { launchArgs.append("--no-default-browser-check") }
                }
            }

            let beforePids = Set(NSWorkspace.shared.runningApplications.map { $0.processIdentifier })
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            var openArgs: [String] = useNewInstance ? ["-na", appName] : ["-a", appName]
            if !launchArgs.isEmpty {
                openArgs += ["--args"] + launchArgs
            }
            task.arguments = openArgs
            try? task.run()
            task.waitUntilExit()
            for attempt in 0..<3 {
                usleep(attempt == 0 ? 550_000 : 450_000)
                let targetLower = appName.lowercased()
                let newlySpawned = NSWorkspace.shared.runningApplications.first {
                    !beforePids.contains($0.processIdentifier) &&
                    (($0.localizedName ?? "").lowercased().contains(targetLower) ||
                     ($0.bundleURL?.deletingPathExtension().lastPathComponent.lowercased().contains(targetLower) ?? false))
                }
                let running = newlySpawned ?? NSWorkspace.shared.runningApplications.first {
                    ($0.localizedName ?? "").lowercased().contains(targetLower)
                }
                if let app = running {
                    moveAppWindowsToDisplay(pid: app.processIdentifier, bounds: bounds)
                    if attempt >= 1 { break }
                }
            }
        }
    case "wait":
        let ms = max(50, min(10_000, action["ms"] as? Int ?? 500))
        usleep(useconds_t(ms * 1000))
    default:
        break
    }
}

let args = CommandLine.arguments
if args.contains("--probe") {
    let perms = checkPermissions()
    let hasVirtualDisplay = NSClassFromString("CGVirtualDisplay") != nil
    let ready = perms.screenRecording && perms.accessibility && hasVirtualDisplay
    let summary: String
    if !perms.screenRecording {
        summary = "请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中授权元机AI。"
    } else if !perms.accessibility {
        summary = "请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中授权元机AI。"
    } else if !hasVirtualDisplay {
        summary = "当前 macOS 版本不支持 CGVirtualDisplay，请切换到本机屏幕共享 (VNC) 模式。"
    } else {
        summary = "macOS 虚拟显示器环境已就绪。"
    }
    writeJson([
        "ready": ready,
        "summary": summary,
        "screenRecordingGranted": perms.screenRecording,
        "accessibilityGranted": perms.accessibility,
        "helperCompiled": true,
    ])
    exit(0)
}

let width = args.firstIndex(of: "--width").flatMap { Int(args[safe: $0 + 1] ?? "") } ?? 1280
let height = args.firstIndex(of: "--height").flatMap { Int(args[safe: $0 + 1] ?? "") } ?? 800
let perms = checkPermissions()
guard perms.screenRecording && perms.accessibility else {
    writeJson([
        "type": "error",
        "code": "PERMISSIONS_REQUIRED",
        "message": "macOS 虚拟显示器需要「屏幕录制」与「辅助功能」权限，请先在系统设置中开启。",
    ])
    exit(1)
}

let bridge = VirtualDisplayBridge()
guard bridge.create(width: width, height: height) else {
    writeJson([
        "type": "error",
        "code": "VIRTUAL_DISPLAY_FAILED",
        "message": "无法创建 macOS 虚拟显示器，建议改用「本机屏幕共享 (VNC)」模式。",
    ])
    exit(1)
}

writeJson([
    "type": "ready",
    "width": width,
    "height": height,
    "transport": "macos-virtual-display",
    "displayId": Int(bridge.displayId),
])

let group = DispatchGroup()
while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { continue }
    let id = req["id"] as? String ?? ""
    let cmd = req["cmd"] as? String ?? ""
    if cmd == "shutdown" {
        writeJson(["id": id, "ok": true])
        break
    }
    if cmd == "screenshot" {
        if #available(macOS 14.0, *) {
            group.enter()
            Task {
                do {
                    let b64 = try await captureDisplayJpeg(displayId: bridge.displayId, width: width, height: height)
                    writeJson([
                        "id": id,
                        "ok": true,
                        "data": [
                            "width": width,
                            "height": height,
                            "mimeType": "image/jpeg",
                            "data": b64,
                            "capturedAt": Int64(Date().timeIntervalSince1970 * 1000),
                        ],
                    ])
                } catch {
                    writeJson(["id": id, "ok": false, "error": error.localizedDescription])
                }
                group.leave()
            }
            group.wait()
        } else {
            writeJson(["id": id, "ok": false, "error": "macOS 虚拟显示器截屏需要 macOS 14 及以上版本。"])
        }
    } else if cmd == "action", let action = req["action"] as? [String: Any] {
        performAction(action, bounds: bridge.bounds())
        writeJson(["id": id, "ok": true, "data": [:]])
    } else {
        writeJson(["id": id, "ok": false, "error": "Unsupported command"])
    }
}

bridge.destroy()

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
