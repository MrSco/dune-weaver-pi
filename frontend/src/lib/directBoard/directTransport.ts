/**
 * Direct-to-Board HTTP transport for Dune Weaver ESP32 / FluidNC firmware.
 *
 * Translates the existing frontend apiClient routes directly to the firmware's
 * stateless HTTP API (dune-weaver-firmware/API.md) so the React UI works with
 * zero Raspberry Pi — either inside iOS Scriptable (SD-less Mini with iCloud
 * pattern library -> single-slot LittleFS upload) or against an SD-card board.
 */

import type { PatternMetadata, PreviewData } from '@/lib/types'
import {
  DEFAULT_LITTLEFS_MAX_BYTES,
  SerializedPreviewQueue,
  parseThr,
  renderThrToPreview,
  simplifyThrForLittleFS,
} from './thrRenderer'
import {
  getInitialDirectBoardUrl,
  getScriptableBridge,
  type LocalPatternEntry,
  type SandStatusResponse,
  type ScriptableHttpResponse,
} from './types'
import { LITTLEFS_ACTIVE_SLOT, isSlotFile, readBoardSlotOnce, resolveSlotFile, setSlotPattern } from './slotPattern'

const LOCAL_PLAYLISTS_KEY = 'duneweaver_direct_playlists'
const LOCAL_PATTERNS_FALLBACK_KEY = 'duneweaver_direct_patterns'
const STOP_IDLE_TIMEOUT_MS = 8000

const PRE_EXECUTION_MAP: Record<string, string> = {
  none: 'none',
  adaptive: 'adaptive',
  clear_from_in: 'in',
  clear_from_out: 'out',
  clear_sideway: 'sideway',
}

export interface DirectTransportHooks {
  onBeforeUpload?: () => void
  onAfterUpload?: () => void
  onActionTriggered?: () => void
  isHeapLow?: () => boolean
  getLatestStatus?: () => SandStatusResponse | null
}

export class DirectBoardTransport {
  private boardUrl: string
  private hooks: DirectTransportHooks
  private patternsEtag: string | null = null
  private cachedPatterns: string[] = []
  private previewQueue: SerializedPreviewQueue

  constructor(boardUrl?: string, hooks: DirectTransportHooks = {}) {
    this.boardUrl = (boardUrl ?? getInitialDirectBoardUrl()).replace(/\/$/, '')
    this.hooks = hooks
    this.previewQueue = new SerializedPreviewQueue({
      isHeapLow: () => this.hooks.isHeapLow?.() ?? false,
    })
  }

  setBoardUrl(url: string): void {
    const normalized = url.replace(/\/$/, '')
    if (normalized !== this.boardUrl) {
      this.boardUrl = normalized
      this.patternsEtag = null
      this.cachedPatterns = []
      this.previewQueue.clear()
    }
  }

  getBoardUrl(): string {
    return this.boardUrl
  }

  setHooks(hooks: DirectTransportHooks): void {
    this.hooks = { ...this.hooks, ...hooks }
  }

  /**
   * Perform a raw HTTP request to the ESP32 board, routing through
   * window.__SCRIPTABLE_BRIDGE__ when inside Scriptable to avoid CORS/mixed-content.
   */
  async rawFetch(
    path: string,
    options: {
      method?: string
      headers?: Record<string, string>
      body?: string
      timeoutMs?: number
      signal?: AbortSignal
    } = {}
  ): Promise<ScriptableHttpResponse> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`
    const url = `${this.boardUrl}${cleanPath}`
    const bridge = getScriptableBridge()

    if (bridge) {
      return bridge.httpRequest({
        url,
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        timeoutMs: options.timeoutMs ?? 10000,
      })
    }

    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? 10000
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

    if (options.signal) {
      options.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }

    try {
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      })

      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })

      const body = await response.text()
      return {
        status: response.status,
        headers,
        body,
      }
    } finally {
      clearTimeout(timeoutId)
    }
  }

  async fetchSandStatus(timeoutMs: number = 6000): Promise<{
    ok: boolean
    status: number
    data?: SandStatusResponse
  }> {
    const res = await this.rawFetch('/sand_status', { timeoutMs })
    if (res.status >= 200 && res.status < 300) {
      try {
        return {
          ok: true,
          status: res.status,
          data: JSON.parse(res.body) as SandStatusResponse,
        }
      } catch {
        return { ok: false, status: res.status }
      }
    }
    return { ok: false, status: res.status }
  }

  async sendCommand(cmd: string): Promise<ScriptableHttpResponse> {
    const encoded = encodeURIComponent(cmd)
    const res = await this.rawFetch(`/command?plain=${encoded}`)
    this.hooks.onActionTriggered?.()
    return res
  }

  private isBoardSdAvailable(): boolean {
    const status = this.hooks.getLatestStatus?.()
    return status?.sd_ok === true
  }

  /**
   * Wait until the board reaches Idle or Alarm so POST /files or POST /upload
   * won't fail with 409 busy: the table is running (API.md v0.2.8+).
   */
  private async stopAndWaitForIdle(timeoutMs: number = STOP_IDLE_TIMEOUT_MS): Promise<void> {
    const latest = this.hooks.getLatestStatus?.()
    const state = (latest?.state || '').toLowerCase()
    if (state !== 'idle' && state !== 'alarm') {
      await this.rawFetch('/sand_stop')
    }

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const res = await this.fetchSandStatus(4000)
      if (res.ok && res.data) {
        const s = (res.data.state || '').toLowerCase()
        if ((s === 'idle' || s === 'alarm') && !res.data.running) {
          return
        }
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    throw new Error('Board did not reach Idle state before upload')
  }

  /**
   * Upload a file via multipart POST to /files (LittleFS) or /upload (SD).
   */
  private async uploadMultipartText(
    endpoint: '/files' | '/upload',
    destFilename: string,
    content: string
  ): Promise<ScriptableHttpResponse> {
    const bridge = getScriptableBridge()
    const cleanPath = endpoint === '/upload' ? '/upload?dontlist=yes' : '/files'
    const fullUrl = `${this.boardUrl}${cleanPath}`

    this.hooks.onBeforeUpload?.()
    try {
      if (bridge?.uploadFile) {
        return await bridge.uploadFile(fullUrl, destFilename, content, destFilename)
      }

      const formData = new FormData()
      const blob = new Blob([content], { type: 'text/plain' })
      formData.append(`${destFilename}S`, String(blob.size))
      formData.append(destFilename, blob, destFilename)

      const response = await fetch(fullUrl, {
        method: 'POST',
        body: formData,
      })

      const headers: Record<string, string> = {}
      response.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })

      return {
        status: response.status,
        headers,
        body: await response.text(),
      }
    } finally {
      this.hooks.onAfterUpload?.()
    }
  }

  /**
   * Read a .thr file from either the iPhone's Scriptable local library or the board's SD card.
   */
  async readPatternContent(patternPath: string): Promise<string> {
    const clean = patternPath.replace(/^\/+/, '')
    const bridge = getScriptableBridge()
    const status = this.hooks.getLatestStatus?.() ?? null
    const sdLess = Boolean(status) && status?.sd_ok !== true

    // SD-less slot we can't name (started before this app remembered it, or
    // elsewhere): read what's actually in it from the board.
    if (sdLess && isSlotFile(clean)) {
      return readBoardSlotOnce(() => this.fetchBoardSlot())
    }

    if (bridge?.readLocalPattern) {
      try {
        return await bridge.readLocalPattern(clean)
      } catch (err) {
        // No SD card to fall back to: don't ask the board for /sd/ files.
        if (sdLess) throw err
      }
    }

    if (!this.isBoardSdAvailable()) {
      const fallback = this.getLocalFallbackPatterns()
      if (fallback[clean] !== undefined) {
        return fallback[clean]
      }
    }

    const encodedPath = clean
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    const res = await this.rawFetch(`/sd/patterns/${encodedPath}`, { timeoutMs: 15000 })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}: failed to fetch pattern ${clean}`)
    }
    return res.body
  }

  private async fetchBoardSlot(): Promise<string> {
    const res = await this.rawFetch(`/${LITTLEFS_ACTIVE_SLOT}`, { timeoutMs: 15000 })
    if (res.status < 200 || res.status >= 300 || parseThr(res.body).length === 0) {
      throw new Error(`The pattern on the table couldn't be read (HTTP ${res.status})`)
    }
    return res.body
  }

  /**
   * Fetch pattern list from Scriptable local library (SD-less) or GET /sand_patterns (with ETag).
   */
  async listPatterns(): Promise<PatternMetadata[]> {
    const bridge = getScriptableBridge()
    if (!this.isBoardSdAvailable() && bridge?.listLocalPatterns) {
      const entries: LocalPatternEntry[] = await bridge.listLocalPatterns()
      return entries.map((e) => ({
        path: e.path,
        name: e.name || e.path.split('/').pop()?.replace(/\.thr$/i, '') || e.path,
        category: e.category || (e.path.includes('/') ? e.path.split('/')[0] : 'Local'),
        date_modified: e.date_modified ?? 0,
        coordinates_count: e.size ? Math.round(e.size / 16) : 0,
      }))
    }

    if (!this.isBoardSdAvailable()) {
      const fallback = this.getLocalFallbackPatterns()
      const keys = Object.keys(fallback)
      if (keys.length > 0) {
        return keys.map((path) => ({
          path,
          name: path.split('/').pop()?.replace(/\.thr$/i, '') || path,
          category: path.includes('/') ? path.split('/')[0] : 'Local',
          date_modified: 0,
          coordinates_count: parseThr(fallback[path]).length,
        }))
      }
    }

    const headers: Record<string, string> = {}
    if (this.patternsEtag) {
      headers['If-None-Match'] = this.patternsEtag
    }

    const res = await this.rawFetch('/sand_patterns', { headers, timeoutMs: 15000 })
    if (res.status === 304) {
      return this.pathsToMetadata(this.cachedPatterns)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}: ${res.body}`)
    }

    if (res.headers['etag']) {
      this.patternsEtag = res.headers['etag']
    }
    const paths = JSON.parse(res.body) as string[]
    this.cachedPatterns = Array.isArray(paths) ? paths : []
    return this.pathsToMetadata(this.cachedPatterns)
  }

  private pathsToMetadata(paths: string[]): PatternMetadata[] {
    return paths.map((rawPath) => {
      const path = rawPath.replace(/^\/+/, '')
      const parts = path.split('/')
      const filename = parts[parts.length - 1] || path
      const category = parts.length > 1 ? parts[0] : 'Patterns'
      return {
        path,
        name: filename.replace(/\.(thr|gcode|gc|nc)$/i, ''),
        category,
        date_modified: 0,
        coordinates_count: 0,
      }
    })
  }

  /**
   * Play a .thr pattern.
   * - On SD boards: $Sand/Run=/patterns/<file> [clear=<mode>]
   * - On SD-less Mini: stop -> simplify for 128KB LittleFS -> POST /files /current.thr -> $LocalFS/Run=current.thr
   */
  async runPattern(fileName: string, preExecution: string = 'none'): Promise<Record<string, unknown>> {
    const clean = fileName.replace(/^\/+/, '')

    if (this.isBoardSdAvailable()) {
      const clearMode = PRE_EXECUTION_MAP[preExecution] ?? 'none'
      const clearSuffix = clearMode !== 'none' ? ` clear=${clearMode}` : ''
      const res = await this.sendCommand(`$Sand/Run=/patterns/${clean}${clearSuffix}`)
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status}: ${res.body}`)
      }
      return { status: 'ok', mode: 'sd', file: clean }
    }

    // SD-less Mini flow: read from iPhone library -> simplify -> LittleFS single slot -> $LocalFS/Run
    const rawContent = await this.readPatternContent(clean)
    const { content, simplified, originalCount, finalCount, byteLength } =
      simplifyThrForLittleFS(rawContent, DEFAULT_LITTLEFS_MAX_BYTES)

    await this.stopAndWaitForIdle()

    const uploadRes = await this.uploadMultipartText('/files', `/${LITTLEFS_ACTIVE_SLOT}`, content)
    if (uploadRes.status < 200 || uploadRes.status >= 300) {
      throw new Error(`LittleFS upload failed (HTTP ${uploadRes.status}): ${uploadRes.body}`)
    }
    // The slot now holds this pattern; status reports it only as "current.thr".
    setSlotPattern(clean)

    const runRes = await this.sendCommand(`$LocalFS/Run=${LITTLEFS_ACTIVE_SLOT}`)
    if (runRes.status < 200 || runRes.status >= 300) {
      throw new Error(`Failed to start pattern (HTTP ${runRes.status}): ${runRes.body}`)
    }

    return {
      status: 'ok',
      mode: 'littlefs',
      file: clean,
      simplified,
      original_points: originalCount,
      final_points: finalCount,
      bytes: byteLength,
    }
  }

  /**
   * Generate a client-side preview for a pattern via the serialized queue.
   */
  async generatePreview(patternPath: string): Promise<PreviewData> {
    const clean = patternPath.replace(/^\/+/, '')
    return this.previewQueue.enqueue(clean, async () => {
      const content = await this.readPatternContent(clean)
      return renderThrToPreview(content)
    })
  }

  // --- Local playlist storage helpers (used when SD card is absent) ---

  private getLocalPlaylists(): Record<string, string[]> {
    try {
      const raw = localStorage.getItem(LOCAL_PLAYLISTS_KEY)
      return raw ? (JSON.parse(raw) as Record<string, string[]>) : {}
    } catch {
      return {}
    }
  }

  private saveLocalPlaylists(playlists: Record<string, string[]>): void {
    try {
      localStorage.setItem(LOCAL_PLAYLISTS_KEY, JSON.stringify(playlists))
    } catch {
      // Ignore storage quota errors
    }
  }

  private getLocalFallbackPatterns(): Record<string, string> {
    try {
      const raw = localStorage.getItem(LOCAL_PATTERNS_FALLBACK_KEY)
      return raw ? (JSON.parse(raw) as Record<string, string>) : {}
    } catch {
      return {}
    }
  }

  private saveLocalFallbackPatterns(map: Record<string, string>): void {
    try {
      localStorage.setItem(LOCAL_PATTERNS_FALLBACK_KEY, JSON.stringify(map))
    } catch {
      // Ignore storage quota errors
    }
  }

  /**
   * Main dispatcher that maps legacy Pi frontend API calls to direct ESP32 HTTP calls.
   */
  async request<T = unknown>(
    endpoint: string,
    options: { method?: string; body?: unknown; signal?: AbortSignal } = {}
  ): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase()
    const [pathname, queryString] = endpoint.split('?')
    const params = new URLSearchParams(queryString || '')
    const body = (options.body ?? {}) as Record<string, unknown>

    // --- Motion & Playback Controls ---
    if (pathname === '/send_home') {
      await this.rawFetch('/sand_home')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/stop_execution' || pathname === '/force_stop') {
      await this.rawFetch('/sand_stop')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/pause_execution') {
      await this.rawFetch('/sand_pause')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/resume_execution') {
      await this.rawFetch('/sand_resume')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/skip_pattern') {
      // Firmware has no $Playlist/Next; $Playlist/Skip aborts the current pattern
      // (or ends the between-pattern pause) and advances the playlist.
      await this.sendCommand('$Playlist/Skip')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/move_to_center') {
      await this.rawFetch('/sand_goto?rho=0')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/move_to_perimeter') {
      await this.rawFetch('/sand_goto?rho=1')
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/send_coordinate') {
      const theta = body.theta
      const rho = body.rho
      const q = new URLSearchParams()
      if (theta !== undefined) q.set('theta', String(theta))
      if (rho !== undefined) q.set('rho', String(rho))
      await this.rawFetch(`/sand_goto?${q.toString()}`)
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/api/board/rotate') {
      const theta = body.theta
      await this.rawFetch(`/sand_goto?theta=${encodeURIComponent(String(theta ?? 0))}`)
      this.hooks.onActionTriggered?.()
      return { status: 'ok' } as T
    }

    if (pathname === '/set_speed') {
      const speed = Math.max(0, Math.min(100000, Math.round(Number(body.speed ?? 100))))
      // /sand_feed works mid-pattern and persists to $THR/Feed on return to idle;
      // $THR/Feed itself is idle-gated and would be refused while drawing.
      await this.rawFetch(`/sand_feed?mm=${speed}`)
      return { status: 'ok', speed } as T
    }

    // --- Patterns ---
    if (pathname === '/list_theta_rho_files') {
      const list = await this.listPatterns()
      return list.map((p) => p.path) as T
    }

    if (pathname === '/list_theta_rho_files_with_metadata') {
      return (await this.listPatterns()) as T
    }

    if (pathname === '/run_theta_rho') {
      const fileName = String(body.file_name || '')
      const preExecution = String(body.pre_execution || 'none')
      return (await this.runPattern(fileName, preExecution)) as T
    }

    if (pathname === '/preview_thr') {
      const fileName = String(body.file_name || '')
      return (await this.generatePreview(fileName)) as T
    }

    if (pathname === '/preview_thr_batch') {
      const fileNames = Array.isArray(body.file_names) ? (body.file_names as string[]) : []
      const results: Record<string, PreviewData> = {}
      for (const name of fileNames) {
        try {
          results[name] = await this.generatePreview(resolveSlotFile(name))
        } catch (err) {
          results[name] = {
            image_data: '',
            first_coordinate: null,
            last_coordinate: null,
            error: err instanceof Error ? err.message : 'Preview failed',
          }
        }
      }
      return results as T
    }

    if (pathname === '/get_theta_rho_coordinates') {
      const fileName = String(body.file_name || params.get('file_name') || '')
      const resolved = resolveSlotFile(fileName)
      let content: string
      try {
        content = await this.readPatternContent(resolved)
      } catch (err) {
        if (!isSlotFile(fileName)) throw err
        // Slot pattern we can't read from the phone: use what's on the board,
        // and if the board won't hand it over, show no live preview (no error).
        try {
          content = await readBoardSlotOnce(() => this.fetchBoardSlot())
        } catch {
          return { coordinates: [] } as T
        }
      }
      const pts = parseThr(content)
      return { coordinates: pts.map((p) => [p.theta, p.rho]) } as T
    }

    if (pathname === '/delete_theta_rho_file') {
      const fileName = String(body.file_name || '').replace(/^\/+/, '')
      const bridge = getScriptableBridge()
      if (!this.isBoardSdAvailable() && bridge?.deleteLocalPattern) {
        await bridge.deleteLocalPattern(fileName)
        return { status: 'ok' } as T
      }
      if (!this.isBoardSdAvailable()) {
        const fallback = this.getLocalFallbackPatterns()
        delete fallback[fileName]
        this.saveLocalFallbackPatterns(fallback)
        return { status: 'ok' } as T
      }
      const parts = fileName.split('/')
      const baseName = parts.pop() || fileName
      const dir = parts.length > 0 ? `/patterns/${parts.join('/')}` : '/patterns'
      await this.rawFetch(
        `/upload?path=${encodeURIComponent(dir)}&action=delete&filename=${encodeURIComponent(baseName)}`
      )
      this.patternsEtag = null
      return { status: 'ok' } as T
    }

    // --- Playlists ---
    if (pathname === '/list_all_playlists') {
      if (this.isBoardSdAvailable()) {
        const res = await this.rawFetch('/sand_playlists')
        if (res.status >= 200 && res.status < 300) {
          const files = JSON.parse(res.body) as string[]
          return files.map((f) => f.replace(/\.txt$/i, '')) as T
        }
      }
      return Object.keys(this.getLocalPlaylists()) as T
    }

    if (pathname === '/get_playlist') {
      const name = params.get('name') || String(body.playlist_name || '')
      if (this.isBoardSdAvailable()) {
        const res = await this.rawFetch(`/sd/playlists/${encodeURIComponent(name)}.txt`)
        if (res.status >= 200 && res.status < 300) {
          const files = res.body
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#'))
            .map((l) => l.replace(/^\/patterns\//, ''))
          return { name, files } as T
        }
      }
      const playlists = this.getLocalPlaylists()
      return { name, files: playlists[name] ?? [] } as T
    }

    if (pathname === '/create_playlist' || pathname === '/modify_playlist') {
      const name = String(body.playlist_name || '')
      const files = Array.isArray(body.files) ? (body.files as string[]) : []
      if (this.isBoardSdAvailable()) {
        const text = files.map((f) => `/patterns/${f.replace(/^\/+/, '')}`).join('\n') + '\n'
        await this.stopAndWaitForIdle()
        await this.uploadMultipartText('/upload', `/playlists/${name}.txt`, text)
        return { status: 'ok' } as T
      }
      const playlists = this.getLocalPlaylists()
      playlists[name] = files
      this.saveLocalPlaylists(playlists)
      return { status: 'ok' } as T
    }

    if (pathname === '/add_to_playlist') {
      const name = String(body.playlist_name || '')
      const pattern = String(body.pattern || '')
      const playlists = this.getLocalPlaylists()
      const current = playlists[name] ?? []
      if (pattern && !current.includes(pattern)) {
        current.push(pattern)
      }
      playlists[name] = current
      this.saveLocalPlaylists(playlists)
      return { status: 'ok' } as T
    }

    if (pathname === '/delete_playlist') {
      const name = String(body.playlist_name || '')
      if (this.isBoardSdAvailable()) {
        await this.rawFetch(
          `/upload?path=%2Fplaylists&action=delete&filename=${encodeURIComponent(`${name}.txt`)}`
        )
        return { status: 'ok' } as T
      }
      const playlists = this.getLocalPlaylists()
      delete playlists[name]
      this.saveLocalPlaylists(playlists)
      return { status: 'ok' } as T
    }

    if (pathname === '/rename_playlist') {
      const oldName = String(body.old_name || '')
      const newName = String(body.new_name || '')
      const playlists = this.getLocalPlaylists()
      if (playlists[oldName]) {
        playlists[newName] = playlists[oldName]
        delete playlists[oldName]
        this.saveLocalPlaylists(playlists)
      }
      return { status: 'ok' } as T
    }

    if (pathname === '/run_playlist') {
      const name = String(body.playlist_name || '')
      if (this.isBoardSdAvailable()) {
        await this.sendCommand(`$Playlist/Run=${name}`)
        return { status: 'ok' } as T
      }
      // On SD-less Mini, start the first pattern of the local playlist
      const playlists = this.getLocalPlaylists()
      const files = playlists[name] ?? []
      if (files.length === 0) {
        throw new Error(`Playlist "${name}" is empty`)
      }
      return (await this.runPattern(files[0], String(body.clear_pattern || 'none'))) as T
    }

    // --- Board Settings & LEDs ---
    if (pathname === '/api/board/settings' || pathname === '/api/settings') {
      if (method === 'GET') {
        const res = await this.rawFetch('/sand_settings')
        if (res.status >= 200 && res.status < 300) {
          return JSON.parse(res.body) as T
        }
        return {} as T
      }
      if (method === 'PATCH' || method === 'POST') {
        for (const [key, val] of Object.entries(body)) {
          if (val !== undefined && typeof val !== 'object') {
            await this.sendCommand(`$${key}=${val}`)
          }
        }
        return { status: 'ok' } as T
      }
    }

    if (pathname === '/get_led_config') {
      const res = await this.rawFetch('/sand_settings')
      if (res.status >= 200 && res.status < 300) {
        const s = JSON.parse(res.body) as Record<string, string>
        return {
          effect: s['LED/Effect'] ?? 'off',
          brightness: Number(s['LED/Brightness'] ?? 40),
          speed: Number(s['LED/Speed'] ?? 128),
          intensity: Number(s['LED/Intensity'] ?? 128),
          palette: s['LED/Palette'] ?? 'default',
          provider: 'dw_leds',
        } as T
      }
      return { provider: 'dw_leds' } as T
    }

    if (pathname === '/set_led_config') {
      // /sand_led applies live (also mid-pattern) and persists on return to idle;
      // the $LED/* settings are idle/paused-gated. One request for all keys.
      const query = buildSandLedQuery(body)
      if (query) await this.rawFetch(`/sand_led?${query}`)
      return { status: 'ok' } as T
    }

    if (pathname === '/api/dw_leds/speed') {
      await this.rawFetch(`/sand_led?${buildSandLedQuery({ speed: body.speed ?? 128 })}`)
      return { status: 'ok' } as T
    }

    if (pathname === '/api/dw_leds/intensity') {
      await this.rawFetch(`/sand_led?${buildSandLedQuery({ intensity: body.intensity ?? 128 })}`)
      return { status: 'ok' } as T
    }

    if (pathname === '/api/dw_leds/idle_timeout') {
      const minutes = body.enabled ? Number(body.minutes ?? 30) : 0
      await this.sendCommand(`$LED/IdleTimeout=${minutes}`)
      return { status: 'ok' } as T
    }

    // --- Board Wi-Fi & Status ---
    if (pathname === '/serial_status') {
      const status = this.hooks.getLatestStatus?.()
      return {
        connected: Boolean(status),
        port: this.boardUrl,
        mode: 'direct',
        sd_ok: status?.sd_ok ?? false,
      } as T
    }

    if (pathname === '/api/board/wifi/standalone') {
      await this.rawFetch('/wifi_standalone', { method: 'POST' })
      return { status: 'ok' } as T
    }

    // --- Graceful Pi-only stubs ---
    if (
      pathname.startsWith('/api/system/') ||
      pathname.startsWith('/api/update') ||
      pathname.startsWith('/api/wifi/') ||
      pathname === '/api/custom-logo' ||
      pathname === '/api/upload-logo' ||
      pathname.startsWith('/api/tables') ||
      pathname.startsWith('/api/history')
    ) {
      return { supported: false, direct_mode: true } as T
    }

    // Pi-only reads with a sensible empty answer (no board request)
    if (pathname === '/api/pattern_history_all') return {} as T
    if (pathname === '/api/discovered-boards') return { boards: [] } as T
    if (pathname === '/api/version') {
      const fw = this.hooks.getLatestStatus?.()?.fw ?? ''
      return { current: fw, latest: fw, update_available: false, direct_mode: true } as T
    }

    // Only real firmware routes go to the board. Anything else is a Pi backend
    // endpoint: fail locally (callers already handle errors) instead of sending
    // the ESP32 a burst of 404s at launch (see POLLING.md on connection bursts).
    if (!isFirmwareRoute(pathname)) {
      throw new Error(`${pathname} is not available in Direct-to-Board mode`)
    }

    const res = await this.rawFetch(endpoint, {
      method,
      body: method !== 'GET' && options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    })

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}: ${res.body}`)
    }
    if (!res.body) return {} as T
    try {
      return JSON.parse(res.body) as T
    } catch {
      return { raw: res.body } as T
    }
  }

  /**
   * Handle file uploads in Direct-to-Board mode (/upload_theta_rho).
   */
  async uploadFile(endpoint: string, file: File): Promise<unknown> {
    if (endpoint === '/upload_theta_rho') {
      const content = await file.text()
      const fileName = file.name.replace(/^\/+/, '')
      const bridge = getScriptableBridge()

      if (!this.isBoardSdAvailable()) {
        if (bridge?.writeLocalPattern) {
          await bridge.writeLocalPattern(fileName, content)
          return { status: 'ok', file: fileName, storage: 'icloud' }
        }
        const fallback = this.getLocalFallbackPatterns()
        fallback[fileName] = content
        this.saveLocalFallbackPatterns(fallback)
        return { status: 'ok', file: fileName, storage: 'local' }
      }

      await this.stopAndWaitForIdle()
      const res = await this.uploadMultipartText('/upload', `/patterns/${fileName}`, content)
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status}: ${res.body}`)
      }
      this.patternsEtag = null
      return { status: 'ok', file: fileName, storage: 'sd' }
    }

    return { supported: false, direct_mode: true }
  }
}

/** Paths served by the ESP32 firmware (API.md); everything else is Pi-only. */
export function isFirmwareRoute(pathname: string): boolean {
  return (
    pathname.startsWith('/sand_') ||
    pathname === '/command' ||
    pathname === '/files' ||
    pathname === '/upload' ||
    pathname.startsWith('/sd/')
  )
}

const SAND_LED_LIVE_KEYS = ['effect', 'palette', 'color', 'color2', 'brightness', 'speed', 'intensity'] as const

/** Build a /sand_led query from the live LED keys present in `body` (others ignored). */
export function buildSandLedQuery(body: Record<string, unknown>): string {
  const params = new URLSearchParams()
  for (const key of SAND_LED_LIVE_KEYS) {
    const value = body[key]
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value).replace(/^#/, ''))
  }
  return params.toString()
}
