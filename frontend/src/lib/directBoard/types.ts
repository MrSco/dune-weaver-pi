/**
 * Types and mode detection for Direct-to-Board mode (ESP32 / FluidNC HTTP API).
 *
 * Matches the firmware contract in dune-weaver-firmware/API.md and POLLING.md.
 */

export type TransportMode = 'pi' | 'direct'

export interface SandPlaylistStatus {
  active: boolean
  index: number
  total: number
  name: string
  next: string
  last: string
  clearing: boolean
  quiet: boolean
  pause_remaining: number
  pause_total: number
}

export interface SandLedStatus {
  effect: string
  active?: string
  override?: string
  brightness: number
  rgbw?: boolean
}

export interface SandTimeStatus {
  epoch: number
  synced: boolean
  local: string
  tz: string
}

export interface SandStatusResponse {
  state: string
  kinematics?: 'ThetaRho' | 'CoreXY' | 'Cartesian' | string
  theta?: number
  rho?: number
  x?: number
  y?: number
  feed?: number
  feed_override?: number
  running?: boolean
  file?: string
  progress?: number
  elapsed?: number
  playlist?: SandPlaylistStatus
  led?: SandLedStatus
  sd_ok?: boolean
  last_reset?: string
  uptime?: number
  heap?: number
  heap_min?: number
  heap_largest?: number
  fw?: string
  mcu?: string
  mac?: string
  hostname?: string
  time?: SandTimeStatus
}

export interface ScriptableHttpRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface ScriptableHttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export interface LocalPatternEntry {
  path: string
  name: string
  category?: string
  size?: number
  date_modified?: number
}

/**
 * Bridge injected by the iOS Scriptable launcher (Phase 2) into the WebView.
 * Eliminates CORS/mixed-content issues and provides iCloud Drive pattern storage
 * for SD-less boards (e.g. 3D-printed Mini).
 */
export interface ScriptableBridge {
  boardUrl: string
  httpRequest: (req: ScriptableHttpRequest) => Promise<ScriptableHttpResponse>
  uploadFile?: (
    url: string,
    filename: string,
    content: string,
    fieldName?: string
  ) => Promise<ScriptableHttpResponse>
  listLocalPatterns?: () => Promise<LocalPatternEntry[]>
  readLocalPattern?: (path: string) => Promise<string>
  writeLocalPattern?: (path: string, content: string) => Promise<void>
  deleteLocalPattern?: (path: string) => Promise<void>
  /** Library pattern last copied into the SD-less LittleFS slot (null = unknown). */
  getSlotPattern?: () => Promise<string | null>
  setSlotPattern?: (path: string | null) => Promise<void>
}

declare global {
  interface Window {
    __SCRIPTABLE_BRIDGE__?: ScriptableBridge
    __DUNE_WEAVER_DIRECT_MODE__?: boolean
  }
}

export const TRANSPORT_MODE_STORAGE_KEY = 'duneweaver_transport_mode'
export const DIRECT_BOARD_URL_STORAGE_KEY = 'duneweaver_direct_board_url'

export function getScriptableBridge(): ScriptableBridge | null {
  if (typeof window === 'undefined') return null
  return window.__SCRIPTABLE_BRIDGE__ ?? null
}

/**
 * Detect whether the frontend is operating in Direct-to-Board mode.
 */
export function detectTransportMode(): TransportMode {
  if (typeof window !== 'undefined') {
    if (window.__SCRIPTABLE_BRIDGE__) return 'direct'
    if (window.__DUNE_WEAVER_DIRECT_MODE__) return 'direct'

    try {
      const params = new URLSearchParams(window.location.search)
      if (params.get('direct') === '1' || params.get('direct') === 'true' || params.has('board')) {
        return 'direct'
      }
    } catch {
      // Ignore invalid URL search
    }

    try {
      if (localStorage.getItem(TRANSPORT_MODE_STORAGE_KEY) === 'direct') {
        return 'direct'
      }
    } catch {
      // Ignore storage errors
    }
  }

  if (import.meta.env.VITE_DIRECT_MODE === 'true') {
    return 'direct'
  }

  return 'pi'
}

export function getInitialDirectBoardUrl(): string {
  if (typeof window === 'undefined') return ''

  const bridge = getScriptableBridge()
  if (bridge?.boardUrl) {
    return bridge.boardUrl.replace(/\/$/, '')
  }

  try {
    const params = new URLSearchParams(window.location.search)
    const fromQuery = params.get('board')
    if (fromQuery) {
      const normalized = /^https?:\/\//i.test(fromQuery) ? fromQuery : `http://${fromQuery}`
      return normalized.replace(/\/$/, '')
    }
  } catch {
    // Ignore
  }

  try {
    const stored = localStorage.getItem(DIRECT_BOARD_URL_STORAGE_KEY)
    if (stored) return stored.replace(/\/$/, '')
  } catch {
    // Ignore
  }

  return ''
}
