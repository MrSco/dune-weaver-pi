/**
 * The SD-less Mini plays every pattern from one LittleFS file, /current.thr, so
 * /sand_status only ever reports "current.thr". The board also refuses to serve
 * LittleFS files while it moves. To name and preview what is drawing, remember
 * which library pattern was last copied into the slot.
 *
 * Kept in memory, in localStorage (survives relaunch) and, inside the iPhone app,
 * in the launcher's config so plays started from Siri are known too.
 */
import { getScriptableBridge } from './types'

export const LITTLEFS_ACTIVE_SLOT = 'current.thr'
export const SLOT_PATTERN_STORAGE_KEY = 'duneweaver_direct_slot_pattern'

let slotPattern: string | null | undefined
/** Slot content read from the board when the phone doesn't know what's in it. */
let boardSlotRead: Promise<string> | null = null

function readStorage(): string | null {
  try {
    return localStorage.getItem(SLOT_PATTERN_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStorage(path: string | null): void {
  try {
    if (path) localStorage.setItem(SLOT_PATTERN_STORAGE_KEY, path)
    else localStorage.removeItem(SLOT_PATTERN_STORAGE_KEY)
  } catch {
    // Storage unavailable: keep the in-memory value only.
  }
}

/** True for the slot file however the board or UI spells it. */
export function isSlotFile(file: string | null | undefined): boolean {
  if (!file) return false
  const clean = file.replace(/^\/+/, '').replace(/^localfs\//, '')
  return clean === LITTLEFS_ACTIVE_SLOT
}

export function getSlotPattern(): string | null {
  if (slotPattern === undefined) slotPattern = readStorage()
  return slotPattern
}

/** Record the library pattern now in the slot (also tells the iPhone launcher). */
export function setSlotPattern(path: string | null): void {
  const clean = path ? path.replace(/^\/+/, '') : null
  slotPattern = clean
  boardSlotRead = null
  writeStorage(clean)
  const bridge = getScriptableBridge()
  if (bridge?.setSlotPattern) {
    bridge.setSlotPattern(clean).catch(() => {})
  }
}

/** Pick up a play started outside the UI (e.g. from Siri). */
export async function syncSlotPatternFromBridge(): Promise<void> {
  const bridge = getScriptableBridge()
  if (!bridge?.getSlotPattern) return
  try {
    const path = await bridge.getSlotPattern()
    if (typeof path === 'string' && path) {
      slotPattern = path
      writeStorage(path)
    }
  } catch {
    // Older launcher or bridge hiccup: keep what we have.
  }
}

/** Map the slot file to the remembered library pattern; anything else is returned unchanged. */
export function resolveSlotFile(file: string): string
export function resolveSlotFile(file: string | null): string | null
export function resolveSlotFile(file: string | null): string | null {
  if (!isSlotFile(file)) return file
  return getSlotPattern() ?? file
}

/**
 * Read the slot once from the board (a play started elsewhere, e.g. before
 * this app knew to remember it) and reuse it until the slot stops playing.
 * A failed read is reused too, so it isn't retried on every status poll.
 */
export function readBoardSlotOnce(read: () => Promise<string>): Promise<string> {
  if (!boardSlotRead) boardSlotRead = read()
  return boardSlotRead
}

/** The board isn't playing the slot any more: forget what was read from it. */
export function forgetBoardSlotRead(): void {
  boardSlotRead = null
}

/** Test hook: forget the in-memory values so the next read comes from storage. */
export function resetSlotPatternCache(): void {
  slotPattern = undefined
  boardSlotRead = null
}
