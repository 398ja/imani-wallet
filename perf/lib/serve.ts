/**
 * Serving the built bundle to a browser under measurement.
 *
 * A real static server on a real origin, because a `file://` URL is not how
 * the wallet is ever loaded and would measure a different thing: no origin, no
 * storage partition, different module resolution.
 *
 * When a gateway is needed, `/api` is proxied through the *same* routing table
 * `vite.config.ts` gives the dev server. That table is imported rather than
 * copied: its `changeOrigin` choices encode which routes are NIP-98 signed,
 * and getting one wrong in a copy produces a signature failure that nothing in
 * the error message explains.
 */

import { createServer, request as httpRequest } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join, extname } from 'node:path'

import { proxy } from '../../vite.config'

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

export interface Site {
  url: string
  close: () => Promise<void>
}

interface ProxyRule {
  target: string
  changeOrigin?: boolean
}

/** Longest prefix wins, the way Vite resolves its own table. */
function routeFor(url: string): ProxyRule | undefined {
  const rules = Object.entries(proxy as Record<string, ProxyRule>)
    .filter(([prefix]) => url.startsWith(prefix))
    .sort((a, b) => b[0].length - a[0].length)
  return rules[0]?.[1]
}

export async function serve(
  dist: string,
  { withGateway = false, origin }: { withGateway?: boolean; origin?: string } = {},
): Promise<Site> {
  const server = createServer(async (req, res) => {
    const url = req.url ?? '/'
    const rule = withGateway ? routeFor(url) : undefined

    if (rule) {
      const body: Buffer[] = []
      for await (const chunk of req) body.push(chunk as Buffer)
      const headers = { ...req.headers } as Record<string, string>

      // The one detail that matters, and the reason this table is imported.
      //
      // `changeOrigin: true` rewrites Origin and Host to the target, which is
      // what the gateway's CORS check wants on the auth routes.
      //
      // `false` must preserve the browser's Host *exactly*. The gateway
      // reconstructs the request URL from that header to verify a NIP-98
      // signature, and the signature covers the URL the browser signed. Drop
      // the header and `fetch` regenerates it from the target, so every
      // authenticated call fails with 401 AUTH_002 "URL mismatch" — which
      // reads as a credential problem rather than a proxy one. The `/api` rule
      // in `vite.config.ts` carries this same warning.
      if (rule.changeOrigin) {
        const target = new URL(rule.target)
        headers.origin = target.origin
        headers.host = target.host
      }

      try {
        // `node:http` rather than `fetch`, because fetch treats Host as a
        // forbidden header and silently regenerates it from the target. That
        // silence is the whole problem: the request succeeds at the transport
        // level and fails at the signature level, several layers away.
        const target = new URL(rule.target)
        const upstream = await new Promise<{
          status: number
          headers: Record<string, string | string[] | undefined>
          body: Buffer
        }>((ok, no) => {
          const proxied = httpRequest(
            {
              protocol: target.protocol,
              hostname: target.hostname,
              port: target.port,
              method: req.method,
              path: url,
              headers,
            },
            (upstreamRes) => {
              const chunks: Buffer[] = []
              upstreamRes.on('data', (c: Buffer) => chunks.push(c))
              upstreamRes.on('end', () =>
                ok({
                  status: upstreamRes.statusCode ?? 502,
                  headers: upstreamRes.headers,
                  body: Buffer.concat(chunks),
                }),
              )
            },
          )
          proxied.on('error', no)
          if (body.length) proxied.write(Buffer.concat(body))
          proxied.end()
        })

        const outHeaders: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upstream.headers)) {
          if (k === 'content-encoding' || k === 'content-length') continue
          if (v !== undefined) outHeaders[k] = v
        }
        res.writeHead(upstream.status, outHeaders)
        res.end(upstream.body)
      } catch (e) {
        res.writeHead(502).end(String(e))
      }
      return
    }

    const path = url.split('?')[0]
    let file = join(dist, path === '/' ? 'index.html' : path)

    // A single-page app: an unknown path is a route, not a missing file. But
    // that fallback must NOT swallow a missing BUILD ASSET. Serving index.html
    // for /assets/foo.js hands the browser HTML where it asked for a module,
    // and it fails with "Failed to fetch dynamically imported module" — which
    // reads as a network or bundler fault, not a missing file.
    //
    // Worse, it is silent until the exact moment the app lazy-loads that
    // chunk. During recording, coupon 1 redeemed, the profile service chunk
    // 404'd into HTML, and the app crashed mid-loop — so the wallet stored 1
    // of 5 coupons and the fixture looked like a delivery bug in the gateway.
    const isAsset = extname(file) !== ''
    if (isAsset && !existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end(`missing build asset ${path} — is dist/ stale? run \`npm run build\``)
      return
    }
    if (!existsSync(file) || !isAsset) file = join(dist, 'index.html')
    try {
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      res.end(readFileSync(file))
    } catch {
      res.writeHead(404).end('not found')
    }
  })

  // A fixed origin when asked for one: NIP-98 signatures cover the URL, and
  // the gateway compares them to its configured public origin.
  const fixed = origin ? new URL(origin) : undefined
  await new Promise<void>((ok, no) => {
    server.once('error', no)
    server.listen(fixed ? Number(fixed.port) : 0, fixed ? fixed.hostname : '127.0.0.1', () => ok())
  })
  const port = (server.address() as { port: number }).port
  return {
    url: fixed ? fixed.origin : `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  }
}
