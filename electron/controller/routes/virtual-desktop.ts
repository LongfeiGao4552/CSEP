import { virtualDesktopCommandSchema } from '../../../src/shared/virtual-desktop'
import { appError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

export const virtualDesktopRoutes = [
  route(INVOKE_CHANNELS.VIRTUAL_DESKTOP_COMMAND, virtualDesktopCommandSchema, async (ctx, input) => {
    if (!ctx.virtualDesktop) throw appError('SERVICE_UNAVAILABLE')
    const window = ctx.window()
    const frame = window?.webContents.mainFrame
    const originCurrent = () => {
      try {
        return !!window && !!frame && !window.isDestroyed() && ctx.window() === window
          && window.webContents.mainFrame === frame && (!ctx.rendererDocument || ctx.rendererDocument.allows(frame.url))
      } catch {
        return false
      }
    }
    return { success: true, data: await ctx.virtualDesktop.command(input, originCurrent) }
  }, { trustedMainFrame: true }),
]
