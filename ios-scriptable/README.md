# Dune Weaver for iPhone

Control a Dune Weaver table from an iPhone with no Raspberry Pi: the full web UI,
the pattern library from GitHub, a Home Screen icon, a widget, and Siri. It runs in
**Scriptable** (free on the App Store) and talks to the table's ESP32 firmware over
its HTTP API (`dune-weaver-firmware/API.md`).

It's one file. The first run installs everything else, and it updates itself.

## Install (what you send people)

1. Install **Scriptable** from the App Store.
2. On the iPhone, open
   **https://github.com/MrSco/dune-weaver-pi/releases/download/ios-channel/DuneWeaver.scriptable**
   and choose **Open in Scriptable** (if Safari shows a download, tap it, then the share button ›
   Scriptable).
3. Run **Dune Weaver**. It asks for the table address (`duneweaver.local` or its IP),
   downloads the app and the pattern list, and offers a Home Screen icon.

Allow **Local Network** access when iOS asks: that's how it reaches the table.

That link never changes: it always serves the newest release.

## Using it

- **Home Screen icon:** **Add to Home Screen** in the menu copies the link
  `scriptable:///run/Dune%20Weaver?open=1` and opens Shortcuts: add an **Open URLs** action,
  paste the link, then the shortcut's name › **Add to Home Screen**. That icon opens straight
  into the app. (Scriptable's own Add to Home Screen opens the menu instead.)
- **Updates:** opening the app (Home Screen icon or the menu's **Open**) checks GitHub at most
  every 12 hours and asks before installing (Update now · Later · Skip this version).
  **Check for updates** in the menu checks right away.
- **Run it inside Scriptable:** a menu with **Open**, **Check for updates**, **Download all
  patterns**, **Pattern libraries**, **Change table address**, **Add to Home Screen**,
  **Copy diagnostics** (a log of the last session, for bug reports).
- **Patterns:** the library is the `patterns/` folder of the release on GitHub. Each pattern
  downloads the first time it's previewed or played and is kept in iCloud Drive › Scriptable ›
  DuneWeaver › patterns. **Download all patterns** gets the whole library for offline use. Your
  own `.thr` files go in the same folder (or use the app's upload button). An update replaces
  library patterns that changed and never touches your own.
- **More patterns:** **Pattern libraries** adds any GitHub repository of `.thr` files on top of
  the built-in ones. The community library
  [tsudonymn/sand-patterns](https://github.com/tsudonymn/sand-patterns) (782 patterns, about
  280 MB if you download them all) is added the first time the app opens (remove it there if
  you don't want it); **Add a GitHub library…** takes `owner/repo` or a github.com
  link to a folder. Its patterns show up in their own category, download when opened or played,
  and stay through app updates. **Check … for new patterns** picks up additions; **Remove**
  deletes its downloads and keeps your own files. Most community patterns are over 90 KB, so on
  tables without an SD card play them from the app (it simplifies them to fit); Siri refuses them.
- **Tables with an SD card** use the card's library instead; nothing is downloaded to the phone.
- **Widget:** add a Scriptable widget, long-press › Edit Widget › Script: **Dune Weaver**. If it
  says *Offline* while the app works, change the address to the table's IP.

### Siri and Shortcuts

In Shortcuts add **Scriptable › Run Script**, pick **Dune Weaver**, and pass text. It returns a
sentence (add **Speak Text** or **Show Result**). Name the shortcut what you'll say.

| Parameter | Does |
|---|---|
| `status` (or nothing) | "DWMP is drawing: rose (25%), 15m 0s left." |
| `pause` · `resume` · `stop` · `home` | the matching `/sand_*` route |
| `next` / `skip` | `$Playlist/Skip` |
| `center` · `perimeter` | move the ball (table must be idle) |
| `run: <name>` | play a pattern by name; SD-less tables use the phone library and download it if needed (over 90 KB: play it from the app, which simplifies it) |
| `playlist: <name>` | `$Playlist/Run=<name>` |
| `patterns` · `playlists` | one name per line, for **Choose from List** |
| `lights on` · `lights off` | off remembers the current effect; on restores it |
| `led: <effect>` · `brightness: <0-255>` | live LED change via `/sand_led` |
| `speed: <mm/min>` | live feed via `/sand_feed` |

## Releasing a new version

```sh
git tag ios-v1.0.1 && git push mrsco ios-v1.0.1
```
or run **iPhone App Release** from the Actions tab with a version and notes (the notes appear
in the in-app update prompt). `.github/workflows/ios-release.yml` then:

1. builds the single-file UI (`frontend`: `npm run build:direct`) and runs the iPhone tests,
2. runs `ios-scriptable/build-release.mjs`, which stamps the version into the script and writes
   `DuneWeaver.scriptable`, `DuneWeaver.js`, `dune-weaver-ui.html` and `dune-weaver-ios.json`
   (the manifest: asset URLs and sizes, plus every pattern's path, size and git blob sha),
3. publishes release `ios-vX.Y.Z` with those files, and
4. re-uploads the installer and manifest to the `ios-channel` release. Installed apps read
   `ios-channel/dune-weaver-ios.json` to find updates, so don't delete that release.

Both releases are created with `--latest=false`, so the Pi's own update check is unaffected.
Patterns download from `raw.githubusercontent.com/<repo>/<tag>/patterns/…`, so a release
carries the pattern library as it was at that tag.

To try a build locally: `node ios-scriptable/build-release.mjs --version 1.0.0 --out dist-ios`.

The release repo defaults to `MrSco/dune-weaver-pi`; the workflow stamps whichever repo it
runs in.

## How it works

- **App mode:** Scriptable loads the UI with `WebView.loadHTML(html, boardUrl)` (the page gets
  the table's origin, so its settings and preview cache persist) and injects
  `window.__SCRIPTABLE_BRIDGE__` (contract: `frontend/src/lib/directBoard/types.ts`). The page
  queues calls; Scriptable collects them with a long-poll (`evaluateJavaScript(…, true)`), runs
  them one at a time with its native `Request` (no CORS), and answers each one.
- **SD-less play:** stop and wait for Idle, upload the pattern to the board's one LittleFS slot
  (`POST /files` as `/current.thr`), then `$LocalFS/Run=current.thr`.
- **Files** in iCloud Drive › Scriptable › DuneWeaver: `config.json`, `ui/index.html`,
  `catalog.json`, `libraries.json` (added GitHub libraries, pinned to a commit, listed through
  the GitHub API), `patterns-index.json` (which library patterns are downloaded, by sha),
  `patterns/`.
- **Self-update:** downloads the new UI and script first, then writes them (a failed download
  changes nothing), replaces its own file (`module.filename`), and restarts.

Tests: `frontend/src/lib/directBoard/__tests__/scriptableLauncher.test.ts` and `iosRelease.test.ts`.
