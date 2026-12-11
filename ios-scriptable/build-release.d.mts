// Types for build-release.mjs (used by the frontend's Vitest suite).
export interface CatalogFile {
  path: string
  size: number
  sha: string
}

export interface ReleaseManifest {
  schema: number
  name: string
  version: string
  tag: string
  repo: string
  published: string
  notes: string
  script: { url: string; size: number }
  ui: { url: string; size: number }
  patterns: { baseUrl: string; files: CatalogFile[] }
}

export const SCRIPT_NAME: string
export const PATTERN_EXT_RE: RegExp
export function stampScript(source: string, opts: { version: string; repo: string }): string
export function buildScriptableFile(script: string): string
export function parsePatternTree(lsTreeOutput: string): CatalogFile[]
export function listPatternFiles(ref: string, cwd?: string): CatalogFile[]
export function buildManifest(opts: {
  version: string
  repo: string
  tag: string
  uiBytes: number
  scriptBytes: number
  patterns: CatalogFile[]
  notes?: string
  published?: string
}): ReleaseManifest
export function main(argv?: string[]): ReleaseManifest
