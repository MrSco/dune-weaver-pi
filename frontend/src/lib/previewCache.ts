// IndexedDB cache for preview images - matches original implementation
import { apiClient } from './apiClient'

const PREVIEW_CACHE_DB_NAME = 'dune_weaver_previews'
const PREVIEW_CACHE_DB_VERSION = 1
const PREVIEW_CACHE_STORE_NAME = 'previews'
const MAX_CACHE_SIZE_MB = 200
const MAX_CACHE_SIZE_BYTES = MAX_CACHE_SIZE_MB * 1024 * 1024

interface PreviewData {
  image_data: string
  first_coordinate: { x: number; y: number } | null
  last_coordinate: { x: number; y: number } | null
  error?: string
}

interface CacheEntry {
  pattern: string
  data: PreviewData
  size: number
  lastAccessed: number
  created: number
}

let previewCacheDB: IDBDatabase | null = null

// Scriptable's iPhone web view has no console.debug: calling it throws, and a
// throw inside an IndexedDB handler aborts the open and leaves callers waiting.
function debugLog(...args: unknown[]) {
  try {
    if (typeof console.debug === 'function') console.debug(...args)
  } catch {
    // logging must never break the cache
  }
}

// In-memory cache for faster access during session
const memoryCache = new Map<string, PreviewData>()
const MAX_MEMORY_CACHE_SIZE = 100

// Initialize IndexedDB
// Some web views (e.g. the iPhone app's Scriptable WebView) have no usable
// IndexedDB. Try once, share the attempt between concurrent callers, and fall
// back to the memory cache quietly instead of logging an error per preview.
let previewCacheDBOpening: Promise<IDBDatabase> | null = null
let previewCacheDBUnavailable: Error | null = null
// iOS web views can leave indexedDB.open() pending forever (no success, no
// error). Pages wait on this before loading, so give up after a few seconds.
const PREVIEW_CACHE_DB_OPEN_TIMEOUT_MS = 3000

export async function initPreviewCacheDB(): Promise<IDBDatabase> {
  if (previewCacheDB) return previewCacheDB
  if (previewCacheDBUnavailable) throw previewCacheDBUnavailable
  if (previewCacheDBOpening) return previewCacheDBOpening

  const markUnavailable = (reason: unknown): Error => {
    previewCacheDBUnavailable =
      reason instanceof Error ? reason : new Error('Preview cache database unavailable')
    previewCacheDBOpening = null
    debugLog('Preview cache database unavailable; using memory cache only')
    return previewCacheDBUnavailable
  }

  previewCacheDBOpening = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest
    let settled = false
    const fail = (reason: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(markUnavailable(reason))
    }
    const timer = setTimeout(
      () => fail(new Error('Preview cache database did not open in time')),
      PREVIEW_CACHE_DB_OPEN_TIMEOUT_MS
    )
    try {
      if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is not available')
      request = indexedDB.open(PREVIEW_CACHE_DB_NAME, PREVIEW_CACHE_DB_VERSION)
    } catch (error) {
      fail(error)
      return
    }

    request.onerror = () => fail(request.error)
    request.onblocked = () => fail(new Error('Preview cache database is blocked'))

    request.onsuccess = () => {
      if (settled) {
        // Opened after we gave up: keep going memory-only this session.
        request.result.close()
        return
      }
      settled = true
      clearTimeout(timer)
      previewCacheDB = request.result
      previewCacheDBOpening = null
      debugLog('Preview cache database opened successfully')
      resolve(previewCacheDB)
    }

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result

      // Create object store for preview cache
      const store = db.createObjectStore(PREVIEW_CACHE_STORE_NAME, { keyPath: 'pattern' })
      store.createIndex('lastAccessed', 'lastAccessed', { unique: false })
      store.createIndex('size', 'size', { unique: false })

      debugLog('Preview cache database schema created')
    }
  })
  return previewCacheDBOpening
}

// With no IndexedDB every call fails the same way; say so once (debug), not per call.
function logCacheError(message: string, error: unknown) {
  if (previewCacheDBUnavailable) return
  console.warn(`${message}: ${error}`)
}

// Get preview from cache (memory first, then IndexedDB)
export async function getPreviewFromCache(pattern: string): Promise<PreviewData | null> {
  // Check memory cache first
  if (memoryCache.has(pattern)) {
    return memoryCache.get(pattern)!
  }

  // Check IndexedDB
  try {
    if (!previewCacheDB) await initPreviewCacheDB()

    const transaction = previewCacheDB!.transaction([PREVIEW_CACHE_STORE_NAME], 'readwrite')
    const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)

    return new Promise((resolve, reject) => {
      const request = store.get(pattern)

      request.onsuccess = () => {
        const result = request.result as CacheEntry | undefined
        if (result) {
          // Update last accessed time
          result.lastAccessed = Date.now()
          store.put(result)

          // Add to memory cache
          addToMemoryCache(pattern, result.data)

          resolve(result.data)
        } else {
          resolve(null)
        }
      }

      request.onerror = () => reject(request.error)
    })
  } catch (error) {
    logCacheError(`Error getting preview from cache`, error)
    return null
  }
}

// Add to memory cache with size limit
function addToMemoryCache(pattern: string, data: PreviewData) {
  if (memoryCache.size >= MAX_MEMORY_CACHE_SIZE) {
    // Remove oldest entry (first key)
    const oldestKey = memoryCache.keys().next().value
    if (oldestKey) {
      memoryCache.delete(oldestKey)
    }
  }
  memoryCache.set(pattern, data)
}

// Save preview to IndexedDB cache with size management
export async function savePreviewToCache(pattern: string, previewData: PreviewData): Promise<void> {
  try {
    if (!previewData || !previewData.image_data) {
      console.warn(`Invalid preview data for ${pattern}, skipping cache save`)
      return
    }

    // Memory first, so previews still cache when IndexedDB is unavailable
    addToMemoryCache(pattern, previewData)

    if (!previewCacheDB) await initPreviewCacheDB()

    // Calculate size from base64 data
    const size = Math.ceil((previewData.image_data.length * 3) / 4)

    // Check if we need to free up space
    await managePreviewCacheSize(size)

    const cacheEntry: CacheEntry = {
      pattern: pattern,
      data: previewData,
      size: size,
      lastAccessed: Date.now(),
      created: Date.now(),
    }

    const transaction = previewCacheDB!.transaction([PREVIEW_CACHE_STORE_NAME], 'readwrite')
    const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)

    return new Promise((resolve, reject) => {
      const request = store.put(cacheEntry)

      request.onsuccess = () => {
        debugLog(`Preview cached for ${pattern} (${(size / 1024).toFixed(1)}KB)`)
        resolve()
      }

      request.onerror = () => reject(request.error)
    })
  } catch (error) {
    logCacheError(`Error saving preview to cache`, error)
  }
}

// Get current cache size
async function getPreviewCacheSize(): Promise<number> {
  try {
    if (!previewCacheDB) return 0

    const transaction = previewCacheDB.transaction([PREVIEW_CACHE_STORE_NAME], 'readonly')
    const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)

    return new Promise((resolve, reject) => {
      const request = store.getAll()

      request.onsuccess = () => {
        const totalSize = request.result.reduce(
          (sum: number, entry: CacheEntry) => sum + (entry.size || 0),
          0
        )
        resolve(totalSize)
      }

      request.onerror = () => reject(request.error)
    })
  } catch (error) {
    logCacheError(`Error getting cache size`, error)
    return 0
  }
}

// Manage cache size by removing least recently used items (LRU eviction)
async function managePreviewCacheSize(newItemSize: number): Promise<void> {
  try {
    const currentSize = await getPreviewCacheSize()

    if (currentSize + newItemSize <= MAX_CACHE_SIZE_BYTES) {
      return // No cleanup needed
    }

    debugLog(
      `Cache size would exceed limit (${((currentSize + newItemSize) / 1024 / 1024).toFixed(1)}MB), cleaning up...`
    )

    const transaction = previewCacheDB!.transaction([PREVIEW_CACHE_STORE_NAME], 'readwrite')
    const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)
    const index = store.index('lastAccessed')

    // Get all entries sorted by last accessed (oldest first)
    const entries = await new Promise<CacheEntry[]>((resolve, reject) => {
      const request = index.getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })

    // Sort by last accessed time (oldest first)
    entries.sort((a, b) => a.lastAccessed - b.lastAccessed)

    let freedSpace = 0
    const targetSpace = newItemSize + MAX_CACHE_SIZE_BYTES * 0.1 // Free 10% extra buffer

    for (const entry of entries) {
      if (freedSpace >= targetSpace) break

      await new Promise<void>((resolve, reject) => {
        const deleteRequest = store.delete(entry.pattern)
        deleteRequest.onsuccess = () => {
          freedSpace += entry.size
          // Also remove from memory cache
          memoryCache.delete(entry.pattern)
          debugLog(
            `Evicted cached preview for ${entry.pattern} (${(entry.size / 1024).toFixed(1)}KB)`
          )
          resolve()
        }
        deleteRequest.onerror = () => reject(deleteRequest.error)
      })
    }

    debugLog(`Freed ${(freedSpace / 1024 / 1024).toFixed(1)}MB from preview cache`)
  } catch (error) {
    logCacheError(`Error managing cache size`, error)
  }
}

// Clear a specific pattern from cache
export async function clearPatternFromCache(pattern: string): Promise<void> {
  try {
    // Remove from memory cache
    memoryCache.delete(pattern)

    if (!previewCacheDB) await initPreviewCacheDB()

    const transaction = previewCacheDB!.transaction([PREVIEW_CACHE_STORE_NAME], 'readwrite')
    const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)

    await new Promise<void>((resolve, reject) => {
      const deleteRequest = store.delete(pattern)
      deleteRequest.onsuccess = () => {
        debugLog(`Cleared ${pattern} from cache`)
        resolve()
      }
      deleteRequest.onerror = () => reject(deleteRequest.error)
    })
  } catch (error) {
    logCacheError(`Error clearing pattern from cache`, error)
  }
}

// Get multiple previews from cache (batch operation)
export async function getPreviewsFromCache(
  patterns: string[]
): Promise<Map<string, PreviewData>> {
  const results = new Map<string, PreviewData>()
  const uncachedPatterns: string[] = []

  // Check memory cache first
  for (const pattern of patterns) {
    if (memoryCache.has(pattern)) {
      results.set(pattern, memoryCache.get(pattern)!)
    } else {
      uncachedPatterns.push(pattern)
    }
  }

  // Check IndexedDB for remaining patterns
  if (uncachedPatterns.length > 0 && previewCacheDB) {
    try {
      const transaction = previewCacheDB.transaction([PREVIEW_CACHE_STORE_NAME], 'readwrite')
      const store = transaction.objectStore(PREVIEW_CACHE_STORE_NAME)

      await Promise.all(
        uncachedPatterns.map(
          (pattern) =>
            new Promise<void>((resolve) => {
              const request = store.get(pattern)
              request.onsuccess = () => {
                const result = request.result as CacheEntry | undefined
                if (result) {
                  // Update last accessed time
                  result.lastAccessed = Date.now()
                  store.put(result)

                  // Add to results and memory cache
                  results.set(pattern, result.data)
                  addToMemoryCache(pattern, result.data)
                }
                resolve()
              }
              request.onerror = () => resolve()
            })
        )
      )
    } catch (error) {
      logCacheError(`Error batch getting from cache`, error)
    }
  }

  return results
}

// Shared function to cache all previews - used by both BrowsePage and Layout modal
export interface CacheAllProgress {
  completed: number
  total: number
  done: boolean
}

export async function cacheAllPreviews(
  onProgress: (progress: CacheAllProgress) => void
): Promise<{ success: boolean; cached: number }> {
  // In Direct-to-Board mode, serialize 1-by-1 so we never stack HTTP requests on the ESP32
  const BATCH_SIZE = apiClient.isDirectMode ? 1 : 10

  try {
    // Memory-only when IndexedDB is unavailable
    await initPreviewCacheDB().catch(() => null)

    // Fetch all patterns
    const patterns: { path: string }[] = await apiClient.get('/list_theta_rho_files_with_metadata')
    const allPaths = patterns.map((p) => p.path)

    // Check which patterns are already cached
    const cachedPreviews = await getPreviewsFromCache(allPaths)
    const uncachedPatterns = allPaths.filter((path) => !cachedPreviews.has(path))

    if (uncachedPatterns.length === 0) {
      onProgress({ completed: patterns.length, total: patterns.length, done: true })
      return { success: true, cached: 0 }
    }

    onProgress({ completed: 0, total: uncachedPatterns.length, done: false })

    const totalBatches = Math.ceil(uncachedPatterns.length / BATCH_SIZE)

    for (let i = 0; i < totalBatches; i++) {
      const batchStart = i * BATCH_SIZE
      const batchEnd = Math.min(batchStart + BATCH_SIZE, uncachedPatterns.length)
      const batchPatterns = uncachedPatterns.slice(batchStart, batchEnd)

      try {
        const results = await apiClient.post<Record<string, PreviewData>>('/preview_thr_batch', { file_names: batchPatterns })

        for (const [path, data] of Object.entries(results)) {
          if (data && !data.error) {
            await savePreviewToCache(path, data)
          }
        }
      } catch {
        // Continue even if batch fails
      }

      onProgress({ completed: batchEnd, total: uncachedPatterns.length, done: false })

      // Small delay between batches
      if (i + 1 < totalBatches) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }

    onProgress({ completed: uncachedPatterns.length, total: uncachedPatterns.length, done: true })
    return { success: true, cached: uncachedPatterns.length }
  } catch (error) {
    console.error('Error caching previews:', error)
    return { success: false, cached: 0 }
  }
}
