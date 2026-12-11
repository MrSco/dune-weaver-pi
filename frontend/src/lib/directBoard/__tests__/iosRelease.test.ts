/**
 * Install / update pieces of the iPhone app: the launcher's release helpers
 * (ios-scriptable/DuneWeaver.js) and the release builder (build-release.mjs).
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// Vitest runs from dune-weaver-pi/frontend.
const IOS_DIR = resolve(process.cwd(), '../ios-scriptable')
const LAUNCHER_SOURCE = readFileSync(resolve(IOS_DIR, 'DuneWeaver.js'), 'utf8')

type CatalogFile = { path: string; size: number; sha: string }
type Entry = { path: string; name: string; category?: string; size?: number; date_modified?: number }

interface Launcher {
  APP_VERSION: string
  RELEASE_REPO: string
  channelManifestUrl(repo: string): string
  compareVersions(a: string, b: string): number
  validateManifest(m: unknown): unknown
  rawPatternUrl(base: string, path: string): string
  mergePatternLists(local: Entry[], catalog: CatalogFile[]): Entry[]
  planPatternSync(index: Record<string, string>, files: CatalogFile[]): { remove: string[]; keep: Record<string, string> }
}

interface Builder {
  stampScript(src: string, o: { version: string; repo: string }): string
  buildScriptableFile(script: string): string
  parsePatternTree(out: string): CatalogFile[]
  buildManifest(o: Record<string, unknown>): {
    version: string
    script: { url: string; size: number }
    ui: { url: string; size: number }
    patterns: { baseUrl: string; files: CatalogFile[] }
  }
}

// The script uses top-level await (Scriptable allows it), so evaluate it the way
// Scriptable does: as the body of an async function.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>

/** Outside Scriptable the script only sets module.exports, synchronously. */
function loadLauncher(source = LAUNCHER_SOURCE): Launcher {
  const mod = { exports: {} as Launcher }
  void new AsyncFunction('module', source)(mod)
  return mod.exports
}

const L = loadLauncher()
let B: Builder

beforeAll(async () => {
  B = (await import('../../../../../ios-scriptable/build-release.mjs')) as Builder
})

describe('launcher release helpers', () => {
  it('uses dev defaults until the build stamps a version and repo', () => {
    expect(L.APP_VERSION).toBe('0.0.0-dev')
    expect(L.RELEASE_REPO).toBe('MrSco/dune-weaver-pi')
    expect(L.channelManifestUrl('a/b')).toBe(
      'https://github.com/a/b/releases/download/ios-channel/dune-weaver-ios.json'
    )
  })

  it('compares versions numerically, prereleases first', () => {
    expect(L.compareVersions('1.2.10', '1.2.9')).toBe(1)
    expect(L.compareVersions('v1.0.0', '1.0.0')).toBe(0)
    expect(L.compareVersions('1.0', '1.0.1')).toBe(-1)
    expect(L.compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1)
    expect(L.compareVersions('1.0.0', '0.0.0-dev')).toBe(1)
  })

  it('rejects malformed manifests', () => {
    expect(() => L.validateManifest(null)).toThrow(/manifest/)
    expect(() => L.validateManifest({ version: '1.0.0', ui: { url: 'x' } })).toThrow(/manifest/)
    const ok = { version: '1.0.0', ui: { url: 'u' }, patterns: { baseUrl: 'b', files: [] } }
    expect(L.validateManifest(ok)).toBe(ok)
  })

  it('encodes each path segment of raw pattern URLs', () => {
    expect(L.rawPatternUrl('https://raw.example/patterns/', 'sub dir/03 pnut (E) #1.thr')).toBe(
      'https://raw.example/patterns/sub%20dir/03%20pnut%20(E)%20%231.thr'
    )
  })

  it('lists phone files plus not-yet-downloaded catalog patterns', () => {
    const merged = L.mergePatternLists(
      [{ path: 'mine/heart.thr', name: 'heart', category: 'mine', size: 10, date_modified: 5 }],
      [
        { path: 'mine/heart.thr', size: 999, sha: 'x' },
        { path: 'rose.thr', size: 2048, sha: 'a' },
        { path: 'readme.txt', size: 1, sha: 'b' },
      ]
    )
    expect(merged).toEqual([
      { path: 'mine/heart.thr', name: 'heart', category: 'mine', size: 10, date_modified: 5 },
      { path: 'rose.thr', name: 'rose', category: 'Patterns', size: 2048, date_modified: 0 },
    ])
  })

  it('drops downloaded patterns that changed or left the catalog, keeps the rest', () => {
    const plan = L.planPatternSync(
      { 'rose.thr': 'a', 'star.thr': 'old', 'gone.thr': 'c' },
      [
        { path: 'rose.thr', size: 1, sha: 'a' },
        { path: 'star.thr', size: 1, sha: 'new' },
      ]
    )
    expect(plan.remove.sort()).toEqual(['gone.thr', 'star.thr'])
    expect(plan.keep).toEqual({ 'rose.thr': 'a' })
  })
})

describe('build-release', () => {
  it('stamps version and repo into the script', () => {
    const stamped = B.stampScript(LAUNCHER_SOURCE, { version: '1.4.0', repo: 'someone/fork' })
    const launcher = loadLauncher(stamped)
    expect(launcher.APP_VERSION).toBe('1.4.0')
    expect(launcher.RELEASE_REPO).toBe('someone/fork')
    expect(() => B.stampScript('no placeholders', { version: '1', repo: 'r' })).toThrow(/once/)
  })

  it('writes the Scriptable import format', () => {
    const file = JSON.parse(B.buildScriptableFile('// code'))
    expect(file).toEqual({
      always_run_in_app: false,
      icon: { color: 'deep-brown', glyph: 'compass' },
      name: 'Dune Weaver',
      script: '// code',
      share_sheet_inputs: [],
    })
  })

  it('builds the catalog from git ls-tree, skipping cached images and non-patterns', () => {
    const out = [
      '100644 blob aaa     120\tpatterns/rose.thr',
      '100644 blob bbb    5000\tpatterns/cached_images/rose.thr.webp',
      '100644 blob ccc      10\tpatterns/custom_patterns/.gitignore',
      '100644 blob ddd     300\tpatterns/03 pnut (E).thr',
      '',
    ].join('\0')
    expect(B.parsePatternTree(out)).toEqual([
      { path: '03 pnut (E).thr', size: 300, sha: 'ddd' },
      { path: 'rose.thr', size: 120, sha: 'aaa' },
    ])
  })

  it('points the manifest at the tag release and raw files at the tag', () => {
    const m = B.buildManifest({
      version: '1.0.0',
      repo: 'o/r',
      tag: 'ios-v1.0.0',
      uiBytes: 10,
      scriptBytes: 20,
      patterns: [],
      published: '2026-12-10T00:00:00Z',
    })
    expect(m.script).toEqual({ url: 'https://github.com/o/r/releases/download/ios-v1.0.0/DuneWeaver.js', size: 20 })
    expect(m.ui.url).toBe('https://github.com/o/r/releases/download/ios-v1.0.0/dune-weaver-ui.html')
    expect(m.patterns.baseUrl).toBe('https://raw.githubusercontent.com/o/r/ios-v1.0.0/patterns')
    expect(L.validateManifest(m)).toBe(m)
  })
})
