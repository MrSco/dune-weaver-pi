import { describe, it, expect, vi, afterEach } from 'vitest'

describe('preview cache database', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('gives up on an indexedDB.open that never answers (iOS web view) so pages still load', async () => {
    vi.useFakeTimers()
    const open = vi.fn(() => ({}) as IDBOpenDBRequest) // never fires success or error
    vi.stubGlobal('indexedDB', { open })
    const { initPreviewCacheDB, getPreviewFromCache, savePreviewToCache } = await import('../../previewCache')

    const first = initPreviewCacheDB()
    const second = initPreviewCacheDB() // shares the same attempt
    const settled = Promise.allSettled([first, second])
    await vi.advanceTimersByTimeAsync(3000)
    const results = await settled
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(open).toHaveBeenCalledTimes(1)

    // Later calls fail fast without retrying, and previews still cache in memory
    await expect(initPreviewCacheDB()).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(1)
    await savePreviewToCache('a.thr', { image_data: 'data:x', first_coordinate: null, last_coordinate: null })
    expect((await getPreviewFromCache('a.thr'))?.image_data).toBe('data:x')
  })

  it('still settles when console.debug is missing (Scriptable web view)', async () => {
    const original = console.debug
    // @ts-expect-error simulate the iPhone web view
    console.debug = undefined
    try {
      const request: Record<string, unknown> = { error: new Error('denied') }
      vi.stubGlobal('indexedDB', {
        open: () => {
          setTimeout(() => (request.onerror as () => void)?.(), 0)
          return request
        },
      })
      const { initPreviewCacheDB } = await import('../../previewCache')
      await expect(initPreviewCacheDB()).rejects.toThrow('denied')
    } finally {
      console.debug = original
    }
  })
})
