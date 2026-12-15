import { getFitOverrideForPty } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import { readProposedPaneFitDimensions } from '@/lib/pane-manager/terminal-fit/pane-fit'
import { onPaneFitSucceeded } from '@/lib/pane-manager/terminal-fit/pane-fit-webgl-attach-signal'
import {
  isPaneAwaitingWebglAddon,
  isPanePendingWebglRefit
} from '@/lib/pane-manager/terminal-rendering/pane-webgl-renderer'
import {
  isTerminalWebglAddonLoadExhausted,
  primeTerminalWebglAddon,
  subscribeTerminalWebglAddonSettled
} from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import { resolvePositiveTerminalDimensions } from '../snapshots/terminal-snapshot-replay-paint'
import type { ConnectPanePtySession } from './connect-pane-pty-session'
import type { ReattachPayloadContext } from './reattach/reattach-payload-context'

const WEBGL_SETTLE_WAIT_MS = 250

const timedOutWebglWaitSessions = new WeakSet<ConnectPanePtySession>()
const activePostWebglRecoveryCleanup = new WeakMap<
  ConnectPanePtySession['pane']['terminal'],
  () => void
>()

function shouldAwaitPaneWebglBeforeMeasure(session: ConnectPanePtySession): boolean {
  return (
    !session.disposed &&
    !timedOutWebglWaitSessions.has(session) &&
    isPaneAwaitingWebglAddon(session.pane) &&
    !isTerminalWebglAddonLoadExhausted()
  )
}

function awaitPaneWebglSettled(session: ConnectPanePtySession): Promise<void> {
  return new Promise<void>((resolve) => {
    // Keep input-recovery grace active during the bounded WebGL wait so early typing cannot remount a healthy pane.
    const ownedConnectGrace = session.transportConnectInFlightSince === null
    if (ownedConnectGrace) {
      session.transportConnectInFlightSince = Date.now()
    }
    let settled = false
    const release = (timedOut = false): void => {
      if (settled) {
        return
      }
      settled = true
      if (timedOut) {
        timedOutWebglWaitSessions.add(session)
      }
      clearTimeout(timer)
      unsubscribe()
      if (ownedConnectGrace) {
        session.transportConnectInFlightSince = null
      }
      const index = session.waitTeardowns.indexOf(onDispose)
      if (index !== -1) {
        session.waitTeardowns.splice(index, 1)
      }
      resolve()
    }
    const onDispose = (): void => release(false)
    const unsubscribe = subscribeTerminalWebglAddonSettled(() => release(false))
    const timer = setTimeout(() => release(true), WEBGL_SETTLE_WAIT_MS)
    session.waitTeardowns.push(onDispose)
    void primeTerminalWebglAddon()
  })
}

/** Retains a post-WebGL fit recovery check (skipped alt-frame or timed-out unsized replay) until the final post-WebGL fit lands. */
export function watchPostWebglFitRecovery(
  session: Pick<ConnectPanePtySession, 'pane' | 'waitTeardowns'>,
  options: {
    isStillCurrent: () => boolean
    shouldRecover: (cols: number) => boolean
    recover: () => void
  }
): () => void {
  const terminal = session.pane.terminal
  activePostWebglRecoveryCleanup.get(terminal)?.()
  let cleanedUp = false
  let unsubscribeFit: (() => void) | null = null
  let unsubscribeSettled: (() => void) | null = null

  const cleanup = (): void => {
    if (cleanedUp) {
      return
    }
    cleanedUp = true
    unsubscribeFit?.()
    unsubscribeFit = null
    unsubscribeSettled?.()
    unsubscribeSettled = null
    if (activePostWebglRecoveryCleanup.get(terminal) === cleanup) {
      activePostWebglRecoveryCleanup.delete(terminal)
    }
    const index = session.waitTeardowns?.indexOf(cleanup) ?? -1
    if (index !== -1) {
      session.waitTeardowns.splice(index, 1)
    }
  }

  const evaluateIfFinal = (): void => {
    if (cleanedUp) {
      return
    }
    if (!options.isStillCurrent()) {
      cleanup()
      return
    }
    if (isPaneAwaitingWebglAddon(session.pane) || isPanePendingWebglRefit(session.pane)) {
      return
    }
    cleanup()
    if (options.shouldRecover(session.pane.terminal.cols)) {
      options.recover()
    }
  }

  activePostWebglRecoveryCleanup.set(terminal, cleanup)
  session.waitTeardowns?.push(cleanup)
  unsubscribeFit = onPaneFitSucceeded((fittedPane) => {
    if (fittedPane === session.pane) {
      evaluateIfFinal()
    }
  })
  unsubscribeSettled = subscribeTerminalWebglAddonSettled(() => {
    evaluateIfFinal()
  })
  return cleanup
}

/** Unsized ANSI addresses the current grid. Snapshots and sized replays instead supply their own capture dimensions. */
export function runStructuralReattachAfterWebgl(
  session: ConnectPanePtySession,
  payload: Pick<
    ReattachPayloadContext,
    'isCurrentReattachPayload' | 'connectResult' | 'prefetchedParkModelSnapshot'
  > &
    Partial<Pick<ReattachPayloadContext, 'ptyId' | 'reattachGeneration'>>,
  apply: () => Promise<void>,
  afterRestore: () => Promise<void>
): Promise<void> {
  const replayCaptureDimensions = resolvePositiveTerminalDimensions(
    payload.connectResult?.replayCols ?? payload.connectResult?.snapshotCols,
    payload.connectResult?.replayRows ?? payload.connectResult?.snapshotRows
  )
  const unsizedReplay = Boolean(
    payload.connectResult?.replay &&
    !replayCaptureDimensions &&
    !payload.connectResult.snapshot &&
    !payload.prefetchedParkModelSnapshot &&
    !payload.connectResult.coldRestore
  )
  const resolveOwnerOverride = (): { cols: number; rows: number } | null => {
    const ptyId = payload.ptyId ?? session.pane.container?.dataset?.ptyId
    if (!ptyId) {
      return null
    }
    const override = getFitOverrideForPty(ptyId)
    return override ? { cols: override.cols, rows: override.rows } : null
  }
  const runReplay = (): Promise<void> =>
    session.structuralReplayCoordinator.run(
      async () => {
        if (!payload.isCurrentReattachPayload()) {
          return
        }
        let replayedProvisionalCols: number | null = null
        if (unsizedReplay) {
          const override = resolveOwnerOverride()
          const proposed = override ?? readProposedPaneFitDimensions(session.pane)
          if (
            proposed &&
            proposed.cols > 0 &&
            proposed.rows > 0 &&
            (session.pane.terminal.cols !== proposed.cols ||
              session.pane.terminal.rows !== proposed.rows)
          ) {
            session.suppressStructuralReplayPtyResize = true
            try {
              session.pane.terminal.resize(proposed.cols, proposed.rows)
            } finally {
              session.suppressStructuralReplayPtyResize = false
            }
          }
          if (
            !override &&
            (isPaneAwaitingWebglAddon(session.pane) || isPanePendingWebglRefit(session.pane))
          ) {
            replayedProvisionalCols = session.pane.terminal.cols
          }
        }
        await apply()
        if (replayedProvisionalCols !== null && payload.isCurrentReattachPayload()) {
          const provisionalCols = replayedProvisionalCols
          const reattachGeneration = payload.reattachGeneration
          watchPostWebglFitRecovery(session, {
            isStillCurrent: () =>
              payload.isCurrentReattachPayload() &&
              (reattachGeneration === undefined ||
                session.authoritativeReattachGeneration === reattachGeneration),
            shouldRecover: (cols) => cols !== provisionalCols,
            recover: () => {
              session.markHiddenOutputRestoreNeeded?.()
            }
          })
        }
      },
      { shouldRestore: payload.isCurrentReattachPayload, afterRestore }
    )

  // Wait for WebGL before locking the replay coordinator so a stalled import never blocks presentation/scroll rebuilds.
  if (unsizedReplay && !resolveOwnerOverride() && shouldAwaitPaneWebglBeforeMeasure(session)) {
    return awaitPaneWebglSettled(session).then(() => {
      if (!payload.isCurrentReattachPayload()) {
        return
      }
      return runReplay()
    })
  }
  return runReplay()
}
