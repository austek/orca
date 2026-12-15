import { Terminal } from '@xterm/headless'
import { expect, it, onTestFinished, vi } from 'vitest'
import { setFitOverride } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import { notifyPaneFitSucceeded } from '@/lib/pane-manager/terminal-fit/pane-fit-webgl-attach-signal'
import { getTerminalWebglAddonConstructor } from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import type { ConnectPanePtySession } from './connect-pane-pty-session'
import {
  runStructuralReattachAfterWebgl,
  watchPostWebglFitRecovery
} from './deferred-webgl-connect-wait'

let awaitingWebgl = true
let pendingWebglRefit = false

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))
vi.mock('@/lib/pane-manager/terminal-rendering/pane-webgl-renderer', () => ({
  isPaneAwaitingWebglAddon: () => awaitingWebgl,
  isPanePendingWebglRefit: () => pendingWebglRefit
}))

it('restores snapshots and sized replays immediately, measures unsized ANSI after attach before refit, and respects owner overrides', async () => {
  awaitingWebgl = true
  pendingWebglRefit = false
  const terminal = new Terminal({ cols: 98, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  let proposedCols = 98
  const fitAddon = {
    proposeDimensions: () => ({
      cols: getTerminalWebglAddonConstructor() ? proposedCols : 98,
      rows: 24
    })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the replay gate uses only the pane grid, wait lifecycle and serialized apply callback.
  const session = {
    pane: { terminal, fitAddon },
    disposed: false,
    waitTeardowns: [],
    transportConnectInFlightSince: null,
    structuralReplayCoordinator: { run: (apply: () => Promise<void>) => apply() }
  } as unknown as ConnectPanePtySession
  const payload = { isCurrentReattachPayload: () => true, prefetchedParkModelSnapshot: null }
  const restored = () => Promise.resolve()

  let snapshotApplied = false
  const snapshot = runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', snapshot: 'image', snapshotCols: 100, snapshotRows: 24 }
    },
    async () => {
      snapshotApplied = true
    },
    restored
  )
  expect(snapshotApplied).toBe(true)
  await snapshot

  let sizedReplayApplied = false
  const sizedReplay = runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', replay: 'tail', replayCols: 100, replayRows: 24 }
    },
    async () => {
      sizedReplayApplied = true
    },
    restored
  )
  expect(sizedReplayApplied).toBe(true)
  await sizedReplay

  proposedCols = 100
  const replay = '\x1b[1;99HA\x1b[1;100HB'
  await runStructuralReattachAfterWebgl(
    session,
    { ...payload, connectResult: { id: 'pty', replay } },
    () => new Promise<void>((resolve) => terminal.write(replay, resolve)),
    restored
  )
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 98)).toBe('AB')

  // After WebGL attaches (awaiting=false) but before refit rAF fires (pendingRefit=true), unsized ANSI must still measure 112 cols.
  awaitingWebgl = false
  pendingWebglRefit = true
  proposedCols = 112
  const wideReplay = '\x1b[1;111HA\x1b[1;112HB'
  await runStructuralReattachAfterWebgl(
    session,
    { ...payload, connectResult: { id: 'pty', replay: wideReplay } },
    () => new Promise<void>((resolve) => terminal.write(wideReplay, resolve)),
    restored
  )
  expect(terminal.cols).toBe(112)
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 110)).toBe('AB')

  // Owner override takes precedence over local proposed dimensions.
  const overridePtyId = 'pty-override-test'
  setFitOverride(overridePtyId, 'mobile-fit', 84, 24)
  onTestFinished(() => setFitOverride(overridePtyId, 'desktop-fit', 84, 24))
  const overrideReplay = '\x1b[1;83HX\x1b[1;84HY'
  await runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      ptyId: overridePtyId,
      connectResult: { id: overridePtyId, replay: overrideReplay }
    },
    () => new Promise<void>((resolve) => terminal.write(overrideReplay, resolve)),
    restored
  )
  expect(terminal.cols).toBe(84)
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 82)).toBe('XY')
})

it('retains skipped alt-frame recovery across provisional DOM fits until the final post-WebGL fit lands', () => {
  awaitingWebgl = true
  pendingWebglRefit = false
  const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recovery watcher checks only pane identity and terminal.cols.
  const pane = { terminal } as unknown as ConnectPanePtySession['pane']
  const session = { pane, waitTeardowns: [] }
  let recoveries = 0

  watchPostWebglFitRecovery(session, {
    isStillCurrent: () => true,
    shouldRecover: (cols) => cols === 112,
    recover: () => {
      recoveries += 1
    }
  })

  // Provisional DOM fit while still awaiting WebGL must not consume the watcher.
  notifyPaneFitSucceeded(pane)
  expect(recoveries).toBe(0)

  // WebGL attaches and schedules refit; pendingWebglRefit keeps waiting.
  awaitingWebgl = false
  pendingWebglRefit = true
  notifyPaneFitSucceeded(pane)
  expect(recoveries).toBe(0)

  // Final post-WebGL fit lands at 112 cols and triggers recovery once.
  pendingWebglRefit = false
  terminal.resize(112, 24)
  notifyPaneFitSucceeded(pane)
  expect(recoveries).toBe(1)

  // Subsequent fits do not re-trigger.
  notifyPaneFitSucceeded(pane)
  expect(recoveries).toBe(1)
})
