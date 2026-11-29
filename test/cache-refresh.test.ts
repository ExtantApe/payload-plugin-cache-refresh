import type { Config, Endpoint, PayloadRequest } from 'payload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const revalidateTag = vi.fn()
vi.mock('next/cache.js', () => ({ revalidateTag: (...a: unknown[]) => revalidateTag(...a) }))

import { cacheRefreshPlugin, makeEndpoints, type CacheRefreshOptions } from '../src/index.js'

type FakeUser = { id: string; collection: string; email: string; role?: string }
const admin: FakeUser = { id: 'u1', collection: 'users', email: 'admin@example.test', role: 'admin' }
const member: FakeUser = { id: 'u2', collection: 'users', email: 'member@example.test', role: 'member' }

const logger = { warn: vi.fn(), error: vi.fn() }
const sameSite = { 'content-type': 'application/json', origin: 'https://admin.example.test', 'sec-fetch-site': 'same-origin' }
const reqOf = (user: FakeUser | null, body?: unknown, headers: Record<string, string> = sameSite): PayloadRequest =>
  ({ user, url: 'https://admin.example.test/api/cache-refresh', headers: new Headers(headers), payload: { logger }, json: async () => body ?? {} }) as unknown as PayloadRequest

const base: CacheRefreshOptions = {
  cooldownMs: 0,
  canRefresh: (req) => (req.user as FakeUser | null)?.role === 'admin',
  tags: ['posts', 'pages', 'menu'],
}

function endpoints(opts: Partial<CacheRefreshOptions> = {}) {
  const cfg = cacheRefreshPlugin({ ...base, ...opts })({ collections: [] } as unknown as Config) as Config
  const find = (method: string) => cfg.endpoints!.find((e: Endpoint) => e.method === method)!
  return { cfg, get: find('get').handler, post: find('post').handler }
}
const call = async (h: Endpoint['handler'], req: PayloadRequest) => {
  try {
    const res = await h(req)
    return { status: res.status, body: await res.json() }
  } catch (err) {
    return { status: (err as { status: number }).status, body: { error: (err as Error).message } }
  }
}
const confirmAll = { confirm: true, scope: 'all' }

beforeEach(() => {
  vi.useRealTimers()
  revalidateTag.mockReset()
  logger.warn.mockReset()
  logger.error.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

describe('setup', () => {
  it('refuses to load without canRefresh or tags', () => {
    expect(() => cacheRefreshPlugin({ tags: ['a'] } as unknown as CacheRefreshOptions)({} as Config)).toThrow(/canRefresh/)
    expect(() => cacheRefreshPlugin({ canRefresh: () => true } as unknown as CacheRefreshOptions)({} as Config)).toThrow(/tags/)
  })
  it('adds the endpoints and the dashboard button, and keeps what was there', () => {
    const cfg = cacheRefreshPlugin(base)({ endpoints: [{ path: '/x', method: 'get', handler: async () => new Response() }], admin: { components: { beforeDashboard: ['a#B'] } } } as unknown as Config) as Config
    expect(cfg.endpoints).toHaveLength(3)
    expect(cfg.admin?.components?.beforeDashboard).toEqual(['a#B', '@extantape/payload-plugin-cache-refresh/client#CacheRefreshButton'])
  })
  it('leaves the dashboard alone with adminButton false', () => {
    const cfg = cacheRefreshPlugin({ ...base, adminButton: false })({} as Config) as Config
    expect(cfg.admin?.components).toBeUndefined()
  })
})

describe('access', () => {
  it('refuses a signed-out request with 401 and expires nothing', async () => {
    const { post, get } = endpoints()
    expect((await call(post, reqOf(null, confirmAll))).status).toBe(401)
    expect((await call(get, reqOf(null))).status).toBe(401)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('refuses a signed-in user the host does not allow with 403', async () => {
    const { post, get } = endpoints()
    expect((await call(post, reqOf(member, confirmAll))).status).toBe(403)
    expect((await call(get, reqOf(member))).status).toBe(403)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('fails closed when canRefresh throws or answers something other than true', async () => {
    expect((await call(endpoints({ canRefresh: () => { throw new Error('boom') } }).post, reqOf(admin, confirmAll))).status).toBe(403)
    expect((await call(endpoints({ canRefresh: (() => 'yes') as never }).post, reqOf(admin, confirmAll))).status).toBe(403)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('lets an allowed user read the status', async () => {
    const out = await call(endpoints().get, reqOf(admin))
    expect(out).toMatchObject({ status: 200, body: { allowed: true, mode: 'stale', hasChanged: false } })
  })
})

describe('confirmation', () => {
  it.each([[{}], [{ confirm: false }], [{ confirm: 'true' }], [{ scope: 'all' }]])('does nothing without confirm: true (%j)', async (body) => {
    const onRefresh = vi.fn()
    const { post } = endpoints({ onRefresh })
    const out = await call(post, reqOf(admin, body))
    expect(out.status).toBe(400)
    expect(revalidateTag).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })
  it('refreshes once confirmed', async () => {
    const out = await call(endpoints().post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, count: 3 } })
    expect(revalidateTag).toHaveBeenCalledTimes(3)
  })
})

describe('the tag list', () => {
  it('accepts an async function and removes duplicates', async () => {
    const { post } = endpoints({ tags: async () => ['a', 'b', 'a'] })
    expect((await call(post, reqOf(admin, confirmAll))).body.count).toBe(2)
    expect(revalidateTag.mock.calls.map((c) => c[0])).toEqual(['a', 'b'])
  })
  it('refuses with 500 and expires nothing when the function throws', async () => {
    const onRefresh = vi.fn()
    const { post } = endpoints({ tags: async () => { throw new Error('db down') }, onRefresh })
    const out = await call(post, reqOf(admin, confirmAll))
    expect(out.status).toBe(500)
    expect(revalidateTag).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })
  it('refuses the whole list, with no partial expiry, when one tag is bad', async () => {
    for (const bad of [['ok', ''], ['ok', 42], ['ok', 'x'.repeat(257)]]) {
      const out = await call(endpoints({ tags: bad as string[] }).post, reqOf(admin, confirmAll))
      expect(out.status).toBe(500)
    }
    expect(revalidateTag).not.toHaveBeenCalled()
  })
})

describe('onRefresh', () => {
  it('receives who, when and how many', async () => {
    const onRefresh = vi.fn()
    const before = Date.now()
    await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(onRefresh).toHaveBeenCalledOnce()
    const r = onRefresh.mock.calls[0]![0]
    expect(r.who).toEqual({ id: 'u1', collection: 'users', email: 'admin@example.test' })
    expect(r.count).toBe(3)
    expect(r.tags).toEqual(['posts', 'pages', 'menu'])
    expect(Date.parse(r.at)).toBeGreaterThanOrEqual(before - 1000)
    expect(r).toMatchObject({ scope: 'all', mode: 'stale' })
  })
  it('failing keeps the refresh and says it was not recorded', async () => {
    const { post } = endpoints({ onRefresh: async () => { throw new Error('audit down') } })
    const out = await call(post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, audited: false } })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('stale or expire', () => {
  it('defaults to stale-while-revalidate with the max profile, never expire 0', async () => {
    await call(endpoints().post, reqOf(admin, confirmAll))
    for (const c of revalidateTag.mock.calls) expect(c[1]).toBe('max')
  })
  it('takes a host profile in stale mode', async () => {
    await call(endpoints({ profile: { expire: 600 } }).post, reqOf(admin, confirmAll))
    for (const c of revalidateTag.mock.calls) expect(c[1]).toEqual({ expire: 600 })
  })
  it('expires at once when asked, whatever the profile', async () => {
    const out = await call(endpoints({ mode: 'expire', profile: 'max' }).post, reqOf(admin, confirmAll))
    expect(out.body.mode).toBe('expire')
    for (const c of revalidateTag.mock.calls) expect(c[1]).toEqual({ expire: 0 })
  })
})

describe('changed tags or everything', () => {
  const changedTags = async () => ['posts']
  it('refreshes only the changed tags by default', async () => {
    const out = await call(endpoints({ changedTags }).post, reqOf(admin, { confirm: true }))
    expect(out.body).toMatchObject({ count: 1, scope: 'changed' })
    expect(revalidateTag.mock.calls.map((c) => c[0])).toEqual(['posts'])
  })
  it('refreshes everything when the admin picks it', async () => {
    const out = await call(endpoints({ changedTags }).post, reqOf(admin, confirmAll))
    expect(out.body).toMatchObject({ count: 3, scope: 'all' })
  })
  it('does nothing, and records nothing, when nothing changed', async () => {
    const onRefresh = vi.fn()
    const out = await call(endpoints({ changedTags: async () => [], onRefresh }).post, reqOf(admin, { confirm: true }))
    expect(out.body).toMatchObject({ count: 0 })
    expect(revalidateTag).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })
  it('refuses, with no partial expiry, when changedTags throws', async () => {
    const out = await call(endpoints({ changedTags: async () => { throw new Error('x') } }).post, reqOf(admin, { confirm: true }))
    expect(out.status).toBe(500)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('reports the changed count to the button, or null if it cannot be read', async () => {
    expect((await call(endpoints({ changedTags }).get, reqOf(admin))).body).toMatchObject({ hasChanged: true, changedCount: 1 })
    expect((await call(endpoints({ changedTags: async () => { throw new Error('x') } }).get, reqOf(admin))).body).toMatchObject({ hasChanged: true, changedCount: null })
  })
  it('refreshes everything when no changedTags is given, whatever the body says', async () => {
    expect((await call(endpoints().post, reqOf(admin, { confirm: true, scope: 'changed' }))).body).toMatchObject({ count: 3, scope: 'all' })
  })
})

describe('same-site check (CSRF)', () => {
  const textPlain = { ...sameSite, 'content-type': 'text/plain' }
  const attempts: [string, Record<string, string>, number][] = [
    ['text/plain form post', textPlain, 415],
    ['no content type', { origin: sameSite.origin, 'sec-fetch-site': 'same-origin' }, 415],
    ['cross-site Sec-Fetch-Site', { ...sameSite, 'sec-fetch-site': 'cross-site' }, 403],
    ['same-site (sibling) Sec-Fetch-Site', { ...sameSite, 'sec-fetch-site': 'same-site' }, 403],
    ['other Origin', { 'content-type': 'application/json', origin: 'https://evil.example.test' }, 403],
    ['Origin null', { 'content-type': 'application/json', origin: 'null' }, 403],
    ['no Origin and no Sec-Fetch-Site', { 'content-type': 'application/json' }, 403],
  ]
  it.each(attempts)('refuses %s and refreshes nothing', async (_n, headers, status) => {
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll, headers))
    expect(out.status).toBe(status)
    expect(revalidateTag).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })
  it('accepts application/json with a charset, and Origin alone', async () => {
    const h = { 'content-type': 'application/json; charset=utf-8', origin: sameSite.origin }
    expect((await call(endpoints().post, reqOf(admin, confirmAll, h))).status).toBe(200)
  })
  it('accepts Sec-Fetch-Site same-origin alone', async () => {
    const h = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
    expect((await call(endpoints().post, reqOf(admin, confirmAll, h))).status).toBe(200)
  })
  it('uses allowedOrigins when given', async () => {
    const h = { 'content-type': 'application/json', origin: 'https://other.example.test' }
    expect((await call(endpoints({ allowedOrigins: ['https://other.example.test'] }).post, reqOf(admin, confirmAll, h))).status).toBe(200)
    expect((await call(endpoints({ allowedOrigins: ['https://other.example.test'] }).post, reqOf(admin, confirmAll))).status).toBe(403)
  })
  it('uses the Payload serverURL when no allowedOrigins is given', async () => {
    const cfg = cacheRefreshPlugin(base)({ serverURL: 'https://cms.example.test' } as unknown as Config) as Config
    const post = cfg.endpoints!.find((e) => e.method === 'post')!.handler
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(403)
    const h = { 'content-type': 'application/json', origin: 'https://cms.example.test' }
    expect((await call(post, reqOf(admin, confirmAll, h))).status).toBe(200)
  })
  it('still answers 401 and 403 for sign-in and rules before the site check', async () => {
    expect((await call(endpoints().post, reqOf(null, confirmAll, textPlain))).status).toBe(401)
    expect((await call(endpoints().post, reqOf(member, confirmAll, textPlain))).status).toBe(403)
  })
})

describe('lock and cooldown', () => {
  it('refuses a second press while one is running, then lets the first finish', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { post } = endpoints({ tags: async () => { await gate; return ['a'] } })
    const first = call(post, reqOf(admin, confirmAll))
    const second = await call(post, reqOf(admin, confirmAll))
    expect(second.status).toBe(429)
    release()
    expect((await first).status).toBe(200)
    expect(revalidateTag).toHaveBeenCalledTimes(1)
  })
  it('refuses a repeat inside the cooldown and allows it after', async () => {
    vi.useFakeTimers()
    const { post } = endpoints({ cooldownMs: 5000 })
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(429)
    vi.advanceTimersByTime(5001)
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
  })
  it('releases the lock when the refresh fails', async () => {
    const { post } = endpoints({ tags: async () => { throw new Error('x') } })
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(500)
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(500)
  })
  it('does not count a refused or unconfirmed press toward the cooldown', async () => {
    const { post } = endpoints({ cooldownMs: 60000 })
    await call(post, reqOf(admin, {}))
    await call(post, reqOf(admin, confirmAll, { 'content-type': 'text/plain' }))
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
  })
})

describe('warming', () => {
  const warmOpts = { warmBaseUrl: 'https://site.example.test', warmPaths: ['/', '/about', '/news'] }
  it('fetches each path once, in order, after the refresh', async () => {
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => { seen.push(`${revalidateTag.mock.calls.length}:${u.pathname}`); return new Response('ok') }))
    const out = await call(endpoints(warmOpts).post, reqOf(admin, confirmAll))
    expect(seen).toEqual(['3:/', '3:/about', '3:/news'])
    expect(out.body.warmed).toEqual({ attempted: 3, ok: 3, failed: 0, timedOut: 0, skipped: 0, deadlineReached: false })
  })
  it('never fails the refresh: errors, timeouts and bad statuses are counted', async () => {
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      n += 1
      if (n === 1) throw new Error('network')
      if (n === 2) throw new DOMException('timed out', 'TimeoutError')
      return new Response('no', { status: 500 })
    }))
    const onRefresh = vi.fn()
    const out = await call(endpoints({ ...warmOpts, onRefresh }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, warmed: { attempted: 3, ok: 0, failed: 2, timedOut: 1 } } })
    expect(onRefresh).toHaveBeenCalledOnce()
  })
  it('gives each fetch a timeout signal', async () => {
    const f = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', f)
    await call(endpoints({ ...warmOpts, warmPaths: ['/'], warmTimeoutMs: 250 }).post, reqOf(admin, confirmAll))
    expect((f.mock.calls[0] as unknown as [URL, RequestInit])[1].signal).toBeInstanceOf(AbortSignal)
  })
  it('survives a path function that throws', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    const out = await call(endpoints({ ...warmOpts, warmPaths: async () => { throw new Error('x') } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, warmed: { attempted: 0 } } })
    expect(f).not.toHaveBeenCalled()
  })
  it('only fetches paths on the host base: absolute and protocol-relative addresses are skipped', async () => {
    const f = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', f)
    const out = await call(endpoints({ ...warmOpts, warmPaths: ['https://evil.example.test/', '//evil.example.test/', '/ok'] }).post, reqOf(admin, confirmAll))
    expect(f).toHaveBeenCalledTimes(1)
    expect(out.body.warmed).toMatchObject({ attempted: 1, ok: 1, failed: 2 })
  })
  it('does not warm without a base address', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    await call(endpoints({ warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect(f).not.toHaveBeenCalled()
  })
  it.each([['/\\evil.example.test'], ['//evil.example.test'], ['/\\\\evil.example.test'], ['/ok\\x'], ['\\\\evil.example.test'], ['/\t/evil.example.test'], ['evil.example.test'], ['']])('refuses the path %j without fetching', async (bad) => {
    const f = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', f)
    const out = await call(endpoints({ ...warmOpts, warmPaths: [bad] }).post, reqOf(admin, confirmAll))
    expect(f).not.toHaveBeenCalled()
    expect(out.body.warmed).toMatchObject({ attempted: 0, failed: 1 })
  })
  it('only ever fetches URLs on the configured origin', async () => {
    const seen: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => { seen.push(u); return new Response('ok') }))
    await call(endpoints({ ...warmOpts, warmBaseUrl: 'https://site.example.test/some/base', warmPaths: ['/a?x=1', '/b#h', '/c/../d'] }).post, reqOf(admin, confirmAll))
    expect(seen).toHaveLength(3)
    for (const u of seen) expect(u.origin).toBe('https://site.example.test')
  })
  it('does not warm with an invalid base address', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    const out = await call(endpoints({ warmBaseUrl: 'not a url', warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect(f).not.toHaveBeenCalled()
    expect(out.status).toBe(200)
  })
  it('stops at the deadline, skips the rest and says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { await new Promise((r) => setTimeout(r, 60)); return new Response('ok') }))
    const out = await call(endpoints({ ...warmOpts, warmDeadlineMs: 100, warmTimeoutMs: 1000, warmPaths: ['/1', '/2', '/3', '/4', '/5'] }).post, reqOf(admin, confirmAll))
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ refreshed: true, count: 3 })
    expect(out.body.warmed.deadlineReached).toBe(true)
    expect(out.body.warmed.skipped).toBeGreaterThan(0)
    expect(out.body.warmed.ok + out.body.warmed.skipped + out.body.warmed.failed + out.body.warmed.timedOut).toBe(5)
  })
  it('caps each fetch at the time left and counts a timeout', async () => {
    vi.stubGlobal('fetch', vi.fn((_u: URL, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))))
    const out = await call(endpoints({ ...warmOpts, warmDeadlineMs: 50, warmTimeoutMs: 5000, warmPaths: ['/1', '/2'] }).post, reqOf(admin, confirmAll))
    expect(out.body.warmed).toMatchObject({ attempted: 1, timedOut: 1, deadlineReached: true, skipped: 1 })
  })
  it('does not follow redirects off site', async () => {
    const f = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', f)
    await call(endpoints({ ...warmOpts, warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect((f.mock.calls[0] as unknown as [URL, RequestInit])[1].redirect).toBe('manual')
  })
})

describe('allowed origins', () => {
  const start = (allowedOrigins: unknown, serverURL?: string) => () => cacheRefreshPlugin({ ...base, allowedOrigins: allowedOrigins as string[] })({ serverURL } as unknown as Config)
  const postFor = (opts: Partial<CacheRefreshOptions>, serverURL?: string) =>
    (cacheRefreshPlugin({ ...base, ...opts })({ serverURL } as unknown as Config) as Config).endpoints!.find((e) => e.method === 'post')!.handler
  const fromNull = { 'content-type': 'application/json', origin: 'null' }

  it('refuses to start with an empty list, even when serverURL is set', () => {
    expect(start([])).toThrow(/allowedOrigins.*empty/)
    expect(start([], 'https://cms.example.test')).toThrow(/allowedOrigins.*empty/)
  })
  it('refuses to start when the setting is not a list', () => {
    expect(start('https://admin.example.test')).toThrow(/allowedOrigins.*list/)
    expect(start(null)).toThrow(/allowedOrigins.*list/)
  })
  it.each([[''], ['not an address'], ['data:text/html,x'], ['file:///srv/admin'], ['app://admin'], ['localhost:3000'], ['null'], [42]])(
    'refuses to start when an entry is not an http or https address (%j)',
    (bad) => {
      expect(start([bad])).toThrow(/allowedOrigins.*entry 1/)
      expect(start(['https://admin.example.test', bad])).toThrow(/allowedOrigins.*entry 2/)
    },
  )
  it('fails closed in makeEndpoints too, so a set list never falls back to the request origin', () => {
    expect(() => makeEndpoints({ ...base, allowedOrigins: [] })).toThrow(/allowedOrigins/)
    expect(() => makeEndpoints({ ...base, allowedOrigins: ['data:,x'] }, 'https://admin.example.test')).toThrow(/allowedOrigins/)
  })
  it('reduces each entry to its origin', async () => {
    const post = postFor({ allowedOrigins: ['https://admin.example.test/admin/', 'https://admin.example.test'] })
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
  })
  it('never accepts Origin null, whatever serverURL or the request URL is', async () => {
    for (const serverURL of ['app://cms', 'localhost:3000', 'file:///srv/cms', 'not an address']) {
      const post = postFor({}, serverURL)
      expect((await call(post, reqOf(admin, confirmAll, fromNull))).status).toBe(403)
    }
    const odd = { ...reqOf(admin, confirmAll, fromNull), url: 'app://cms/api/cache-refresh' } as unknown as PayloadRequest
    expect((await call(postFor({}), odd)).status).toBe(403)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('keeps the request origin as the default when serverURL is empty or unusable', async () => {
    for (const serverURL of [undefined, '', 'app://cms']) {
      const post = postFor({}, serverURL)
      expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
      const other = { 'content-type': 'application/json', origin: 'https://evil.example.test' }
      expect((await call(post, reqOf(admin, confirmAll, other))).status).toBe(403)
    }
  })
})

describe('a tag that fails to refresh', () => {
  const failOn = (...bad: string[]) =>
    revalidateTag.mockImplementation((tag: string) => {
      if (bad.includes(tag)) throw new Error('internal detail 7f3a')
    })

  it('tries every tag, reports honest counts with a non-2xx reply, and passes only the refreshed tags to onRefresh', async () => {
    failOn('pages')
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(revalidateTag.mock.calls.map((c) => c[0])).toEqual(['posts', 'pages', 'menu'])
    expect(out.status).toBe(500)
    expect(out.body).toMatchObject({ refreshed: false, reason: 'revalidate', count: 2, failed: 1, audited: true })
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onRefresh.mock.calls[0]![0]).toMatchObject({ count: 2, failed: 1, tags: ['posts', 'menu'] })
    expect(logger.error).toHaveBeenCalled()
  })
  it('keeps internal error text out of the reply', async () => {
    failOn('posts', 'menu')
    const out = await call(endpoints().post, reqOf(admin, confirmAll))
    expect(JSON.stringify(out.body)).not.toContain('internal detail')
    expect(String(logger.error.mock.calls.flat().join(' '))).toContain('internal detail')
  })
  it('says audited false when onRefresh fails after a partial refresh', async () => {
    failOn('menu')
    const out = await call(endpoints({ onRefresh: async () => { throw new Error('audit down') } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 500, body: { refreshed: false, count: 2, failed: 1, audited: false } })
  })
  it('does not call onRefresh when no tag refreshed', async () => {
    failOn('posts', 'pages', 'menu')
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 500, body: { refreshed: false, count: 0, failed: 3 } })
    expect(onRefresh).not.toHaveBeenCalled()
  })
  it('does not warm or claim warming after a failure', async () => {
    failOn('pages')
    const f = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', f)
    const out = await call(endpoints({ warmBaseUrl: 'https://site.example.test', warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect(f).not.toHaveBeenCalled()
    expect(out.body.warmed).toEqual({ attempted: 0, ok: 0, failed: 0, timedOut: 0, skipped: 0, deadlineReached: false })
  })
  it('releases the lock after a partial failure, and the cooldown still applies', async () => {
    vi.useFakeTimers()
    failOn('pages')
    const { post } = endpoints({ cooldownMs: 5000 })
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(500)
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(429)
    vi.advanceTimersByTime(5001)
    revalidateTag.mockReset()
    expect((await call(post, reqOf(admin, confirmAll))).status).toBe(200)
  })
  it('reports failed 0 on a full refresh', async () => {
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(out.body).toMatchObject({ refreshed: true, count: 3, failed: 0 })
    expect(onRefresh.mock.calls[0]![0]).toMatchObject({ count: 3, failed: 0 })
  })
})

describe('a logger that throws', () => {
  const boom = () => {
    throw new Error('logger down')
  }
  it('does not stop the remaining tags, skip onRefresh or change the reply', async () => {
    logger.error.mockImplementation(boom)
    revalidateTag.mockImplementation((tag: string) => {
      if (tag === 'posts') throw new Error('x')
    })
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(revalidateTag).toHaveBeenCalledTimes(3)
    expect(onRefresh.mock.calls[0]![0]).toMatchObject({ count: 2, failed: 1, tags: ['pages', 'menu'] })
    expect(out).toMatchObject({ status: 500, body: { refreshed: false, count: 2, failed: 1, audited: true } })
  })
  it('keeps the audited false reply when onRefresh fails', async () => {
    logger.error.mockImplementation(boom)
    const out = await call(endpoints({ onRefresh: async () => { throw new Error('audit down') } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, audited: false } })
  })
  it('keeps the tag list refusal', async () => {
    logger.error.mockImplementation(boom)
    const out = await call(endpoints({ tags: async () => { throw new Error('db down') } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 500, body: { error: 'The list of tags could not be read, so nothing was refreshed.' } })
  })
  it('does not fail the refresh when warming logs', async () => {
    logger.warn.mockImplementation(boom)
    const out = await call(endpoints({ warmBaseUrl: 'not a url', warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true } })
    const out2 = await call(endpoints({ warmBaseUrl: 'https://site.example.test', warmPaths: async () => { throw new Error('x') } }).post, reqOf(admin, confirmAll))
    expect(out2).toMatchObject({ status: 200, body: { refreshed: true } })
  })
})

describe('thrown values that are not errors', () => {
  const odd: [string, unknown][] = [['null', null], ['undefined', undefined], ['a string', 'plain text'], ['a null-prototype object', Object.create(null)]]
  it.each(odd)('a tag that throws %s still lets the rest refresh', async (_n, value) => {
    revalidateTag.mockImplementation((tag: string) => {
      if (tag === 'pages') throw value
    })
    const onRefresh = vi.fn()
    const out = await call(endpoints({ onRefresh }).post, reqOf(admin, confirmAll))
    expect(revalidateTag).toHaveBeenCalledTimes(3)
    expect(out).toMatchObject({ status: 500, body: { refreshed: false, count: 2, failed: 1 } })
    expect(onRefresh.mock.calls[0]![0].tags).toEqual(['posts', 'menu'])
    expect(typeof logger.error.mock.calls[0]![0]).toBe('string')
  })
  it.each(odd)('onRefresh throwing %s gives audited false', async (_n, value) => {
    const out = await call(endpoints({ onRefresh: async () => { throw value } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true, audited: false } })
  })
  it.each(odd)('a tag list throwing %s is refused cleanly', async (_n, value) => {
    const out = await call(endpoints({ tags: async () => { throw value } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 500, body: { error: 'The list of tags could not be read, so nothing was refreshed.' } })
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it.each(odd)('a warm path list or fetch throwing %s never fails the refresh', async (_n, value) => {
    const warm = { warmBaseUrl: 'https://site.example.test' }
    const out = await call(endpoints({ ...warm, warmPaths: async () => { throw value } }).post, reqOf(admin, confirmAll))
    expect(out).toMatchObject({ status: 200, body: { refreshed: true } })
    vi.stubGlobal('fetch', vi.fn(async () => { throw value }))
    const out2 = await call(endpoints({ ...warm, warmPaths: ['/'] }).post, reqOf(admin, confirmAll))
    expect(out2).toMatchObject({ status: 200, body: { refreshed: true, warmed: { attempted: 1, failed: 1 } } })
  })
})
