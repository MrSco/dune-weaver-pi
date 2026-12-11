// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: deep-brown; icon-glyph: compass;

/**
 * Dune Weaver for iPhone — a self-installing Scriptable app (no Raspberry Pi,
 * no App Store build). Share this one file (or DuneWeaver.scriptable from the
 * release); the first run sets everything else up.
 *
 * One script, three modes:
 *  1. App:       fullscreen WebView hosting the Direct-to-Board React UI, with a
 *                native HTTP bridge (no CORS) and a pattern library for SD-less
 *                tables (single-slot LittleFS upload + $LocalFS/Run).
 *  2. Widget:    Home Screen widget with live state, pattern and progress.
 *  3. Shortcuts: Siri / Shortcuts actions (pause, resume, stop, home, skip, run
 *                a pattern or playlist, lights, speed, status) returning text.
 *
 * Install / update (from GitHub Releases, see ios-scriptable/README.md):
 *   - First run: connect to the table, download the UI and the pattern catalog,
 *     offer a Home Screen icon.
 *   - Patterns download from GitHub when first previewed or played (or all at
 *     once from the menu) and are kept in iCloud Drive.
 *   - Update check at most every 12 h on launch; an update replaces the UI, the
 *     catalog (changed patterns re-download) and this script itself.
 *   - Run it inside Scriptable for the menu (updates, downloads, address,
 *     Home Screen). From the Home Screen it opens the app directly.
 *
 * Files live in iCloud Drive / Scriptable / DuneWeaver/:
 *   config.json          { boardUrl, hostname, mac, sdOk, lastLedEffect, installedVersion, … }
 *   ui/index.html        single-file build of dune-weaver-pi/frontend (`npm run build:direct`)
 *   catalog.json         the release's pattern list ({ baseUrl, files: [{ path, size, sha }] })
 *   patterns-index.json  { <path>: <sha> } for catalog patterns already downloaded
 *   patterns/            .thr files (yours + downloaded; subfolders become categories)
 *
 * Firmware contract: dune-weaver-firmware/API.md and POLLING.md.
 */

// Stamped by ios-scriptable/build-release.mjs; dev copies fall back to the defaults.
const APP_VERSION = resolveBuildValue('__DW_APP_VERSION__', '0.0.0-dev')
const RELEASE_REPO = resolveBuildValue('__DW_RELEASE_REPO__', 'MrSco/dune-weaver-pi')
/** Stable pointer to the current release's manifest (re-uploaded by the release workflow). */
const CHANNEL_TAG = 'ios-channel'
const MANIFEST_ASSET = 'dune-weaver-ios.json'
const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000

const APP_DIR_NAME = 'DuneWeaver'
const CONFIG_FILE = 'config.json'
const CATALOG_FILE = 'catalog.json'
const PATTERN_INDEX_FILE = 'patterns-index.json'
const LIBRARIES_FILE = 'libraries.json'
/** Community library offered in the menu (782 patterns, previews generated on the phone). */
const DEFAULT_EXTRA_LIBRARY = { repo: 'tsudonymn/sand-patterns', ref: '', dir: 'patterns' }
const UI_DIR_NAME = 'ui'
const PATTERNS_DIR_NAME = 'patterns'
const LITTLEFS_MAX_BYTES = 90 * 1024
const LITTLEFS_SLOT = '/current.thr'
const PATTERN_EXT_RE = /\.(thr|gcode|gc|nc)$/i
const DEFAULT_BOARD_URL = 'http://duneweaver.local'
/** How long the WebView side holds an idle long-poll before releasing it. */
const BRIDGE_IDLE_RELEASE_MS = 15000
/** Replies bigger than this go to the page in pieces (one evaluateJavaScript each). */
const BRIDGE_CHUNK_CHARS = 16 * 1024
/** A call the app never answers fails after this instead of hanging the page. */
const BRIDGE_CALL_TIMEOUT_MS = 120000
const DIAGNOSTICS_FILE = 'diagnostics.txt'

// =============================================================================
// Pure helpers (exported for Vitest; no Scriptable globals touched here)
// =============================================================================

function resolveBuildValue(value, fallback) {
  return typeof value === 'string' && !value.startsWith('__DW_') ? value : fallback
}

function channelManifestUrl(repo) {
  return `https://github.com/${repo}/releases/download/${CHANNEL_TAG}/${MANIFEST_ASSET}`
}

/** Compare dotted versions ("1.2.10" > "1.2.9"); a "-prerelease" sorts before its release. */
function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v || '0').replace(/^v/i, '').split('-', 2)
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || '' }
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0)
    if (d !== 0) return d > 0 ? 1 : -1
  }
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre > pb.pre ? 1 : -1
}

/** Throw unless `m` looks like a release manifest this script can install. */
function validateManifest(m) {
  const ok =
    m &&
    typeof m === 'object' &&
    typeof m.version === 'string' &&
    m.ui && typeof m.ui.url === 'string' &&
    m.patterns && typeof m.patterns.baseUrl === 'string' && Array.isArray(m.patterns.files)
  if (!ok) throw new Error('The release manifest is missing or malformed.')
  return m
}

/** raw.githubusercontent URL for a catalog path, each segment encoded ("A (B).thr"). */
function rawPatternUrl(baseUrl, relPath) {
  const base = String(baseUrl).replace(/\/+$/, '')
  const encoded = String(relPath).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
  return `${base}/${encoded}`
}

function patternCategory(relPath) {
  const parts = String(relPath).split('/')
  return parts.length > 1 ? parts.slice(0, -1).join('/') : 'Patterns'
}

/**
 * Library listing for the UI: files on the phone, plus catalog patterns not
 * downloaded yet (they download when first previewed or played).
 */
function mergePatternLists(localEntries, catalogFiles) {
  const byPath = new Map()
  for (const e of localEntries || []) byPath.set(e.path, e)
  for (const f of catalogFiles || []) {
    if (byPath.has(f.path) || !PATTERN_EXT_RE.test(f.path)) continue
    byPath.set(f.path, {
      path: f.path,
      name: f.path.split('/').pop().replace(PATTERN_EXT_RE, ''),
      category: patternCategory(f.path),
      size: f.size || 0,
      date_modified: 0,
    })
  }
  return Array.from(byPath.values()).sort((x, y) => x.path.localeCompare(y.path))
}

/**
 * A GitHub pattern library the person typed: "owner/repo", or a github.com
 * link, optionally to a branch and folder (".../tree/main/patterns").
 * Returns { repo, ref, dir } or null.
 */
function parseLibrarySpec(input) {
  const s = String(input || '')
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/tree\/([^/\s]+)(?:\/(\S+))?)?$/i.exec(s)
  if (url) {
    const repo = `${url[1]}/${url[2].replace(/\.git$/i, '')}`
    return { repo, ref: url[3] ? decodeURIComponent(url[3]) : '', dir: url[4] ? decodeURIComponent(url[4]) : '' }
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return { repo: s, ref: '', dir: '' }
  return null
}

/** Deepest folder shared by every path ("" when they differ at the top). */
function commonDir(paths) {
  if (!paths.length) return ''
  let common = paths[0].split('/').slice(0, -1)
  for (const p of paths) {
    const parts = p.split('/').slice(0, -1)
    let i = 0
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++
    common = common.slice(0, i)
  }
  return common.join('/')
}

/**
 * Turn a GitHub tree listing into a library catalog. Its patterns live on the
 * phone under patterns/<folder>/ and download from the pinned commit.
 * Returns { repo, ref, dir, folder, commit, baseUrl, files: [{ path, rel, size, sha }] }.
 */
function buildLibraryCatalog(spec, commitSha, tree) {
  const blobs = (tree || []).filter(
    (e) =>
      e &&
      e.type === 'blob' &&
      PATTERN_EXT_RE.test(e.path) &&
      !String(e.path)
        .split('/')
        .some((part) => part.startsWith('.'))
  )
  let dir = String(spec.dir || '').replace(/^\/+|\/+$/g, '')
  const picked = dir ? blobs.filter((e) => e.path.startsWith(`${dir}/`)) : blobs
  if (!dir) dir = commonDir(picked.map((e) => e.path))
  const folder = spec.folder || spec.repo.split('/')[1]
  const files = picked
    .map((e) => {
      const rel = dir ? e.path.slice(dir.length + 1) : e.path
      return { path: `${folder}/${rel}`, rel, size: e.size || 0, sha: e.sha || '' }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
  const dirUrl = dir ? `/${dir.split('/').map(encodeURIComponent).join('/')}` : ''
  return {
    repo: spec.repo,
    ref: spec.ref || '',
    dir,
    folder,
    commit: commitSha,
    baseUrl: `https://raw.githubusercontent.com/${spec.repo}/${commitSha}${dirUrl}`,
    files,
  }
}

/** Folder name for a new library that doesn't clash with ones already added. */
function libraryFolderFor(repo, existing) {
  const [owner, name] = repo.split('/')
  const taken = new Set((existing || []).filter((l) => l.repo !== repo).map((l) => l.folder))
  return taken.has(name) ? `${owner}-${name}` : name
}

/**
 * Which downloaded catalog patterns to delete when a new catalog arrives:
 * changed upstream (re-download lazily) or no longer in the release. Files the
 * user added themselves are never in the index, so they're never touched.
 */
function planPatternSync(downloadedIndex, newFiles) {
  const next = new Map((newFiles || []).map((f) => [f.path, f.sha]))
  const remove = []
  const keep = {}
  for (const [path, sha] of Object.entries(downloadedIndex || {})) {
    if (next.has(path) && next.get(path) === sha) keep[path] = sha
    else remove.push(path)
  }
  return { remove, keep }
}

function normalizeBoardUrl(input) {
  const trimmed = String(input || '').trim()
  if (!trimmed) return ''
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  return withProto.replace(/\/+$/, '')
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength
  }
  return unescape(encodeURIComponent(str)).length
}

function formatPatternLabel(filePath) {
  if (!filePath) return 'No pattern'
  const base = String(filePath)
    .replace(/^\/sd\/patterns\//, '')
    .replace(/^\/patterns\//, '')
    .replace(/^\/localfs\//, '')
    .split('/')
    .pop()
  return (base || 'Unknown').replace(PATTERN_EXT_RE, '')
}

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return ''
  }
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    return `${hrs}h ${mins % 60}m`
  }
  if (mins > 0) return `${mins}m ${secs}s`
  return `${secs}s`
}

/**
 * SD-less tables play everything from the LittleFS slot, so status only says
 * "current.thr". Swap in the library pattern we last copied there, if known.
 */
function resolveSlotFile(file, slotPattern) {
  if (!file || !slotPattern) return file
  const clean = String(file).replace(/^\/+/, '').replace(/^localfs\//, '')
  return clean === LITTLEFS_SLOT.slice(1) ? slotPattern : file
}

function buildWidgetViewModel(status, fallbackName, slotPattern) {
  if (!status) {
    return {
      title: fallbackName || 'Dune Weaver',
      stateLabel: 'Offline',
      stateColor: '#ef4444',
      patternLabel: 'Unable to reach table',
      progressPct: null,
      etaLabel: '',
    }
  }

  const title = status.hostname || fallbackName || 'Dune Weaver'
  const lower = String(status.state || 'Idle').toLowerCase()
  const isClearing = Boolean(status.playlist && status.playlist.clearing)
  const isRunning = Boolean(status.running) || lower === 'run'
  const isPaused = lower === 'hold' || lower.startsWith('hold:')

  let stateLabel = 'Idle'
  let stateColor = '#a1a1aa'
  if (lower === 'alarm') {
    stateLabel = 'Alarm'
    stateColor = '#ef4444'
  } else if (lower === 'home') {
    stateLabel = 'Homing'
    stateColor = '#38bdf8'
  } else if (isPaused) {
    stateLabel = 'Paused'
    stateColor = '#f59e0b'
  } else if (isClearing) {
    stateLabel = 'Clearing'
    stateColor = '#f59e0b'
  } else if (isRunning) {
    stateLabel = 'Drawing'
    stateColor = '#22c55e'
  }

  const progress =
    typeof status.progress === 'number' && status.progress >= 0
      ? Math.min(1, status.progress)
      : null
  const progressPct = progress !== null ? Math.round(progress * 100) : null

  // POLLING.md: only show an ETA while actually running and past 3 %.
  let etaLabel = ''
  if (
    lower === 'run' &&
    progress !== null &&
    progress >= 0.03 &&
    typeof status.elapsed === 'number' &&
    status.elapsed > 0
  ) {
    const rem = Math.round((status.elapsed * (1 - progress)) / progress)
    const dur = formatDuration(rem)
    etaLabel = dur ? `${dur} left` : ''
  }

  const patternSource =
    resolveSlotFile(status.file, slotPattern) || (status.playlist && status.playlist.last) || ''

  return {
    title,
    stateLabel,
    stateColor,
    patternLabel: patternSource ? formatPatternLabel(patternSource) : 'Ready',
    progressPct,
    etaLabel,
  }
}

/**
 * Parse Shortcuts input (plain text or a Dictionary/JSON) into an action.
 *
 * Text forms: "pause", "resume", "stop", "home", "skip", "center", "perimeter",
 * "status", "patterns", "playlists", "setup", "lights on", "lights off",
 * "run: <pattern>", "playlist: <name>", "led: <effect>", "speed: <mm/min>".
 */
function parseShortcutAction(rawInput) {
  if (rawInput === undefined || rawInput === null || rawInput === '') {
    return { action: 'status' }
  }

  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{')) {
      try {
        return parseShortcutAction(JSON.parse(trimmed))
      } catch {
        // fall through: treat as text
      }
    }
    const m = /^([a-z_ ]+?)\s*:\s*(.*)$/i.exec(trimmed)
    if (m) {
      const verb = m[1].trim().toLowerCase()
      const value = m[2].trim()
      if (verb === 'run' || verb === 'play') return { action: 'run', pattern: value, clear: 'none' }
      if (verb === 'playlist') return { action: 'playlist', playlist: value }
      if (verb === 'led' || verb === 'lights' || verb === 'effect') {
        return { action: 'led', effect: value }
      }
      if (verb === 'brightness') return { action: 'led', brightness: Number(value) }
      if (verb === 'speed') return { action: 'speed', speed: Number(value) }
    }
    const lower = trimmed.toLowerCase().replace(/\s+/g, ' ')
    if (lower === 'lights on' || lower === 'led on') return { action: 'lights_on' }
    if (lower === 'lights off' || lower === 'led off') return { action: 'lights_off' }
    if (lower === 'next') return { action: 'skip' }
    return { action: lower }
  }

  if (typeof rawInput === 'object') {
    const action = String(rawInput.action || 'status').toLowerCase()
    return {
      action: action === 'next' ? 'skip' : action,
      pattern: rawInput.pattern ? String(rawInput.pattern) : undefined,
      playlist: rawInput.playlist ? String(rawInput.playlist) : undefined,
      clear: rawInput.clear ? String(rawInput.clear) : 'none',
      effect: rawInput.effect ? String(rawInput.effect) : undefined,
      brightness: rawInput.brightness !== undefined ? Number(rawInput.brightness) : undefined,
      speed: rawInput.speed !== undefined ? Number(rawInput.speed) : undefined,
    }
  }

  return { action: 'status' }
}

/**
 * Find a pattern in a list of { path, name } entries from a spoken/typed query:
 * exact path, then exact name, then a unique substring match (case-insensitive).
 */
function resolvePatternQuery(query, entries) {
  const q = String(query || '').trim().replace(/^\/+/, '').toLowerCase()
  if (!q || !entries || !entries.length) return null
  const qNoExt = q.replace(PATTERN_EXT_RE, '')
  const byPath = entries.find((e) => e.path.toLowerCase() === q)
  if (byPath) return byPath
  const byName = entries.filter((e) => e.name.toLowerCase() === qNoExt)
  if (byName.length >= 1) return byName[0]
  // Spoken names have spaces where files have "-" or "_" ("angry cat" = angry-cat.thr).
  const key = (str) => str.toLowerCase().replace(/[-_\s]+/g, ' ').trim()
  const qKey = key(qNoExt)
  const byKey = entries.filter((e) => key(e.name) === qKey)
  if (byKey.length >= 1) return byKey[0]
  const partial = entries.filter((e) => key(e.name).includes(qKey))
  return partial.length === 1 ? partial[0] : null
}

function buildQuery(params) {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&')
}

function parseJsonBody(res) {
  try {
    return JSON.parse(res.body)
  } catch {
    return null
  }
}

/**
 * Execute a Shortcuts / Siri action. Transport and storage are injected so the
 * same code runs inside Scriptable and in unit tests.
 *
 * deps: { boardUrl, httpRequest, listLocalPatterns?, uploadAndRunLocalPattern?,
 *         loadConfig?, saveConfig? }
 */
async function executeShortcutAction(rawInput, deps) {
  const parsed = parseShortcutAction(rawInput)
  const { boardUrl, httpRequest } = deps

  const get = (pathAndQuery, timeoutMs) =>
    httpRequest({ url: `${boardUrl}${pathAndQuery}`, method: 'GET', timeoutMs: timeoutMs || 6000 })
  const cmd = (plain) => get(`/command?plain=${encodeURIComponent(plain)}`)
  const ensureOk = (res, what) => {
    if (res.status === 409) throw new Error(`${what}: the table is busy (${res.body || 'HTTP 409'})`)
    if (res.status === 503) throw new Error(`${what}: the table is low on memory, try again shortly`)
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`${what} failed (HTTP ${res.status}${res.body ? `: ${res.body}` : ''})`)
    }
    return res
  }
  const fetchStatus = async () => {
    const res = await get('/sand_status')
    return res.status >= 200 && res.status < 300 ? parseJsonBody(res) : null
  }

  switch (parsed.action) {
    case 'pause':
      ensureOk(await get('/sand_pause'), 'Pause')
      return 'Paused the sand table.'

    case 'resume':
      ensureOk(await get('/sand_resume'), 'Resume')
      return 'Resumed the sand table.'

    case 'stop':
      ensureOk(await get('/sand_stop'), 'Stop')
      return 'Stopped the sand table.'

    case 'home':
      ensureOk(await get('/sand_home'), 'Home')
      return 'Homing the sand table.'

    case 'skip':
      // The firmware has $Playlist/Skip (no $Playlist/Next).
      ensureOk(await cmd('$Playlist/Skip'), 'Skip')
      return 'Skipping to the next pattern.'

    case 'center':
      ensureOk(await get('/sand_goto?rho=0'), 'Move to center')
      return 'Moving the ball to the center.'

    case 'perimeter':
    case 'edge':
      ensureOk(await get('/sand_goto?rho=1'), 'Move to perimeter')
      return 'Moving the ball to the perimeter.'

    case 'lights_off': {
      const status = await fetchStatus()
      const current = status && status.led && status.led.effect
      if (current && current !== 'off' && deps.loadConfig && deps.saveConfig) {
        deps.saveConfig({ ...deps.loadConfig(), lastLedEffect: current })
      }
      ensureOk(await get('/sand_led?effect=off'), 'Lights off')
      return 'Turned off the sand table lights.'
    }

    case 'lights_on': {
      const remembered = deps.loadConfig ? deps.loadConfig().lastLedEffect : undefined
      const effect = remembered && remembered !== 'off' ? remembered : 'static'
      ensureOk(await get(`/sand_led?${buildQuery({ effect })}`), 'Lights on')
      return `Turned on the sand table lights (${effect}).`
    }

    case 'led': {
      // /sand_led applies live (even mid-pattern); $LED/* are idle-gated.
      const params = {}
      if (parsed.effect) params.effect = parsed.effect
      if (parsed.brightness !== undefined && Number.isFinite(parsed.brightness)) {
        params.brightness = Math.max(0, Math.min(255, Math.round(parsed.brightness)))
      }
      const query = buildQuery(params)
      if (!query) return 'No light settings were provided.'
      ensureOk(await get(`/sand_led?${query}`), 'Lights')
      const parts = Object.keys(params).map((k) => `${k} ${params[k]}`)
      return `Updated the sand table lights (${parts.join(', ')}).`
    }

    case 'speed': {
      if (parsed.speed === undefined || !Number.isFinite(parsed.speed) || parsed.speed <= 0) {
        return 'No speed value was provided.'
      }
      // /sand_feed works mid-pattern; $THR/Feed is idle-gated.
      const mm = Math.min(100000, Math.round(parsed.speed))
      ensureOk(await get(`/sand_feed?mm=${mm}`), 'Speed')
      return `Set the sand table speed to ${mm}.`
    }

    case 'playlist': {
      if (!parsed.playlist) return 'No playlist was specified.'
      const name = parsed.playlist.replace(/\.txt$/i, '')
      ensureOk(await cmd(`$Playlist/Run=${name}`), 'Start playlist')
      return `Started the ${name} playlist.`
    }

    case 'playlists': {
      const res = ensureOk(await get('/sand_playlists'), 'List playlists')
      const list = parseJsonBody(res) || []
      const names = list.map((p) => String(p).split('/').pop().replace(/\.txt$/i, ''))
      return names.length ? names.join('\n') : 'No playlists found.'
    }

    case 'patterns': {
      const status = await fetchStatus()
      if (status && status.sd_ok === true) {
        const res = ensureOk(await get('/sand_patterns', 15000), 'List patterns')
        const list = parseJsonBody(res) || []
        return list.length ? list.map(formatPatternLabel).join('\n') : 'No patterns found.'
      }
      const local = deps.listLocalPatterns ? await deps.listLocalPatterns() : []
      return local.length ? local.map((e) => e.name).join('\n') : 'No patterns found.'
    }

    case 'run': {
      if (!parsed.pattern) return 'No pattern was specified.'
      const status = await fetchStatus()
      if (!status) return 'The sand table is currently unreachable.'

      if (status.sd_ok === true) {
        let rel = parsed.pattern.replace(/^\/+/, '').replace(/^patterns\//, '')
        if (!PATTERN_EXT_RE.test(rel)) rel += '.thr'
        const clearSuffix = parsed.clear && parsed.clear !== 'none' ? ` clear=${parsed.clear}` : ''
        ensureOk(await cmd(`$Sand/Run=/patterns/${rel}${clearSuffix}`), 'Start pattern')
        return `Started ${formatPatternLabel(rel)}.`
      }

      if (!deps.listLocalPatterns || !deps.uploadAndRunLocalPattern) {
        return 'This table has no SD card, and the iPhone pattern library is unavailable here.'
      }
      const match = resolvePatternQuery(parsed.pattern, await deps.listLocalPatterns())
      if (!match) return `Couldn't find a pattern called "${parsed.pattern}" in the iPhone library.`
      await deps.uploadAndRunLocalPattern(match.path)
      return `Started ${match.name}.`
    }

    case 'status':
    default: {
      const status = await fetchStatus()
      if (!status) return 'The sand table is currently unreachable.'
      const slot = deps.loadConfig ? deps.loadConfig().slotPattern : null
      const vm = buildWidgetViewModel(status, 'Dune Weaver', slot)
      const pctText = vm.progressPct !== null && vm.stateLabel !== 'Idle' ? ` (${vm.progressPct}%)` : ''
      const etaText = vm.etaLabel ? `, ${vm.etaLabel}` : ''
      if (vm.stateLabel === 'Idle') return `${vm.title} is idle.`
      return `${vm.title} is ${vm.stateLabel.toLowerCase()}: ${vm.patternLabel}${pctText}${etaText}.`
    }
  }
}

/**
 * JavaScript injected at the top of the UI's <head>. It installs
 * window.__SCRIPTABLE_BRIDGE__ (contract: frontend/src/lib/directBoard/types.ts)
 * backed by a long-poll: Scriptable calls
 *   evaluateJavaScript('…__DW_BRIDGE_WAIT__(completion)', true)
 * which completes with the queued calls as JSON as soon as there are any (or
 * with "[]" after an idle period). Scriptable runs them one at a time and
 * answers each with __DW_BRIDGE_RESOLVE__. Only one evaluateJavaScript is ever
 * in flight, and calls queued while others run are picked up by the next wait.
 */
function buildWebViewBridgeShim(boardUrl, idleReleaseMs, callTimeoutMs) {
  const safeUrl = JSON.stringify(boardUrl)
  const releaseMs = Number(idleReleaseMs) > 0 ? Number(idleReleaseMs) : BRIDGE_IDLE_RELEASE_MS
  const timeoutMs = Number(callTimeoutMs) > 0 ? Number(callTimeoutMs) : BRIDGE_CALL_TIMEOUT_MS
  return `
(function() {
  if (window.__SCRIPTABLE_BRIDGE__) return;
  window.__DUNE_WEAVER_DIRECT_MODE__ = true;
  // Scriptable's web view lacks some console methods (console.debug): calling
  // one throws and breaks whatever called it. Fill the gaps with no-ops.
  (function() {
    var c = window.console = window.console || {};
    var base = typeof c.log === 'function' ? c.log : function() {};
    ['log', 'debug', 'info', 'warn', 'error', 'trace', 'table', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeEnd'].forEach(function(name) {
      if (typeof c[name] !== 'function') c[name] = base;
    });
  })();
  var nextId = 1;
  var pending = {};
  var queue = [];
  var waiter = null;
  var waiterTimer = null;

  function release(payload) {
    var done = waiter;
    waiter = null;
    if (waiterTimer) { clearTimeout(waiterTimer); waiterTimer = null; }
    if (done) done(payload);
  }

  function flush() {
    if (waiter && queue.length) release(JSON.stringify(queue.splice(0, queue.length)));
  }

  function invoke(method, args) {
    return new Promise(function(resolve, reject) {
      var id = nextId++;
      var timer = method === 'log' ? null : setTimeout(function() {
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('The Dune Weaver app did not answer (' + method + ')'));
        log('timeout: ' + method + ' #' + id);
      }, ${timeoutMs});
      pending[id] = { resolve: resolve, reject: reject, timer: timer, buf: '' };
      queue.push({ id: id, method: method, args: args });
      flush();
    });
  }

  // Page-side problems go to the app's diagnostics log (Copy diagnostics).
  var logged = 0;
  function log(msg) {
    if (logged++ > 40) return;
    invoke('log', [String(msg).slice(0, 500)]).catch(function() {});
  }
  window.addEventListener('error', function(e) { log('error: ' + (e && e.message)); });
  window.addEventListener('unhandledrejection', function(e) {
    var r = e && e.reason;
    log('unhandled: ' + ((r && r.message) || r));
  });

  window.__DW_BRIDGE_WAIT__ = function(done) {
    if (waiter) release('[]');
    waiter = done;
    waiterTimer = setTimeout(function() { release('[]'); }, ${releaseMs});
    flush();
  };

  // Large replies arrive as pieces of the JSON text; the last one resolves.
  window.__DW_BRIDGE_CHUNK__ = function(id, part, last) {
    var entry = pending[id];
    if (!entry) return;
    entry.buf += part;
    if (last) window.__DW_BRIDGE_RESOLVE__(id, entry.buf, null);
  };

  window.__DW_BRIDGE_RESOLVE__ = function(id, encodedResult, errorMessage) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    if (entry.timer) clearTimeout(entry.timer);
    if (errorMessage) {
      entry.reject(new Error(errorMessage));
      return;
    }
    if (encodedResult === null || encodedResult === undefined) {
      entry.resolve(undefined);
      return;
    }
    try {
      entry.resolve(JSON.parse(encodedResult));
    } catch (e) {
      entry.resolve(encodedResult);
    }
  };

  window.__SCRIPTABLE_BRIDGE__ = {
    boardUrl: ${safeUrl},
    httpRequest: function(req) { return invoke('httpRequest', [req]); },
    uploadFile: function(url, filename, content, fieldName) {
      return invoke('uploadFile', [url, filename, content, fieldName]);
    },
    listLocalPatterns: function() { return invoke('listLocalPatterns', []); },
    readLocalPattern: function(path) { return invoke('readLocalPattern', [path]); },
    writeLocalPattern: function(path, content) { return invoke('writeLocalPattern', [path, content]); },
    deleteLocalPattern: function(path) { return invoke('deleteLocalPattern', [path]); },
    getSlotPattern: function() { return invoke('getSlotPattern', []); },
    setSlotPattern: function(path) { return invoke('setSlotPattern', [path]); }
  };
})();
`
}

/** Insert the bridge shim as the first element of <head> (before the app bundle). */
function injectBridgeShim(html, shimJs) {
  const tag = `<script>${shimJs.replace(/<\/script/gi, '<\\/script')}</script>`
  const headMatch = /<head[^>]*>/i.exec(html)
  if (!headMatch) return `${tag}\n${html}`
  const at = headMatch.index + headMatch[0].length
  return `${html.slice(0, at)}\n${tag}${html.slice(at)}`
}

/**
 * JS for one bridge answer as one or more evaluateJavaScript calls: small
 * replies in one, large ones (e.g. a long pattern list) in pieces.
 */
function buildBridgeReplyJs(id, result, error, chunkChars) {
  if ((error !== undefined && error !== null) || result === undefined) {
    return [buildBridgeResolveJs(id, result, error)]
  }
  const size = Number(chunkChars) > 0 ? Number(chunkChars) : BRIDGE_CHUNK_CHARS
  const encoded = JSON.stringify(result)
  if (encoded.length <= size) return [buildBridgeResolveJs(id, result)]
  const idJs = JSON.stringify(Number(id))
  const out = []
  for (let i = 0; i < encoded.length; i += size) {
    const last = i + size >= encoded.length
    out.push(`window.__DW_BRIDGE_CHUNK__(${idJs}, ${JSON.stringify(encoded.slice(i, i + size))}, ${last})`)
  }
  return out
}

/** JS for one bridge answer, safe to pass to WebView.evaluateJavaScript. */
function buildBridgeResolveJs(id, result, error) {
  const idJs = JSON.stringify(Number(id))
  if (error !== undefined && error !== null) {
    const msg = JSON.stringify(String((error && error.message) || error || 'Bridge error'))
    return `window.__DW_BRIDGE_RESOLVE__(${idJs}, null, ${msg})`
  }
  const encoded = result === undefined ? 'null' : JSON.stringify(JSON.stringify(result))
  return `window.__DW_BRIDGE_RESOLVE__(${idJs}, ${encoded}, null)`
}

const BRIDGE_WAIT_JS =
  "if (window.__DW_BRIDGE_WAIT__) { window.__DW_BRIDGE_WAIT__(completion) } else { completion('[]') }"

// =============================================================================
// Scriptable runtime (only runs inside the iOS Scriptable app)
// =============================================================================

/**
 * True only when Shortcuts/Siri actually passed a parameter. Scriptable sets
 * args.shortcutParameter to null (not undefined) when the script is simply run
 * in the app, so a plain `!== undefined` check sent a normal launch down the
 * silent Siri path.
 */
/** Link that runs the script and goes straight into the app (for a Home Screen shortcut). */
function homeScreenRunUrl(scriptName) {
  return `scriptable:///run/${encodeURIComponent(scriptName)}?open=1`
}

function hasShortcutInput(a) {
  return Boolean(a) && a.shortcutParameter !== undefined && a.shortcutParameter !== null
}

/** iCloud Drive when Scriptable has it, otherwise the on-device Scriptable folder. */
function pickFileManager() {
  try {
    const icloud = FileManager.iCloud()
    icloud.documentsDirectory()
    return icloud
  } catch {
    return FileManager.local()
  }
}

async function runInScriptable() {
  const fm = pickFileManager()
  const rootDir = fm.joinPath(fm.documentsDirectory(), APP_DIR_NAME)
  const uiDir = fm.joinPath(rootDir, UI_DIR_NAME)
  const patternsDir = fm.joinPath(rootDir, PATTERNS_DIR_NAME)
  const configPath = fm.joinPath(rootDir, CONFIG_FILE)

  for (const dir of [rootDir, uiDir, patternsDir]) {
    if (!fm.fileExists(dir)) fm.createDirectory(dir, true)
  }

  async function ensureDownloaded(path) {
    if (fm.fileExists(path) && !fm.isFileDownloaded(path)) {
      await fm.downloadFileFromiCloud(path)
    }
  }

  function loadConfig() {
    if (!fm.fileExists(configPath)) return {}
    try {
      return JSON.parse(fm.readString(configPath)) || {}
    } catch {
      return {}
    }
  }

  function saveConfig(next) {
    fm.writeString(configPath, JSON.stringify(next, null, 2))
  }

  const sleep = (ms) => new Promise((resolve) => Timer.schedule(ms, false, resolve))

  async function nativeHttpRequest(req) {
    const r = new Request(req.url)
    r.method = (req.method || 'GET').toUpperCase()
    r.timeoutInterval = Math.max(3, Math.ceil((req.timeoutMs || 10000) / 1000))
    if (req.headers) r.headers = req.headers
    if (req.body !== undefined && req.body !== null && r.method !== 'GET') {
      r.body = req.body
    }
    const body = await r.loadString()
    const res = r.response || {}
    const headers = {}
    const rawHeaders = res.headers || {}
    for (const k of Object.keys(rawHeaders)) {
      headers[k.toLowerCase()] = String(rawHeaders[k])
    }
    return { status: res.statusCode || 0, headers, body: body || '' }
  }

  /**
   * Multipart upload in the firmware's shape: the part filename is the full
   * destination path, plus a "<path>S" size field (API.md "Upload").
   */
  async function nativeUploadFile(url, filename, content) {
    const r = new Request(url)
    r.method = 'POST'
    r.timeoutInterval = 60
    r.addParameterToMultipart(`${filename}S`, String(utf8ByteLength(content)))
    r.addFileDataToMultipart(Data.fromString(content), 'text/plain', filename, filename)
    const body = await r.loadString()
    const res = r.response || {}
    return { status: res.statusCode || 0, headers: {}, body: body || '' }
  }

  function readJsonFile(name, fallback) {
    const path = fm.joinPath(rootDir, name)
    if (!fm.fileExists(path)) return fallback
    try {
      return JSON.parse(fm.readString(path)) || fallback
    } catch {
      return fallback
    }
  }

  function writeJsonFile(name, value) {
    fm.writeString(fm.joinPath(rootDir, name), JSON.stringify(value))
  }

  /** The installed release's pattern catalog: { baseUrl, files: [{ path, size, sha }] }. */
  const loadCatalog = () => readJsonFile(CATALOG_FILE, { baseUrl: '', files: [] })
  const loadPatternIndex = () => readJsonFile(PATTERN_INDEX_FILE, {})
  /** Extra GitHub libraries the person added (see buildLibraryCatalog). */
  const loadLibraries = () => {
    const libs = readJsonFile(LIBRARIES_FILE, [])
    return Array.isArray(libs) ? libs : []
  }
  const libraryFiles = (libs) => (libs || loadLibraries()).flatMap((l) => l.files || [])

  /** Every downloadable pattern: the release's, then each added library's. */
  function catalogEntries() {
    const release = loadCatalog()
    const entries = (release.files || []).map((f) => ({ ...f, url: rawPatternUrl(release.baseUrl, f.path) }))
    for (const lib of loadLibraries()) {
      for (const f of lib.files || []) {
        entries.push({ path: f.path, size: f.size, sha: f.sha, url: rawPatternUrl(lib.baseUrl, f.rel) })
      }
    }
    return entries
  }

  /** Every pattern file on the phone (yours and downloaded ones). */
  async function listPatternFiles(dirPath, prefix) {
    const dir = dirPath || patternsDir
    const entries = []
    if (!fm.fileExists(dir)) return entries
    for (const item of fm.listContents(dir)) {
      if (item.startsWith('.')) continue
      const fullPath = fm.joinPath(dir, item)
      const relPath = prefix ? `${prefix}/${item}` : item
      if (fm.isDirectory(fullPath)) {
        entries.push(...(await listPatternFiles(fullPath, relPath)))
      } else if (PATTERN_EXT_RE.test(item)) {
        const modDate = fm.modificationDate(fullPath)
        entries.push({
          path: relPath,
          name: item.replace(PATTERN_EXT_RE, ''),
          category: patternCategory(relPath),
          size: Math.round(fm.fileSize(fullPath) * 1024), // fileSize() is in KB
          date_modified: modDate ? Math.floor(modDate.getTime() / 1000) : 0,
        })
      }
    }
    return entries
  }

  /** The library the UI and Siri see: phone files + not-yet-downloaded catalog patterns. */
  async function listLocalPatterns() {
    return mergePatternLists(await listPatternFiles(), catalogEntries())
  }

  function localPatternPath(relPath) {
    const clean = String(relPath || '').replace(/^\/+/, '')
    if (!clean || clean.split('/').some((part) => part === '..')) {
      throw new Error(`Invalid pattern path: ${relPath}`)
    }
    return fm.joinPath(patternsDir, clean)
  }

  /** Download one catalog pattern (see catalogEntries) into patterns/ and record its version. */
  async function downloadCatalogPattern(file) {
    const r = new Request(file.url)
    r.timeoutInterval = 60
    const content = await r.loadString()
    const status = (r.response && r.response.statusCode) || 0
    if (status !== 200) throw new Error(`Couldn't download ${file.path} (HTTP ${status})`)
    if (file.size && utf8ByteLength(content) !== file.size) {
      throw new Error(`Download of ${file.path} was incomplete; try again.`)
    }
    await writeLocalPattern(file.path, content)
    const index = loadPatternIndex()
    index[file.path] = file.sha || ''
    writeJsonFile(PATTERN_INDEX_FILE, index)
    return content
  }

  async function readLocalPattern(relPath) {
    const fullPath = localPatternPath(relPath)
    if (fm.fileExists(fullPath)) {
      await ensureDownloaded(fullPath)
      return fm.readString(fullPath)
    }
    const clean = String(relPath).replace(/^\/+/, '')
    const file = catalogEntries().find((f) => f.path === clean)
    if (!file) throw new Error(`Pattern not found: ${relPath}`)
    return downloadCatalogPattern(file)
  }

  async function writeLocalPattern(relPath, content) {
    const fullPath = localPatternPath(relPath)
    const parent = fullPath.substring(0, fullPath.lastIndexOf('/'))
    if (!fm.fileExists(parent)) fm.createDirectory(parent, true)
    fm.writeString(fullPath, content)
  }

  async function deleteLocalPattern(relPath) {
    const fullPath = localPatternPath(relPath)
    if (fm.fileExists(fullPath)) fm.remove(fullPath)
    const index = loadPatternIndex()
    const clean = String(relPath).replace(/^\/+/, '')
    if (clean in index) {
      delete index[clean]
      writeJsonFile(PATTERN_INDEX_FILE, index)
    }
  }

  /** SD-less flow used by Siri/Shortcuts: stop -> wait Idle -> upload slot -> run. */
  async function uploadAndRunLocalPattern(boardUrl, relPath) {
    const content = await readLocalPattern(relPath)
    if (utf8ByteLength(content) > LITTLEFS_MAX_BYTES) {
      throw new Error(
        `"${formatPatternLabel(relPath)}" is larger than 90 KB. Play it from the Dune Weaver app, which simplifies big patterns to fit.`
      )
    }
    await nativeHttpRequest({ url: `${boardUrl}/sand_stop`, method: 'GET', timeoutMs: 5000 })
    const deadline = Date.now() + 15000
    for (;;) {
      const res = await nativeHttpRequest({ url: `${boardUrl}/sand_status`, method: 'GET', timeoutMs: 5000 })
      const st = res.status === 200 ? parseJsonBody(res) : null
      const state = String((st && st.state) || '').toLowerCase()
      if (st && (state === 'idle' || state === 'alarm') && !st.running) break
      if (Date.now() > deadline) throw new Error('The table did not stop in time; try again.')
      await sleep(500)
    }
    const up = await nativeUploadFile(`${boardUrl}/files`, LITTLEFS_SLOT, content)
    if (up.status === 409) throw new Error('The table is still running; try again in a moment.')
    if (up.status < 200 || up.status >= 300) throw new Error(`Upload failed (HTTP ${up.status})`)
    setSlotPattern(relPath)
    const run = await nativeHttpRequest({
      url: `${boardUrl}/command?plain=${encodeURIComponent(`$LocalFS/Run=${LITTLEFS_SLOT.slice(1)}`)}`,
      method: 'GET',
      timeoutMs: 6000,
    })
    if (run.status < 200 || run.status >= 300) throw new Error(`Start failed (HTTP ${run.status})`)
  }

  /** Remember which library pattern sits in the LittleFS slot (for names/previews). */
  function getSlotPattern() {
    return loadConfig().slotPattern || null
  }

  function setSlotPattern(relPath) {
    const next = loadConfig()
    next.slotPattern = relPath ? String(relPath).replace(/^\/+/, '') : null
    saveConfig(next)
  }

  async function probeStatus(boardUrl) {
    try {
      const res = await nativeHttpRequest({ url: `${boardUrl}/sand_status`, method: 'GET', timeoutMs: 5000 })
      return res.status === 200 ? parseJsonBody(res) : null
    } catch {
      return null
    }
  }

  function rememberBoard(cfgIn, status) {
    const next = { ...cfgIn }
    if (status) {
      if (status.hostname) next.hostname = status.hostname
      if (status.mac) next.mac = status.mac
      next.sdOk = status.sd_ok === true
    }
    return next
  }

  async function promptForBoardUrl(existingUrl, message) {
    const alert = new Alert()
    alert.title = 'Connect to your sand table'
    alert.message =
      message ||
      'Enter the table address, e.g. duneweaver.local or 192.168.1.50. If the name does not work, use the IP address shown in your router.'
    alert.addTextField(DEFAULT_BOARD_URL, existingUrl || DEFAULT_BOARD_URL)
    alert.addAction('Connect')
    alert.addCancelAction('Cancel')
    const idx = await alert.presentAlert()
    if (idx === -1) return null
    return normalizeBoardUrl(alert.textFieldValue(0))
  }

  /** Ask for an address until the table answers (or the user gives up). */
  async function setupBoard(existingUrl) {
    let url = existingUrl
    let message
    for (;;) {
      url = await promptForBoardUrl(url, message)
      if (!url) return null
      const status = await probeStatus(url)
      if (status) {
        const next = rememberBoard({ ...loadConfig(), boardUrl: url }, status)
        saveConfig(next)
        return next
      }
      const retry = new Alert()
      retry.title = 'No answer from the table'
      retry.message = `${url} did not respond. Check the table is on and on the same Wi-Fi, and that Scriptable is allowed Local Network access (Settings > Privacy > Local Network).`
      retry.addAction('Try another address')
      retry.addAction('Save anyway')
      retry.addCancelAction('Cancel')
      const choice = await retry.presentAlert()
      if (choice === 1) {
        const next = { ...loadConfig(), boardUrl: url }
        saveConfig(next)
        return next
      }
      if (choice === -1) return null
      message = undefined
    }
  }

  let cfg = loadConfig()

  const indexHtmlPath = fm.joinPath(uiDir, 'index.html')
  const restartUrl = () => `${URLScheme.forRunningScript()}?open=1`

  async function downloadText(url, expectedBytes, timeoutSec) {
    const r = new Request(url)
    r.timeoutInterval = timeoutSec || 120
    const text = await r.loadString()
    const status = (r.response && r.response.statusCode) || 0
    if (status !== 200) throw new Error(`Download failed (HTTP ${status}): ${url.split('/').pop()}`)
    if (expectedBytes && utf8ByteLength(text) !== expectedBytes) {
      throw new Error(`Download of ${url.split('/').pop()} was incomplete; try again.`)
    }
    return text
  }

  async function fetchManifest(timeoutMs) {
    const url = cfg.channelUrl || channelManifestUrl(RELEASE_REPO)
    const text = await downloadText(url, 0, Math.max(3, Math.ceil(timeoutMs / 1000)))
    return validateManifest(JSON.parse(text))
  }

  /** The FileManager that owns this script's own file (for self-update). */
  function scriptFileManager() {
    try {
      const icloud = FileManager.iCloud()
      if (module.filename.startsWith(icloud.documentsDirectory())) return icloud
    } catch {
      // iCloud Drive is off for Scriptable: the script lives on the device
    }
    return FileManager.local()
  }

  /**
   * Install a release: UI bundle, pattern catalog (stale downloads removed so
   * they re-download), and this script when the release is newer. Everything is
   * downloaded before anything is written, so a failed download changes nothing.
   */
  /**
   * Delete downloaded patterns that changed upstream or left every catalog
   * (they re-download when next opened). Your own files are never indexed.
   */
  function syncDownloadedPatterns(allFiles) {
    const plan = planPatternSync(loadPatternIndex(), allFiles)
    for (const path of plan.remove) {
      try {
        const full = localPatternPath(path)
        if (fm.fileExists(full)) fm.remove(full)
      } catch {
        // ignore a bad path in an old index
      }
    }
    writeJsonFile(PATTERN_INDEX_FILE, plan.keep)
    return plan.remove.length
  }

  async function installRelease(m) {
    const uiHtml = await downloadText(m.ui.url, m.ui.size)
    let newScript = null
    if (m.script && m.script.url && compareVersions(m.version, APP_VERSION) > 0 && module.filename) {
      newScript = await downloadText(m.script.url, m.script.size)
      if (!newScript.includes('function runInScriptable')) {
        throw new Error('The downloaded app script looks wrong; update cancelled.')
      }
    }

    fm.writeString(indexHtmlPath, uiHtml)
    // Added libraries' downloads stay; only release patterns are re-synced.
    const removed = syncDownloadedPatterns([...m.patterns.files, ...libraryFiles()])
    writeJsonFile(CATALOG_FILE, m.patterns)
    if (newScript) scriptFileManager().writeString(module.filename, newScript)

    cfg = { ...loadConfig(), installedVersion: m.version, lastUpdateCheck: Date.now() }
    delete cfg.skippedVersion
    saveConfig(cfg)
    return { scriptUpdated: Boolean(newScript), refreshedPatterns: removed }
  }

  async function installWithRetry() {
    for (;;) {
      try {
        return await installRelease(await fetchManifest(15000))
      } catch (err) {
        const a = new Alert()
        a.title = "Couldn't download Dune Weaver"
        a.message = `${(err && err.message) || err}\n\nThe first setup needs an internet connection.`
        a.addAction('Try again')
        a.addCancelAction('Cancel')
        if ((await a.presentAlert()) === -1) return null
      }
    }
  }

  async function restartAfterSelfUpdate(version) {
    const a = new Alert()
    a.title = `Updated to ${version}`
    a.message = 'Dune Weaver will restart to finish the update.'
    a.addAction('OK')
    await a.presentAlert()
    Safari.open(restartUrl())
  }

  /**
   * Check the release channel and offer an update. Automatic checks (force =
   * false) run at most every 12 h, give up quickly offline, and stay quiet.
   * Returns 'restart' when this script replaced itself.
   */
  async function maybeOfferUpdate(force) {
    if (!force && cfg.lastUpdateCheck && Date.now() - cfg.lastUpdateCheck < UPDATE_CHECK_INTERVAL_MS) {
      return 'none'
    }
    let m
    try {
      m = await fetchManifest(force ? 15000 : 5000)
    } catch (err) {
      if (force) {
        const a = new Alert()
        a.title = "Couldn't check for updates"
        a.message = String((err && err.message) || err)
        a.addCancelAction('OK')
        await a.presentAlert()
      }
      return 'none'
    }
    cfg = { ...loadConfig(), lastUpdateCheck: Date.now() }
    saveConfig(cfg)

    const current = cfg.installedVersion || APP_VERSION
    const available =
      compareVersions(m.version, current) > 0 || compareVersions(m.version, APP_VERSION) > 0
    if (!available) {
      if (force) {
        const a = new Alert()
        a.title = "You're up to date"
        a.message = `Dune Weaver ${current}`
        a.addCancelAction('OK')
        await a.presentAlert()
      }
      return 'none'
    }
    if (!force && cfg.skippedVersion === m.version) return 'none'

    const a = new Alert()
    a.title = 'Update available'
    a.message =
      `Dune Weaver ${m.version} is available (you have ${current}).` +
      (m.notes ? `\n\n${String(m.notes).slice(0, 500)}` : '')
    a.addAction('Update now')
    a.addAction('Later')
    a.addAction('Skip this version')
    const choice = await a.presentAlert()
    if (choice === 2) {
      saveConfig({ ...loadConfig(), skippedVersion: m.version })
      return 'none'
    }
    if (choice !== 0) return 'none'

    let res
    try {
      res = await installRelease(m)
    } catch (err) {
      const e = new Alert()
      e.title = 'Update failed'
      e.message = `${(err && err.message) || err}\n\nNothing was changed.`
      e.addCancelAction('OK')
      await e.presentAlert()
      return 'none'
    }
    if (res.scriptUpdated) {
      await restartAfterSelfUpdate(m.version)
      return 'restart'
    }
    return 'updated'
  }

  /** A simple progress sheet (Scriptable can't dismiss it; the user closes it when done). */
  async function showProgress(title) {
    const view = new WebView()
    await view.loadHTML(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<body style="font:17px -apple-system,sans-serif;background:#171310;color:#e7e5e4;padding:48px 24px">` +
        `<h2 style="font-weight:600">${title}</h2><p id="t" style="color:#a8a29e">Starting…</p>` +
        `<div style="background:#3f3a35;border-radius:4px;height:8px"><div id="b" style="background:#e2c89b;height:8px;width:0;border-radius:4px"></div></div></body>`
    )
    const closed = view.present(false)
    return {
      closed,
      update(text, fraction) {
        const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100)
        return view
          .evaluateJavaScript(
            `document.getElementById('t').textContent=${JSON.stringify(text)};document.getElementById('b').style.width='${pct}%'`
          )
          .catch(() => {})
      },
    }
  }

  async function downloadAllPatterns() {
    const entries = catalogEntries()
    const missing = entries.filter((f) => !fm.fileExists(localPatternPath(f.path)))
    const info = new Alert()
    if (!missing.length) {
      info.title = 'All patterns are on this iPhone'
      info.message = `${entries.length} patterns from the library are downloaded.`
      info.addCancelAction('OK')
      await info.presentAlert()
      return
    }
    const mb = (missing.reduce((n, f) => n + (f.size || 0), 0) / (1024 * 1024)).toFixed(1)
    info.title = 'Download the pattern library?'
    info.message = `${missing.length} patterns, about ${mb} MB, saved to iCloud Drive › Scriptable › ${APP_DIR_NAME} › patterns. Patterns also download on their own when you open or play them.`
    info.addAction('Download')
    info.addCancelAction('Cancel')
    if ((await info.presentAlert()) === -1) return

    const progress = await showProgress('Downloading patterns')
    let failed = 0
    for (let i = 0; i < missing.length; i++) {
      try {
        await downloadCatalogPattern(missing[i])
      } catch {
        failed++
      }
      await progress.update(`${i + 1} of ${missing.length}: ${missing[i].path.split('/').pop()}`, (i + 1) / missing.length)
    }
    await progress.update(
      failed
        ? `Done, but ${failed} failed (they'll retry when opened). You can close this.`
        : `Done: ${missing.length} patterns downloaded. You can close this.`,
      1
    )
    await progress.closed
  }

  async function githubApi(path, timeoutSec) {
    const r = new Request(`https://api.github.com/${path}`)
    r.headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'DuneWeaver-Scriptable' }
    r.timeoutInterval = timeoutSec || 60
    const text = await r.loadString()
    const status = (r.response && r.response.statusCode) || 0
    if (status === 403 || status === 429) {
      throw new Error('GitHub is limiting requests from this network right now. Try again in an hour.')
    }
    if (status === 404 || status === 422) throw new Error("GitHub couldn't find that repository, branch or folder.")
    if (status !== 200) throw new Error(`GitHub request failed (HTTP ${status}).`)
    return JSON.parse(text)
  }

  /** List a library's patterns at the branch's current commit. */
  async function fetchLibrary(spec, timeoutSec) {
    const ref = spec.ref || 'HEAD'
    const commit = await githubApi(
      `repos/${spec.repo}/commits/${ref.split('/').map(encodeURIComponent).join('/')}`,
      timeoutSec
    )
    const tree = await githubApi(`repos/${spec.repo}/git/trees/${commit.sha}?recursive=1`, timeoutSec)
    const lib = buildLibraryCatalog(spec, commit.sha, tree.tree)
    if (!lib.files.length) throw new Error(`No patterns (.thr files) found in ${spec.repo}.`)
    return lib
  }

  /** Add or replace a library; drops downloads that changed upstream. Returns { added, changed }. */
  function saveLibrary(lib) {
    const libs = loadLibraries()
    const old = libs.find((l) => l.repo === lib.repo)
    const before = new Map(((old && old.files) || []).map((f) => [f.path, f.sha]))
    const next = libs.filter((l) => l.repo !== lib.repo).concat([lib])
    writeJsonFile(LIBRARIES_FILE, next)
    syncDownloadedPatterns([...(loadCatalog().files || []), ...libraryFiles(next)])
    let added = 0
    let changed = 0
    for (const f of lib.files) {
      if (!before.has(f.path)) added++
      else if (before.get(f.path) !== f.sha) changed++
    }
    return { added, changed }
  }

  function removeLibrary(repo) {
    if (repo.toLowerCase() === DEFAULT_EXTRA_LIBRARY.repo.toLowerCase()) {
      cfg = { ...loadConfig(), defaultLibraryAdded: true } // removed on purpose: don't re-add
      saveConfig(cfg)
    }
    const lib = loadLibraries().find((l) => l.repo === repo)
    const next = loadLibraries().filter((l) => l.repo !== repo)
    writeJsonFile(LIBRARIES_FILE, next)
    syncDownloadedPatterns([...(loadCatalog().files || []), ...libraryFiles(next)])
    // Remove the folder too if nothing of yours is left in it.
    const hasFiles = (dir) =>
      fm.listContents(dir).some((item) => {
        const full = fm.joinPath(dir, item)
        return fm.isDirectory(full) ? hasFiles(full) : !item.startsWith('.')
      })
    try {
      const dir = lib && localPatternPath(lib.folder)
      if (dir && fm.fileExists(dir) && !hasFiles(dir)) fm.remove(dir)
    } catch {
      // leave the folder
    }
  }

  async function addLibrary(spec) {
    const progress = await showProgress('Pattern library')
    try {
      await progress.update(`Reading ${spec.repo} on GitHub…`, 0.3)
      const existing = loadLibraries()
      const known = existing.find((l) => l.repo.toLowerCase() === spec.repo.toLowerCase())
      const lib = await fetchLibrary({
        ...spec,
        repo: known ? known.repo : spec.repo,
        folder: known ? known.folder : libraryFolderFor(spec.repo, existing),
      })
      const { added, changed } = saveLibrary(lib)
      await progress.update(
        known
          ? `${lib.repo}: ${added} new and ${changed} changed patterns. You can close this.`
          : `Added ${lib.files.length} patterns from ${lib.repo}. They're in the "${lib.folder}" category and download when you open or play them. You can close this.`,
        1
      )
    } catch (err) {
      await progress.update(`Couldn't add ${spec.repo}: ${(err && err.message) || err}`, 1)
    }
    await progress.closed
  }

  /**
   * The community library is on by default: add it once, quietly, the first
   * time the app opens. Offline or rate-limited: try again next launch.
   * Removing it in Pattern libraries keeps it removed.
   */
  async function ensureDefaultLibrary() {
    const c = loadConfig()
    if (c.defaultLibraryAdded) return
    const libs = loadLibraries()
    const repo = DEFAULT_EXTRA_LIBRARY.repo
    if (!libs.some((l) => l.repo.toLowerCase() === repo.toLowerCase())) {
      try {
        saveLibrary(await fetchLibrary({ ...DEFAULT_EXTRA_LIBRARY, folder: libraryFolderFor(repo, libs) }, 10))
      } catch {
        return
      }
    }
    cfg = { ...loadConfig(), defaultLibraryAdded: true }
    saveConfig(cfg)
  }

  async function manageLibraries() {
    for (;;) {
      const libs = loadLibraries()
      const a = new Alert()
      a.title = 'Pattern libraries'
      a.message = libs.length
        ? `${libs.map((l) => `${l.repo}: ${l.files.length} patterns`).join('\n')}\n\nThese download when you open or play them.`
        : 'Add patterns from GitHub on top of the built-in ones. They download when you open or play them.'
      const actions = []
      const hasDefault = libs.some((l) => l.repo.toLowerCase() === DEFAULT_EXTRA_LIBRARY.repo.toLowerCase())
      if (!hasDefault) {
        a.addAction(`Add ${DEFAULT_EXTRA_LIBRARY.repo} (community patterns)`)
        actions.push(() => addLibrary(DEFAULT_EXTRA_LIBRARY))
      }
      a.addAction('Add a GitHub library…')
      actions.push(async () => {
        const ask = new Alert()
        ask.title = 'Add a GitHub library'
        ask.message = 'A repository with .thr files, e.g. owner/repo or a github.com link to a folder.'
        ask.addTextField('owner/repo or GitHub link', '')
        ask.addAction('Add')
        ask.addCancelAction('Cancel')
        if ((await ask.presentAlert()) === -1) return
        const spec = parseLibrarySpec(ask.textFieldValue(0))
        if (!spec) {
          const bad = new Alert()
          bad.title = "That isn't a GitHub repository"
          bad.message = 'Use owner/repo, like tsudonymn/sand-patterns, or paste its github.com link.'
          bad.addCancelAction('OK')
          await bad.presentAlert()
          return
        }
        await addLibrary(spec)
      })
      for (const lib of libs) {
        a.addAction(`Check ${lib.repo} for new patterns`)
        actions.push(() => addLibrary({ repo: lib.repo, ref: lib.ref, dir: lib.dir }))
      }
      for (const lib of libs) {
        a.addDestructiveAction(`Remove ${lib.repo}`)
        actions.push(async () => {
          const c = new Alert()
          c.title = `Remove ${lib.repo}?`
          c.message = 'Its patterns leave the list, and ones downloaded to this iPhone are deleted. Patterns you added yourself are kept.'
          c.addDestructiveAction('Remove')
          c.addCancelAction('Cancel')
          if ((await c.presentAlert()) === -1) return
          removeLibrary(lib.repo)
        })
      }
      a.addCancelAction('Done')
      const choice = await a.presentSheet()
      if (choice === -1 || !actions[choice]) return
      await actions[choice]()
    }
  }

  /** Copy the last session's log (written when the app closes) to paste into a bug report. */
  async function copyDiagnostics() {
    const path = fm.joinPath(rootDir, DIAGNOSTICS_FILE)
    const a = new Alert()
    if (fm.fileExists(path)) {
      await ensureDownloaded(path)
      Pasteboard.copyString(fm.readString(path))
      a.title = 'Diagnostics copied'
      a.message = 'The log from the last time Dune Weaver was open is on the clipboard. Paste it into your message.'
    } else {
      a.title = 'No diagnostics yet'
      a.message = 'Open Dune Weaver, wait for the problem, close it, then come back here.'
    }
    a.addCancelAction('OK')
    await a.presentAlert()
  }

  /**
   * A Home Screen icon that opens straight into the app: a one-action shortcut
   * ("Open URLs" with homeScreenRunUrl). Scriptable's own Add to Home Screen
   * opened this menu instead, so walk the person through Shortcuts.
   */
  async function offerHomeScreen() {
    const url = homeScreenRunUrl(Script.name())
    const a = new Alert()
    a.title = 'Add Dune Weaver to your Home Screen'
    a.message =
      'This makes an icon that opens straight into Dune Weaver and checks for updates.\n\n' +
      '1. Tap “Copy link & open Shortcuts”.\n' +
      '2. In the new shortcut, tap Add Action, search “Open URLs” and add it.\n' +
      '3. Tap URL in that action and paste.\n' +
      '4. Tap the shortcut’s name at the top › Add to Home Screen, then pick a name and icon.\n\n' +
      `The link: ${url}`
    a.addAction('Copy link & open Shortcuts')
    a.addCancelAction('Not now')
    if ((await a.presentAlert()) === -1) return false
    Pasteboard.copyString(url)
    Safari.open('shortcuts://create-shortcut')
    return true
  }

  /** First run: table address, download the app, offer a Home Screen icon. */
  async function firstRunSetup() {
    if (!cfg.boardUrl) {
      const hello = new Alert()
      hello.title = 'Welcome to Dune Weaver'
      hello.message =
        'This sets up the app on your iPhone:\n\n1. Connect to your sand table\n2. Download the app and the pattern list from GitHub (about 2 MB)\n\nYour iPhone and the table must be on the same Wi‑Fi.'
      hello.addAction('Get started')
      hello.addCancelAction('Cancel')
      if ((await hello.presentAlert()) === -1) return 'exit'
      const updated = await setupBoard('')
      if (!updated) return 'exit'
      cfg = updated
    }
    let scriptUpdated = false
    if (!fm.fileExists(indexHtmlPath) || !cfg.installedVersion) {
      const res = await installWithRetry()
      if (!res) return 'exit'
      scriptUpdated = res.scriptUpdated
    }
    if (!cfg.homeScreenOffered) {
      cfg = { ...loadConfig(), homeScreenOffered: true }
      saveConfig(cfg)
      if (await offerHomeScreen()) return 'exit'
    }
    if (scriptUpdated) {
      Safari.open(restartUrl())
      return 'exit'
    }
    return 'open'
  }

  /** Menu shown when the script is run inside Scriptable (not from the Home Screen). */
  async function showMenu() {
    for (;;) {
      const entries = catalogEntries()
      const onPhone = entries.filter((f) => fm.fileExists(localPatternPath(f.path))).length
      const a = new Alert()
      a.title = 'Dune Weaver'
      a.message =
        `Version ${cfg.installedVersion || APP_VERSION} · ${cfg.hostname || cfg.boardUrl}\n` +
        `${onPhone} of ${entries.length} library patterns on this iPhone`
      a.addAction('Open Dune Weaver')
      a.addAction('Check for updates')
      a.addAction('Download all patterns')
      a.addAction('Pattern libraries')
      a.addAction('Change table address')
      a.addAction('Add to Home Screen')
      a.addAction('Copy diagnostics')
      a.addCancelAction('Close')
      const choice = await a.presentSheet()
      if (choice === 0) return 'open'
      if (choice === 1) {
        if ((await maybeOfferUpdate(true)) === 'restart') return 'exit'
      } else if (choice === 2) {
        await downloadAllPatterns()
      } else if (choice === 3) {
        await manageLibraries()
      } else if (choice === 4) {
        const updated = await setupBoard(cfg.boardUrl)
        if (updated) cfg = updated
      } else if (choice === 5) {
        if (await offerHomeScreen()) return 'exit'
      } else if (choice === 6) {
        await copyDiagnostics()
      } else {
        return 'exit'
      }
    }
  }

  const queryParams = (args && args.queryParameters) || {}
  const shortcutInput = hasShortcutInput(args) ? args.shortcutParameter : undefined

  // --- 1. Widget -------------------------------------------------------------
  if (config.runsInWidget) {
    const status = cfg.boardUrl ? await probeStatus(cfg.boardUrl) : null
    const vm = buildWidgetViewModel(
      status,
      cfg.hostname || (cfg.boardUrl ? 'Dune Weaver' : 'Set up Dune Weaver'),
      cfg.slotPattern
    )
    Script.setWidget(buildWidget(vm, config.widgetFamily))
    Script.complete()
    return
  }

  // --- 2. Siri / Shortcuts ---------------------------------------------------
  const wantsSetup =
    queryParams.setup === '1' ||
    (typeof shortcutInput === 'string' && shortcutInput.trim().toLowerCase() === 'setup')

  if (!wantsSetup && (config.runsWithSiri || shortcutInput !== undefined)) {
    let reply
    if (!cfg.boardUrl) {
      reply = 'Dune Weaver is not set up yet. Open Dune Weaver in Scriptable once to connect to your table.'
    } else {
      try {
        reply = await executeShortcutAction(shortcutInput, {
          boardUrl: cfg.boardUrl,
          httpRequest: nativeHttpRequest,
          listLocalPatterns: () => listLocalPatterns(),
          uploadAndRunLocalPattern: (p) => uploadAndRunLocalPattern(cfg.boardUrl, p),
          loadConfig,
          saveConfig,
        })
      } catch (err) {
        reply = `Dune Weaver: ${(err && err.message) || err}`
      }
    }
    Script.setShortcutOutput(reply)
    Script.complete()
    return
  }

  // --- 3. App ------------------------------------------------------------------
  const fromHomeScreen = config.runsFromHomeScreen || queryParams.open === '1'
  const installed = Boolean(cfg.boardUrl) && fm.fileExists(indexHtmlPath)

  if (!installed) {
    if ((await firstRunSetup()) !== 'open') {
      Script.complete()
      return
    }
  } else if (wantsSetup) {
    const updated = await setupBoard(cfg.boardUrl)
    if (!updated) {
      Script.complete()
      return
    }
    cfg = updated
  } else {
    if (!fromHomeScreen && (await showMenu()) !== 'open') {
      Script.complete()
      return
    }
    // Home Screen icon or the menu's Open: check for an update (at most every 12 h).
    if ((await maybeOfferUpdate(false)) === 'restart') {
      Script.complete()
      return
    }
  }

  await ensureDefaultLibrary()
  const status = await probeStatus(cfg.boardUrl)
  if (status) {
    cfg = rememberBoard(loadConfig(), status)
    saveConfig(cfg)
  } else {
    const offline = new Alert()
    offline.title = "Can't reach the table"
    offline.message = `${cfg.boardUrl} is not answering. It may be off, on another network, or have a new IP address.`
    offline.addAction('Open anyway')
    offline.addAction('Change address')
    offline.addCancelAction('Cancel')
    const choice = await offline.presentAlert()
    if (choice === -1) {
      Script.complete()
      return
    }
    if (choice === 1) {
      const updated = await setupBoard(cfg.boardUrl)
      if (!updated) {
        Script.complete()
        return
      }
      cfg = updated
    }
  }

  if (!fm.fileExists(indexHtmlPath)) {
    const missing = new Alert()
    missing.title = 'App files missing'
    missing.message = 'Run Dune Weaver inside Scriptable and choose “Check for updates” to download them again.'
    missing.addCancelAction('OK')
    await missing.presentAlert()
    Script.complete()
    return
  }
  await ensureDownloaded(indexHtmlPath)

  const html = injectBridgeShim(fm.readString(indexHtmlPath), buildWebViewBridgeShim(cfg.boardUrl))

  const webView = new WebView()
  // Base URL = the table: the UI gets that origin for localStorage/IndexedDB
  // (settings and preview cache survive relaunches).
  await webView.loadHTML(html, `${cfg.boardUrl}/`)

  // Diagnostics: what the page asked for, how long it took, what failed.
  const diag = []
  const startedAt = Date.now()
  let diagWrittenAt = 0
  const note = (line) => {
    diag.push(`+${((Date.now() - startedAt) / 1000).toFixed(1)}s ${line}`)
    if (diag.length > 400) diag.splice(0, diag.length - 400)
  }
  const writeDiagnostics = () => {
    diagWrittenAt = Date.now()
    try {
      const catalog = loadCatalog()
      const header = [
        `Dune Weaver ${cfg.installedVersion || APP_VERSION} · ${new Date(startedAt).toISOString()}`,
        `table ${cfg.boardUrl} · ${(catalog.files || []).length} built-in + ${libraryFiles().length} library patterns`,
      ]
      fm.writeString(fm.joinPath(rootDir, DIAGNOSTICS_FILE), header.concat(diag).join('\n'))
    } catch {
      // diagnostics are best effort
    }
  }
  note('ui loaded')

  /** Send one reply to the page; never leave the page waiting on a lost reply. */
  async function sendReply(call, result, error) {
    const parts = buildBridgeReplyJs(call.id, result, error)
    for (const js of parts) {
      try {
        await webView.evaluateJavaScript(js, false)
      } catch (err) {
        note(`reply failed: ${call.method} #${call.id} (${parts.length} parts): ${(err && err.message) || err}`)
        try {
          await webView.evaluateJavaScript(buildBridgeResolveJs(call.id, undefined, 'The reply could not be delivered'), false)
        } catch {
          // page went away
        }
        return
      }
    }
  }

  async function handleBridgeCall(call) {
    const a = call.args || []
    switch (call.method) {
      case 'log':
        note(`page ${a[0]}`)
        return true
      case 'httpRequest':
        return nativeHttpRequest(a[0])
      case 'uploadFile':
        return nativeUploadFile(a[0], a[1], a[2])
      case 'listLocalPatterns':
        return listLocalPatterns()
      case 'readLocalPattern':
        return readLocalPattern(a[0])
      case 'writeLocalPattern':
        await writeLocalPattern(a[0], a[1])
        return true
      case 'deleteLocalPattern':
        await deleteLocalPattern(a[0])
        return true
      case 'getSlotPattern':
        return getSlotPattern()
      case 'setSlotPattern':
        setSlotPattern(a[0])
        return true
      default:
        throw new Error(`Unknown bridge method: ${call.method}`)
    }
  }

  let open = true
  async function pumpBridge() {
    while (open) {
      let raw
      try {
        raw = await webView.evaluateJavaScript(BRIDGE_WAIT_JS, true)
      } catch {
        await sleep(500)
        continue
      }
      let calls = []
      try {
        calls = JSON.parse(raw || '[]')
      } catch {
        calls = []
      }
      // One at a time: the ESP32 serves one request at a time anyway, and it
      // keeps a single evaluateJavaScript in flight.
      for (const call of calls) {
        const t0 = Date.now()
        let result
        let error
        try {
          result = await handleBridgeCall(call)
        } catch (err) {
          error = err
        }
        if (call.method !== 'log') {
          const what =
            call.method === 'httpRequest' && call.args && call.args[0]
              ? `GET ${String(call.args[0].url || '').replace(cfg.boardUrl, '')}`
              : `${call.method}${call.args && typeof call.args[0] === 'string' ? ` ${call.args[0]}` : ''}`
          const size = error ? '' : ` ${result === undefined ? 0 : JSON.stringify(result).length}B`
          const outcome = error
            ? `ERROR ${(error && error.message) || error}`
            : call.method === 'httpRequest'
              ? `HTTP ${result && result.status}`
              : 'ok'
          // Status polls are frequent: keep only the slow or failed ones.
          const routine = call.method === 'httpRequest' && !error && Date.now() - t0 < 2000 && /sand_status/.test(what)
          if (!routine) note(`${what} ${Date.now() - t0}ms${size} ${outcome}`)
        }
        await sendReply(call, result, error)
      }
      if (Date.now() - diagWrittenAt > 5000) writeDiagnostics()
    }
  }

  pumpBridge()
  await webView.present(true)
  open = false
  note('closed')
  writeDiagnostics()
  Script.complete()
}

/** Home Screen widget (small / medium / accessory). */
function buildWidget(vm, family) {
  const widget = new ListWidget()
  widget.url = `${URLScheme.forRunningScript()}?open=1`
  widget.refreshAfterDate = new Date(Date.now() + (vm.stateLabel === 'Drawing' ? 5 : 15) * 60 * 1000)

  if (family && family.startsWith('accessory')) {
    const line = widget.addText(
      vm.progressPct !== null && vm.stateLabel !== 'Idle'
        ? `${vm.stateLabel} ${vm.progressPct}%`
        : vm.stateLabel
    )
    line.font = Font.semiboldSystemFont(13)
    const sub = widget.addText(vm.patternLabel)
    sub.font = Font.systemFont(11)
    sub.lineLimit = 1
    return widget
  }

  widget.backgroundColor = new Color('#171310')
  widget.setPadding(14, 16, 14, 16)

  const header = widget.addStack()
  header.centerAlignContent()
  const titleText = header.addText(vm.title)
  titleText.font = Font.boldSystemFont(13)
  titleText.textColor = new Color('#f4f4f5')
  titleText.lineLimit = 1
  header.addSpacer()
  const dot = header.addText('●')
  dot.font = Font.systemFont(9)
  dot.textColor = new Color(vm.stateColor)

  widget.addSpacer(6)
  const badge = widget.addText(vm.stateLabel.toUpperCase())
  badge.font = Font.semiboldSystemFont(10)
  badge.textColor = new Color(vm.stateColor)

  widget.addSpacer(4)
  const patText = widget.addText(vm.patternLabel)
  patText.font = Font.semiboldSystemFont(family === 'medium' ? 17 : 15)
  patText.textColor = new Color('#e2c89b')
  patText.lineLimit = 2
  patText.minimumScaleFactor = 0.8

  widget.addSpacer()

  if (vm.progressPct !== null && vm.stateLabel !== 'Idle' && vm.stateLabel !== 'Offline') {
    const barWidth = family === 'medium' ? 300 : 130
    const bar = widget.addImage(drawProgressBar(vm.progressPct, barWidth, vm.stateColor))
    bar.imageSize = new Size(barWidth, 4)
    widget.addSpacer(5)
    const footer = widget.addText(vm.etaLabel ? `${vm.progressPct}% · ${vm.etaLabel}` : `${vm.progressPct}%`)
    footer.font = Font.monospacedSystemFont(10)
    footer.textColor = new Color('#a1a1aa')
  }

  return widget
}

function drawProgressBar(pct, width, color) {
  const ctx = new DrawContext()
  ctx.size = new Size(width, 4)
  ctx.opaque = false
  ctx.respectScreenScale = true
  const track = new Path()
  track.addRoundedRect(new Rect(0, 0, width, 4), 2, 2)
  ctx.addPath(track)
  ctx.setFillColor(new Color('#3f3a35'))
  ctx.fillPath()
  const filled = Math.max(4, Math.round((width * Math.max(0, Math.min(100, pct))) / 100))
  const fill = new Path()
  fill.addRoundedRect(new Rect(0, 0, filled, 4), 2, 2)
  ctx.addPath(fill)
  ctx.setFillColor(new Color(color))
  ctx.fillPath()
  return ctx.getImage()
}

// =============================================================================
// Entry point. Check for Scriptable FIRST: Scriptable defines its own global
// `module` (for importModule), so testing `module.exports` first would make the
// script silently do nothing on the phone.
// =============================================================================

const DUNE_WEAVER_EXPORTS = {
  APP_VERSION,
  RELEASE_REPO,
  resolveBuildValue,
  channelManifestUrl,
  compareVersions,
  validateManifest,
  rawPatternUrl,
  patternCategory,
  mergePatternLists,
  planPatternSync,
  parseLibrarySpec,
  buildLibraryCatalog,
  libraryFolderFor,
  DEFAULT_EXTRA_LIBRARY,
  LITTLEFS_MAX_BYTES,
  LITTLEFS_SLOT,
  BRIDGE_WAIT_JS,
  normalizeBoardUrl,
  utf8ByteLength,
  formatPatternLabel,
  formatDuration,
  buildWidgetViewModel,
  resolveSlotFile,
  parseShortcutAction,
  resolvePatternQuery,
  executeShortcutAction,
  buildWebViewBridgeShim,
  injectBridgeShim,
  buildBridgeResolveJs,
  buildBridgeReplyJs,
  runInScriptable,
  hasShortcutInput,
  homeScreenRunUrl,
}

/** Show a startup failure where the person will actually see it. */
async function reportStartupError(err) {
  const msg = `${(err && err.message) || err}`
  console.error(`Dune Weaver: ${msg}`)
  try {
    if (config.runsInWidget) {
      const w = new ListWidget()
      w.addText(`Dune Weaver: ${msg}`)
      Script.setWidget(w)
    } else if (config.runsWithSiri || hasShortcutInput(args)) {
      Script.setShortcutOutput(`Dune Weaver: ${msg}`)
    } else {
      const a = new Alert()
      a.title = "Dune Weaver couldn't start"
      a.message = msg
      a.addCancelAction('OK')
      await a.presentAlert()
    }
  } catch {
    // nothing more we can do
  }
  Script.complete()
}

if (typeof Script !== 'undefined' && typeof FileManager !== 'undefined') {
  // Top-level await: Scriptable keeps the script alive until this settles.
  await runInScriptable().catch(reportStartupError)
} else if (typeof module !== 'undefined' && module.exports) {
  module.exports = DUNE_WEAVER_EXPORTS
}
