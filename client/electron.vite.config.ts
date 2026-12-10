import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import type { Plugin } from 'vite'

function prodCspMetaPlugin(): Plugin {
  return {
    name: 'prod-csp-meta',
    transformIndexHtml(html, ctx) {
      if (ctx.server) return html
      // Keep this in sync with WindowManager.setupStrictCsp(). Chromium intersects
      // every CSP policy, so a stricter meta policy here would override the header.
      const meta =
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: hex-asset:; connect-src \'none\';" />'
      return html.replace('<head>', `<head>\n    ${meta}`)
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [vue(), prodCspMetaPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          overlay: resolve(__dirname, 'src/renderer/overlay.html'),
          calibrate: resolve(__dirname, 'src/renderer/calibrate.html')
        }
      }
    }
  }
})
