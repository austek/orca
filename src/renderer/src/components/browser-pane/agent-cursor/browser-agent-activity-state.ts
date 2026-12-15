// Display-only mirror of which pages agents drive: main's for its own pages, a paired host's rows for pages it runs.
import { useSyncExternalStore } from 'react'
import type {
  BrowserAgentCursorEvent,
  BrowserAgentPointerPoint
} from '../../../../../shared/browser/automation/browser-agent-activity-contract'

/** A mounted page draws the cursor and glow; `show` says whether it will report the arrival. */
type BrowserAgentCursorSink = {
  show: (event: BrowserAgentCursorEvent) => boolean
  setActive: (active: boolean) => void
}

const activePageIds = new Set<string>()
/** Monotonic per-page generation bumped on active/inactive transitions to fence cached and pending pointers. */
const activityGenerationByPage = new Map<string, number>()
/** The SSH host driving a page through the desktop browser bridge, by its label. */
const controllerHostByPage = new Map<string, string>()
/** Activity no chat claimed: older CLIs, remote hosts and terminal agents. */
const lastUnclaimedPageIdByWorktree = new Map<string, string>()
const lastPageIdByChatSession = new Map<string, string>()
const lastCursorByPage = new Map<string, { event: BrowserAgentCursorEvent; generation: number }>()
const pendingCursorByPage = new Map<
  string,
  { event: BrowserAgentCursorEvent; generation: number; at: number }
>()
const sinksByPage = new Map<string, BrowserAgentCursorSink>()
const listeners = new Set<() => void>()

const MAX_TRACKED_LAST_PAGES = 200
/** Cap how long a pre-activation streamed pointer can wait for its matching active snapshot. */
const PENDING_CURSOR_MAX_AGE_MS = 1200

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function setBoundedPendingCursor(
  browserPageId: string,
  entry: { event: BrowserAgentCursorEvent; generation: number; at: number }
): void {
  pendingCursorByPage.delete(browserPageId)
  pendingCursorByPage.set(browserPageId, entry)
  for (const [pageId, candidate] of pendingCursorByPage) {
    if (entry.at - candidate.at > PENDING_CURSOR_MAX_AGE_MS) {
      pendingCursorByPage.delete(pageId)
    } else {
      break
    }
  }
  while (pendingCursorByPage.size > MAX_TRACKED_LAST_PAGES) {
    const oldest = pendingCursorByPage.keys().next().value
    if (oldest === undefined) {
      break
    }
    pendingCursorByPage.delete(oldest)
  }
}

function setBoundedLastPage(map: Map<string, string>, key: string, browserPageId: string): void {
  map.delete(key)
  map.set(key, browserPageId)
  if (map.size > MAX_TRACKED_LAST_PAGES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
}

function notify(): void {
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setBrowserAgentPageActive(
  browserPageId: string,
  active: boolean,
  worktreeId: string | null,
  controllerHostLabel?: string,
  agentSessionId?: string
): void {
  const wasActive = activePageIds.has(browserPageId)
  const prevGeneration = activityGenerationByPage.get(browserPageId) ?? 0
  let promotedPending: BrowserAgentCursorEvent | null = null
  if (active) {
    let currentGeneration = prevGeneration
    if (!wasActive) {
      currentGeneration = prevGeneration + 1
      activityGenerationByPage.set(browserPageId, currentGeneration)
      lastCursorByPage.delete(browserPageId)
      const pending = pendingCursorByPage.get(browserPageId)
      pendingCursorByPage.delete(browserPageId)
      if (
        pending &&
        pending.generation === prevGeneration &&
        nowMs() - pending.at <= PENDING_CURSOR_MAX_AGE_MS
      ) {
        promotedPending = { ...pending.event, press: false, awaitsArrival: false }
        lastCursorByPage.set(browserPageId, {
          event: promotedPending,
          generation: currentGeneration
        })
      }
    }
    activePageIds.add(browserPageId)
    if (controllerHostLabel) {
      controllerHostByPage.set(browserPageId, controllerHostLabel)
    } else {
      controllerHostByPage.delete(browserPageId)
    }
    if (agentSessionId) {
      setBoundedLastPage(lastPageIdByChatSession, agentSessionId, browserPageId)
    } else if (worktreeId) {
      setBoundedLastPage(lastUnclaimedPageIdByWorktree, worktreeId, browserPageId)
    }
  } else {
    if (wasActive) {
      activityGenerationByPage.set(browserPageId, prevGeneration + 1)
    }
    activePageIds.delete(browserPageId)
    controllerHostByPage.delete(browserPageId)
    lastCursorByPage.delete(browserPageId)
    pendingCursorByPage.delete(browserPageId)
  }
  const sink = sinksByPage.get(browserPageId)
  sink?.setActive(active)
  if (active && promotedPending) {
    sink?.show(promotedPending)
  }
  notify()
}

/** Applies a paired host's agent mark for a page it runs; unchanged marks notify nobody. */
export function mirrorBrowserAgentPageActive(
  browserPageId: string,
  active: boolean,
  worktreeId: string
): void {
  if (activePageIds.has(browserPageId) !== active) {
    setBrowserAgentPageActive(browserPageId, active, worktreeId)
  } else if (!active) {
    // A newer inactive snapshot supersedes any earlier unconfirmed pointer for this page.
    pendingCursorByPage.delete(browserPageId)
  }
}

/** Shows a streamed page's agent pointer; its host never waits on this viewer, so no arrival is reported. */
export function createStreamedBrowserAgentCursor(
  getBrowserPageId: () => string
): (point: BrowserAgentPointerPoint) => void {
  let sequence = 0
  return (point) => {
    showBrowserAgentCursor({
      ...point,
      browserPageId: getBrowserPageId(),
      sequence: ++sequence,
      awaitsArrival: false
    })
  }
}

/** Answers whether a mounted, visible page took the cursor; false means nobody will see it. */
export function showBrowserAgentCursor(event: BrowserAgentCursorEvent): boolean {
  const active = activePageIds.has(event.browserPageId)
  const generation = activityGenerationByPage.get(event.browserPageId) ?? 0
  if (!active) {
    // Never relight an inactive/stopped page; stash streamed points briefly in case activation arrives right after.
    if (!event.awaitsArrival) {
      setBoundedPendingCursor(event.browserPageId, {
        event,
        generation,
        at: nowMs()
      })
    }
    return false
  }
  lastCursorByPage.set(event.browserPageId, { event, generation })
  return sinksByPage.get(event.browserPageId)?.show(event) ?? false
}

/** Registers the page's agent layer, lit if an agent drives the page, cursor where it last acted. */
export function attachBrowserAgentCursorSink(
  browserPageId: string,
  sink: BrowserAgentCursorSink
): () => void {
  sinksByPage.set(browserPageId, sink)
  const active = activePageIds.has(browserPageId)
  sink.setActive(active)
  if (active) {
    const generation = activityGenerationByPage.get(browserPageId) ?? 0
    const last = lastCursorByPage.get(browserPageId)
    if (last && last.generation === generation) {
      sink.show({ ...last.event, press: false, awaitsArrival: false })
    }
  }
  return () => {
    if (sinksByPage.get(browserPageId) === sink) {
      sinksByPage.delete(browserPageId)
    }
  }
}

export function useBrowserAgentDrivesAnyPage(
  browserPageIds: readonly (string | null | undefined)[]
): boolean {
  const drives = (): boolean => browserPageIds.some((id) => id != null && activePageIds.has(id))
  return useSyncExternalStore(subscribe, drives, drives)
}

/** The SSH host controlling any of these pages, or null when none is (or a local agent is). */
export function useBrowserAgentControllerHost(
  browserPageIds: readonly (string | null | undefined)[]
): string | null {
  const read = (): string | null => {
    for (const id of browserPageIds) {
      const host = id != null && activePageIds.has(id) ? controllerHostByPage.get(id) : undefined
      if (host) {
        return host
      }
    }
    return null
  }
  return useSyncExternalStore(subscribe, read, read)
}

/** The page this chat's agent drove most recently; until it has claimed any, what an unclaimed agent in its worktree drove. */
export function useLastBrowserAgentPageId(
  worktreeId: string | null,
  chatSessionId: string | null
): string | null {
  // A chat that claimed activity names itself on this host, so unclaimed activity is another agent's.
  const read = (): string | null =>
    (chatSessionId ? lastPageIdByChatSession.get(chatSessionId) : undefined) ??
    (worktreeId ? lastUnclaimedPageIdByWorktree.get(worktreeId) : undefined) ??
    null
  return useSyncExternalStore(subscribe, read, read)
}

/** Drop cached activity state referencing a closed browser page. */
export function forgetBrowserAgentPage(browserPageId: string): void {
  let changed = activePageIds.delete(browserPageId)
  changed = controllerHostByPage.delete(browserPageId) || changed
  lastCursorByPage.delete(browserPageId)
  pendingCursorByPage.delete(browserPageId)
  activityGenerationByPage.delete(browserPageId)
  for (const [sessionId, pageId] of lastPageIdByChatSession) {
    if (pageId === browserPageId) {
      lastPageIdByChatSession.delete(sessionId)
      changed = true
    }
  }
  for (const [worktreeId, pageId] of lastUnclaimedPageIdByWorktree) {
    if (pageId === browserPageId) {
      lastUnclaimedPageIdByWorktree.delete(worktreeId)
      changed = true
    }
  }
  if (changed) {
    notify()
  }
}

/** Drop unclaimed browser activity cached for a removed workspace. */
export function forgetBrowserAgentWorktree(worktreeId: string): void {
  if (lastUnclaimedPageIdByWorktree.delete(worktreeId)) {
    notify()
  }
}
