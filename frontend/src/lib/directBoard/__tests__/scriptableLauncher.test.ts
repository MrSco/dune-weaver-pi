/**
 * Tests for the iOS Scriptable launcher (dune-weaver-pi/ios-scriptable/DuneWeaver.js).
 *
 * The launcher is a plain script (Scriptable has no bundler), so it is loaded
 * here the way both runtimes see it: evaluated with an injected `module`, and
 * optionally with fake Scriptable globals.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ScriptableBridge } from '../types'

// Vitest runs from dune-weaver-pi/frontend (import.meta.url isn't a file URL under jsdom).
const LAUNCHER_PATH = resolve(process.cwd(), '../ios-scriptable/DuneWeaver.js')
const LAUNCHER_SOURCE = readFileSync(LAUNCHER_PATH, 'utf8')

type HttpReq = { url: string; method?: string; timeoutMs?: number }
type HttpRes = { status: number; headers: Record<string, string>; body: string }

interface LauncherExports {
  LITTLEFS_SLOT: string
  BRIDGE_WAIT_JS: string
  normalizeBoardUrl(input: string): string
  formatPatternLabel(p: string): string
  resolveSlotFile(file: string | null | undefined, slot: string | null | undefined): string | null | undefined
  buildWidgetViewModel(status: unknown, fallback?: string, slotPattern?: string | null): {
    title: string
    stateLabel: string
    patternLabel: string
    progressPct: number | null
    etaLabel: string
  }
  parseShortcutAction(input: unknown): Record<string, unknown>
  rawPatternUrl(baseUrl: string, relPath: string): string
  homeScreenRunUrl(scriptName: string): string
  parseLibrarySpec(input: unknown): { repo: string; ref: string; dir: string } | null
  buildLibraryCatalog(
    spec: { repo: string; ref?: string; dir?: string; folder?: string },
    commitSha: string,
    tree: Array<Record<string, unknown>>
  ): {
    repo: string
    dir: string
    folder: string
    baseUrl: string
    files: Array<{ path: string; rel: string; size: number; sha: string }>
  }
  libraryFolderFor(repo: string, existing: Array<{ repo: string; folder: string }>): string
  DEFAULT_EXTRA_LIBRARY: { repo: string }
  resolvePatternQuery(q: string, entries: Array<{ path: string; name: string }>): { path: string } | null
  executeShortcutAction(input: unknown, deps: Record<string, unknown>): Promise<string>
  buildWebViewBridgeShim(boardUrl: string, idleReleaseMs?: number, callTimeoutMs?: number): string
  buildBridgeReplyJs(id: number, result?: unknown, error?: unknown, chunkChars?: number): string[]
  injectBridgeShim(html: string, shim: string): string
  buildBridgeResolveJs(id: number, result?: unknown, error?: unknown): string
  hasShortcutInput(a: unknown): boolean
}

// The script uses top-level await (Scriptable allows it), so evaluate it the way
// Scriptable does: as the body of an async function.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>

function loadLauncher(globals: Record<string, unknown> = {}): { exports: LauncherExports; done: Promise<unknown> } {
  const mod = { exports: {} as LauncherExports }
  const names = Object.keys(globals)
  const done = new AsyncFunction('module', ...names, LAUNCHER_SOURCE)(mod, ...names.map((n) => globals[n]))
  return { exports: mod.exports, done }
}

const L = loadLauncher().exports

function mockBoard(routes: Record<string, (req: HttpReq) => Partial<HttpRes>> = {}) {
  const urls: string[] = []
  const httpRequest = vi.fn(async (req: HttpReq): Promise<HttpRes> => {
    urls.push(req.url)
    const path = req.url.replace('http://dw.local', '')
    const key = Object.keys(routes).find((k) => path === k || path.startsWith(`${k}?`))
    const res = key ? routes[key](req) : {}
    return { status: res.status ?? 200, headers: res.headers ?? {}, body: res.body ?? 'ok' }
  })
  return { urls, httpRequest }
}

describe('launcher entry point', () => {
  it('exports helpers under Node/Vitest', () => {
    expect(typeof L.executeShortcutAction).toBe('function')
    expect(L.LITTLEFS_SLOT).toBe('/current.thr')
  })

  function fakeScriptable(argsValue: Record<string, unknown>) {
    const alerts: string[] = []
    class Alert {
      title = ''
      message = ''
      addAction() {}
      addCancelAction() {}
      addTextField() {}
      async presentAlert() {
        alerts.push(`${this.title}: ${this.message}`)
        return -1
      }
    }
    const globals = {
      Script: { complete: vi.fn(), setShortcutOutput: vi.fn(), setWidget: vi.fn() },
      FileManager: {
        // iCloud Drive off for Scriptable -> falls back to the device folder
        iCloud: vi.fn(() => {
          throw new Error('iCloud is not available')
        }),
        local: vi.fn(() => {
          throw new Error('sentinel: runInScriptable started')
        }),
      },
      Alert,
      config: { runsInApp: true, runsWithSiri: false, runsInWidget: false },
      args: argsValue,
      console: { error: vi.fn(), log: vi.fn() },
    }
    return { globals, alerts }
  }

  it('runs the app (not the export branch) inside Scriptable, which defines its own `module`', async () => {
    const { globals, alerts } = fakeScriptable({ shortcutParameter: null })
    const mod = loadLauncher(globals)
    await mod.done

    expect(Object.keys(mod.exports)).toHaveLength(0)
    expect(globals.FileManager.iCloud).toHaveBeenCalled()
    expect(globals.FileManager.local).toHaveBeenCalled()
    // A startup failure is shown on screen, not only logged
    expect(alerts).toEqual(["Dune Weaver couldn't start: sentinel: runInScriptable started"])
    expect(globals.Script.setShortcutOutput).not.toHaveBeenCalled()
    expect(globals.Script.complete).toHaveBeenCalled()
  })

  it('treats a null shortcutParameter (plain run in the app) as no Shortcuts input', () => {
    expect(L.hasShortcutInput({ shortcutParameter: null })).toBe(false)
    expect(L.hasShortcutInput({})).toBe(false)
    expect(L.hasShortcutInput(undefined)).toBe(false)
    expect(L.hasShortcutInput({ shortcutParameter: 'pause' })).toBe(true)
    expect(L.hasShortcutInput({ shortcutParameter: '' })).toBe(true)
  })
})

describe('pure helpers', () => {
  it('normalizes board URLs', () => {
    expect(L.normalizeBoardUrl(' duneweaver.local/ ')).toBe('http://duneweaver.local')
    expect(L.normalizeBoardUrl('http://192.168.1.50//')).toBe('http://192.168.1.50')
    expect(L.normalizeBoardUrl('')).toBe('')
  })

  it('builds a widget view model from /sand_status', () => {
    const vm = L.buildWidgetViewModel({
      hostname: 'DWMP',
      state: 'Run',
      running: true,
      file: '/localfs/current.thr',
      progress: 0.5,
      elapsed: 600,
    })
    expect(vm).toMatchObject({
      title: 'DWMP',
      stateLabel: 'Drawing',
      patternLabel: 'current',
      progressPct: 50,
      etaLabel: '10m 0s left',
    })
    expect(L.buildWidgetViewModel({ state: 'Hold:0', progress: 0.5, elapsed: 600 }).etaLabel).toBe('')
    expect(L.buildWidgetViewModel(null, 'Table').stateLabel).toBe('Offline')
  })

  it('builds the Home Screen link that opens straight into the app', () => {
    expect(L.homeScreenRunUrl('Dune Weaver')).toBe('scriptable:///run/Dune%20Weaver?open=1')
  })

  it('parses GitHub library input', () => {
    expect(L.parseLibrarySpec(' tsudonymn/sand-patterns ')).toEqual({ repo: 'tsudonymn/sand-patterns', ref: '', dir: '' })
    expect(L.parseLibrarySpec('https://github.com/tsudonymn/sand-patterns.git')).toMatchObject({
      repo: 'tsudonymn/sand-patterns',
    })
    expect(L.parseLibrarySpec('github.com/o/r/tree/dev/sets/My%20Set/')).toEqual({ repo: 'o/r', ref: 'dev', dir: 'sets/My Set' })
    expect(L.parseLibrarySpec('not a repo')).toBeNull()
    expect(L.parseLibrarySpec('https://gitlab.com/o/r')).toBeNull()
    expect(L.DEFAULT_EXTRA_LIBRARY.repo).toBe('tsudonymn/sand-patterns')
  })

  it('builds a library catalog from a GitHub tree, pinned to the commit', () => {
    const tree = [
      { type: 'tree', path: 'patterns' },
      { type: 'blob', path: 'README.md', size: 10, sha: 'r' },
      { type: 'blob', path: 'patterns/angry cat.thr', size: 120, sha: 'a' },
      { type: 'blob', path: 'patterns/angry cat.svg', size: 9, sha: 's' },
      { type: 'blob', path: 'patterns/sub/b.thr', size: 50, sha: 'b' },
      { type: 'blob', path: 'patterns/.hidden/c.thr', size: 5, sha: 'c' },
    ]
    const lib = L.buildLibraryCatalog({ repo: 'tsudonymn/sand-patterns' }, 'abc123', tree)
    expect(lib.dir).toBe('patterns') // detected: the folder all patterns share
    expect(lib.folder).toBe('sand-patterns')
    expect(lib.baseUrl).toBe('https://raw.githubusercontent.com/tsudonymn/sand-patterns/abc123/patterns')
    expect(lib.files).toEqual([
      { path: 'sand-patterns/angry cat.thr', rel: 'angry cat.thr', size: 120, sha: 'a' },
      { path: 'sand-patterns/sub/b.thr', rel: 'sub/b.thr', size: 50, sha: 'b' },
    ])
    expect(L.rawPatternUrl(lib.baseUrl, lib.files[0].rel)).toBe(
      'https://raw.githubusercontent.com/tsudonymn/sand-patterns/abc123/patterns/angry%20cat.thr'
    )
    // An explicit folder limits the library to it
    const sub = L.buildLibraryCatalog({ repo: 'o/r', dir: 'patterns/sub', folder: 'x' }, 'c1', tree)
    expect(sub.files.map((f) => f.path)).toEqual(['x/b.thr'])
    // Same repo name from another owner gets its own folder
    expect(L.libraryFolderFor('other/sand-patterns', [{ repo: 'tsudonymn/sand-patterns', folder: 'sand-patterns' }])).toBe(
      'other-sand-patterns'
    )
    expect(L.libraryFolderFor('tsudonymn/sand-patterns', [{ repo: 'tsudonymn/sand-patterns', folder: 'sand-patterns' }])).toBe(
      'sand-patterns'
    )
  })

  it('names SD-less slot plays after the pattern copied there', () => {
    expect(L.resolveSlotFile('/localfs/current.thr', 'custom/wave.thr')).toBe('custom/wave.thr')
    expect(L.resolveSlotFile('current.thr', null)).toBe('current.thr')
    expect(L.resolveSlotFile('/sd/patterns/star.thr', 'custom/wave.thr')).toBe('/sd/patterns/star.thr')
    const vm = L.buildWidgetViewModel(
      { state: 'Run', running: true, file: '/localfs/current.thr', progress: 0.1 },
      'Table',
      'custom/wave_spiral.thr'
    )
    expect(vm.patternLabel).toBe(L.formatPatternLabel('custom/wave_spiral.thr'))
  })

  it('parses Shortcuts text and dictionary input', () => {
    expect(L.parseShortcutAction('')).toEqual({ action: 'status' })
    expect(L.parseShortcutAction('Next')).toEqual({ action: 'skip' })
    expect(L.parseShortcutAction('Lights Off')).toEqual({ action: 'lights_off' })
    expect(L.parseShortcutAction('run: Spiral Galaxy')).toMatchObject({ action: 'run', pattern: 'Spiral Galaxy' })
    expect(L.parseShortcutAction('playlist: Evening')).toEqual({ action: 'playlist', playlist: 'Evening' })
    expect(L.parseShortcutAction('speed: 300')).toEqual({ action: 'speed', speed: 300 })
    expect(L.parseShortcutAction({ action: 'run', pattern: 'a.thr', clear: 'adaptive' })).toMatchObject({
      action: 'run',
      pattern: 'a.thr',
      clear: 'adaptive',
    })
    expect(L.parseShortcutAction('{"action":"led","effect":"fire"}')).toMatchObject({ action: 'led', effect: 'fire' })
  })

  it('resolves spoken pattern names against the iPhone library', () => {
    const entries = [
      { path: 'spirals/Spiral Galaxy.thr', name: 'Spiral Galaxy' },
      { path: 'Star.thr', name: 'Star' },
      { path: 'Starfish.thr', name: 'Starfish' },
    ]
    expect(L.resolvePatternQuery('spiral galaxy', entries)?.path).toBe('spirals/Spiral Galaxy.thr')
    expect(L.resolvePatternQuery('Star.thr', entries)?.path).toBe('Star.thr')
    expect(L.resolvePatternQuery('galaxy', entries)?.path).toBe('spirals/Spiral Galaxy.thr')
    expect(L.resolvePatternQuery('sta', entries)).toBeNull() // ambiguous
    expect(L.resolvePatternQuery('moon', entries)).toBeNull()
    const community = [
      { path: 'sand-patterns/angry-cat.thr', name: 'angry-cat' },
      { path: 'sand-patterns/angry_badger.thr', name: 'angry_badger' },
    ]
    expect(L.resolvePatternQuery('Angry Cat', community)?.path).toBe('sand-patterns/angry-cat.thr')
    expect(L.resolvePatternQuery('angry badger', community)?.path).toBe('sand-patterns/angry_badger.thr')
    expect(L.resolvePatternQuery('angry', community)).toBeNull() // ambiguous
  })
})

describe('executeShortcutAction', () => {
  const base = { boardUrl: 'http://dw.local' }

  it('maps simple actions to the firmware routes', async () => {
    const { urls, httpRequest } = mockBoard()
    for (const action of ['pause', 'resume', 'stop', 'home', 'next', 'center', 'perimeter']) {
      await L.executeShortcutAction(action, { ...base, httpRequest })
    }
    expect(urls).toEqual([
      'http://dw.local/sand_pause',
      'http://dw.local/sand_resume',
      'http://dw.local/sand_stop',
      'http://dw.local/sand_home',
      'http://dw.local/command?plain=%24Playlist%2FSkip',
      'http://dw.local/sand_goto?rho=0',
      'http://dw.local/sand_goto?rho=1',
    ])
  })

  it('uses live routes for speed and lights, and remembers the effect across off/on', async () => {
    const { urls, httpRequest } = mockBoard({
      '/sand_status': () => ({ body: JSON.stringify({ state: 'Run', led: { effect: 'aurora', brightness: 90 } }) }),
    })
    let stored: Record<string, unknown> = {}
    const deps = {
      ...base,
      httpRequest,
      loadConfig: () => stored,
      saveConfig: (c: Record<string, unknown>) => {
        stored = c
      },
    }
    await L.executeShortcutAction('speed: 320', deps)
    await L.executeShortcutAction({ action: 'led', effect: 'fire', brightness: 300 }, deps)
    await L.executeShortcutAction('lights off', deps)
    const reply = await L.executeShortcutAction('lights on', deps)

    expect(urls).toEqual([
      'http://dw.local/sand_feed?mm=320',
      'http://dw.local/sand_led?effect=fire&brightness=255',
      'http://dw.local/sand_status',
      'http://dw.local/sand_led?effect=off',
      'http://dw.local/sand_led?effect=aurora',
    ])
    expect(stored.lastLedEffect).toBe('aurora')
    expect(reply).toContain('aurora')
  })

  it('runs from the SD card with $Sand/Run when sd_ok', async () => {
    const { urls, httpRequest } = mockBoard({
      '/sand_status': () => ({ body: JSON.stringify({ state: 'Idle', sd_ok: true }) }),
    })
    const reply = await L.executeShortcutAction(
      { action: 'run', pattern: 'custom/spiral', clear: 'adaptive' },
      { ...base, httpRequest }
    )
    expect(urls[1]).toBe(
      `http://dw.local/command?plain=${encodeURIComponent('$Sand/Run=/patterns/custom/spiral.thr clear=adaptive')}`
    )
    expect(reply).toBe('Started spiral.')
  })

  it('uploads from the iPhone library on SD-less tables', async () => {
    const { httpRequest } = mockBoard({
      '/sand_status': () => ({ body: JSON.stringify({ state: 'Idle' }) }),
    })
    const uploadAndRunLocalPattern = vi.fn(async () => {})
    const reply = await L.executeShortcutAction('run: galaxy', {
      ...base,
      httpRequest,
      listLocalPatterns: async () => [{ path: 'spirals/Spiral Galaxy.thr', name: 'Spiral Galaxy' }],
      uploadAndRunLocalPattern,
    })
    expect(uploadAndRunLocalPattern).toHaveBeenCalledWith('spirals/Spiral Galaxy.thr')
    expect(reply).toBe('Started Spiral Galaxy.')

    const missing = await L.executeShortcutAction('run: moon', {
      ...base,
      httpRequest,
      listLocalPatterns: async () => [],
      uploadAndRunLocalPattern,
    })
    expect(missing).toContain("Couldn't find")
  })

  it('starts and lists playlists', async () => {
    const { urls, httpRequest } = mockBoard({
      '/sand_playlists': () => ({ body: JSON.stringify(['evening.txt', 'morning.txt']) }),
    })
    await L.executeShortcutAction('playlist: evening.txt', { ...base, httpRequest })
    const list = await L.executeShortcutAction('playlists', { ...base, httpRequest })
    expect(urls[0]).toBe('http://dw.local/command?plain=%24Playlist%2FRun%3Devening')
    expect(list).toBe('evening\nmorning')
  })

  it('reports busy / unreachable states in plain language', async () => {
    const busy = mockBoard({ '/sand_goto': () => ({ status: 409, body: 'busy: the table is running' }) })
    await expect(L.executeShortcutAction('center', { ...base, httpRequest: busy.httpRequest })).rejects.toThrow(
      /busy/
    )

    const down = mockBoard({ '/sand_status': () => ({ status: 503, body: '' }) })
    expect(await L.executeShortcutAction('status', { ...base, httpRequest: down.httpRequest })).toBe(
      'The sand table is currently unreachable.'
    )
  })

  it('speaks a status summary', async () => {
    const { httpRequest } = mockBoard({
      '/sand_status': () => ({
        body: JSON.stringify({ hostname: 'DWMP', state: 'Run', running: true, file: '/patterns/rose.thr', progress: 0.25, elapsed: 300 }),
      }),
    })
    expect(await L.executeShortcutAction(undefined, { ...base, httpRequest })).toBe(
      'DWMP is drawing: rose (25%), 15m 0s left.'
    )
  })
})

describe('WebView bridge shim', () => {
  type BridgeWindow = Window & {
    __DW_BRIDGE_WAIT__?: (done: (payload: string) => void) => void
    __DW_BRIDGE_RESOLVE__?: unknown
  }
  const w = window as BridgeWindow

  afterEach(() => {
    delete window.__SCRIPTABLE_BRIDGE__
    delete window.__DUNE_WEAVER_DIRECT_MODE__
    delete w.__DW_BRIDGE_WAIT__
    delete w.__DW_BRIDGE_RESOLVE__
    vi.useRealTimers()
  })

  function install(idleMs?: number, callTimeoutMs?: number): ScriptableBridge {
    new Function(L.buildWebViewBridgeShim('http://dw.local', idleMs, callTimeoutMs))()
    return window.__SCRIPTABLE_BRIDGE__ as ScriptableBridge
  }

  /** Simulate the Scriptable side: one long-poll, answer every call in order. */
  async function serveOnce(
    handler: (call: { id: number; method: string; args: unknown[] }) => unknown,
    chunkChars?: number
  ) {
    const raw = await new Promise<string>((resolve) => {
      new Function('completion', L.BRIDGE_WAIT_JS)(resolve)
    })
    const calls = JSON.parse(raw) as Array<{ id: number; method: string; args: unknown[] }>
    for (const call of calls) {
      let parts: string[]
      try {
        parts = L.buildBridgeReplyJs(call.id, await handler(call), undefined, chunkChars)
      } catch (err) {
        parts = L.buildBridgeReplyJs(call.id, undefined, err)
      }
      for (const js of parts) new Function(js)()
    }
    return calls
  }

  it('fills in console methods the Scriptable web view lacks', () => {
    const original = console.debug
    // @ts-expect-error simulate the iPhone web view
    console.debug = undefined
    try {
      install()
      expect(typeof console.debug).toBe('function')
      expect(() => console.debug('ok')).not.toThrow()
    } finally {
      console.debug = original
    }
  })

  it('installs the bridge contract and enables direct mode', () => {
    const bridge = install()
    expect(bridge.boardUrl).toBe('http://dw.local')
    expect(window.__DUNE_WEAVER_DIRECT_MODE__).toBe(true)
    for (const fn of ['httpRequest', 'uploadFile', 'listLocalPatterns', 'readLocalPattern', 'writeLocalPattern', 'deleteLocalPattern'] as const) {
      expect(typeof bridge[fn]).toBe('function')
    }
  })

  it('round-trips calls queued before and after the long-poll starts', async () => {
    const bridge = install()
    const early = bridge.httpRequest({ url: 'http://dw.local/sand_status' })
    const late = Promise.resolve().then(() => bridge.readLocalPattern!('a/b.thr'))

    const handler = (call: { method: string; args: unknown[] }) =>
      call.method === 'httpRequest'
        ? { status: 200, headers: {}, body: '{"state":"Idle","note":"</script>   ok"}' }
        : '0 0\n1 1\n'

    const first = await serveOnce(handler)
    expect(first.map((c) => c.method)).toEqual(['httpRequest'])
    const second = await serveOnce(handler)
    expect(second.map((c) => c.method)).toEqual(['readLocalPattern'])

    await expect(early).resolves.toEqual({
      status: 200,
      headers: {},
      body: '{"state":"Idle","note":"</script>   ok"}',
    })
    await expect(late).resolves.toBe('0 0\n1 1\n')
  })

  it('delivers a large reply (a long pattern list) in pieces', async () => {
    const bridge = install()
    const entries = Array.from({ length: 882 }, (_, i) => ({
      path: `sand-patterns/p-${i} "q" \u2028 é 😀.thr`,
      name: `p-${i}`,
      category: 'sand-patterns',
      size: i,
      date_modified: 0,
    }))
    const p = bridge.listLocalPatterns!()
    const parts = L.buildBridgeReplyJs(1, entries, undefined, 4096)
    expect(parts.length).toBeGreaterThan(10)
    await serveOnce(() => entries, 4096)
    await expect(p).resolves.toEqual(entries)
    expect(L.buildBridgeReplyJs(2, { ok: 1 })).toHaveLength(1) // small replies stay one call
  })

  it('fails a call the app never answers instead of hanging the page', async () => {
    vi.useFakeTimers()
    const bridge = install(undefined, 5000)
    const p = bridge.listLocalPatterns!()
    const settled = p.then(
      () => 'resolved',
      (e: Error) => e.message
    )
    await vi.advanceTimersByTimeAsync(5000)
    await expect(settled).resolves.toBe('The Dune Weaver app did not answer (listLocalPatterns)')
  })

  it('rejects the caller when Scriptable reports an error', async () => {
    const bridge = install()
    const p = bridge.readLocalPattern!('missing.thr')
    await serveOnce(() => {
      throw new Error('Pattern not found in iCloud: missing.thr')
    })
    await expect(p).rejects.toThrow('Pattern not found in iCloud: missing.thr')
  })

  it('releases an idle long-poll with an empty batch', async () => {
    vi.useFakeTimers()
    install(1000)
    const done = vi.fn()
    w.__DW_BRIDGE_WAIT__!(done)
    expect(done).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(done).toHaveBeenCalledWith('[]')
  })

  it('injects the shim before the app bundle in <head>', () => {
    const html = '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><script type="module">app()</script></head><body></body></html>'
    const out = L.injectBridgeShim(html, 'window.x = "</script>"')
    expect(out.indexOf('window.x')).toBeLessThan(out.indexOf('app()'))
    expect(out).toContain('window.x = "<\\/script>"')
  })
})
