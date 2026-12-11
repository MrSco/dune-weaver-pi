#!/usr/bin/env node
/**
 * Build the iPhone (Scriptable) release assets.
 *
 *   node ios-scriptable/build-release.mjs --version 1.0.0 [--repo owner/name]
 *        [--tag ios-v1.0.0] [--ref HEAD] [--ui frontend/dist-direct/index.html]
 *        [--out dist-ios] [--notes "text"]
 *
 * Run `npm run build:direct` in frontend/ first. Writes to --out:
 *   DuneWeaver.scriptable  the one file people install (tap it, Open in Scriptable)
 *   DuneWeaver.js          the same script as plain JS (Save to Files › Scriptable)
 *   dune-weaver-ui.html    the single-file app UI the script downloads
 *   dune-weaver-ios.json   release manifest the script reads to install/update
 *
 * The pattern catalog is every .thr/.gcode under patterns/ at --ref (git blob
 * sha + size), downloaded by the app from raw.githubusercontent.com at --tag.
 * .github/workflows/ios-release.yml runs this on an `ios-v*` tag.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SCRIPT_NAME = 'Dune Weaver'
export const PATTERN_EXT_RE = /\.(thr|gcode|gc|nc)$/i
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

/** Replace the build placeholders in DuneWeaver.js (each must occur exactly once). */
export function stampScript(source, { version, repo }) {
  let out = source
  for (const [token, value] of [
    ['__DW_APP_VERSION__', version],
    ['__DW_RELEASE_REPO__', repo],
  ]) {
    const literal = `'${token}'`
    const count = out.split(literal).length - 1
    if (count !== 1) throw new Error(`Expected ${literal} once in DuneWeaver.js, found ${count}`)
    out = out.replace(literal, JSON.stringify(value))
  }
  return out
}

/** Scriptable's import format: tap the file, "Open in Scriptable". */
export function buildScriptableFile(script) {
  return JSON.stringify(
    {
      always_run_in_app: false,
      icon: { color: 'deep-brown', glyph: 'compass' },
      name: SCRIPT_NAME,
      script,
      share_sheet_inputs: [],
    },
    null,
    2
  )
}

/** Parse `git ls-tree -r -l -z <ref> -- patterns` output into catalog entries. */
export function parsePatternTree(lsTreeOutput) {
  const files = []
  for (const record of lsTreeOutput.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    const [, type, sha, size] = record.slice(0, tab).trim().split(/\s+/)
    const fullPath = record.slice(tab + 1)
    if (type !== 'blob' || !fullPath.startsWith('patterns/')) continue
    const rel = fullPath.slice('patterns/'.length)
    if (rel.startsWith('cached_images/') || !PATTERN_EXT_RE.test(rel)) continue
    files.push({ path: rel, size: Number(size), sha })
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export function listPatternFiles(ref, cwd = REPO_ROOT) {
  const out = execFileSync('git', ['ls-tree', '-r', '-l', '-z', ref, '--', 'patterns'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return parsePatternTree(out)
}

export function buildManifest({ version, repo, tag, uiBytes, scriptBytes, patterns, notes, published }) {
  const assets = `https://github.com/${repo}/releases/download/${tag}`
  return {
    schema: 1,
    name: SCRIPT_NAME,
    version,
    tag,
    repo,
    published: published || new Date().toISOString(),
    notes: notes || '',
    script: { url: `${assets}/DuneWeaver.js`, size: scriptBytes },
    ui: { url: `${assets}/dune-weaver-ui.html`, size: uiBytes },
    patterns: {
      baseUrl: `https://raw.githubusercontent.com/${repo}/${tag}/patterns`,
      files: patterns,
    },
  }
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`)
    args[a.slice(2)] = argv[++i]
  }
  return args
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  const version = String(args.version || '').replace(/^ios-v|^v/, '')
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('--version must look like 1.2.3 (or 1.2.3-beta.1)')
  }
  const repo = args.repo || process.env.GITHUB_REPOSITORY || 'MrSco/dune-weaver-pi'
  const tag = args.tag || `ios-v${version}`
  const ref = args.ref || 'HEAD'
  const uiPath = path.resolve(args.ui || path.join(REPO_ROOT, 'frontend/dist-direct/index.html'))
  const outDir = path.resolve(args.out || path.join(REPO_ROOT, 'dist-ios'))

  if (!fs.existsSync(uiPath)) {
    throw new Error(`${uiPath} not found: run \`npm run build:direct\` in frontend/ first`)
  }
  const ui = fs.readFileSync(uiPath, 'utf8')
  if (!ui.includes('<script type="module">')) {
    throw new Error(`${uiPath} isn't the single-file direct build (no inline module script)`)
  }
  const script = stampScript(fs.readFileSync(path.join(HERE, 'DuneWeaver.js'), 'utf8'), { version, repo })
  const patterns = listPatternFiles(ref)
  if (!patterns.length) throw new Error(`No patterns found under patterns/ at ${ref}`)

  const manifest = buildManifest({
    version,
    repo,
    tag,
    uiBytes: Buffer.byteLength(ui, 'utf8'),
    scriptBytes: Buffer.byteLength(script, 'utf8'),
    patterns,
    notes: args.notes,
  })

  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'DuneWeaver.js'), script)
  fs.writeFileSync(path.join(outDir, 'DuneWeaver.scriptable'), buildScriptableFile(script))
  fs.writeFileSync(path.join(outDir, 'dune-weaver-ui.html'), ui)
  fs.writeFileSync(path.join(outDir, 'dune-weaver-ios.json'), JSON.stringify(manifest, null, 2))

  const kb = (n) => `${(n / 1024).toFixed(0)} KB`
  console.log(`Dune Weaver for iPhone ${version} (${tag}) -> ${outDir}`)
  console.log(`  script ${kb(manifest.script.size)}, UI ${kb(manifest.ui.size)}, ${patterns.length} patterns`)
  return manifest
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`build-release: ${err.message}`)
    process.exit(1)
  }
}
