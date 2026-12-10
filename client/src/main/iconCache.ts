import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import https from 'https'
import { dirname, join } from 'path'
import { app, protocol } from 'electron'
import { resolveAssetTarget } from '../shared/assetUrls'

const CACHE_HEADERS = {
  'Cache-Control': 'public, max-age=31536000, immutable'
}

function fetchBuffer(url: string, timeoutMs = 4500, maxBytes = 2 * 1024 * 1024, redirects = 0): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      const code = res.statusCode ?? 500
      if ((code === 301 || code === 302 || code === 307 || code === 308) && res.headers.location && redirects < 2) {
        res.resume()
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).toString()
        fetchBuffer(nextUrl, timeoutMs, maxBytes, redirects + 1).then(resolve)
        return
      }
      if (code !== 200) {
        res.resume()
        resolve(null)
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > maxBytes) {
          req.destroy()
          resolve(null)
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const out = Buffer.concat(chunks)
        resolve(out.length > 0 ? out : null)
      })
      res.on('error', () => resolve(null))
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
  })
}

export function registerIconProtocol(ddVersion: string): void {
  const cacheRoot = join(app.getPath('userData'), 'icon-cache')
  const inFlight = new Map<string, Promise<Buffer | null>>()

  protocol.handle('hex-asset', async (request) => {
    try {
      const parsed = new URL(request.url)
      const category = parsed.hostname
      const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
      const target = resolveAssetTarget(category, key, ddVersion)
      if (!target) {
        return new Response('Not Found', { status: 404 })
      }

      const diskPath = join(cacheRoot, target.cacheFile)
      if (existsSync(diskPath)) {
        try {
          const cached = readFileSync(diskPath)
          if (cached.length > 0) {
            return new Response(new Uint8Array(cached), {
              status: 200,
              headers: { 'Content-Type': target.mime, ...CACHE_HEADERS }
            })
          }
        } catch {
          // fall through to network fetch if read fails
        }
      }

      let pending = inFlight.get(target.cacheFile)
      if (!pending) {
        pending = fetchBuffer(target.url).finally(() => {
          inFlight.delete(target.cacheFile)
        })
        inFlight.set(target.cacheFile, pending)
      }

      const buf = await pending
      if (!buf) {
        return new Response('Not Found', { status: 404 })
      }

      try {
        mkdirSync(dirname(diskPath), { recursive: true })
        writeFileSync(diskPath, buf)
      } catch {
        // non-fatal if cache write fails
      }

      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: { 'Content-Type': target.mime, ...CACHE_HEADERS }
      })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
  })
}
