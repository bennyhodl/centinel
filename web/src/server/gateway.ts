import http from 'node:http'
import { Readable } from 'node:stream'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'
import { nostrProfile } from './profile'
import { requireMcpAuth } from '@better-auth/mcp'
import { createIdentity } from './auth'
import type { Account } from '../api'

type CachedAsset = { body: ArrayBuffer; headers: [string, string][] }

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/** `relays` are asked for a Nostr user's name and picture at sign-in. None means never ask. */
export async function createGateway(config: { root: string; origin: string; backend: string; secret: string; relays: string[] }) {
  const identity = await createIdentity(config.root, config.origin)
  const { auth, db, member, session, invalidateSessions } = identity
  const backendUrl = new URL(config.backend)
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  const nostrPubkeyStmt = db.prepare('SELECT publicKey FROM nostrPubkey WHERE userId = ? LIMIT 1')
  const updateProfileStmt = db.prepare('UPDATE user SET name = COALESCE(?, name), image = COALESCE(?, image) WHERE id = ?')
  const listUsersStmt = db.prepare(`SELECT u.id, u.name, u.email, u.image, u.role, u.access,
    (SELECT publicKey FROM nostrPubkey WHERE userId = u.id LIMIT 1) AS publicKey
    FROM user u ORDER BY u.createdAt DESC`)
  const updateAccessStmt = db.prepare('UPDATE user SET access = ?, updatedAt = ? WHERE id = ?')
  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
  const denied = () => json({ error: 'Administrator approval is required.' }, 403)
  const forwardedRequestHeaders = ['content-type', 'accept', 'last-event-id', 'mcp-protocol-version', 'if-none-match', 'if-modified-since', 'range'] as const
  function forward(request: Request, user?: Account, targetPath?: string): Promise<Response> {
    const url = new URL(request.url)
    const headers: Record<string, string> = {
      'x-centinel-secret': config.secret,
      'x-centinel-role': user?.role ?? 'user',
      origin: config.backend,
    }
    for (const name of forwardedRequestHeaders) {
      const value = request.headers.get(name)
      if (value) headers[name] = value
    }
    const contentLength = request.headers.get('content-length')
    if (contentLength && !['GET', 'HEAD'].includes(request.method)) headers['content-length'] = contentLength
    const path = targetPath ?? `${url.pathname}${url.search}`
    return new Promise<Response>((resolve, reject) => {
      const upstream = http.request({
        agent,
        hostname: backendUrl.hostname,
        port: backendUrl.port || 80,
        path,
        method: request.method,
        headers,
      }, response => {
        const output = new Headers()
        for (const [key, value] of Object.entries(response.headers)) {
          if (value === undefined || key === 'transfer-encoding' || key === 'connection' || key === 'keep-alive') continue
          if (Array.isArray(value)) for (const item of value) output.append(key, item)
          else output.set(key, value)
        }
        // Nothing forwarded is stored unless the backend says it may be: an icon is kept for a
        // week, and a signed-in user's list of documents is not.
        if (!output.has('cache-control')) output.set('cache-control', 'no-store')
        const status = response.statusCode ?? 502
        const noBody = status === 204 || status === 304 || request.method === 'HEAD'
        if (noBody) response.resume()
        const body = noBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>)
        resolve(new Response(body, { status, headers: output }))
      })
      upstream.on('error', reject)
      const onAbort = () => upstream.destroy()
      if (request.signal.aborted) { upstream.destroy(); reject(request.signal.reason ?? new Error('Aborted')); return }
      request.signal.addEventListener('abort', onAbort, { once: true })
      upstream.on('close', () => request.signal.removeEventListener('abort', onAbort))
      if (['GET', 'HEAD'].includes(request.method) || !request.body) {
        upstream.end()
      } else {
        Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]).pipe(upstream)
      }
    })
  }
  /**
   * A script, stylesheet, font or image of the page. The build leaves a brotli copy of
   * each script and stylesheet beside it; a browser that takes brotli is handed that copy
   * as it lies, so nothing is compressed while it waits. Immutable hashed assets are kept
   * in memory after their first read so repeat loads never hop to Rust.
   */
  const compressed: Record<string, string> = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }
  const assetCache = new Map<string, CachedAsset>()
  const ASSET_CACHE_MAX = 1024
  async function asset(request: Request, path: string) {
    const isHead = request.method === 'HEAD'
    const type = compressed[path.slice(path.lastIndexOf('.') + 1)]
    const wantsBr = Boolean(type && /\bbr\b/.test(request.headers.get('accept-encoding') ?? ''))
    const cacheKey = wantsBr ? `${path}:br` : path
    const cached = assetCache.get(cacheKey)
    if (cached) return new Response(isHead ? null : cached.body, { status: 200, headers: cached.headers })
    let response: Response | undefined
    if (wantsBr) {
      const packed = await forward(request, undefined, `${path}.br`)
      if (packed.ok) {
        packed.headers.set('content-type', type)
        packed.headers.set('content-encoding', 'br')
        response = packed
      } else {
        await packed.body?.cancel()
      }
    }
    if (!response) response = await forward(request, undefined, path)
    if (request.method === 'GET' && response.ok && response.headers.get('cache-control')?.includes('immutable')) {
      const body = await response.arrayBuffer()
      response.headers.set('content-length', String(body.byteLength))
      const headers = Array.from(response.headers.entries())
      if (assetCache.size >= ASSET_CACHE_MAX) assetCache.clear()
      assetCache.set(cacheKey, { body, headers })
      return new Response(body, { status: 200, headers })
    }
    return response
  }

  /**
   * The prerendered SPA shell, cached in memory from the backend so page navigations do
   * not re-run React SSR streaming on a `ssr: false` application. For authenticated
   * workspace navigations, injects the already-resolved account and kicks off a parallel
   * `/workspace/counts` fetch in `<head>` to eliminate the serial first-paint waterfall.
   */
  let shellCache: {
    plain?: CachedAsset
    br?: CachedAsset
    split?: [string, string]
    retryAt?: number
  } = {}

  async function ensurePlainShell(request: Request): Promise<boolean> {
    if (shellCache.plain && shellCache.split) return true
    const plain = await forward(request, undefined, '/web')
    if (plain.ok && plain.headers.get('content-type')?.includes('text/html')) {
      const body = await plain.arrayBuffer()
      const text = new TextDecoder().decode(body)
      const headEnd = text.indexOf('</head>')
      const headers: [string, string][] = [
        ['content-type', 'text/html; charset=utf-8'],
        ['content-length', String(body.byteLength)],
        ['cache-control', 'no-cache'],
        ['vary', 'accept-encoding'],
      ]
      shellCache.plain = { body, headers }
      if (headEnd !== -1) shellCache.split = [text.slice(0, headEnd), text.slice(headEnd)]
      shellCache.retryAt = undefined
      return true
    }
    await plain.body?.cancel()
    shellCache.retryAt = Date.now() + 10_000
    return false
  }

  async function serveShell(request: Request, user?: Account): Promise<Response | undefined> {
    if (shellCache.retryAt && Date.now() < shellCache.retryAt) return undefined
    const isHead = request.method === 'HEAD'
    const wantsBr = /\bbr\b/.test(request.headers.get('accept-encoding') ?? '')

    // Authenticated workspace shell: inject `window.__CENTINEL_ACCOUNT__` + early
    // `/workspace/counts` fetch so the browser skips the serial `/api/account` round-trip.
    if (user && !isHead) {
      try {
        if (await ensurePlainShell(request) && shellCache.split) {
          const [beforeHead, afterHead] = shellCache.split
          const inject = `<script>window.__CENTINEL_ACCOUNT__=${safeInlineJson(user)};window.__CENTINEL_COUNTS__=fetch("/workspace/counts").then(function(r){return r.ok?r.json():null}).catch(function(){return null});</script>`
          const html = beforeHead + inject + afterHead
          if (wantsBr) {
            const packed = brotliCompressSync(Buffer.from(html), {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
            })
            const ab = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength)
            return new Response(ab, {
              status: 200,
              headers: [
                ['content-type', 'text/html; charset=utf-8'],
                ['content-encoding', 'br'],
                ['content-length', String(ab.byteLength)],
                ['cache-control', 'private, no-store'],
                ['vary', 'accept-encoding'],
              ],
            })
          }
          const raw = new TextEncoder().encode(html)
          return new Response(raw, {
            status: 200,
            headers: [
              ['content-type', 'text/html; charset=utf-8'],
              ['content-length', String(raw.byteLength)],
              ['cache-control', 'private, no-store'],
              ['vary', 'accept-encoding'],
            ],
          })
        }
      } catch {
        shellCache.retryAt = Date.now() + 5_000
      }
      return undefined
    }

    if (wantsBr && shellCache.br) return new Response(isHead ? null : shellCache.br.body, { status: 200, headers: shellCache.br.headers })
    if (!wantsBr && shellCache.plain) return new Response(isHead ? null : shellCache.plain.body, { status: 200, headers: shellCache.plain.headers })
    // Never populate the shell cache from a HEAD request (its forwarded body is empty).
    if (isHead) return undefined
    try {
      if (wantsBr) {
        const packed = await forward(request, undefined, '/web/index.html.br')
        if (packed.ok && packed.headers.get('content-type') === 'application/octet-stream') {
          const body = await packed.arrayBuffer()
          const headers: [string, string][] = [
            ['content-type', 'text/html; charset=utf-8'],
            ['content-encoding', 'br'],
            ['content-length', String(body.byteLength)],
            ['cache-control', 'no-cache'],
            ['vary', 'accept-encoding'],
          ]
          shellCache.br = { body, headers }
          shellCache.retryAt = undefined
          return new Response(body, { status: 200, headers })
        }
        await packed.body?.cancel()
      }
      if (await ensurePlainShell(request) && shellCache.plain) {
        return new Response(shellCache.plain.body, { status: 200, headers: shellCache.plain.headers })
      }
      return undefined
    } catch {
      shellCache.retryAt = Date.now() + 5_000
      return undefined
    }
  }

  // A token is checked against this server's own signing keys, read in-process: given no
  // `jwksUrl`, nothing is fetched from the public origin, which this machine may not be able
  // to resolve (a tailnet host with MagicDNS off).
  const mcpHandler = requireMcpAuth(auth, async (request, claims) => {
    const user = claims.sub ? member(claims.sub) : undefined
    if (!user || user.access !== 'approved') return denied()
    // The token is good from here on. A backend that does not answer is a 502, so that
    // whatever is thrown out of `mcpHandler` is a token that could not be checked.
    return forward(request, user).catch(() => mcpError(502, 'The Centinel backend did not answer.'))
  }, { resource: `${config.origin}/mcp`, requiredScopes: ['mcp:tools'] })
  /** A bad token is the client's 401, answered by `requireMcpAuth`. A token this server could
   * not check is its own fault: a 503 with the reason, and never a 401 that sends the client
   * through sign-in again. */
  async function mcp(request: Request) {
    try {
      return await mcpHandler(request)
    } catch (error) {
      console.error('Could not check an MCP access token:', error)
      return mcpError(503, 'This server could not check the access token. The cause is in its log.', { 'retry-after': '30' })
    }
  }
  const mcpError = (status: number, message: string, headers: Record<string, string> = {}) =>
    Response.json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { status, headers: { 'cache-control': 'no-store', ...headers } })

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url)
    const path = url.pathname
    // Reject foreign browser origins before either cookie or token authentication.
    const origin = request.headers.get('origin')
    if (origin && origin !== config.origin) return json({ error: 'Foreign origin' }, 403)
    if (path === '/health') return json({ product: 'centinel', status: 'ok', public_url: config.origin, api_version: 1, version: process.env.CENTINEL_VERSION, store_id: process.env.CENTINEL_STORE_ID, build_id: process.env.CENTINEL_BUILD_ID })
    if (path === '/mcp') return mcp(request)
    if (path.startsWith('/.well-known/')) return auth.handler(request)
    if (path.startsWith('/api/auth/')) {
      if (path === '/api/auth/oauth2/consent' || path === '/api/auth/oauth2/continue') {
        if ((await session(request))?.access !== 'approved') return denied()
      }
      const response = await auth.handler(request)
      if (!['GET', 'HEAD'].includes(request.method)) invalidateSessions()
      if (path === '/api/auth/nostr/login' && response.ok && config.relays.length) {
        const result = await response.clone().json().catch(() => null)
        const id = result?.user?.id
        const key = id && nostrPubkeyStmt.get(id) as { publicKey: string } | undefined
        if (key) {
          // Profile metadata is optional display data; refresh it asynchronously so login never blocks up to 2.5s on relays.
          void nostrProfile(key.publicKey, config.relays).then(profile => {
            if (!profile.name && !profile.image) return
            try {
              updateProfileStmt.run(profile.name ?? null, profile.image ?? null, id)
              invalidateSessions(id)
            } catch { /* database may have closed during shutdown */ }
          })
        }
      }
      return response
    }
    if (path === '/api/account') {
      const user = await session(request)
      return json({ account: user ?? null })
    }
    if (path === '/api/admin/users') {
      const user = await session(request)
      if (user?.role !== 'admin' || user.access !== 'approved') return denied()
      if (request.method === 'GET') return json({ users: listUsersStmt.all() })
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
      if (origin !== config.origin) return json({ error: 'Same-origin request required' }, 403)
      const body = await request.json() as { id?: string; access?: string }
      if (!body.id || !['approved', 'revoked'].includes(body.access ?? '')) return json({ error: 'Invalid access change' }, 400)
      const target = member(body.id)
      if (!target) return json({ error: 'User not found' }, 404)
      if (target.role === 'admin') return json({ error: 'The administrator cannot be revoked.' }, 400)
      // Every request re-reads access, including OAuth tokens issued before revocation.
      updateAccessStmt.run(body.access!, Date.now(), body.id)
      invalidateSessions(body.id)
      return json(member(body.id))
    }
    if (path.startsWith('/web/assets/')) return asset(request, path)
    if (path === '/workspace' || path.startsWith('/workspace/') || path === '/ops' || path.startsWith('/ops/')) {
      const user = await session(request)
      if (!user) return json({ error: 'Sign in required' }, 401)
      if (user.access !== 'approved') return denied()
      if (!['GET', 'HEAD'].includes(request.method) && origin !== config.origin) return json({ error: 'Same-origin request required' }, 403)
      return forward(request, user)
    }
    if (path === '/') return new Response(null, { status: 302, headers: { location: '/web/', 'cache-control': 'no-store' } })
    if ((path === '/web' || path.startsWith('/web/')) && ['GET', 'HEAD'].includes(request.method)) {
      let user: Account | undefined
      if (path !== '/web/login' && path !== '/web/consent') {
        user = await session(request)
        if (!user || user.access !== 'approved') return new Response(null, { status: 302, headers: { location: '/web/login', 'cache-control': 'no-store' } })
      }
      const shell = await serveShell(request, user)
      if (shell) return shell
    }
    return undefined
  }
  return { handle, close: () => { agent.destroy(); db.close() } }
}
