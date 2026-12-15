import { useAppStore } from '@/store/index'
import { primeTerminalWebglForGpuSetting } from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import { ownWorkspaceValues } from '@/lib/workspace/ownership/own-workspace-entries'

/** Kick off @xterm/addon-webgl loading in the background once a terminal surface is demanded. */
export function primeTerminalWebglIfEnabled(): void {
  primeTerminalWebglForGpuSetting(useAppStore.getState()?.settings?.terminalGpuAcceleration)
}

export function hasAnyTerminalTabs(
  tabsByWorktree: Record<string, readonly unknown[]> | null | undefined
): boolean {
  if (!tabsByWorktree) {
    return false
  }
  for (const tabs of ownWorkspaceValues(tabsByWorktree)) {
    if (tabs.length > 0) {
      return true
    }
  }
  return false
}
