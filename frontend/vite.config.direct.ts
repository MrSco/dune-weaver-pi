import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import fs from 'fs'

/**
 * Vite build configuration for Direct-to-Board mode (iOS Scriptable WebView
 * and optional SD-card static bundle).
 *
 * Emits ONE self-contained `dist-direct/index.html`: the JS and CSS are inlined
 * and the fonts become data URIs. Scriptable loads it with
 * `WebView.loadHTML(html, boardUrl)`, so there are no sibling asset files to
 * resolve (module scripts with `crossorigin` don't load reliably from file://
 * in WKWebView) and nothing is fetched from the ESP32 to show the UI.
 */

/** Strip Pi-only <head> bits that would otherwise hit the board with 404s. */
function stripPiOnlyHead(html: string): string {
  return html
    .replace(/\s*<!-- Check for custom favicon -->\s*<script>[\s\S]*?<\/script>/, '')
    .replace(/\s*<!-- Favicons[^>]*-->/, '')
    .replace(/\s*<link rel="(?:icon|apple-touch-icon|manifest)"[^>]*>/g, '')
}

/** Escape text so it can sit inside an inline <script> / <style> element. */
function escapeInline(code: string, tag: 'script' | 'style'): string {
  return code.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`)
}

function singleFileDirectBundle(): Plugin {
  return {
    name: 'dune-weaver-single-file-direct',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'pre',
      handler: stripPiOnlyHead,
    },
    generateBundle(_options, bundle) {
      const htmlAsset = bundle['index.html']
      if (!htmlAsset || htmlAsset.type !== 'asset') return
      let html = String(htmlAsset.source)

      // Fonts and other binary assets -> data URIs (woff2 only; the woff
      // fallback is dead weight on any WebKit that runs Scriptable).
      const dataUris = new Map<string, string>()
      for (const [fileName, out] of Object.entries(bundle)) {
        if (out.type !== 'asset' || fileName === 'index.html' || fileName.endsWith('.css')) continue
        const ext = path.extname(fileName).slice(1).toLowerCase()
        const mime =
          ext === 'woff2' ? 'font/woff2'
          : ext === 'svg' ? 'image/svg+xml'
          : ext === 'png' ? 'image/png'
          : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
          : ext === 'webp' ? 'image/webp'
          : null
        if (!mime) continue
        const buf = typeof out.source === 'string' ? Buffer.from(out.source) : Buffer.from(out.source)
        dataUris.set(path.basename(fileName), `data:${mime};base64,${buf.toString('base64')}`)
      }

      const inlineCssUrls = (css: string) =>
        css
          .replace(/,\s*url\((["']?)[^)"']+\.woff\1\)\s*format\((["'])woff\2\)/g, '')
          .replace(/url\((["']?)([^)"']+)\1\)/g, (match, _q, ref: string) => {
            const data = dataUris.get(path.basename(ref.split(/[?#]/)[0]))
            return data ? `url(${data})` : match
          })

      // Inline every stylesheet.
      html = html.replace(/<link rel="stylesheet"[^>]*href="\.?\/?([^"]+)"[^>]*>/g, (match, href: string) => {
        const css = bundle[href]
        if (!css || css.type !== 'asset') return match
        delete bundle[href]
        return `<style>${escapeInline(inlineCssUrls(String(css.source)), 'style')}</style>`
      })

      // Drop modulepreload hints (everything is in one chunk).
      html = html.replace(/\s*<link rel="modulepreload"[^>]*>/g, '')

      // Inline the entry module.
      html = html.replace(
        /<script type="module"[^>]*src="\.?\/?([^"]+)"[^>]*><\/script>/g,
        (match, src: string) => {
          const chunk = bundle[src]
          if (!chunk || chunk.type !== 'chunk') return match
          delete bundle[src]
          return `<script type="module">${escapeInline(chunk.code, 'script')}</script>`
        }
      )

      htmlAsset.source = html

      // Every remaining asset is now embedded; don't ship duplicates.
      for (const fileName of Object.keys(bundle)) {
        if (fileName !== 'index.html') delete bundle[fileName]
      }
    },
  }
}

// The ESP32 doesn't serve the Pi's /static folder: embed the stock logo.
const directLogo = `data:image/png;base64,${fs
  .readFileSync(path.resolve(__dirname, '../static/android-chrome-192x192.png'))
  .toString('base64')}`

export default defineConfig({
  base: './',
  plugins: [react(), singleFileDirectBundle()],
  define: {
    'import.meta.env.VITE_DIRECT_MODE': JSON.stringify('true'),
    'import.meta.env.VITE_DIRECT_LOGO': JSON.stringify(directLogo),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir: 'dist-direct',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    // Keep fonts as separate assets so the plugin can pick woff2 and drop woff.
    assetsInlineLimit: 0,
    modulePreload: false,
    rollupOptions: {
      output: {
        // One JS chunk: dynamic imports can't resolve sibling files in loadHTML.
        inlineDynamicImports: true,
      },
    },
  },
})
