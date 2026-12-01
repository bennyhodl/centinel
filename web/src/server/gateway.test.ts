import { afterAll, beforeAll, expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { get } from 'node:http'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { createIdentity } from './auth'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { serve } from '@hono/node-server'
import { brotliCompressSync } from 'node:zlib'
import { createGateway } from './gateway'

const script = 'console.log("centinel")'
const kept = 'public, max-age=31536000, immutable'

const root = mkdtempSync(join(tmpdir(), 'centinel-auth-'))
let gateway: Awaited<ReturnType<typeof createGateway>>
let origin: string
let server: ReturnType<typeof serve>
let backend: ReturnType<typeof serve>
let forwarded = 0
let keysFetched = 0
beforeAll(async () => {
  backend = serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    expect(request.headers.get('x-centinel-secret')).toBe('private-test-credential')
    expect(request.headers.get('x-centinel-role')).toBe('user')
    forwarded++
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/workspace/icons/')) return new Response('icon', { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=604800' } })
    // The page's assets as the backend holds them: a script, and the brotli copy the build left beside it.
    if (pathname === '/web') return new Response('<!DOCTYPE html><html><head><title>Centinel</title></head><body>app</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (pathname === '/web/assets/app.js') return new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': kept } })
    if (pathname === '/web/assets/app.js.br') return new Response(brotliCompressSync(script), { headers: { 'content-type': 'application/octet-stream', 'cache-control': kept } })
    if (pathname.startsWith('/web/assets/')) return new Response(null, { status: 404 })
    return Response.json({ result: 'corpus result' })
  } })
  server = serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    // As on a tailnet host with MagicDNS off, the public origin does not lead back to this
    // server's keys from the server itself. A token must verify without them.
    if (new URL(request.url).pathname === '/api/auth/jwks') return keysFetched++, new Response(null, { status: 502 })
    return await gateway.handle(request) ?? new Response('page')
  } })
  await Promise.all([server, backend].map(s => new Promise<void>(resolve => s.listening ? resolve() : s.once('listening', resolve))))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  gateway = await createGateway({ root, origin, backend: `http://127.0.0.1:${(backend.address() as { port: number }).port}`, secret: 'private-test-credential', relays: [] })
}, 30_000)
afterAll(async () => {
  await Promise.all([server, backend].filter(Boolean).map(s => new Promise<void>(resolve => s.close(() => resolve()))))
  gateway?.close()
  rmSync(root, { recursive: true, force: true })
})
function request(path: string, body?: unknown, cookie?: string, extra: Record<string, string> = {}) {
  return fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual', headers: {
    origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra,
  }, body: body === undefined ? undefined : JSON.stringify(body) })
}
async function signup(email: string) {
  const response = await request('/api/auth/sign-up/email', { email, name: email.split('@')[0], password: 'twelve-or-more-characters', role: 'admin', access: 'approved' })
  expect(response.status).toBe(200)
  const cookie = response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const { account } = await (await request('/api/account', undefined, cookie)).json()
  return { cookie, account }
}

test('signup approval, OAuth MCP access, and revocation share current account permissions', async () => {
  expect((await request('/workspace/documents')).status).toBe(401)
  const challenge = await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })
  expect(challenge.status).toBe(401)
  expect(challenge.headers.get('www-authenticate')).toContain('oauth-protected-resource')
  const protectedMetadata = await request('/.well-known/oauth-protected-resource/mcp')
  expect(protectedMetadata.status).toBe(200)
  expect((await protectedMetadata.json()).resource).toBe(`${origin}/mcp`)
  const bootstrap = await Promise.all([signup('operator@example.com'), signup('concurrent@example.com')])
  expect(bootstrap.filter(user => user.account.role === 'admin')).toHaveLength(1)
  const admin = bootstrap.find(user => user.account.role === 'admin')!
  expect(admin.account).toMatchObject({ role: 'admin', access: 'approved' })
  const first = await signup('reader@example.com')
  const second = bootstrap.find(user => user.account.role !== 'admin')!
  for (const user of [first, second]) expect(user.account).toMatchObject({ role: 'user', access: 'pending' })
  expect((await request('/workspace/documents', undefined, first.cookie)).status).toBe(403)
  expect((await request('/api/admin/users', { id: first.account.id, access: 'approved' }, first.cookie)).status).toBe(403)
  expect((await request('/api/admin/users', { id: admin.account.id, access: 'revoked' }, admin.cookie)).status).toBe(400)
  expect((await request('/api/admin/users', { id: first.account.id, access: 'approved' }, admin.cookie, { origin: 'https://foreign.example' })).status).toBe(403)
  expect((await request('/api/admin/users', { id: first.account.id, access: 'approved' }, admin.cookie)).status).toBe(200)
  expect((await request('/workspace/documents', undefined, first.cookie, { 'x-centinel-role': 'admin' })).status).toBe(200)
  expect(forwarded).toBe(1)
  // The backend's own caching survives the gateway (an icon is kept for a week); a response
  // that says nothing about caching is still never stored.
  const icon = await request('/workspace/icons/tampa.gov', undefined, first.cookie)
  expect(icon.headers.get('cache-control')).toBe('private, max-age=604800')
  expect((await request('/workspace/documents', undefined, first.cookie)).headers.get('cache-control')).toBe('no-store')
  expect(forwarded).toBe(3)

  const discoveryResponse = await request('/.well-known/oauth-authorization-server/api/auth')
  expect(discoveryResponse.status).toBe(200)
  const metadata = await discoveryResponse.json()
  // What an MCP client sends: a loopback callback, and no `application_type`.
  const registration = await request('/api/auth/oauth2/register', {
    client_name: 'Integration test', redirect_uris: ['http://127.0.0.1:19451/callback'],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], scope: 'openid mcp:tools offline_access',
  })
  expect(registration.status, await registration.clone().text()).toBe(201)
  const client = await registration.json()
  // The grant comes from a browser session of its own, so signing it out below leaves the
  // reader's other session to the rest of the test.
  const signIn = await request('/api/auth/sign-in/email', { email: 'reader@example.com', password: 'twelve-or-more-characters' })
  expect(signIn.status).toBe(200)
  const browser = signIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:19451/callback',
    response_type: 'code', scope: 'openid mcp:tools offline_access', state: 'test-state',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: `${origin}/mcp` })
  const authorization = await new Promise<Response>((resolve, reject) => {
    get(`${origin}/api/auth/oauth2/authorize?${query}`, { headers: { cookie: browser, accept: 'text/html', 'sec-fetch-mode': 'navigate' } }, response => {
      response.resume()
      resolve(new Response(null, { status: response.statusCode, headers: { location: response.headers.location! } }))
    }).on('error', reject)
  })
  expect(authorization.status).toBe(302)
  const consentUrl = new URL(authorization.headers.get('location')!, origin)
  expect(consentUrl.pathname).toBe('/web/consent')
  const consent = await request('/api/auth/oauth2/consent', { accept: true, oauth_query: consentUrl.search.slice(1) }, browser)
  expect(consent.status).toBe(200)
  const callback = new URL((await consent.json()).url)
  expect(callback.searchParams.get('state')).toBe('test-state')
  const tokenResponse = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, client_id: client.client_id, redirect_uri: 'http://127.0.0.1:19451/callback', code_verifier: verifier, resource: `${origin}/mcp` }) })
  expect(tokenResponse.status).toBe(200)
  const token = await tokenResponse.json()
  // The token is checked with this server's own keys, never fetched over the public origin.
  for (const method of ['initialize', 'tools/list']) {
    const call = await request('/mcp', { jsonrpc: '2.0', id: 1, method }, undefined, { authorization: `Bearer ${token.access_token}` })
    expect(call.status, await call.clone().text()).toBe(200)
  }
  expect(keysFetched).toBe(0)
  // The same header and claims, signed by a key that is not this server's, is the client's 401.
  const [header, claims] = token.access_token.split('.')
  const forged = `${header}.${claims}.${sign(null, Buffer.from(`${header}.${claims}`), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`
  const rejected = await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, { authorization: `Bearer ${forged}` })
  expect(rejected.status).toBe(401)
  expect(rejected.headers.get('www-authenticate')).toContain('error="invalid_token"')
  // Signing in once is enough. The browser session the grant came from ends, and the client
  // still trades its refresh token for a working access token, as it does every hour.
  expect((await request('/api/auth/sign-out', {}, browser)).status).toBe(200)
  expect((await request('/api/account', undefined, browser).then(r => r.json())).account).toBeNull()
  const refreshed = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: client.client_id, resource: `${origin}/mcp` }) })
  expect(refreshed.status, await refreshed.clone().text()).toBe(200)
  const renewed = await refreshed.json()
  expect(renewed.access_token).not.toBe(token.access_token)
  const call = await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, { authorization: `Bearer ${renewed.access_token}` })
  expect(call.status, await call.clone().text()).toBe(200)
  // An agent's token is not a browser session. It never reaches /workspace, where an
  // administrator can start collection — only the browser carries that authority.
  expect((await request('/workspace/sources', undefined, undefined, { authorization: `Bearer ${token.access_token}` })).status).toBe(401)
  expect((await request('/workspace/investigations', { url: 'https://example.gov/' }, undefined, { authorization: `Bearer ${token.access_token}` })).status).toBe(401)
  expect(forwarded).toBe(6)
  expect((await request('/api/admin/users', { id: first.account.id, access: 'revoked' }, admin.cookie)).status).toBe(200)
  expect((await request('/workspace/documents', undefined, first.cookie)).status).toBe(403)
  expect((await request('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, undefined, { authorization: `Bearer ${token.access_token}` })).status).toBe(403)
  expect(forwarded).toBe(6)
  const { users } = await (await request('/api/admin/users', undefined, admin.cookie)).json()
  expect(users.find((u: { id: string }) => u.id === first.account.id).access).toBe('revoked')
  const reopened = await createIdentity(root, origin)
  expect(reopened.member(first.account.id)?.access).toBe('revoked')
  expect(reopened.member(admin.account.id)?.role).toBe('admin')
  reopened.db.close()

  // A real NIP-98 signature creates a pending user. Reusing its nonce must fail.
  const secretKey = generateSecretKey()
  const publicKey = getPublicKey(secretKey)
  const nonce = await (await request('/api/auth/nostr/nonce', { publicKey })).json()
  const body = { nonce: nonce.nonce }
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '',
    tags: [['u', `${origin}/api/auth/nostr/login`], ['method', 'POST'], ['payload', createHash('sha256').update(JSON.stringify(body)).digest('hex')]],
  }, secretKey)
  const authorizationHeader = `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`
  const nostr = await request('/api/auth/nostr/login', body, undefined, { authorization: authorizationHeader })
  expect(nostr.status, await nostr.clone().text()).toBe(200)
  const nostrCookie = nostr.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  expect((await (await request('/api/account', undefined, nostrCookie)).json()).account).toMatchObject({ role: 'user', access: 'pending' })
  expect((await request('/api/auth/nostr/login', body, undefined, { authorization: authorizationHeader })).status).toBe(401)
}, 30_000)

test('a client registers a loopback callback without saying it is native, and nothing else on http', async () => {
  // Each case comes from its own address, as separate clients would: registration allows five
  // a minute from one.
  let client = 0
  const register = (redirect_uris: string[], extra: Record<string, string> = {}) => request('/api/auth/oauth2/register', {
    client_name: 'Registration test', redirect_uris, token_endpoint_auth_method: 'none', ...extra,
  }, undefined, { 'x-centinel-client-ip': `192.0.2.${++client}` })
  for (const callback of ['http://127.0.0.1:53682/callback', 'http://localhost:53682/callback', 'http://[::1]:53682/callback']) {
    const registered = await register([callback])
    expect(registered.status, await registered.clone().text()).toBe(201)
    expect((await registered.json()).application_type).toBe('native')
  }
  expect((await register(['http://127.0.0.1:53682/callback'], { application_type: 'native' })).status).toBe(201)
  // A client that says it is a web app is held to https, and loopback does not make a
  // non-loopback http callback beside it acceptable.
  for (const [uris, extra] of [
    [['http://centinel.example/callback'], {}],
    [['http://127.0.0.1:53682/callback', 'http://centinel.example/callback'], {}],
    [['http://127.0.0.1:53682/callback'], { application_type: 'web' }],
  ] as const) {
    const refused = await register([...uris], extra)
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe('invalid_redirect_uri')
  }
})

test('a token the server cannot check, because its own keys cannot be read, is a 503 and not a 401 or a bare 500', async () => {
  const brokenRoot = mkdtempSync(join(tmpdir(), 'centinel-auth-'))
  const broken = await createGateway({ root: brokenRoot, origin: 'https://centinel.invalid', backend: 'http://127.0.0.1:9', secret: 'private-test-credential', relays: [] })
  try {
    const db = new DatabaseSync(join(brokenRoot, 'auth.sqlite'))
    db.exec('DROP TABLE jwks')
    db.close()
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const token = `${part({ alg: 'EdDSA', kid: 'any' })}.${part({ sub: 'anyone' })}.${part({})}`
    const response = await broken.handle(new Request('https://centinel.invalid/mcp', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }))
    expect(response?.status).toBe(503)
    expect(response?.headers.get('retry-after')).toBe('30')
    expect((await response!.json()).error.message).toContain('could not check the access token')
  } finally {
    broken.close()
    rmSync(brokenRoot, { recursive: true, force: true })
  }
})

test('a script goes out as the brotli copy the build made, to a browser that takes brotli, and is cached in memory', async () => {
  // A HEAD request before the first GET must never poison the cache with an empty body.
  const head = await fetch(`${origin}/web/assets/app.js`, { method: 'HEAD', headers: { 'accept-encoding': 'gzip, deflate, br' } })
  expect(head.status).toBe(200)
  const before = forwarded
  const packed = await request('/web/assets/app.js', undefined, undefined, { 'accept-encoding': 'gzip, deflate, br' })
  expect(packed.headers.get('content-encoding')).toBe('br')
  expect(packed.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect(packed.headers.get('cache-control')).toBe(kept)
  expect(await packed.text()).toBe(script)
  expect(forwarded).toBe(before + 1)
  // Second hit for the same immutable asset is served from memory without hopping to the backend.
  const packedAgain = await request('/web/assets/app.js', undefined, undefined, { 'accept-encoding': 'gzip, deflate, br' })
  expect(packedAgain.headers.get('content-encoding')).toBe('br')
  expect(await packedAgain.text()).toBe(script)
  expect(forwarded).toBe(before + 1)
  const plain = await request('/web/assets/app.js', undefined, undefined, { 'accept-encoding': 'identity' })
  expect(plain.headers.get('content-encoding')).toBeNull()
  expect(await plain.text()).toBe(script)
  // An asset the build left no copy of, a font or an image, is sent as it is.
  expect((await request('/web/assets/missing.css', undefined, undefined, { 'accept-encoding': 'br' })).status).toBe(404)
})

test('unauthenticated workspace page navigations redirect immediately to /web/login', async () => {
  const rootNav = await request('/web')
  expect(rootNav.status).toBe(302)
  expect(rootNav.headers.get('location')).toBe('/web/login')
  const runsNav = await request('/web/runs')
  expect(runsNav.status).toBe(302)
  expect(runsNav.headers.get('location')).toBe('/web/login')
  const loginNav = await request('/web/login')
  expect(loginNav.status).toBe(200)
  // Authenticated workspace navigation injects account & counts preload into the HTML shell.
  const signIn = await request('/api/auth/sign-in/email', { email: 'operator@example.com', password: 'twelve-or-more-characters' })
  expect(signIn.status).toBe(200)
  const adminCookie = signIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const authedShell = await request('/web', undefined, adminCookie, { 'accept-encoding': 'identity' })
  expect(authedShell.status).toBe(200)
  expect(authedShell.headers.get('cache-control')).toBe('private, no-store')
  const html = await authedShell.text()
  expect(html).toContain('window.__CENTINEL_ACCOUNT__=')
  expect(html).toContain('window.__CENTINEL_COUNTS__=')
  expect(html).toContain('operator@example.com')
})
