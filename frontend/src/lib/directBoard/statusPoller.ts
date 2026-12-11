/**
 * Heap-aware, single-instance /sand_status poller for Direct-to-Board mode.
 *
 * Strictly follows dune-weaver-firmware/POLLING.md:
 * - Single process-wide poller, never stacks in-flight requests
 * - Anchors cadence to poll start, not completion
 * - Base rate: 1s active, optional 8s idle backoff for mobile battery
 * - Heap-pressure backoff: 30s when heap_largest < 20000 or HTTP 503
 * - Unreachable backoff: exponential up to 5s cap
 * - Generous timeout (>= 5s)
 * - Pauses when backgrounded (visibilitychange) or during uploads/OTA
 */

import type { StatusData } from '@/stores/useStatusStore'
import type { SandStatusResponse } from './types'
import { forgetBoardSlotRead, isSlotFile, resolveSlotFile, syncSlotPatternFromBridge } from './slotPattern'

export const POLL_ACTIVE_MS = 1000
export const POLL_IDLE_MS = 8000
export const POLL_LOW_HEAP_MS = 30000
export const POLL_UNREACHABLE_MAX_MS = 5000
export const POLL_TIMEOUT_MS = 6000
export const HEAP_WARN_FLOOR = 20000

export type StatusFetchFn = (timeoutMs: number) => Promise<{
  ok: boolean
  status: number
  data?: SandStatusResponse
}>

export interface PollerCallbacks {
  onStatus: (status: StatusData, raw: SandStatusResponse) => void
  onConnected: () => void
  onDisconnected: (attempts: number) => void
}

/**
 * Map firmware GET /sand_status JSON into the frontend's StatusData shape.
 */
export function mapSandStatusToStatusData(raw: SandStatusResponse): StatusData {
  const stateStr = (raw.state || '').toLowerCase()
  const isRunning = Boolean(raw.running) || stateStr === 'run'
  const isPaused = stateStr === 'hold' || stateStr.startsWith('hold:')
  const isAlarm = stateStr === 'alarm'
  const isHoming = stateStr === 'home'
  const isClearing = Boolean(raw.playlist?.clearing)

  const progressFraction =
    typeof raw.progress === 'number' && raw.progress >= 0 ? Math.min(1, raw.progress) : null
  const elapsed = typeof raw.elapsed === 'number' && raw.elapsed >= 0 ? raw.elapsed : 0

  // Per API.md: gate ETA on state == "Run" and progress >= 0.03
  let remainingTime: number | null = null
  if (stateStr === 'run' && progressFraction !== null && progressFraction >= 0.03 && elapsed > 0) {
    remainingTime = Math.round((elapsed * (1 - progressFraction)) / progressFraction)
  }

  const normalizeFilePath = (file?: string): string | null => {
    if (!file) return null
    return file
      .replace(/^\/sd\/patterns\//, '')
      .replace(/^\/patterns\//, '')
      .replace(/^\/localfs\//, '')
  }

  // SD-less Mini: the board only knows "current.thr"; show the pattern we put there.
  const currentFile = resolveSlotFile(normalizeFilePath(raw.file))
  if (!isSlotFile(raw.file)) forgetBoardSlotRead()
  const playlistActive = Boolean(raw.playlist?.active)
  const pauseRemaining =
    typeof raw.playlist?.pause_remaining === 'number' && raw.playlist.pause_remaining > 0
      ? raw.playlist.pause_remaining
      : 0
  const pauseTotal =
    typeof raw.playlist?.pause_total === 'number' && raw.playlist.pause_total > 0
      ? raw.playlist.pause_total
      : null

  const effectiveSpeed =
    typeof raw.feed === 'number'
      ? Math.round(raw.feed * ((raw.feed_override ?? 100) / 100))
      : 100

  return {
    current_file: currentFile,
    is_paused: isPaused,
    is_running: isRunning,
    is_alarm: isAlarm,
    is_homing: isHoming,
    is_clearing: isClearing,
    sensor_homing_failed: false,
    progress:
      isRunning || isPaused || progressFraction !== null
        ? {
            current: Math.round((progressFraction ?? 0) * 1000),
            total: 1000,
            remaining_time: remainingTime,
            elapsed_time: elapsed,
            percentage: Math.round((progressFraction ?? 0) * 1000) / 10,
          }
        : null,
    playlist: playlistActive && raw.playlist
      ? {
          current_index: raw.playlist.index ?? 0,
          total_files: raw.playlist.total ?? 0,
          mode: 'indefinite',
          next_file: normalizeFilePath(raw.playlist.next),
          last_file: normalizeFilePath(raw.playlist.last),
          files: [],
          name: raw.playlist.name || null,
        }
      : null,
    speed: effectiveSpeed,
    pause_time_remaining: pauseRemaining,
    original_pause_time: pauseTotal,
    connection_status: true,
    current_theta: typeof raw.theta === 'number' ? raw.theta : 0,
    current_rho: typeof raw.rho === 'number' ? raw.rho : 0,
    firmware_version: raw.fw ?? null,
    table_type: raw.kinematics ?? null,
    health: {
      heap: typeof raw.heap === 'number' ? raw.heap : null,
      heap_min: typeof raw.heap_min === 'number' ? raw.heap_min : null,
      heap_largest: typeof raw.heap_largest === 'number' ? raw.heap_largest : null,
      last_reset: raw.last_reset ?? null,
      sd_ok: typeof raw.sd_ok === 'boolean' ? raw.sd_ok : null,
      uptime: typeof raw.uptime === 'number' ? raw.uptime : null,
    },
  }
}

export class DirectStatusPoller {
  private fetchStatus: StatusFetchFn
  private callbacks: PollerCallbacks
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight = false
  private running = false
  private pauseCount = 0
  private connected = false
  private failureCount = 0
  private lastRaw: SandStatusResponse | null = null
  private lastHeapLow = false
  private visibilityHandler: (() => void) | null = null

  constructor(fetchStatus: StatusFetchFn, callbacks: PollerCallbacks) {
    this.fetchStatus = fetchStatus
    this.callbacks = callbacks
  }

  get latestRawStatus(): SandStatusResponse | null {
    return this.lastRaw
  }

  get isHeapLow(): boolean {
    return this.lastHeapLow
  }

  get isPaused(): boolean {
    return this.pauseCount > 0
  }

  start(): void {
    if (this.running) return
    this.running = true
    // A Siri play may have changed the SD-less slot while the UI was closed.
    void syncSlotPatternFromBridge()

    if (typeof document !== 'undefined' && !this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.hidden) {
          this.clearTimer()
        } else if (this.running && this.pauseCount === 0) {
          this.triggerImmediatePoll()
        }
      }
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }

    this.poll()
  }

  stop(): void {
    this.running = false
    this.clearTimer()
    if (typeof document !== 'undefined' && this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = null
    }
  }

  /**
   * Pause polling (e.g. during LittleFS/SD upload or OTA). Supports nesting.
   */
  pause(): void {
    this.pauseCount++
    this.clearTimer()
  }

  /**
   * Resume polling and fire an immediate poll when all pause holders release.
   */
  resume(): void {
    if (this.pauseCount > 0) {
      this.pauseCount--
    }
    if (this.running && this.pauseCount === 0) {
      this.triggerImmediatePoll()
    }
  }

  /**
   * Snap back from idle/backoff immediately (e.g. after user clicks Play/Stop).
   */
  triggerImmediatePoll(): void {
    if (!this.running || this.pauseCount > 0) return
    if (typeof document !== 'undefined' && document.hidden) return
    this.clearTimer()
    if (!this.inFlight) {
      this.poll()
    }
  }

  reset(): void {
    this.connected = false
    this.failureCount = 0
    this.lastRaw = null
    this.lastHeapLow = false
    this.clearTimer()
    if (this.running && this.pauseCount === 0) {
      this.poll()
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private isBoardIdle(raw: SandStatusResponse): boolean {
    const stateStr = (raw.state || '').toLowerCase()
    const playlistActive = Boolean(raw.playlist?.active)
    const pauseRem = raw.playlist?.pause_remaining ?? -1
    return (
      stateStr === 'idle' &&
      !raw.running &&
      !playlistActive &&
      pauseRem <= 0
    )
  }

  private computeNextInterval(ok: boolean, status: number, raw?: SandStatusResponse): number {
    // 1. Heap-pressure signal (POLLING.md primary rule)
    if (status === 503) {
      this.lastHeapLow = true
      return POLL_LOW_HEAP_MS
    }
    if (ok && raw && typeof raw.heap_largest === 'number' && raw.heap_largest < HEAP_WARN_FLOOR) {
      this.lastHeapLow = true
      return POLL_LOW_HEAP_MS
    }

    if (!ok) {
      // Unreachable exponential backoff capped at 5s
      const backoff = Math.min(
        POLL_UNREACHABLE_MAX_MS,
        POLL_ACTIVE_MS * Math.pow(2, Math.min(this.failureCount - 1, 3))
      )
      return backoff
    }

    this.lastHeapLow = false

    // 2. Idle battery backoff (mobile client benefit)
    if (raw && this.isBoardIdle(raw)) {
      return POLL_IDLE_MS
    }

    // 3. Active base cadence
    return POLL_ACTIVE_MS
  }

  private async poll(): Promise<void> {
    if (!this.running || this.pauseCount > 0 || this.inFlight) return
    if (typeof document !== 'undefined' && document.hidden) return

    this.inFlight = true
    const startedAt = Date.now()
    let nextInterval = POLL_ACTIVE_MS

    try {
      const result = await this.fetchStatus(POLL_TIMEOUT_MS)

      if (!this.running) return

      if (result.ok && result.data) {
        this.failureCount = 0
        this.lastRaw = result.data
        const mapped = mapSandStatusToStatusData(result.data)
        if (!this.connected) {
          this.connected = true
          this.callbacks.onConnected()
        }
        this.callbacks.onStatus(mapped, result.data)
        nextInterval = this.computeNextInterval(true, result.status, result.data)
      } else {
        this.failureCount++
        if (result.status !== 503) {
          this.connected = false
          this.callbacks.onDisconnected(this.failureCount)
        }
        nextInterval = this.computeNextInterval(false, result.status)
      }
    } catch {
      if (!this.running) return
      this.failureCount++
      this.connected = false
      this.callbacks.onDisconnected(this.failureCount)
      nextInterval = this.computeNextInterval(false, 0)
    } finally {
      this.inFlight = false
    }

    if (!this.running || this.pauseCount > 0) return
    if (typeof document !== 'undefined' && document.hidden) return

    // Anchor cadence to poll start, not completion
    const elapsed = Date.now() - startedAt
    const delay = Math.max(0, nextInterval - elapsed)
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      this.poll()
    }, delay)
  }
}
