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
    private let displayQueue = DispatchQueue(label: "cn.longdao.csep.virtual-desktop.display", qos: .userInteractive)
    private(set) var displayId: CGDirectDisplayID = 0
    private(set) var width: Int = 1280
    private(set) var height: Int = 800
    private(set) var lastError: String = ""

    private static func onlineDisplays() -> [CGDirectDisplayID] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(UInt32(ids.count), &ids, &count) == .success, count > 0 else {
            return []
        }
        return Array(ids.prefix(Int(count)))
    }

    static func isIsolatedFromMain(_ displayId: CGDirectDisplayID) -> Bool {
        guard displayId != 0 else { return false }
        let mainId = CGMainDisplayID()
        guard displayId != mainId else { return false }
        guard CGDisplayIsOnline(displayId) != 0 else { return false }
        if CGDisplayIsInMirrorSet(displayId) != 0 || CGDisplayMirrorsDisplay(displayId) != kCGNullDirectDisplay {
            return false
        }
        let vBounds = CGDisplayBounds(displayId)
        let mainBounds = CGDisplayBounds(mainId)
        guard vBounds.width > 0, vBounds.height > 0 else { return false }
        return !vBounds.intersects(mainBounds)
    }

    private static func overlapsAnyOtherDisplay(_ displayId: CGDirectDisplayID) -> Bool {
        let vBounds = CGDisplayBounds(displayId)
        guard vBounds.width > 0, vBounds.height > 0 else { return true }
        let mainId = CGMainDisplayID()
        if vBounds.intersects(CGDisplayBounds(mainId)) {
            return true
        }
        for otherId in onlineDisplays() where otherId != displayId && otherId != mainId {
            if CGDisplayMirrorsDisplay(otherId) == displayId { continue }
            let otherBounds = CGDisplayBounds(otherId)
            if otherBounds.width > 0, otherBounds.height > 0, vBounds.intersects(otherBounds) {
                return true
            }
        }
        return false
    }

    private static func configureAsIndependentExtendedDisplay(_ displayId: CGDirectDisplayID) -> Bool {
        let mainId = CGMainDisplayID()
        guard displayId != 0, displayId != mainId else { return false }
        let mainBounds = CGDisplayBounds(mainId)
        var maxRightX = Int32(ceil(mainBounds.maxX))
        let online = onlineDisplays()
        for otherId in online where otherId != displayId {
            if CGDisplayMirrorsDisplay(otherId) == displayId { continue }
            let otherBounds = CGDisplayBounds(otherId)
            if otherBounds.width > 0 && otherBounds.height > 0 {
                maxRightX = max(maxRightX, Int32(ceil(otherBounds.maxX)))
            }
        }
        if maxRightX <= 0 {
            maxRightX = max(1, Int32(ceil(mainBounds.width)))
        }
        let originY = Int32(round(mainBounds.origin.y))

        var configRef: CGDisplayConfigRef? = nil
        guard CGBeginDisplayConfiguration(&configRef) == .success, let config = configRef else {
            return false
        }
        if CGConfigureDisplayMirrorOfDisplay(config, displayId, kCGNullDirectDisplay) != .success {
            _ = CGCancelDisplayConfiguration(config)
            return false
        }
        for otherId in online where otherId != displayId {
            if CGDisplayMirrorsDisplay(otherId) == displayId {
                _ = CGConfigureDisplayMirrorOfDisplay(config, otherId, kCGNullDirectDisplay)
            }
        }
        if CGConfigureDisplayOrigin(config, displayId, maxRightX, originY) != .success {
            _ = CGCancelDisplayConfiguration(config)
            return false
        }
        return CGCompleteDisplayConfiguration(config, .forSession) == .success
    }

    func isIsolated() -> Bool {
        return VirtualDisplayBridge.isIsolatedFromMain(displayId) && CGDisplayIsActive(displayId) != 0
    }

    func ensureIsolated(timeoutSeconds: Double = 1.5) -> Bool {
        guard displayId != 0 else { return false }
        if isIsolated() && !VirtualDisplayBridge.overlapsAnyOtherDisplay(displayId) {
            syncLogicalDimensions()
            return true
        }
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if CGDisplayIsOnline(displayId) != 0 {
                let needsConfig =
                    CGDisplayIsInMirrorSet(displayId) != 0 ||
                    CGDisplayMirrorsDisplay(displayId) != kCGNullDirectDisplay ||
                    CGDisplayIsActive(displayId) == 0 ||
                    VirtualDisplayBridge.overlapsAnyOtherDisplay(displayId)
                if needsConfig {
                    _ = VirtualDisplayBridge.configureAsIndependentExtendedDisplay(displayId)
                    usleep(180_000)
                }
                if isIsolated() && !VirtualDisplayBridge.overlapsAnyOtherDisplay(displayId) {
                    syncLogicalDimensions()
                    return true
                }
            }
            usleep(120_000)
        }
        return false
    }

    private func syncLogicalDimensions() {
        guard displayId != 0 else { return }
        let b = CGDisplayBounds(displayId)
        if b.width >= 320 && b.height >= 240 {
            self.width = Int(round(b.width))
            self.height = Int(round(b.height))
        }
    }

    func create(width: Int, height: Int) -> Bool {
        lastError = ""
        guard
            let descriptorClass = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
            let settingsClass = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
            let modeClass = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type,
            let displayClass = NSClassFromString("CGVirtualDisplay") as? NSObject.Type
        else {
            lastError = "当前 macOS 设备不支持 CGVirtualDisplay，建议改用「本机屏幕共享 (VNC)」模式。"
            return false
        }

        let descriptor = descriptorClass.init()
        descriptor.setValue("CSEP Virtual Desktop", forKey: "name")
        descriptor.setValue(NSNumber(value: width), forKey: "maxPixelsWide")
        descriptor.setValue(NSNumber(value: height), forKey: "maxPixelsHigh")
        descriptor.setValue(
            NSValue(size: NSSize(width: Double(width) * 0.265, height: Double(height) * 0.265)),
            forKey: "sizeInMillimeters"
        )
        descriptor.setValue(NSNumber(value: 0x0001), forKey: "productID")
        descriptor.setValue(NSNumber(value: 0xC5E9), forKey: "vendorID")
        descriptor.setValue(NSNumber(value: 0x0001), forKey: "serialNum")
        descriptor.setValue(displayQueue, forKey: "queue")

        let initSel = NSSelectorFromString("initWithDescriptor:")
        guard let allocated = displayClass.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
              allocated.responds(to: initSel),
              let display = allocated.perform(initSel, with: descriptor)?.takeUnretainedValue() as? NSObject
        else {
            lastError = "无法初始化 macOS 虚拟显示器，建议改用「本机屏幕共享 (VNC)」模式。"
            return false
        }

        let modeSel = NSSelectorFromString("initWithWidth:height:refreshRate:")
        guard let modeAlloc = modeClass.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
              modeAlloc.responds(to: modeSel)
        else {
            lastError = "无法配置 macOS 虚拟显示器分辨率模式。"
            return false
        }

        typealias ModeInitIMP = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> AnyObject?
        let imp = unsafeBitCast(modeAlloc.method(for: modeSel), to: ModeInitIMP.self)
        guard let mode = imp(modeAlloc, modeSel, UInt(width), UInt(height), 60.0) else {
            lastError = "无法创建 macOS 虚拟显示器分辨率模式。"
            return false
        }

        let settings = settingsClass.init()
        // Use 1x logical-to-pixel scaling so display bounds, CGEvent coordinates, and screenshots align 1:1.
        settings.setValue(NSNumber(value: 0), forKey: "hiDPI")
        settings.setValue([mode], forKey: "modes")

        let applySel = NSSelectorFromString("applySettings:")
        guard display.responds(to: applySel) else {
            lastError = "当前 macOS 版本不支持应用虚拟显示器配置。"
            return false
        }
        _ = display.perform(applySel, with: settings)

        guard let idNum = display.value(forKey: "displayID") as? NSNumber, idNum.uint32Value != 0 else {
            lastError = "无法获取新建 macOS 虚拟显示器标识，建议改用「本机屏幕共享 (VNC)」模式。"
            return false
        }
        let createdId = CGDirectDisplayID(idNum.uint32Value)
        guard createdId != CGMainDisplayID() else {
            lastError = "虚拟显示器标识与物理主屏冲突，已中止以防误操作主屏幕。"
            return false
        }

        self.displayObject = display
        self.displayId = createdId
        self.width = width
        self.height = height

        // Force un-mirroring and place the virtual display as a disjoint extended screen to the right of existing displays.
        guard ensureIsolated(timeoutSeconds: 4.5) else {
            let mirrored = CGDisplayIsInMirrorSet(createdId) != 0 || CGDisplayMirrorsDisplay(createdId) != kCGNullDirectDisplay
            destroy()
            lastError = mirrored
                ? "macOS 虚拟副屏仍处于镜像主屏状态，已中止连接以防误操作主屏幕。请在「系统设置 → 显示器」关闭镜像，或切换「本机屏幕共享 (VNC)」模式。"
                : "macOS 虚拟副屏未能以独立扩展屏模式上线，已中止连接以防回退到主屏幕。"
            return false
        }

        // Wait until ScreenCaptureKit explicitly exposes this exact virtual display ID (never falling back to main display).
        if #available(macOS 12.3, *) {
            do {
                _ = try findSCDisplay(displayId: createdId, timeoutSeconds: 4.0, maxAttempts: 8)
            } catch {
                destroy()
                lastError = error.localizedDescription
                return false
            }
        }
        return true
    }

    func bounds() -> CGRect {
        if displayId != 0 {
            return CGDisplayBounds(displayId)
        }
        return CGRect.zero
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

private func encodeJpeg(_ cgImage: CGImage, width: Int, height: Int, quality: Double = 0.8) throws -> String {
    let finalImage = resizeIfNeeded(cgImage, width: width, height: height)
    let mutableData = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 2, userInfo: [NSLocalizedDescriptionKey: "JPEG 编码器初始化失败。"])
    }
    let clampedQuality = max(0.35, min(0.95, quality))
    let options = [kCGImageDestinationLossyCompressionQuality: clampedQuality] as CFDictionary
    CGImageDestinationAddImage(destination, finalImage, options)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: "截图编码失败。"])
    }
    return (mutableData as Data).base64EncodedString()
}

@available(macOS 12.3, *)
private func findSCDisplay(displayId: CGDirectDisplayID, timeoutSeconds: Double = 6.0, maxAttempts: Int = 5) throws -> SCDisplay {
    guard VirtualDisplayBridge.isIsolatedFromMain(displayId) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 10, userInfo: [NSLocalizedDescriptionKey: "虚拟副屏未处于独立扩展屏状态，已禁止回退到物理主屏。"])
    }
    var lastError: Error?
    for attempt in 0..<max(1, maxAttempts) {
        let sem = DispatchSemaphore(value: 0)
        var found: SCDisplay?
        var capturedError: Error?
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            if let error = error {
                capturedError = error
            } else if let content = content {
                // Strictly require the exact virtual display ID; never fall back to the primary physical display.
                found = content.displays.first(where: { $0.displayID == displayId })
            }
            sem.signal()
        }
        if sem.wait(timeout: .now() + timeoutSeconds) == .timedOut {
            lastError = NSError(domain: "CsepVirtualDesktop", code: 4, userInfo: [NSLocalizedDescriptionKey: "获取虚拟显示器列表超时。"])
        } else if let err = capturedError {
            throw err
        } else if let display = found {
            return display
        } else {
            lastError = NSError(domain: "CsepVirtualDesktop", code: 1, userInfo: [NSLocalizedDescriptionKey: "未在 ScreenCaptureKit 中找到独立的虚拟副屏（已禁止回退到物理主屏），请检查「屏幕录制」权限或重试。"])
        }
        if attempt + 1 < maxAttempts {
            usleep(250_000)
        }
    }
    throw lastError ?? NSError(domain: "CsepVirtualDesktop", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到独立的 macOS 虚拟副屏。"])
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

private func captureDisplayImage(displayId: CGDirectDisplayID, width: Int, height: Int) throws -> CGImage {
    guard VirtualDisplayBridge.isIsolatedFromMain(displayId) else {
        throw NSError(domain: "CsepVirtualDesktop", code: 10, userInfo: [NSLocalizedDescriptionKey: "虚拟副屏已脱离独立扩展屏状态，已阻止截屏以防采集到物理主屏。"])
    }
    if #available(macOS 14.0, *) {
        return try captureDisplayViaScreenshotManager(displayId: displayId, width: width, height: height)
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
            return try capturer.captureImage(displayId: displayId, width: width, height: height)
        } catch {
            capturer.stop()
            streamCapturerStorage = nil
            if let fallback = captureLegacyDisplayImage(displayId: displayId) {
                return fallback
            }
            throw error
        }
    }
    if let legacyImage = captureLegacyDisplayImage(displayId: displayId) {
        return legacyImage
    }
    throw NSError(domain: "CsepVirtualDesktop", code: 9, userInfo: [NSLocalizedDescriptionKey: "无法截取当前 macOS 虚拟显示器画面，请检查「屏幕录制」权限。"])
}

private func captureDisplayJpeg(
    displayId: CGDirectDisplayID,
    logicalWidth: Int,
    logicalHeight: Int,
    targetWidth: Int,
    targetHeight: Int,
    quality: Double,
    crop: [String: Any]?
) throws -> (base64: String, width: Int, height: Int) {
    let rawImage = try captureDisplayImage(displayId: displayId, width: logicalWidth, height: logicalHeight)
    if let crop = crop {
        let cx = max(0, min(logicalWidth - 32, crop["x"] as? Int ?? 0))
        let cy = max(0, min(logicalHeight - 32, crop["y"] as? Int ?? 0))
        let cw = max(32, min(logicalWidth - cx, crop["width"] as? Int ?? 320))
        let ch = max(32, min(logicalHeight - cy, crop["height"] as? Int ?? 240))
        let scaleX = Double(rawImage.width) / Double(max(1, logicalWidth))
        let scaleY = Double(rawImage.height) / Double(max(1, logicalHeight))
        let cropRect = CGRect(
            x: Double(cx) * scaleX,
            y: Double(cy) * scaleY,
            width: Double(cw) * scaleX,
            height: Double(ch) * scaleY
        ).integral
        let cropped = rawImage.cropping(to: cropRect) ?? rawImage
        let outW = max(32, cw)
        let outH = max(32, ch)
        let b64 = try encodeJpeg(cropped, width: outW, height: outH, quality: quality)
        return (b64, outW, outH)
    }
    let outW = max(64, targetWidth)
    let outH = max(64, targetHeight)
    let b64 = try encodeJpeg(rawImage, width: outW, height: outH, quality: quality)
    return (b64, outW, outH)
}

private func normalizeAxRole(_ role: String) -> String {
    switch role {
    case "AXButton": return "button"
    case "AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField": return "edit"
    case "AXComboBox", "AXPopUpButton": return "combobox"
    case "AXCheckBox": return "checkbox"
    case "AXRadioButton": return "radio"
    case "AXMenuItem": return "menuitem"
    case "AXTabButton", "AXTab": return "tab"
    case "AXLink": return "link"
    case "AXRow": return "listitem"
    case "AXCell": return "cell"
    default: return ""
    }
}

private func axStringAttr(_ el: AXUIElement, _ attr: String) -> String {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
          let str = val as? String
    else { return "" }
    return str.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func axRect(_ el: AXUIElement) -> CGRect? {
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let posRef = posVal,
          let sizeRef = sizeVal,
          CFGetTypeID(posRef) == AXValueGetTypeID(),
          CFGetTypeID(sizeRef) == AXValueGetTypeID()
    else { return nil }
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sizeRef as! AXValue, .cgSize, &size)
    else { return nil }
    return CGRect(origin: pos, size: size)
}

private func inspectVirtualDisplayUiTree(displayId: CGDirectDisplayID, bounds: CGRect) -> [String: Any] {
    guard VirtualDisplayBridge.isIsolatedFromMain(displayId) else {
        return ["elements": [[String: Any]](), "truncated": false]
    }
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    var targetApp: NSRunningApplication?
    var targetWindow: AXUIElement?
    var windowTitle = ""
    let regularApps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.processIdentifier != getpid() }
    let orderedApps = regularApps.sorted { ($0.isActive ? 0 : 1) < ($1.isActive ? 0 : 1) }

    for app in orderedApps {
        let appEl = AXUIElementCreateApplication(app.processIdentifier)
        var winsVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsVal) == .success,
              let wins = winsVal as? [AXUIElement]
        else { continue }
        for win in wins {
            guard let rect = axRect(win) else { continue }
            let center = CGPoint(x: rect.midX, y: rect.midY)
            if bounds.contains(center) && !mainBounds.contains(center) {
                targetApp = app
                targetWindow = win
                windowTitle = axStringAttr(win, kAXTitleAttribute)
                break
            }
        }
        if targetWindow != nil { break }
    }

    guard let rootWin = targetWindow else {
        return ["elements": [[String: Any]](), "truncated": false]
    }

    var elements: [[String: Any]] = []
    var seen = Set<String>()
    var truncated = false
    let deadline = Date().addingTimeInterval(0.35)
    var queue: [(AXUIElement, Int)] = [(rootWin, 0)]
    var cursor = 0
    var visited = 0
    let maxVisited = 400
    let maxDepth = 8
    let maxElements = 50
    let bw = max(1, Int(bounds.width))
    let bh = max(1, Int(bounds.height))

    while cursor < queue.count {
        if Date() >= deadline || visited >= maxVisited || elements.count >= maxElements {
            truncated = true
            break
        }
        let (node, depth) = queue[cursor]
        cursor += 1
        visited += 1

        if depth > 0 {
            let rawRole = axStringAttr(node, kAXRoleAttribute)
            let role = normalizeAxRole(rawRole)
            if !role.isEmpty, let rect = axRect(node), rect.width >= 8, rect.height >= 8 {
                let left = max(0, min(bw, Int(round(rect.minX - bounds.origin.x))))
                let top = max(0, min(bh, Int(round(rect.minY - bounds.origin.y))))
                let right = max(0, min(bw, Int(round(rect.maxX - bounds.origin.x))))
                let bottom = max(0, min(bh, Int(round(rect.maxY - bounds.origin.y))))
                let w = right - left
                let h = bottom - top
                if w >= 8 && h >= 8 {
                    var name = axStringAttr(node, kAXTitleAttribute)
                    if name.isEmpty { name = axStringAttr(node, kAXDescriptionAttribute) }
                    if name.isEmpty { name = axStringAttr(node, "AXPlaceholderValue") }
                    if name.count > 100 { name = String(name.prefix(100)) }
                    let isInput = role == "edit" || role == "combobox"
                    if !name.isEmpty || isInput {
                        let cx = max(0, min(bw - 1, left + w / 2))
                        let cy = max(0, min(bh - 1, top + h / 2))
                        let dedupeKey = "\(role)|\(name)|\(cx / 8)|\(cy / 8)"
                        if seen.insert(dedupeKey).inserted {
                            var enabledVal: CFTypeRef?
                            let enabled = (AXUIElementCopyAttributeValue(node, kAXEnabledAttribute as CFString, &enabledVal) == .success)
                                ? ((enabledVal as? Bool) ?? true) : true
                            var entry: [String: Any] = [
                                "role": role,
                                "name": name,
                                "x": cx,
                                "y": cy,
                                "width": w,
                                "height": h,
                                "enabled": enabled,
                            ]
                            let subrole = axStringAttr(node, kAXSubroleAttribute)
                            if isInput && rawRole != "AXSecureTextField" && subrole != "AXSecureTextField" {
                                var val = axStringAttr(node, kAXValueAttribute)
                                if val.count > 100 { val = String(val.prefix(100)) }
                                if !val.isEmpty { entry["value"] = val }
                            }
                            elements.append(entry)
                        }
                    }
                }
            }
        }

        if depth < maxDepth && Date() < deadline {
            var childrenVal: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenVal) == .success,
               let children = childrenVal as? [AXUIElement] {
                for child in children.prefix(40) {
                    queue.append((child, depth + 1))
                }
            }
        }
    }

    var payload: [String: Any] = [
        "elements": elements,
        "truncated": truncated,
    ]
    if !windowTitle.isEmpty { payload["windowTitle"] = windowTitle }
    if let appName = targetApp?.localizedName, !appName.isEmpty { payload["processName"] = appName }
    return payload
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

private let dangerousShellTargets: Set<String> = [
    "cmd", "command", "powershell", "pwsh", "windowsterminal", "wt", "conhost", "openconsole",
    "wscript", "cscript", "mshta", "rundll32", "regsvr32", "certutil", "bitsadmin",
    "msiexec", "schtasks", "reg", "net", "net1", "sc", "wmic",
    "bash", "sh", "zsh", "dash", "fish", "csh", "tcsh", "ksh",
    "terminal", "iterm", "iterm2", "osascript", "script editor",
    "脚本编辑器", "终端", "命令提示符",
]

private let dangerousLaunchExtensions: [String] = [
    ".hta", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".scr", ".pif", ".cpl", ".msc", ".reg", ".msi",
    ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".sh", ".bash", ".zsh", ".command", ".csh", ".ksh", ".scpt", ".applescript",
]

private let dangerousLaunchArgPrefixes: [String] = [
    "--user-data-dir", "--profile-directory", "--no-sandbox", "--disable-web-security",
    "--remote-debugging-port", "--remote-debugging-pipe", "--gpu-launcher",
    "--renderer-cmd-prefix", "--utility-cmd-prefix", "--ppapi-plugin-launcher",
    "--load-extension", "--disable-extensions-except", "--proxy-server", "--proxy-pac-url",
]

private func normalizeLaunchIdentifier(_ raw: String) -> (full: String, base: String) {
    let quoteTrimmed = raw.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'")))
    var norm = quoteTrimmed.precomposedStringWithCompatibilityMapping.lowercased()
    var base = norm.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? norm
    for ext in [".exe", ".app", ".lnk", ".bat", ".cmd", ".com"] {
        if norm.hasSuffix(ext) { norm = String(norm.dropLast(ext.count)) }
        if base.hasSuffix(ext) { base = String(base.dropLast(ext.count)) }
    }
    return (norm, base)
}

private func hasDangerousUriScheme(_ lower: String) -> Bool {
    guard let colonIdx = lower.firstIndex(of: ":") else { return false }
    let prefix = String(lower[..<colonIdx])
    guard prefix.count >= 2 else { return false }
    if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return false }
    guard let first = prefix.unicodeScalars.first, CharacterSet.letters.contains(first) else { return false }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "+-."))
    return prefix.unicodeScalars.allSatisfy { allowed.contains($0) }
}

private func hasDangerousLaunchExtension(_ lower: String) -> Bool {
    return dangerousLaunchExtensions.contains { lower.hasSuffix($0) }
}

private func isBlockedAppTarget(_ target: String, blockedApps: [String]) -> Bool {
    guard !blockedApps.isEmpty else { return false }
    let id = normalizeLaunchIdentifier(target)
    guard !id.full.isEmpty else { return false }
    for entry in blockedApps {
        let blocked = normalizeLaunchIdentifier(entry).full
        if blocked.isEmpty { continue }
        if id.full == blocked || id.base == blocked || id.base.contains(blocked) {
            return true
        }
    }
    return false
}

private func validateLaunchArgValue(_ raw: String) -> String? {
    let cleaned = raw.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'")))
    if cleaned.isEmpty { return nil }
    if cleaned.hasPrefix("//") || cleaned.hasPrefix("\\\\") {
        return "启动参数禁止包含网络共享路径，已阻止启动。"
    }
    let lower = cleaned.lowercased()
    if hasDangerousUriScheme(lower) {
        return "启动参数仅允许 http/https 网址，已阻止高风险协议。"
    }
    if hasDangerousLaunchExtension(lower) {
        return "启动参数包含高风险脚本或系统控制类文件，已阻止启动。"
    }
    return nil
}

private func containsDisallowedControlScalar(_ value: String) -> Bool {
    return value.unicodeScalars.contains { scalar in
        scalar.value == 0 || scalar.value == 10 || scalar.value == 13
    }
}

private func validateLaunchRequest(target: String, args: [String], blockedApps: [String]) -> String? {
    let trimmed = target.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"")))
    if trimmed.isEmpty { return "应用目标不能为空。" }
    if containsDisallowedControlScalar(trimmed) {
        return "应用目标包含非法控制字符，已阻止启动。"
    }
    if trimmed.hasPrefix("-") { return "应用目标不能以连字符开头，已阻止启动。" }
    if trimmed.hasPrefix("//") || trimmed.hasPrefix("\\\\") {
        return "为保障安全，禁止在虚拟桌面中启动网络共享路径。"
    }
    let lower = trimmed.lowercased()
    if hasDangerousUriScheme(lower) {
        return "仅允许打开 http/https 网址或本机已安装应用，已阻止高风险协议。"
    }
    if !lower.hasPrefix("http://") && !lower.hasPrefix("https://") {
        if hasDangerousLaunchExtension(lower) {
            return "为保障安全，禁止直接执行脚本或系统控制类文件。"
        }
        let id = normalizeLaunchIdentifier(trimmed)
        if dangerousShellTargets.contains(id.full) || dangerousShellTargets.contains(id.base) {
            return "为保障安全，禁止在虚拟桌面中直接启动命令行、脚本解释器或系统管理工具。"
        }
    }
    if isBlockedAppTarget(trimmed, blockedApps: blockedApps) {
        return "目标应用位于虚拟桌面禁止操作名单中，已阻止启动。"
    }
    for arg in args {
        if containsDisallowedControlScalar(arg) {
            return "启动参数包含非法控制字符，已阻止启动。"
        }
        let trimmedArg = arg.trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerArg = trimmedArg.lowercased()
        let cleanedLowerArg = trimmedArg.trimmingCharacters(in: CharacterSet(charactersIn: "\"'")).lowercased()
        if dangerousLaunchArgPrefixes.contains(where: {
            lowerArg == $0 || lowerArg.hasPrefix("\($0)=") ||
            cleanedLowerArg == $0 || cleanedLowerArg.hasPrefix("\($0)=")
        }) {
            return "启动参数包含受限制的浏览器或调试选项，已阻止启动。"
        }
        if let err = validateLaunchArgValue(trimmedArg) {
            return err
        }
        if trimmedArg.hasPrefix("-"), let eqIdx = trimmedArg.firstIndex(of: "=") {
            let rhs = String(trimmedArg[trimmedArg.index(after: eqIdx)...])
            if let err = validateLaunchArgValue(rhs) {
                return err
            }
        }
        for token in trimmedArg.components(separatedBy: CharacterSet(charactersIn: " \t;&|")) where !token.isEmpty {
            if isBlockedAppTarget(token, blockedApps: blockedApps) {
                return "启动参数包含虚拟桌面禁止操作名单中的应用，已阻止启动。"
            }
        }
    }
    return nil
}

private func isWindowOnVirtualDisplay(_ win: AXUIElement, bounds: CGRect, mainBounds: CGRect) -> Bool {
    guard let rect = axRect(win), rect.width > 0, rect.height > 0 else { return false }
    let center = CGPoint(x: rect.midX, y: rect.midY)
    return bounds.contains(center) && !mainBounds.contains(center)
}

private func isKeyboardFocusOnVirtualDisplay(bounds: CGRect) -> Bool {
    guard let frontApp = NSWorkspace.shared.frontmostApplication else { return false }
    let pid = frontApp.processIdentifier
    if pid <= 0 || protectedHostPids().contains(pid) { return false }
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    let appEl = AXUIElementCreateApplication(pid)
    var focusedVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedVal) == .success,
       let focusedRef = focusedVal,
       CFGetTypeID(focusedRef) == AXUIElementGetTypeID() {
        return isWindowOnVirtualDisplay(focusedRef as! AXUIElement, bounds: bounds, mainBounds: mainBounds)
    }
    var mainWinVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute as CFString, &mainWinVal) == .success,
       let mainWinRef = mainWinVal,
       CFGetTypeID(mainWinRef) == AXUIElementGetTypeID() {
        return isWindowOnVirtualDisplay(mainWinRef as! AXUIElement, bounds: bounds, mainBounds: mainBounds)
    }
    var winsVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsVal) == .success,
       let wins = winsVal as? [AXUIElement],
       let firstWin = wins.first {
        return isWindowOnVirtualDisplay(firstWin, bounds: bounds, mainBounds: mainBounds)
    }
    return false
}

private func matchesLaunchedApp(_ app: NSRunningApplication, targetName: String) -> Bool {
    let target = normalizeLaunchIdentifier(targetName)
    if target.full.isEmpty { return false }
    if let localized = app.localizedName, !localized.isEmpty {
        let loc = normalizeLaunchIdentifier(localized)
        if loc.full == target.full || loc.base == target.base || loc.full.contains(target.base) || target.base.contains(loc.full) {
            return true
        }
    }
    if let bundleName = app.bundleURL?.deletingPathExtension().lastPathComponent, !bundleName.isEmpty {
        let b = normalizeLaunchIdentifier(bundleName)
        if b.full == target.full || b.base == target.base || b.full.contains(target.base) || target.base.contains(b.full) {
            return true
        }
    }
    return false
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
    let isIsolatedDisplay = VirtualDisplayBridge.isIsolatedFromMain(displayId) && displayId != mainDisplayId && !bounds.intersects(mainBounds)
    guard isIsolatedDisplay, !touchedPids.isEmpty else { return }

    for pid in touchedPids {
        if let app = NSRunningApplication(processIdentifier: pid),
           !app.isTerminated,
           app.activationPolicy == .regular {
            minimizeAppWindowsOnDisplay(pid: pid, bounds: bounds, mainBounds: mainBounds)
        }
    }
}

private func performAction(_ action: [String: Any], bounds: CGRect, blockedApps: [String] = []) -> String? {
    let kind = action["action"] as? String ?? ""
    let savedCursor = CGEvent(source: nil)?.location
    let toGlobal: (Int, Int) -> CGPoint = { x, y in
        let maxX = max(0.0, bounds.width - 1.0)
        let maxY = max(0.0, bounds.height - 1.0)
        let cx = max(0.0, min(maxX, Double(x)))
        let cy = max(0.0, min(maxY, Double(y)))
        return CGPoint(x: bounds.origin.x + cx, y: bounds.origin.y + cy)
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
        guard isKeyboardFocusOnVirtualDisplay(bounds: bounds) else {
            return "当前键盘焦点位于物理主屏而非虚拟副屏，已阻止发送键盘输入；请先点击虚拟副屏内的目标窗口后再输入。"
        }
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
        guard isKeyboardFocusOnVirtualDisplay(bounds: bounds) else {
            return "当前键盘焦点位于物理主屏而非虚拟副屏，已阻止发送键盘快捷键；请先点击虚拟副屏内的目标窗口后再操作。"
        }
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
        if let validationError = validateLaunchRequest(target: rawTarget, args: rawLaunchArgs, blockedApps: blockedApps) {
            return validationError
        }
        var launchArgs = rawLaunchArgs
        do {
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
                let matchedSpawnedApps = NSWorkspace.shared.runningApplications.filter {
                    !beforePids.contains($0.processIdentifier) &&
                    !protectedPids.contains($0.processIdentifier) &&
                    $0.activationPolicy == .regular &&
                    matchesLaunchedApp($0, targetName: appName)
                }
                for spawned in matchedSpawnedApps {
                    launchedInstancePids.insert(spawned.processIdentifier)
                }
                let newlySpawned = matchedSpawnedApps.first
                let existingOwned = NSWorkspace.shared.runningApplications.first {
                    launchedInstancePids.contains($0.processIdentifier) &&
                    !protectedPids.contains($0.processIdentifier) &&
                    matchesLaunchedApp($0, targetName: appName)
                }
                let running: NSRunningApplication?
                if useNewInstance {
                    running = newlySpawned ?? existingOwned
                } else {
                    running = newlySpawned ?? existingOwned ?? NSWorkspace.shared.runningApplications.first {
                        !protectedPids.contains($0.processIdentifier) &&
                        matchesLaunchedApp($0, targetName: appName)
                    }
                }
                if let app = running, !protectedPids.contains(app.processIdentifier) {
                    if !launchedInstancePids.contains(app.processIdentifier) {
                        touchedSharedAppPids.insert(app.processIdentifier)
                    }
                    let moved = moveAppWindowsToDisplay(pid: app.processIdentifier, bounds: bounds)
                    if moved {
                        _ = app.activate(options: [.activateIgnoringOtherApps])
                    }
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
    return nil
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
        "message": bridge.lastError.isEmpty ? "无法创建 macOS 虚拟显示器，建议改用「本机屏幕共享 (VNC)」模式。" : bridge.lastError,
    ])
    exit(1)
}

private let activeWidth = bridge.width
private let activeHeight = bridge.height

writeJson([
    "type": "ready",
    "width": activeWidth,
    "height": activeHeight,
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
            guard bridge.ensureIsolated() else {
                throw NSError(domain: "CsepVirtualDesktop", code: 10, userInfo: [NSLocalizedDescriptionKey: "macOS 虚拟副屏已脱离独立扩展屏状态（可能被系统镜像到主屏），已阻止截屏以防采集主屏幕。"])
            }
            let targetW = req["width"] as? Int ?? activeWidth
            let targetH = req["height"] as? Int ?? activeHeight
            let qualityInt = req["quality"] as? Int ?? 80
            let cropObj = req["crop"] as? [String: Any]
            let captured = try captureDisplayJpeg(
                displayId: bridge.displayId,
                logicalWidth: bridge.width,
                logicalHeight: bridge.height,
                targetWidth: targetW,
                targetHeight: targetH,
                quality: Double(qualityInt) / 100.0,
                crop: cropObj
            )
            writeJson([
                "id": id,
                "ok": true,
                "data": [
                    "width": captured.width,
                    "height": captured.height,
                    "mimeType": "image/jpeg",
                    "data": captured.base64,
                    "capturedAt": Int64(Date().timeIntervalSince1970 * 1000),
                ],
            ])
        } catch {
            writeJson(["id": id, "ok": false, "error": error.localizedDescription])
        }
    } else if cmd == "ui_tree" {
        let snapshot: [String: Any] = bridge.ensureIsolated()
            ? inspectVirtualDisplayUiTree(displayId: bridge.displayId, bounds: bridge.bounds())
            : ["elements": [[String: Any]](), "truncated": false]
        writeJson(["id": id, "ok": true, "data": snapshot])
    } else if cmd == "action", let action = req["action"] as? [String: Any] {
        guard bridge.ensureIsolated() else {
            writeJson(["id": id, "ok": false, "error": "macOS 虚拟副屏已脱离独立扩展屏状态（可能被系统镜像到主屏），已阻止本次操作以防误触主屏幕。"])
            continue
        }
        let blockedApps = req["blockedApps"] as? [String] ?? []
        if let actionErr = performAction(action, bounds: bridge.bounds(), blockedApps: blockedApps) {
            writeJson(["id": id, "ok": false, "error": actionErr])
        } else {
            writeJson(["id": id, "ok": true, "data": [:]])
        }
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
