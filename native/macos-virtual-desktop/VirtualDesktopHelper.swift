import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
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

private let rtldDefaultHandle = UnsafeMutableRawPointer(bitPattern: -2)
private var streamCapturerStorage: AnyObject? = nil

private func hasLegacyDisplayCapture() -> Bool {
    return dlsym(rtldDefaultHandle, "CGDisplayCreateImage") != nil
}

private func captureLegacyDisplayImage(displayId: CGDirectDisplayID) -> CGImage? {
    typealias CGDisplayCreateImageFn = @convention(c) (CGDirectDisplayID) -> Unmanaged<CGImage>?
    guard let sym = dlsym(rtldDefaultHandle, "CGDisplayCreateImage") else {
        return nil
    }
    let fn = unsafeBitCast(sym, to: CGDisplayCreateImageFn.self)
    return fn(displayId)?.takeRetainedValue()
}

private func resizeIfNeeded(_ image: CGImage, width: Int, height: Int) -> CGImage {
    if image.width == width && image.height == height {
        return image
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return image
    }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return ctx.makeImage() ?? image
}

private func encodeJpeg(_ cgImage: CGImage, width: Int, height: Int) throws -> String {
    let finalImage = resizeIfNeeded(cgImage, width: width, height: height)
    let mutableData = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 2, userInfo: [NSLocalizedDescriptionKey: "JPEG 编码器初始化失败。"])
    }
    let options = [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary
    CGImageDestinationAddImage(destination, finalImage, options)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: "截图编码失败。"])
    }
    return (mutableData as Data).base64EncodedString()
}

@available(macOS 12.3, *)
private func findSCDisplay(displayId: CGDirectDisplayID, timeoutSeconds: Double = 6.0) throws -> SCDisplay {
    let sem = DispatchSemaphore(value: 0)
    var found: SCDisplay?
    var capturedError: Error?
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
        if let error = error {
            capturedError = error
        } else if let content = content {
            found = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first
        }
        sem.signal()
    }
    if sem.wait(timeout: .now() + timeoutSeconds) == .timedOut {
        throw NSError(domain: "CsepVirtualDesktop", code: 4, userInfo: [NSLocalizedDescriptionKey: "获取虚拟显示器列表超时。"])
    }
    if let err = capturedError {
        throw err
    }
    guard let display = found else {
        throw NSError(domain: "CsepVirtualDesktop", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到可用的虚拟显示器。"])
    }
    return display
}

@available(macOS 14.0, *)
private func captureDisplayViaScreenshotManager(displayId: CGDirectDisplayID, width: Int, height: Int) throws -> CGImage {
    let display = try findSCDisplay(displayId: displayId)
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.showsCursor = true

    let sem = DispatchSemaphore(value: 0)
    var resultImage: CGImage?
    var capturedError: Error?
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
        resultImage = image
        capturedError = error
        sem.signal()
    }
    if sem.wait(timeout: .now() + 8.0) == .timedOut {
        throw NSError(domain: "CsepVirtualDesktop", code: 5, userInfo: [NSLocalizedDescriptionKey: "虚拟显示器截屏超时。"])
    }
    if let err = capturedError {
        throw err
    }
    guard let image = resultImage else {
        throw NSError(domain: "CsepVirtualDesktop", code: 6, userInfo: [NSLocalizedDescriptionKey: "未能获取虚拟显示器画面。"])
    }
    return image
}

@available(macOS 12.3, *)
private final class PersistentSCStreamCapturer: NSObject, SCStreamOutput {
    private let lock = NSLock()
    private let ciContext = CIContext(options: nil)
    private let queue = DispatchQueue(label: "cn.longdao.csep.virtual-desktop.scstream", qos: .userInteractive)
    private var stream: SCStream?
    private var latestImage: CGImage?
    private var firstFrameSignaled = false
    private let firstFrameSem = DispatchSemaphore(value: 0)
    private var activeDisplayId: CGDirectDisplayID = 0
    private var activeWidth: Int = 0
    private var activeHeight: Int = 0

    func start(displayId: CGDirectDisplayID, width: Int, height: Int) throws {
        lock.lock()
        let alreadyRunning = stream != nil && activeDisplayId == displayId && activeWidth == width && activeHeight == height
        lock.unlock()
        if alreadyRunning {
            return
        }
        stop()
        let display = try findSCDisplay(displayId: displayId)
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.showsCursor = true
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
        config.queueDepth = 3

        let scStream = SCStream(filter: filter, configuration: config, delegate: nil)
        try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)

        let startSem = DispatchSemaphore(value: 0)
        var startError: Error?
        scStream.startCapture { error in
            startError = error
            startSem.signal()
        }
        if startSem.wait(timeout: .now() + 6.0) == .timedOut {
            throw NSError(domain: "CsepVirtualDesktop", code: 7, userInfo: [NSLocalizedDescriptionKey: "启动 ScreenCaptureKit 采集流超时。"])
        }
        if let err = startError {
            throw err
        }
        lock.lock()
        self.stream = scStream
        self.activeDisplayId = displayId
        self.activeWidth = width
        self.activeHeight = height
        lock.unlock()
    }

    func captureImage(displayId: CGDirectDisplayID, width: Int, height: Int) throws -> CGImage {
        try start(displayId: displayId, width: width, height: height)
        lock.lock()
        let existing = latestImage
        lock.unlock()
        if let img = existing {
            return img
        }
        _ = firstFrameSem.wait(timeout: .now() + 3.0)
        lock.lock()
        let afterWait = latestImage
        lock.unlock()
        if let img = afterWait {
            return img
        }
        throw NSError(domain: "CsepVirtualDesktop", code: 8, userInfo: [NSLocalizedDescriptionKey: "ScreenCaptureKit 采集流未返回首帧画面。"])
    }

    func stop() {
        lock.lock()
        let current = stream
        stream = nil
        latestImage = nil
        activeDisplayId = 0
        lock.unlock()
        guard let scStream = current else { return }
        let stopSem = DispatchSemaphore(value: 0)
        scStream.stopCapture { _ in
            stopSem.signal()
        }
        _ = stopSem.wait(timeout: .now() + 2.0)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferIsValid(sampleBuffer) else { return }
        if let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let attachments = attachmentsArray.first,
           let statusRaw = attachments[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw),
           status != .complete {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ciImage = CIImage(cvImageBuffer: pixelBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else { return }
        lock.lock()
        latestImage = cgImage
        let shouldSignal = !firstFrameSignaled
        if shouldSignal { firstFrameSignaled = true }
        lock.unlock()
        if shouldSignal {
            firstFrameSem.signal()
        }
    }
}

private func stopActiveCapturer() {
    if #available(macOS 12.3, *), let capturer = streamCapturerStorage as? PersistentSCStreamCapturer {
        capturer.stop()
        streamCapturerStorage = nil
    }
}

private func captureDisplayJpeg(displayId: CGDirectDisplayID, width: Int, height: Int) throws -> String {
    if #available(macOS 14.0, *) {
        let image = try captureDisplayViaScreenshotManager(displayId: displayId, width: width, height: height)
        return try encodeJpeg(image, width: width, height: height)
    }
    if #available(macOS 12.3, *) {
        let capturer: PersistentSCStreamCapturer
        if let existing = streamCapturerStorage as? PersistentSCStreamCapturer {
            capturer = existing
        } else {
            let created = PersistentSCStreamCapturer()
            streamCapturerStorage = created
            capturer = created
        }
        do {
            let image = try capturer.captureImage(displayId: displayId, width: width, height: height)
            return try encodeJpeg(image, width: width, height: height)
        } catch {
            capturer.stop()
            streamCapturerStorage = nil
            if let fallback = captureLegacyDisplayImage(displayId: displayId) {
                return try encodeJpeg(fallback, width: width, height: height)
            }
            throw error
        }
    }
    if let legacyImage = captureLegacyDisplayImage(displayId: displayId) {
        return try encodeJpeg(legacyImage, width: width, height: height)
    }
    throw NSError(domain: "CsepVirtualDesktop", code: 9, userInfo: [NSLocalizedDescriptionKey: "无法截取当前 macOS 虚拟显示器画面，请检查「屏幕录制」权限。"])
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

@discardableResult
private func moveAppWindowsToDisplay(pid: pid_t, bounds: CGRect) -> Bool {
    let appElement = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement],
          let first = windows.first
    else { return false }
    var pos = CGPoint(x: bounds.origin.x + 20, y: bounds.origin.y + 20)
    var size = CGSize(width: max(600, bounds.width - 40), height: max(400, bounds.height - 40))
    if let axPos = AXValueCreate(.cgPoint, &pos) {
        AXUIElementSetAttributeValue(first, kAXPositionAttribute as CFString, axPos)
    }
    if let axSize = AXValueCreate(.cgSize, &size) {
        AXUIElementSetAttributeValue(first, kAXSizeAttribute as CFString, axSize)
    }
    return true
}

private var heldMouseButton: String? = nil
private var launchedInstancePids: Set<pid_t> = []
private var launchedProfileDirs: Set<URL> = []
private var touchedSharedAppPids: Set<pid_t> = []
private var cleanedUpVirtualDisplayApps = false

private func clearChromiumCrashFlag(profileDir: URL) {
    let prefsUrl = profileDir.appendingPathComponent("Default/Preferences")
    guard var text = try? String(contentsOf: prefsUrl, encoding: .utf8) else { return }
    let original = text
    text = text.replacingOccurrences(of: "\"exit_type\":\"Crashed\"", with: "\"exit_type\":\"Normal\"")
    text = text.replacingOccurrences(of: "\"exit_type\": \"Crashed\"", with: "\"exit_type\": \"Normal\"")
    text = text.replacingOccurrences(of: "\"exited_cleanly\":false", with: "\"exited_cleanly\":true")
    text = text.replacingOccurrences(of: "\"exited_cleanly\": false", with: "\"exited_cleanly\": true")
    if text != original {
        try? text.write(to: prefsUrl, atomically: true, encoding: .utf8)
    }
}

private func parsedHostPid() -> pid_t {
    let argv = CommandLine.arguments
    if let idx = argv.firstIndex(of: "--host-pid"), idx + 1 < argv.count,
       let parsed = Int32(argv[idx + 1]), parsed > 0 {
        return pid_t(parsed)
    }
    return 0
}

private func hostAppBundleUrl() -> URL? {
    guard let execPath = CommandLine.arguments.first, !execPath.isEmpty else { return nil }
    var url = URL(fileURLWithPath: execPath).standardizedFileURL
    for _ in 0..<8 {
        if url.pathExtension.lowercased() == "app" {
            return url
        }
        let parent = url.deletingLastPathComponent()
        if parent.path == url.path { break }
        url = parent
    }
    return nil
}

private func protectedHostPids() -> Set<pid_t> {
    var protected: Set<pid_t> = [getpid(), getppid()]
    let explicitHostPid = parsedHostPid()
    if explicitHostPid > 0 {
        protected.insert(explicitHostPid)
    }
    var hostBundleIds: Set<String> = ["cn.longdao.longsilicon"]
    let hostBundlePath = hostAppBundleUrl()?.path
    for pid in protected where pid > 0 {
        if let app = NSRunningApplication(processIdentifier: pid),
           let bundleId = app.bundleIdentifier,
           !bundleId.isEmpty {
            hostBundleIds.insert(bundleId)
        }
    }
    for app in NSWorkspace.shared.runningApplications {
        let pid = app.processIdentifier
        if pid <= 0 { continue }
        if let bundleId = app.bundleIdentifier, hostBundleIds.contains(bundleId) {
            protected.insert(pid)
            continue
        }
        if let expectedPath = hostBundlePath,
           let appPath = app.bundleURL?.standardizedFileURL.path,
           appPath == expectedPath {
            protected.insert(pid)
        }
    }
    return protected
}

private func minimizeAppWindowsOnDisplay(pid: pid_t, bounds: CGRect, mainBounds: CGRect) {
    let appElement = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement]
    else { return }
    for win in windows {
        var posVal: CFTypeRef?
        var sizeVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posVal) == .success,
              AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeVal) == .success,
              let posRef = posVal,
              let sizeRef = sizeVal
        else { continue }
        var pos = CGPoint.zero
        var size = CGSize.zero
        guard CFGetTypeID(posRef) == AXValueGetTypeID(),
              CFGetTypeID(sizeRef) == AXValueGetTypeID(),
              AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
              AXValueGetValue(sizeRef as! AXValue, .cgSize, &size)
        else { continue }
        let center = CGPoint(x: pos.x + size.width / 2.0, y: pos.y + size.height / 2.0)
        if bounds.contains(center) && !mainBounds.contains(center) {
            _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, NSNumber(value: true))
        }
    }
}

private func cleanupVirtualDisplayApps(displayId: CGDirectDisplayID, bounds: CGRect) {
    guard !cleanedUpVirtualDisplayApps else { return }
    cleanedUpVirtualDisplayApps = true

    let protectedPids = protectedHostPids()
    let ownedPids = launchedInstancePids.subtracting(protectedPids)
    launchedInstancePids.removeAll()
    let profileDirs = launchedProfileDirs
    launchedProfileDirs.removeAll()
    let touchedPids = touchedSharedAppPids.subtracting(protectedPids).subtracting(ownedPids)
    touchedSharedAppPids.removeAll()

    // 1. Force-terminate apps spawned specifically for this virtual desktop session directly
    // so browsers/editors never pop up blocking quit, save, or beforeunload confirmation dialogs.
    var activeOwnedPids: Set<pid_t> = []
    for pid in ownedPids {
        if pid <= 0 { continue }
        if let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated {
            _ = app.forceTerminate()
            activeOwnedPids.insert(pid)
        }
    }

    // 2. Wait briefly for terminated instances to vanish before destroying the virtual display.
    if !activeOwnedPids.isEmpty {
        let deadline = Date().addingTimeInterval(0.6)
        while Date() < deadline {
            let stillAlive = activeOwnedPids.contains { pid in
                if let app = NSRunningApplication(processIdentifier: pid) {
                    return !app.isTerminated
                }
                return false
            }
            if !stillAlive { break }
            usleep(25_000)
        }
        for pid in activeOwnedPids {
            if let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated {
                _ = kill(pid, SIGKILL)
            }
        }
    }

    // 3. Reset Chromium abnormal-exit markers in isolated profiles so the next session
    // starts cleanly without a "Restore pages?" bubble while keeping cookies and logins.
    for dir in profileDirs {
        clearChromiumCrashFlag(profileDir: dir)
    }

    // 4. Only for pre-existing shared apps explicitly touched by this session—and ONLY when
    // the virtual display is genuinely disjoint from the primary display—minimize windows
    // strictly inside the virtual display so we never touch the host client or main-screen apps.
    let mainDisplayId = CGMainDisplayID()
    let mainBounds = CGDisplayBounds(mainDisplayId)
    let isIsolatedDisplay = displayId != 0 && displayId != mainDisplayId && !bounds.intersects(mainBounds)
    guard isIsolatedDisplay, !touchedPids.isEmpty else { return }

    for pid in touchedPids {
        if let app = NSRunningApplication(processIdentifier: pid),
           !app.isTerminated,
           app.activationPolicy == .regular {
            minimizeAppWindowsOnDisplay(pid: pid, bounds: bounds, mainBounds: mainBounds)
        }
    }
}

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
        let rawLaunchArgs = action["args"] as? [String] ?? []
        let dangerousArgPrefixes = [
            "--user-data-dir", "--profile-directory", "--no-sandbox", "--disable-web-security",
            "--remote-debugging-port", "--remote-debugging-pipe", "--gpu-launcher",
            "--renderer-cmd-prefix", "--utility-cmd-prefix", "--ppapi-plugin-launcher",
            "--load-extension", "--disable-extensions-except", "--proxy-server", "--proxy-pac-url",
        ]
        var launchArgs = rawLaunchArgs.filter { arg in
            let lowerArg = arg.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !dangerousArgPrefixes.contains { lowerArg == $0 || lowerArg.hasPrefix("\($0)=") }
        }
        if !rawTarget.isEmpty && !rawTarget.hasPrefix("-") && !rawTarget.hasPrefix("//") && !rawTarget.hasPrefix("\\\\") {
            let lower = rawTarget.lowercased()
            if lower.contains(":"), !lower.hasPrefix("http://"), !lower.hasPrefix("https://") {
                break
            }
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
                    if prof == "chrome" || prof == "edge" {
                        clearChromiumCrashFlag(profileDir: base)
                        launchedProfileDirs.insert(base)
                    }
                    launchArgs.insert("--user-data-dir=\(base.path)", at: 0)
                }
                if !launchArgs.contains("--new-window") { launchArgs.append("--new-window") }
                if prof == "chrome" || prof == "edge" {
                    if !launchArgs.contains("--no-first-run") { launchArgs.append("--no-first-run") }
                    if !launchArgs.contains("--no-default-browser-check") { launchArgs.append("--no-default-browser-check") }
                    if !launchArgs.contains("--disable-session-crashed-bubble") { launchArgs.append("--disable-session-crashed-bubble") }
                }
            }

            let beforePids = Set(NSWorkspace.shared.runningApplications.map { $0.processIdentifier })
            let protectedPids = protectedHostPids()
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            var openArgs: [String] = useNewInstance ? ["-na", appName] : ["-a", appName]
            if !launchArgs.isEmpty {
                openArgs += ["--args"] + launchArgs
            }
            task.arguments = openArgs
            try? task.run()
            task.waitUntilExit()
            for attempt in 0..<5 {
                usleep(attempt == 0 ? 450_000 : 350_000)
                let targetLower = appName.lowercased()
                let spawnedRegularApps = NSWorkspace.shared.runningApplications.filter {
                    !beforePids.contains($0.processIdentifier) &&
                    !protectedPids.contains($0.processIdentifier) &&
                    $0.activationPolicy == .regular
                }
                for spawned in spawnedRegularApps {
                    launchedInstancePids.insert(spawned.processIdentifier)
                }
                let newlySpawned = spawnedRegularApps.first {
                    ($0.localizedName ?? "").lowercased().contains(targetLower) ||
                    ($0.bundleURL?.deletingPathExtension().lastPathComponent.lowercased().contains(targetLower) ?? false)
                } ?? spawnedRegularApps.first
                let existingOwned = NSWorkspace.shared.runningApplications.first {
                    launchedInstancePids.contains($0.processIdentifier) &&
                    !protectedPids.contains($0.processIdentifier) &&
                    (($0.localizedName ?? "").lowercased().contains(targetLower) ||
                     ($0.bundleURL?.deletingPathExtension().lastPathComponent.lowercased().contains(targetLower) ?? false))
                }
                let running: NSRunningApplication?
                if useNewInstance {
                    running = newlySpawned ?? existingOwned
                } else {
                    running = newlySpawned ?? existingOwned ?? NSWorkspace.shared.runningApplications.first {
                        !protectedPids.contains($0.processIdentifier) &&
                        ($0.localizedName ?? "").lowercased().contains(targetLower)
                    }
                }
                if let app = running, !protectedPids.contains(app.processIdentifier) {
                    if !launchedInstancePids.contains(app.processIdentifier) {
                        touchedSharedAppPids.insert(app.processIdentifier)
                    }
                    let moved = moveAppWindowsToDisplay(pid: app.processIdentifier, bounds: bounds)
                    if moved && (newlySpawned != nil || !useNewInstance || attempt >= 1) {
                        break
                    }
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

private let args = CommandLine.arguments
if args.contains("--probe") {
    let perms = checkPermissions()
    let hasVirtualDisplay = NSClassFromString("CGVirtualDisplay") != nil
    let captureBackend: String
    if #available(macOS 14.0, *) {
        captureBackend = "scscreenshot"
    } else if #available(macOS 12.3, *) {
        captureBackend = "scstream"
    } else if hasLegacyDisplayCapture() {
        captureBackend = "cgdisplay"
    } else {
        captureBackend = "none"
    }
    let ready = perms.screenRecording && perms.accessibility && hasVirtualDisplay && captureBackend != "none"
    let summary: String
    if !perms.screenRecording {
        summary = "请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中授权元机AI。"
    } else if !perms.accessibility {
        summary = "请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中授权元机AI。"
    } else if !hasVirtualDisplay {
        summary = "当前 macOS 设备不支持 CGVirtualDisplay，请切换到本机屏幕共享 (VNC) 模式。"
    } else if captureBackend == "none" {
        summary = "当前 macOS 版本缺少可用的屏幕采集接口，请切换到本机屏幕共享 (VNC) 模式。"
    } else {
        summary = "macOS 虚拟显示器环境已就绪。"
    }
    writeJson([
        "ready": ready,
        "summary": summary,
        "screenRecordingGranted": perms.screenRecording,
        "accessibilityGranted": perms.accessibility,
        "helperCompiled": true,
        "captureBackend": captureBackend,
    ])
    exit(0)
}

private let width = args.firstIndex(of: "--width").flatMap { Int(args[safe: $0 + 1] ?? "") } ?? 1280
private let height = args.firstIndex(of: "--height").flatMap { Int(args[safe: $0 + 1] ?? "") } ?? 800
private let perms = checkPermissions()
guard perms.screenRecording && perms.accessibility else {
    writeJson([
        "type": "error",
        "code": "PERMISSIONS_REQUIRED",
        "message": "macOS 虚拟显示器需要「屏幕录制」与「辅助功能」权限，请先在系统设置中开启。",
    ])
    exit(1)
}

private let bridge = VirtualDisplayBridge()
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

while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { continue }
    let id = req["id"] as? String ?? ""
    let cmd = req["cmd"] as? String ?? ""
    if cmd == "shutdown" {
        stopActiveCapturer()
        cleanupVirtualDisplayApps(displayId: bridge.displayId, bounds: bridge.bounds())
        writeJson(["id": id, "ok": true])
        break
    }
    if cmd == "screenshot" {
        do {
            let b64 = try captureDisplayJpeg(displayId: bridge.displayId, width: width, height: height)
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
    } else if cmd == "action", let action = req["action"] as? [String: Any] {
        performAction(action, bounds: bridge.bounds())
        writeJson(["id": id, "ok": true, "data": [:]])
    } else {
        writeJson(["id": id, "ok": false, "error": "Unsupported command"])
    }
}

stopActiveCapturer()
cleanupVirtualDisplayApps(displayId: bridge.displayId, bounds: bridge.bounds())
bridge.destroy()

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
