// Tracks decode readiness of bundled outfit WebP sheets with bounded backoff retries, reconnect
// recovery, and immediate cleanup when no mounted tile subscribes to a sheet.
import { useCallback, useSyncExternalStore } from 'react'

type SheetStatus = 'loading' | 'ready' | 'error'

type SheetEntry = {
  url: string
  status: SheetStatus
  attempt: number
  failures: number
  retryTimer: ReturnType<typeof setTimeout> | null
  listeners: Set<() => void>
}

const MAX_SHEET_RETRIES = 3
const FIRST_RETRY_MS = 250

const sheetEntries = new Map<string, SheetEntry>()
let onlineListening = false

function notifyEntry(entry: SheetEntry): void {
  for (const listener of entry.listeners) {
    listener()
  }
}

function clearRetryTimer(entry: SheetEntry): void {
  if (entry.retryTimer !== null) {
    clearTimeout(entry.retryTimer)
    entry.retryTimer = null
  }
}

function handleOnline(): void {
  for (const entry of sheetEntries.values()) {
    if (entry.status === 'error' && entry.listeners.size > 0) {
      entry.failures = 0
      attemptDecode(entry)
    }
  }
}

function syncOnlineListener(): void {
  if (typeof window === 'undefined') {
    return
  }
  const want = sheetEntries.size > 0
  if (want && !onlineListening) {
    window.addEventListener('online', handleOnline)
    onlineListening = true
  } else if (!want && onlineListening) {
    window.removeEventListener('online', handleOnline)
    onlineListening = false
  }
}

function releaseIfIdle(entry: SheetEntry): void {
  if (entry.listeners.size > 0) {
    return
  }
  clearRetryTimer(entry)
  entry.attempt += 1
  if (sheetEntries.get(entry.url) === entry) {
    sheetEntries.delete(entry.url)
  }
  syncOnlineListener()
}

function scheduleRetry(entry: SheetEntry): void {
  clearRetryTimer(entry)
  if (entry.listeners.size === 0 || entry.failures > MAX_SHEET_RETRIES) {
    return
  }
  const delayMs = FIRST_RETRY_MS * 2 ** (entry.failures - 1)
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null
    if (
      sheetEntries.get(entry.url) === entry &&
      entry.listeners.size > 0 &&
      entry.status === 'error'
    ) {
      attemptDecode(entry)
    }
  }, delayMs)
}

function attemptDecode(entry: SheetEntry): void {
  clearRetryTimer(entry)
  const token = ++entry.attempt
  const wasReady = entry.status === 'ready'
  entry.status = 'loading'
  if (wasReady) {
    notifyEntry(entry)
  }
  if (typeof Image === 'undefined') {
    entry.status = 'ready'
    entry.failures = 0
    notifyEntry(entry)
    return
  }
  const image = new Image()
  image.decoding = 'async'
  image.src = entry.url
  const onSuccess = (): void => {
    if (sheetEntries.get(entry.url) !== entry || entry.attempt !== token) {
      return
    }
    entry.failures = 0
    if (entry.status !== 'ready') {
      entry.status = 'ready'
      notifyEntry(entry)
    }
  }
  const onFailure = (): void => {
    if (sheetEntries.get(entry.url) !== entry || entry.attempt !== token) {
      return
    }
    entry.failures += 1
    if (entry.status !== 'error') {
      entry.status = 'error'
      notifyEntry(entry)
    }
    scheduleRetry(entry)
  }
  if (typeof image.decode === 'function') {
    image.decode().then(onSuccess, onFailure)
  } else {
    image.addEventListener('load', onSuccess, { once: true })
    image.addEventListener('error', onFailure, { once: true })
  }
}

function getOrStartEntry(url: string): SheetEntry {
  const existing = sheetEntries.get(url)
  if (existing) {
    return existing
  }
  const entry: SheetEntry = {
    url,
    status: 'loading',
    attempt: 0,
    failures: 0,
    retryTimer: null,
    listeners: new Set()
  }
  sheetEntries.set(url, entry)
  syncOnlineListener()
  return entry
}

/** Marks a sheet errored if a rendered <img> fails after decode, triggering fallback and bounded retry. */
export function markOutfitSheetError(url: string): void {
  const entry = sheetEntries.get(url)
  if (!entry) {
    return
  }
  entry.attempt += 1
  entry.failures += 1
  if (entry.status !== 'error') {
    entry.status = 'error'
    notifyEntry(entry)
  }
  scheduleRetry(entry)
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const ALWAYS_READY = (): boolean => true

export function useOutfitSheetReady(url: string | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!url) {
        return () => {}
      }
      const isNew = !sheetEntries.has(url)
      const entry = getOrStartEntry(url)
      entry.listeners.add(listener)
      // Start on first subscriber, or allow a fresh retry on a new subscriber while keeping existing ones.
      if (isNew || entry.status === 'error') {
        entry.failures = 0
        attemptDecode(entry)
      }
      return () => {
        entry.listeners.delete(listener)
        releaseIfIdle(entry)
      }
    },
    [url]
  )
  const getSnapshot = useCallback(
    () => (url ? sheetEntries.get(url)?.status === 'ready' : true),
    [url]
  )
  return useSyncExternalStore(
    url ? subscribe : NOOP_SUBSCRIBE,
    url ? getSnapshot : ALWAYS_READY,
    ALWAYS_READY
  )
}
