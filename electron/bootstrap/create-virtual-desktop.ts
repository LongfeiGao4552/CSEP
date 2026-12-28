import { app, nativeImage, safeStorage, shell } from 'electron'
import type { VirtualDesktopCropRect, VirtualDesktopState } from '../../src/shared/virtual-desktop'
import { VirtualDesktopSettingsStore } from '../data/virtual-desktop-settings-store'
import type { VirtualDesktopDriver, VirtualDesktopRuntimePort } from '../domain/virtual-desktop'
import { MacVirtualDesktopDriver } from '../runtime/virtual-desktop/macos-driver'
import { VirtualDesktopManager } from '../runtime/virtual-desktop/virtual-desktop-manager'
import { WindowsVirtualDesktopDriver } from '../runtime/virtual-desktop/windows-driver'

function createUnsupportedDriver(): VirtualDesktopDriver {
  return {
    platform: 'unsupported',
    async probe() {
      return {
        ready: false,
        summary: '当前操作系统暂不支持本地虚拟桌面操控（支持 Windows 与 macOS）。',
      }
    },
    async start() {
      throw new Error('当前操作系统暂不支持本地虚拟桌面操控。')
    },
    async captureFrame() {
      throw new Error('当前操作系统暂不支持本地虚拟桌面操控。')
    },
    async performAction() {
      throw new Error('当前操作系统暂不支持本地虚拟桌面操控。')
    },
    async stop() {
      return
    },
  }
}

function rgbaToBgra(rgba: Buffer): Buffer {
  const bgra = Buffer.allocUnsafe(rgba.length)
  for (let i = 0; i < rgba.length; i += 4) {
    bgra[i] = rgba[i + 2]
    bgra[i + 1] = rgba[i + 1]
    bgra[i + 2] = rgba[i]
    bgra[i + 3] = rgba[i + 3]
  }
  return bgra
}

async function encodeRgbaToJpeg(
  rgba: Buffer,
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number,
  options?: { quality?: number; crop?: VirtualDesktopCropRect },
): Promise<Buffer> {
  const bgra = rgbaToBgra(rgba)
  let image = nativeImage.createFromBitmap(bgra, { width: srcWidth, height: srcHeight })
  if (options?.crop) {
    const cx = Math.max(0, Math.min(srcWidth - 1, Math.round(options.crop.x)))
    const cy = Math.max(0, Math.min(srcHeight - 1, Math.round(options.crop.y)))
    const cw = Math.max(1, Math.min(srcWidth - cx, Math.round(options.crop.width)))
    const ch = Math.max(1, Math.min(srcHeight - cy, Math.round(options.crop.height)))
    image = image.crop({ x: cx, y: cy, width: cw, height: ch })
  } else if (srcWidth !== targetWidth || srcHeight !== targetHeight) {
    image = image.resize({ width: targetWidth, height: targetHeight, quality: 'good' })
  }
  const quality = Math.max(35, Math.min(95, Math.round(options?.quality ?? 80)))
  return image.toJPEG(quality)
}

export interface CreateVirtualDesktopOptions {
  userDataDir: string
  isEncryptionAvailable: () => boolean
  onStateChanged: (state: VirtualDesktopState) => void
}

export function createVirtualDesktopRuntime(options: CreateVirtualDesktopOptions): VirtualDesktopRuntimePort {
  const settings = new VirtualDesktopSettingsStore(options.userDataDir, {
    isAvailable: () => options.isEncryptionAvailable() && safeStorage.isEncryptionAvailable(),
    encrypt: plain => safeStorage.encryptString(plain),
    decrypt: cipher => safeStorage.decryptString(cipher),
  })

  const driver: VirtualDesktopDriver =
    process.platform === 'win32'
      ? new WindowsVirtualDesktopDriver({
          appPath: app.getAppPath(),
          resourcesPath: process.resourcesPath,
          userDataDir: options.userDataDir,
          isPackaged: app.isPackaged,
        })
      : process.platform === 'darwin'
        ? new MacVirtualDesktopDriver({
            appPath: app.getAppPath(),
            resourcesPath: process.resourcesPath,
            userDataDir: options.userDataDir,
            isPackaged: app.isPackaged,
            encodeRgbaToJpeg,
            openExternalUrl: url => shell.openExternal(url),
          })
        : createUnsupportedDriver()

  return new VirtualDesktopManager({
    driver,
    settings,
    onStateChanged: options.onStateChanged,
  })
}
