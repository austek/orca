import type { WebContents } from 'electron'
import { sendGuestCdpCommand } from '../../cdp/debugger/guest-cdp-command'

export type PageViewportSize = { width: number; height: number }
export type CachedPageViewport = PageViewportSize & { generation: number }

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

// Input points are in the page's CSS px; innerWidth/innerHeight include classic scrollbars,
// matching the webview box the renderer scales against, where clientWidth would not.
export async function readPageViewport(guest: WebContents): Promise<PageViewportSize | null> {
  try {
    const response: unknown = await sendGuestCdpCommand(guest, 'Runtime.evaluate', {
      expression: '[innerWidth, innerHeight]',
      returnByValue: true
    })
    const result =
      response !== null && typeof response === 'object' && 'result' in response
        ? response.result
        : null
    const size =
      result !== null && typeof result === 'object' && 'value' in result ? result.value : null
    if (Array.isArray(size) && isPositiveNumber(size[0]) && isPositiveNumber(size[1])) {
      return { width: size[0], height: size[1] }
    }
  } catch {
    // A page that cannot report its viewport just shows no cursor.
  }
  return null
}

/** Reuses the move viewport for same-command presses; otherwise reads and validates command generation through the grace window. */
export async function resolveAgentPointerViewport<
  TPage extends { executing: boolean; generation: number; lastViewport: CachedPageViewport | null }
>(args: {
  guest: WebContents
  page: TPage
  commandGeneration: number
  press: boolean
  currentPage: () => TPage | undefined
}): Promise<PageViewportSize | null> {
  const { guest, page, commandGeneration, press, currentPage } = args
  if (press && page.lastViewport?.generation === commandGeneration) {
    return { width: page.lastViewport.width, height: page.lastViewport.height }
  }
  const viewport = await readPageViewport(guest)
  const latest = currentPage()
  if (
    !viewport ||
    latest !== page ||
    latest.generation !== commandGeneration ||
    (!press && !latest.executing)
  ) {
    return null
  }
  if (!press) {
    latest.lastViewport = {
      width: viewport.width,
      height: viewport.height,
      generation: commandGeneration
    }
  }
  return viewport
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0
}
