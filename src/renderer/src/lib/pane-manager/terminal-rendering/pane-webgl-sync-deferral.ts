import type { ManagedPane, ManagedPaneInternal } from '../pane-manager-types'
import { safeFit } from '../terminal-fit/pane-fit'
import { paintReplacementCanvasNow, presentEmptiedCanvas } from './terminal-render-pause-release'
import { isTerminalHoldingSynchronizedFrame } from './terminal-webgl-sync-frame-scan'

const SYNC_DEFER_RECHECK_MS = 100
const SYNC_DEFER_CAP_MS = 10_000

const panesPendingWebglRefit = new WeakSet<ManagedPane['terminal']>()
const pendingWebglSyncRetry = new WeakMap<ManagedPane['terminal'], () => void>()

export const isPanePendingWebglRefit = (pane: Pick<ManagedPane, 'terminal'>): boolean =>
  panesPendingWebglRefit.has(pane.terminal)

export function cancelPendingWebglSyncState(pane: ManagedPaneInternal): void {
  const cancel = pendingWebglSyncRetry.get(pane.terminal)
  if (cancel) {
    pendingWebglSyncRetry.delete(pane.terminal)
    cancel()
  }
  panesPendingWebglRefit.delete(pane.terminal)
}

export function deferAcrossSynchronizedFrame(
  pane: ManagedPaneInternal,
  action: () => void,
  onCapReached?: () => void
): void {
  const previous = pendingWebglSyncRetry.get(pane.terminal)
  if (previous) {
    pendingWebglSyncRetry.delete(pane.terminal)
    previous()
  }
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let parseSub: { dispose: () => void } | null = null

  const cleanup = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    try {
      parseSub?.dispose()
    } catch {}
    parseSub = null
    if (pendingWebglSyncRetry.get(pane.terminal) === cleanup) {
      pendingWebglSyncRetry.delete(pane.terminal)
    }
  }

  const attempt = (): void => {
    if (disposed) {
      return
    }
    if (!isTerminalHoldingSynchronizedFrame(pane)) {
      cleanup()
      action()
      return
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now - startedAt >= SYNC_DEFER_CAP_MS) {
      cleanup()
      onCapReached?.()
      return
    }
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null
        attempt()
      }, SYNC_DEFER_RECHECK_MS)
    }
  }

  pendingWebglSyncRetry.set(pane.terminal, cleanup)
  if (typeof pane.terminal.onWriteParsed === 'function') {
    try {
      parseSub = pane.terminal.onWriteParsed(() => attempt())
    } catch {}
  }
  timer = setTimeout(() => {
    timer = null
    attempt()
  }, SYNC_DEFER_RECHECK_MS)
}

function runLateWebglRefit(pane: ManagedPaneInternal): void {
  if (!pane.webglAddon || pane.webglAttachmentDeferred) {
    panesPendingWebglRefit.delete(pane.terminal)
    return
  }
  if (isTerminalHoldingSynchronizedFrame(pane)) {
    deferAcrossSynchronizedFrame(
      pane,
      () => runLateWebglRefit(pane),
      () => panesPendingWebglRefit.delete(pane.terminal)
    )
    return
  }
  panesPendingWebglRefit.delete(pane.terminal)
  try {
    if (safeFit(pane) && pane.webglAddon) {
      // Resizing clears the WebGL canvas backing store; repaint synchronously so the pane never blanks.
      if (!presentEmptiedCanvas(pane.terminal) && !paintReplacementCanvasNow(pane.terminal)) {
        pane.terminal.refresh(0, pane.terminal.rows - 1)
      }
    }
  } catch {}
}

/** Refit on the next frame after late WebGL attach, deferring across active DEC 2026 frames. */
export function scheduleLateWebglRefit(
  pane: ManagedPaneInternal,
  cancelPendingRefresh: (target: ManagedPaneInternal) => void
): void {
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    return
  }
  cancelPendingRefresh(pane)
  panesPendingWebglRefit.add(pane.terminal)
  pane.pendingWebglRefreshRafId = globalThis.requestAnimationFrame(() => {
    pane.pendingWebglRefreshRafId = null
    runLateWebglRefit(pane)
  })
}

/** Attach WebGL and schedule its refit, deferring both across active DEC 2026 synchronized frames. */
export function attachLateWebglAcrossSyncFrames(args: {
  pane: ManagedPaneInternal
  canAttach: (pane: ManagedPaneInternal) => boolean
  markAwaiting: (pane: ManagedPaneInternal) => void
  clearAwaiting: (pane: ManagedPaneInternal) => void
  attachNow: (pane: ManagedPaneInternal) => void
  onAttached: (pane: ManagedPaneInternal) => void
  cancelPendingRefresh: (pane: ManagedPaneInternal) => void
}): void {
  const { pane, canAttach, markAwaiting, clearAwaiting, attachNow, onAttached } = args
  if (isTerminalHoldingSynchronizedFrame(pane)) {
    if (canAttach(pane)) {
      markAwaiting(pane)
      deferAcrossSynchronizedFrame(
        pane,
        () => {
          if (canAttach(pane)) {
            attachLateWebglAcrossSyncFrames(args)
          } else {
            clearAwaiting(pane)
          }
        },
        () => clearAwaiting(pane)
      )
    }
    return
  }
  attachNow(pane)
  if (pane.webglAddon) {
    onAttached(pane)
    scheduleLateWebglRefit(pane, args.cancelPendingRefresh)
  }
}
