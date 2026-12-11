/**
 * Client-side .thr parser, LittleFS size simplifier, <canvas> preview renderer,
 * and serialized heap-aware preview fetch queue.
 *
 * Used in Direct-to-Board mode so the iPhone generates pattern previews locally
 * without a Raspberry Pi backend and caches them in IndexedDB (previewCache.ts).
 */

import type { PreviewData } from '@/lib/types'

export interface ThrPoint {
  theta: number
  rho: number
}

export interface SimplifyResult {
  content: string
  simplified: boolean
  originalCount: number
  finalCount: number
  byteLength: number
}

/**
 * Default max .thr payload for 128 KB LittleFS partition (min_littlefs.csv),
 * leaving ~38 KB headroom for config.yaml, crash logs, and LittleFS metadata.
 */
export const DEFAULT_LITTLEFS_MAX_BYTES = 90 * 1024

/**
 * Parse a .thr text file into polar (theta, rho) coordinate pairs.
 */
export function parseThr(content: string): ThrPoint[] {
  const points: ThrPoint[] = []
  const lines = content.split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue
    }

    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue

    const theta = Number.parseFloat(parts[0])
    const rho = Number.parseFloat(parts[1])
    if (!Number.isFinite(theta) || !Number.isFinite(rho)) continue

    points.push({
      theta,
      rho: Math.max(0, Math.min(1, rho)),
    })
  }

  return points
}

/**
 * Convert polar (theta, rho) to Cartesian (x, y) in [-1, 1] space.
 * Matches standard Dune Weaver orientation (theta=0 at top / 12 o'clock).
 */
/**
 * Unit-circle position in canvas space (y down), the same orientation as the
 * Pi preview renderer (modules/core/preview.py) and BrowsePage's animation.
 */
export function polarToCartesian(theta: number, rho: number): { x: number; y: number } {
  return {
    x: rho * Math.cos(theta),
    y: rho * Math.sin(theta),
  }
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength
  }
  return str.length
}

function serializeThr(points: ThrPoint[]): string {
  return points.map((p) => `${p.theta.toFixed(4)} ${p.rho.toFixed(4)}`).join('\n') + '\n'
}

/**
 * Simplify a .thr pattern so it fits within LittleFS free space on SD-less boards.
 *
 * If the raw file already fits under maxBytes, it is returned untouched.
 * Otherwise, points are decimated in Cartesian space using an escalating
 * distance tolerance (preserving first & last points) until the serialized
 * output fits under maxBytes.
 */
export function simplifyThrForLittleFS(
  content: string,
  maxBytes: number = DEFAULT_LITTLEFS_MAX_BYTES
): SimplifyResult {
  const rawBytes = utf8ByteLength(content)
  const points = parseThr(content)

  if (rawBytes <= maxBytes || points.length <= 2) {
    return {
      content,
      simplified: false,
      originalCount: points.length,
      finalCount: points.length,
      byteLength: rawBytes,
    }
  }

  // First try stripping comments / excess decimals alone
  let candidate = serializeThr(points)
  let candidateBytes = utf8ByteLength(candidate)
  if (candidateBytes <= maxBytes) {
    return {
      content: candidate,
      simplified: true,
      originalCount: points.length,
      finalCount: points.length,
      byteLength: candidateBytes,
    }
  }

  // Escalate minimum Cartesian chord distance until it fits
  let tolerance = 0.004
  let reduced = points

  while (candidateBytes > maxBytes && tolerance <= 0.25 && reduced.length > 16) {
    const next: ThrPoint[] = [points[0]]
    let lastCart = polarToCartesian(points[0].theta, points[0].rho)
    const tolSq = tolerance * tolerance

    for (let i = 1; i < points.length - 1; i++) {
      const pt = points[i]
      const cart = polarToCartesian(pt.theta, pt.rho)
      const dx = cart.x - lastCart.x
      const dy = cart.y - lastCart.y
      // Keep point if chord distance exceeds tolerance OR large angular turn
      if (dx * dx + dy * dy >= tolSq || Math.abs(pt.theta - next[next.length - 1].theta) >= 0.35) {
        next.push(pt)
        lastCart = cart
      }
    }

    next.push(points[points.length - 1])
    reduced = next
    candidate = serializeThr(reduced)
    candidateBytes = utf8ByteLength(candidate)
    tolerance *= 1.6
  }

  // Hard cap uniform stride fallback if still above maxBytes
  if (candidateBytes > maxBytes && reduced.length > 2) {
    const targetCount = Math.max(2, Math.floor(maxBytes / 16))
    const stride = (reduced.length - 1) / (targetCount - 1)
    const strided: ThrPoint[] = []
    for (let i = 0; i < targetCount - 1; i++) {
      strided.push(reduced[Math.floor(i * stride)])
    }
    strided.push(reduced[reduced.length - 1])
    reduced = strided
    candidate = serializeThr(reduced)
    candidateBytes = utf8ByteLength(candidate)
  }

  return {
    content: candidate,
    simplified: true,
    originalCount: points.length,
    finalCount: reduced.length,
    byteLength: candidateBytes,
  }
}

/**
 * Render a .thr pattern to a PNG data URL on an offscreen HTML <canvas>.
 * Returns PreviewData compatible with previewCache.ts.
 */
export function renderThrToPreview(content: string, size: number = 256): PreviewData {
  const points = parseThr(content)
  if (points.length === 0) {
    return {
      image_data: '',
      first_coordinate: null,
      last_coordinate: null,
      error: 'No valid coordinates in pattern',
    }
  }

  const firstCart = polarToCartesian(points[0].theta, points[0].rho)

  // Same shape as the Pi cache (cache_manager.py): the raw .thr pair,
  // x = theta and y = rho. The detail panel prints these as-is.
  const lastPoint = points[points.length - 1]
  const first_coordinate = { x: points[0].theta, y: points[0].rho }
  const last_coordinate = { x: lastPoint.theta, y: lastPoint.rho }

  if (typeof document === 'undefined') {
    return {
      image_data: '',
      first_coordinate,
      last_coordinate,
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')

  if (!ctx) {
    return {
      image_data: '',
      first_coordinate,
      last_coordinate,
      error: 'Canvas 2D context unavailable',
    }
  }

  // Match the Pi renderer (modules/core/preview.py): black strokes on a
  // TRANSPARENT background. The UI tints previews with a CSS filter
  // (.pattern-preview: brightness(0) + sepia/hue), which turns every opaque
  // pixel into the sand colour - a filled background would become a solid disc.
  const center = size / 2
  const radius = center * (1 - 10 / 1024)

  ctx.clearRect(0, 0, size, size)

  if (points.length === 1) {
    ctx.beginPath()
    ctx.arc(center + firstCart.x * radius, center + firstCart.y * radius, Math.max(1.5, size / 128), 0, Math.PI * 2)
    ctx.fillStyle = '#000'
    ctx.fill()
  } else {
    // Interpolate the polar path so long angular sweeps curve like the table draws them
    ctx.beginPath()
    ctx.strokeStyle = '#000'
    ctx.lineWidth = Math.max(1, size / 256)
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.moveTo(center + firstCart.x * radius, center + firstCart.y * radius)

    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1]
      const curr = points[i]
      const dTheta = curr.theta - prev.theta
      const steps = Math.max(1, Math.min(64, Math.ceil(Math.abs(dTheta) / 0.15)))

      for (let s = 1; s <= steps; s++) {
        const t = s / steps
        const theta = prev.theta + dTheta * t
        const rho = prev.rho + (curr.rho - prev.rho) * t
        const c = polarToCartesian(theta, rho)
        ctx.lineTo(center + c.x * radius, center + c.y * radius)
      }
    }
    ctx.stroke()
  }

  let image_data = ''
  try {
    image_data = canvas.toDataURL('image/png')
  } catch {
    image_data = ''
  }

  return {
    image_data,
    first_coordinate,
    last_coordinate,
  }
}

/**
 * Strictly serialized (concurrency = 1) low-priority preview fetch queue.
 * Prevents flooding the single-threaded ESP32 HTTP server when scrolling
 * through a pattern grid; pauses automatically when heap pressure is signalled.
 */
export class SerializedPreviewQueue {
  private queue: Array<{
    key: string
    task: () => Promise<PreviewData>
    resolve: (val: PreviewData) => void
    reject: (err: unknown) => void
  }> = []
  private inFlightKeys = new Map<string, Promise<PreviewData>>()
  private processing = false
  private isHeapLow: () => boolean
  private interRequestDelayMs: number

  constructor(options?: { isHeapLow?: () => boolean; interRequestDelayMs?: number }) {
    this.isHeapLow = options?.isHeapLow ?? (() => false)
    this.interRequestDelayMs = options?.interRequestDelayMs ?? 60
  }

  enqueue(key: string, task: () => Promise<PreviewData>): Promise<PreviewData> {
    const existing = this.inFlightKeys.get(key)
    if (existing) return existing

    const promise = new Promise<PreviewData>((resolve, reject) => {
      this.queue.push({ key, task, resolve, reject })
      this.drain()
    }).finally(() => {
      this.inFlightKeys.delete(key)
    })

    this.inFlightKeys.set(key, promise)
    return promise
  }

  get pendingCount(): number {
    return this.queue.length
  }

  clear(): void {
    const pending = this.queue.splice(0, this.queue.length)
    for (const item of pending) {
      item.reject(new Error('Preview queue cleared'))
    }
    this.inFlightKeys.clear()
  }

  private async drain(): Promise<void> {
    if (this.processing) return
    this.processing = true

    try {
      while (this.queue.length > 0) {
        if (this.isHeapLow()) {
          await new Promise((r) => setTimeout(r, 1500))
          continue
        }

        const item = this.queue.shift()
        if (!item) break

        try {
          const result = await item.task()
          item.resolve(result)
        } catch (err) {
          item.reject(err)
        }

        if (this.queue.length > 0 && this.interRequestDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.interRequestDelayMs))
        }
      }
    } finally {
      this.processing = false
    }
  }
}
