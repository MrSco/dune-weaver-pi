import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  parseThr,
  simplifyThrForLittleFS,
  SerializedPreviewQueue,
} from '../thrRenderer'
import {
  DirectStatusPoller,
  mapSandStatusToStatusData,
  POLL_ACTIVE_MS,
  POLL_IDLE_MS,
  POLL_LOW_HEAP_MS,
  HEAP_WARN_FLOOR,
} from '../statusPoller'
import { DirectBoardTransport } from '../directTransport'
import {
  SLOT_PATTERN_STORAGE_KEY,
  getSlotPattern,
  resetSlotPatternCache,
  setSlotPattern,
  syncSlotPatternFromBridge,
} from '../slotPattern'
import type { SandStatusResponse, ScriptableBridge, ScriptableHttpRequest } from '../types'

describe('thrRenderer', () => {
  it('parses valid .thr lines, skips comments/blanks, and clamps rho', () => {
    const content = `
      # Four-point star
      0.000 0.5
      // inline comment
      1.571 1.4
      3.142 -0.2
      bad line here
      4.712 0.7
    `
    const pts = parseThr(content)
    expect(pts).toEqual([
      { theta: 0, rho: 0.5 },
      { theta: 1.571, rho: 1 },
      { theta: 3.142, rho: 0 },
      { theta: 4.712, rho: 0.7 },
    ])
  })

  it('leaves small patterns untouched in simplifyThrForLittleFS', () => {
    const small = '0.0000 0.0000\n1.5708 0.5000\n3.1416 1.0000\n'
    const res = simplifyThrForLittleFS(small, 1024)
    expect(res.simplified).toBe(false)
    expect(res.content).toBe(small)
    expect(res.originalCount).toBe(3)
    expect(res.finalCount).toBe(3)
  })

  it('decimates oversized patterns to fit under LittleFS budget while keeping endpoints', () => {
    // Generate ~150KB dense spiral (10,000 points)
    const lines: string[] = []
    for (let i = 0; i <= 10000; i++) {
      const t = i / 10000
      lines.push(`${(t * Math.PI * 40).toFixed(5)} ${t.toFixed(5)}`)
    }
    const big = lines.join('\n') + '\n'
    const maxBytes = 20 * 1024

    const res = simplifyThrForLittleFS(big, maxBytes)
    expect(res.simplified).toBe(true)
    expect(res.byteLength).toBeLessThanOrEqual(maxBytes)
    expect(res.finalCount).toBeLessThan(res.originalCount)

    const parsed = parseThr(res.content)
    expect(parsed[0]).toEqual({ theta: 0, rho: 0 })
    expect(parsed[parsed.length - 1].rho).toBeCloseTo(1, 3)
  })

  it('serializes preview queue with concurrency 1 and deduplicates keys', async () => {
    let active = 0
    let maxActive = 0
    const order: string[] = []

    const queue = new SerializedPreviewQueue({ interRequestDelayMs: 0 })
    const makeTask = (name: string) => async () => {
      active++
      maxActive = Math.max(maxActive, active)
      order.push(name)
      await new Promise((r) => setTimeout(r, 10))
      active--
      return { image_data: `data:${name}`, first_coordinate: null, last_coordinate: null }
    }

    const p1 = queue.enqueue('a.thr', makeTask('a'))
    const p1Dup = queue.enqueue('a.thr', makeTask('a-dup'))
    const p2 = queue.enqueue('b.thr', makeTask('b'))

    const [r1, r1Dup, r2] = await Promise.all([p1, p1Dup, p2])
    expect(maxActive).toBe(1)
    expect(order).toEqual(['a', 'b'])
    expect(r1.image_data).toBe('data:a')
    expect(r1Dup.image_data).toBe('data:a')
    expect(r2.image_data).toBe('data:b')
  })
})

describe('statusPoller', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('maps /sand_status accurately and gates ETA on Run + progress >= 0.03', () => {
    const runningRaw: SandStatusResponse = {
      state: 'Run',
      kinematics: 'ThetaRho',
      theta: 2.5,
      rho: 0.6,
      feed: 120,
      feed_override: 50,
      running: true,
      file: '/sd/patterns/star.thr',
      progress: 0.25,
      elapsed: 100,
      sd_ok: true,
      heap: 140000,
      heap_min: 90000,
      heap_largest: 55000,
      fw: 'v0.2.10',
    }
    const mapped = mapSandStatusToStatusData(runningRaw)
    expect(mapped.current_file).toBe('star.thr')
    expect(mapped.is_running).toBe(true)
    expect(mapped.speed).toBe(60)
    expect(mapped.progress?.percentage).toBe(25)
    expect(mapped.progress?.remaining_time).toBe(300) // 100 * 0.75 / 0.25
    expect(mapped.health?.sd_ok).toBe(true)

    // Low progress (< 0.03) should not emit noisy ETA
    const early = mapSandStatusToStatusData({ ...runningRaw, progress: 0.01, elapsed: 2 })
    expect(early.progress?.remaining_time).toBeNull()
  })

  it('backs off to 30s on heap_largest < 20000 and 8s when idle', async () => {
    let currentResp: { ok: boolean; status: number; data?: SandStatusResponse } = {
      ok: true,
      status: 200,
      data: { state: 'Run', running: true, heap_largest: 50000 },
    }
    const fetchFn = vi.fn(async () => currentResp)
    const onConnected = vi.fn()
    const onStatus = vi.fn()
    const onDisconnected = vi.fn()

    const poller = new DirectStatusPoller(fetchFn, { onConnected, onStatus, onDisconnected })
    poller.start()

    // Initial poll
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(onConnected).toHaveBeenCalledTimes(1)

    // Active rate: 1s
    await vi.advanceTimersByTimeAsync(POLL_ACTIVE_MS)
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Switch to low heap -> should back off to 30s
    currentResp = {
      ok: true,
      status: 200,
      data: { state: 'Run', running: true, heap_largest: HEAP_WARN_FLOOR - 1000 },
    }
    await vi.advanceTimersByTimeAsync(POLL_ACTIVE_MS)
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(poller.isHeapLow).toBe(true)

    // Should NOT poll after 5s
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchFn).toHaveBeenCalledTimes(3)

    // Should poll after remaining 25s
    await vi.advanceTimersByTimeAsync(POLL_LOW_HEAP_MS - 5000)
    expect(fetchFn).toHaveBeenCalledTimes(4)

    // Switch to healthy Idle -> should back off to 8s
    currentResp = {
      ok: true,
      status: 200,
      data: { state: 'Idle', running: false, heap_largest: 60000 },
    }
    await vi.advanceTimersByTimeAsync(POLL_LOW_HEAP_MS)
    const countAfterIdleDetected = fetchFn.mock.calls.length
    await vi.advanceTimersByTimeAsync(POLL_IDLE_MS - 100)
    expect(fetchFn).toHaveBeenCalledTimes(countAfterIdleDetected)
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchFn).toHaveBeenCalledTimes(countAfterIdleDetected + 1)

    poller.stop()
  })

  it('pauses during upload and resumes with an immediate poll', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { state: 'Run', running: true, heap_largest: 50000 },
    }))
    const poller = new DirectStatusPoller(fetchFn, {
      onConnected: vi.fn(),
      onStatus: vi.fn(),
      onDisconnected: vi.fn(),
    })

    poller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    poller.pause()
    await vi.advanceTimersByTimeAsync(10000)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    poller.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchFn).toHaveBeenCalledTimes(2)

    poller.stop()
  })
})

describe('DirectBoardTransport', () => {
  afterEach(() => {
    delete window.__SCRIPTABLE_BRIDGE__
  })

  it('uses Scriptable bridge for SD-less Mini: stop -> LittleFS /files -> $LocalFS/Run', async () => {
    const calls: string[] = []
    let boardState = 'Run'

    const bridge: ScriptableBridge = {
      boardUrl: 'http://dwmp.local',
      httpRequest: async (req: ScriptableHttpRequest) => {
        calls.push(`${req.method ?? 'GET'} ${req.url}`)
        if (req.url.endsWith('/sand_stop')) {
          boardState = 'Idle'
          return { status: 200, headers: {}, body: 'ok' }
        }
        if (req.url.endsWith('/sand_status')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ state: boardState, running: boardState === 'Run' }),
          }
        }
        return { status: 200, headers: {}, body: 'ok' }
      },
      uploadFile: async (url, filename) => {
        calls.push(`UPLOAD ${url} ${filename}`)
        return { status: 200, headers: {}, body: '{"status":"ok"}' }
      },
      listLocalPatterns: async () => [
        { path: 'star.thr', name: 'star', category: 'Local', size: 64 },
      ],
      readLocalPattern: async () => '0.0 0.0\n1.57 0.5\n3.14 1.0\n',
      setSlotPattern: async (path) => {
        calls.push(`SLOT ${path}`)
      },
    }
    window.__SCRIPTABLE_BRIDGE__ = bridge

    const onBeforeUpload = vi.fn()
    const onAfterUpload = vi.fn()
    const transport = new DirectBoardTransport('http://dwmp.local', {
      onBeforeUpload,
      onAfterUpload,
      getLatestStatus: () => ({ state: 'Run', running: true }), // sd_ok omitted -> SD-less
    })

    const patterns = await transport.listPatterns()
    expect(patterns).toHaveLength(1)
    expect(patterns[0].path).toBe('star.thr')

    const result = await transport.runPattern('star.thr')
    expect(result.mode).toBe('littlefs')
    expect(onBeforeUpload).toHaveBeenCalledTimes(1)
    expect(onAfterUpload).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      'GET http://dwmp.local/sand_stop',
      'GET http://dwmp.local/sand_status',
      'UPLOAD http://dwmp.local/files /current.thr',
      'SLOT star.thr',
      'GET http://dwmp.local/command?plain=%24LocalFS%2FRun%3Dcurrent.thr',
    ])

    // The board now reports only the slot; the UI names and previews the real pattern.
    expect(getSlotPattern()).toBe('star.thr')
    expect(localStorage.getItem(SLOT_PATTERN_STORAGE_KEY)).toBe('star.thr')
    expect(mapSandStatusToStatusData({ state: 'Run', running: true, file: '/localfs/current.thr' }).current_file).toBe(
      'star.thr'
    )
    const coords = await transport.request<{ coordinates: number[][] }>('/get_theta_rho_coordinates', {
      method: 'POST',
      body: { file_name: 'current.thr' },
    })
    expect(coords.coordinates).toHaveLength(3)
  })

  it('reads an unknown SD-less slot from the board once and never asks for /sd/ files', async () => {
    setSlotPattern(null)
    resetSlotPatternCache()
    localStorage.removeItem(SLOT_PATTERN_STORAGE_KEY)
    const calls: string[] = []
    let slotStatus = 200
    window.__SCRIPTABLE_BRIDGE__ = {
      boardUrl: 'http://dwmp.local',
      httpRequest: async (req) => {
        calls.push(req.url.replace('http://dwmp.local', ''))
        if (req.url.endsWith('/current.thr')) {
          return { status: slotStatus, headers: {}, body: slotStatus === 200 ? '0 0\n1 0.5\n2 1\n' : 'busy' }
        }
        return { status: 404, headers: {}, body: '' }
      },
      readLocalPattern: async (p) => {
        throw new Error(`Pattern not found: ${p}`)
      },
    }
    const transport = new DirectBoardTransport('http://dwmp.local', {
      getLatestStatus: () => ({ state: 'Run', running: true, file: '/localfs/current.thr' }), // no sd_ok -> SD-less
    })
    const coords = () =>
      transport.request<{ coordinates: number[][] }>('/get_theta_rho_coordinates', {
        method: 'POST',
        body: { file_name: 'current.thr' },
      })

    expect((await coords()).coordinates).toHaveLength(3)
    const previews = await transport.request<Record<string, { error?: string; last_coordinate: unknown }>>(
      '/preview_thr_batch',
      { method: 'POST', body: { file_names: ['current.thr'] } }
    )
    expect(previews['current.thr'].error).toBeUndefined() // jsdom has no canvas pixels; the read is what matters
    expect(previews['current.thr'].last_coordinate).toEqual({ x: 2, y: 1 })
    expect(calls).toEqual(['/current.thr']) // read once, reused

    // A missing library pattern on an SD-less table fails without an /sd/ request
    await expect(transport.readPatternContent('gone.thr')).rejects.toThrow('Pattern not found')
    expect(calls.some((c) => c.startsWith('/sd/'))).toBe(false)

    // Slot stops playing -> forgotten; a board that won't hand it over -> no preview, no error, no retry storm
    mapSandStatusToStatusData({ state: 'Idle', running: false })
    slotStatus = 503
    expect((await coords()).coordinates).toEqual([])
    expect((await coords()).coordinates).toEqual([])
    expect(calls.filter((c) => c === '/current.thr')).toHaveLength(2)
  })

  it('remembers the SD-less slot across relaunches and picks up Siri plays', async () => {
    setSlotPattern('/custom/wave.thr')
    resetSlotPatternCache() // simulate a relaunch: memory gone, localStorage kept
    expect(getSlotPattern()).toBe('custom/wave.thr')
    expect(mapSandStatusToStatusData({ state: 'Run', file: 'current.thr' }).current_file).toBe('custom/wave.thr')
    // Non-slot files pass through untouched
    expect(mapSandStatusToStatusData({ state: 'Run', file: '/sd/patterns/star.thr' }).current_file).toBe('star.thr')

    window.__SCRIPTABLE_BRIDGE__ = {
      boardUrl: 'http://dwmp.local',
      httpRequest: async () => ({ status: 200, headers: {}, body: '' }),
      getSlotPattern: async () => 'siri/heart.thr',
    }
    await syncSlotPatternFromBridge()
    expect(getSlotPattern()).toBe('siri/heart.thr')
    expect(localStorage.getItem(SLOT_PATTERN_STORAGE_KEY)).toBe('siri/heart.thr')
  })

  it('uses $Sand/Run and ETag revalidation when SD card is available', async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = []
    let patternCallCount = 0

    window.__SCRIPTABLE_BRIDGE__ = {
      boardUrl: 'http://dwg.local',
      httpRequest: async (req) => {
        calls.push({ url: req.url, headers: req.headers })
        if (req.url.endsWith('/sand_patterns')) {
          patternCallCount++
          if (patternCallCount === 1) {
            return {
              status: 200,
              headers: { etag: '"abc123"' } as Record<string, string>,
              body: JSON.stringify(['custom/spiral.thr']),
            }
          }
          if (req.headers?.['If-None-Match'] === '"abc123"') {
            return { status: 304, headers: { etag: '"abc123"' } as Record<string, string>, body: '' }
          }
        }
        return { status: 200, headers: {} as Record<string, string>, body: 'ok' }
      },
    }

    const transport = new DirectBoardTransport('http://dwg.local', {
      getLatestStatus: () => ({ state: 'Idle', running: false, sd_ok: true }),
    })

    const first = await transport.listPatterns()
    expect(first[0].path).toBe('custom/spiral.thr')

    const second = await transport.listPatterns()
    expect(second[0].path).toBe('custom/spiral.thr')
    expect(calls[1].headers?.['If-None-Match']).toBe('"abc123"')

    const runRes = await transport.runPattern('custom/spiral.thr', 'adaptive')
    expect(runRes.mode).toBe('sd')
    expect(calls[2].url).toBe(
      'http://dwg.local/command?plain=%24Sand%2FRun%3D%2Fpatterns%2Fcustom%2Fspiral.thr%20clear%3Dadaptive'
    )
  })

  it('routes safe motion controls to dedicated /sand_* endpoints', async () => {
    const urls: string[] = []
    window.__SCRIPTABLE_BRIDGE__ = {
      boardUrl: 'http://dwmp.local',
      httpRequest: async (req) => {
        urls.push(req.url)
        return { status: 200, headers: {}, body: 'ok' }
      },
    }

    const transport = new DirectBoardTransport('http://dwmp.local')
    await transport.request('/send_home', { method: 'POST' })
    await transport.request('/stop_execution', { method: 'POST' })
    await transport.request('/move_to_center', { method: 'POST' })
    await transport.request('/move_to_perimeter', { method: 'POST' })
    await transport.request('/pause_execution', { method: 'POST' })
    await transport.request('/resume_execution', { method: 'POST' })

    expect(urls).toEqual([
      'http://dwmp.local/sand_home',
      'http://dwmp.local/sand_stop',
      'http://dwmp.local/sand_goto?rho=0',
      'http://dwmp.local/sand_goto?rho=1',
      'http://dwmp.local/sand_pause',
      'http://dwmp.local/sand_resume',
    ])
  })

  it('uses live, run-safe firmware routes for skip, speed and LEDs', async () => {
    const urls: string[] = []
    window.__SCRIPTABLE_BRIDGE__ = {
      boardUrl: 'http://dwmp.local',
      httpRequest: async (req) => {
        urls.push(req.url)
        return { status: 200, headers: {}, body: 'ok' }
      },
    }

    const transport = new DirectBoardTransport('http://dwmp.local')
    await transport.request('/skip_pattern', { method: 'POST' })
    await transport.request('/set_speed', { method: 'POST', body: { speed: 250 } })
    await transport.request('/set_led_config', {
      method: 'POST',
      body: { effect: 'rainbow', brightness: 80, color: '#ff8800' },
    })
    await transport.request('/api/dw_leds/speed', { method: 'POST', body: { speed: 40 } })

    expect(urls).toEqual([
      // $Playlist/Next does not exist in the firmware; Skip is the real command
      'http://dwmp.local/command?plain=%24Playlist%2FSkip',
      // /sand_feed works mid-pattern ($THR/Feed is idle-gated)
      'http://dwmp.local/sand_feed?mm=250',
      // /sand_led is live; $LED/* are idle/paused-gated. One request, '#' stripped
      'http://dwmp.local/sand_led?effect=rainbow&color=ff8800&brightness=80',
      'http://dwmp.local/sand_led?speed=40',
    ])
  })
})
