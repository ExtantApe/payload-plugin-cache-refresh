import { APIError, type Config, type Endpoint, type PayloadRequest, type Plugin } from 'payload'

import type { CacheRefreshOptions, RefreshMode, RefreshWho, Scope, TagProfile, WarmResult } from './types.js'

export type * from './types.js'

/**
 * Cache refresh for Payload: an endpoint and a dashboard button that refresh a Next.js site's cache tags for
 * the people the host allows. Knows nothing about any app's tag names, routes or roles.
 */

export const MAX_TAG_LENGTH = 256
const DEFAULT_PATH = '/cache-refresh'
const BUTTON = '@extantape/payload-plugin-cache-refresh/client#CacheRefreshButton'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })

const refuse = (message: string, status: number, reason: string): never => {
  throw new APIError(message, status, { reason }, true)
}

/** Text for anything a catch receives, whatever was thrown. Never throws. */
const describeThrown = (err: unknown): string => {
  try {
    if (typeof err === 'string') return err
    const message = err !== null && typeof err === 'object' ? (err as { message?: unknown }).message : undefined
    if (typeof message === 'string') return message
    return err === null || err === undefined ? String(err) : `a thrown ${typeof err}`
  } catch {
    return 'an unreadable error'
  }
}

/** The name of a thrown value, such as `TimeoutError`, or an empty string. Never throws. */
const nameOf = (err: unknown): string => {
  try {
    const name = err !== null && typeof err === 'object' ? (err as { name?: unknown }).name : undefined
    return typeof name === 'string' ? name : ''
  } catch {
    return ''
  }
}

/** Writes to Payload's logger. A missing or failing logger never changes what the plugin does. */
const log = (req: PayloadRequest, level: 'warn' | 'error', message: string): void => {
  try {
    req.payload?.logger?.[level]?.(message)
  } catch {
    // Logging is best effort.
  }
}

/** Sign-in first (401), then the host's rule (403). A rule that throws is a no. */
async function guard(req: PayloadRequest, opts: CacheRefreshOptions): Promise<RefreshWho> {
  const user = req.user as ({ id: string | number; collection?: string; email?: string } & Record<string, unknown>) | null
  if (!user) return refuse('Sign in first.', 401, 'signIn')
  let allowed = false
  try {
    allowed = (await opts.canRefresh(req)) === true
  } catch {
    allowed = false
  }
  if (!allowed) return refuse('You are not allowed to refresh the site cache.', 403, 'forbidden')
  return { id: user.id, collection: user.collection, ...(typeof user.email === 'string' ? { email: user.email } : {}) }
}

/** Checks a list from the host before anything is expired, so a bad list refuses the whole refresh. */
function cleanTags(list: unknown): string[] {
  if (!Array.isArray(list)) throw new Error('The tag list is not a list.')
  const out = new Set<string>()
  for (const t of list) {
    if (typeof t !== 'string' || t.length === 0) throw new Error('A tag is empty or not text.')
    if (t.length > MAX_TAG_LENGTH) throw new Error(`A tag is longer than ${MAX_TAG_LENGTH} characters, so Next.js would ignore it.`)
    out.add(t)
  }
  return [...out]
}

async function resolveTags(req: PayloadRequest, opts: CacheRefreshOptions, scope: Scope): Promise<string[]> {
  if (scope === 'changed' && opts.changedTags) return cleanTags(await opts.changedTags({ req }))
  return cleanTags(typeof opts.tags === 'function' ? await opts.tags({ req }) : opts.tags)
}

async function readBody(req: PayloadRequest): Promise<Record<string, unknown>> {
  try {
    const body = typeof req.json === 'function' ? await req.json() : req.data
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The path rule: one leading slash, no backslash, no control characters. Anything else could leave the site. */
export const isSafePath = (path: unknown): path is string =>
  typeof path === 'string' && /^\/(?![/\\])/.test(path) && !path.includes('\\') && !/[\u0000-\u001f\u007f]/.test(path)

/** Fetches each path once, in order, inside one overall deadline. Never throws. */
async function warm(req: PayloadRequest, opts: CacheRefreshOptions, tags: string[], scope: Scope): Promise<WarmResult> {
  const result: WarmResult = { attempted: 0, ok: 0, failed: 0, timedOut: 0, skipped: 0, deadlineReached: false }
  if (!opts.warmPaths || !opts.warmBaseUrl) return result
  let origin: string
  try {
    origin = new URL(opts.warmBaseUrl).origin
  } catch {
    log(req, 'warn', 'cache-refresh: warmBaseUrl is not a valid address, so nothing was warmed.')
    return result
  }
  let paths: string[]
  try {
    paths = typeof opts.warmPaths === 'function' ? await opts.warmPaths({ req, tags, scope }) : opts.warmPaths
  } catch (err) {
    log(req, 'warn', `cache-refresh: the warm path list failed: ${describeThrown(err)}`)
    return result
  }
  const each = opts.warmTimeoutMs ?? 5000
  const end = Date.now() + (opts.warmDeadlineMs ?? 15000)
  const list = Array.isArray(paths) ? paths : []
  for (const [i, path] of list.entries()) {
    const left = end - Date.now()
    if (left <= 0) {
      result.deadlineReached = true
      result.skipped += list.length - i
      break
    }
    let url: URL
    try {
      if (!isSafePath(path)) throw new Error('not a path')
      url = new URL(path, origin)
      if (url.origin !== origin) throw new Error('left the site')
    } catch {
      result.failed += 1
      continue
    }
    result.attempted += 1
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.min(each, left)), redirect: 'manual', headers: { 'User-Agent': 'payload-plugin-cache-refresh' } })
      await res.body?.cancel()
      if (res.ok) result.ok += 1
      else result.failed += 1
    } catch (err) {
      if (nameOf(err) === 'TimeoutError' || nameOf(err) === 'AbortError') result.timedOut += 1
      else result.failed += 1
    }
  }
  return result
}

/**
 * CSRF: a cross-site form can send text/plain without a preflight, so the body must say it is JSON, and the
 * browser must say the request came from this site. No evidence either way means no.
 */
function checkSameSite(req: PayloadRequest, allowed: string[]): void {
  const h = req.headers
  const type = (h?.get?.('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (type !== 'application/json') return refuse('Send the request as application/json.', 415, 'contentType')
  const fetchSite = h?.get?.('sec-fetch-site')
  const origin = h?.get?.('origin')
  if (fetchSite && fetchSite !== 'same-origin') return refuse('The request did not come from this site.', 403, 'crossSite')
  if (origin) {
    if (!allowed.includes(origin)) return refuse('The request did not come from this site.', 403, 'crossSite')
  } else if (fetchSite !== 'same-origin') {
    return refuse('The request did not say where it came from.', 403, 'crossSite')
  }
}

/** The origin of an http or https address, or null. Any other scheme has an opaque origin, which browsers send as `null`. */
const webOrigin = (u: unknown): string | null => {
  if (typeof u !== 'string' || u.length === 0) return null
  try {
    const url = new URL(u)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.origin === 'null' ? null : url.origin
  } catch {
    return null
  }
}

/**
 * The origins a refresh may come from. A list the host set is the only one that counts, and every entry must be an
 * http or https address. Unset, it is Payload's `serverURL` when that is one, else null (the request's own origin).
 */
function resolveAllowedOrigins(allowedOrigins: unknown, serverURL?: string): string[] | null {
  if (allowedOrigins === undefined) {
    const own = webOrigin(serverURL)
    return own ? [own] : null
  }
  const prefix = 'payload-plugin-cache-refresh: `allowedOrigins`'
  if (!Array.isArray(allowedOrigins)) throw new Error(`${prefix} must be a list of addresses such as https://admin.example.org, or left unset.`)
  if (allowedOrigins.length === 0) throw new Error(`${prefix} is empty. List at least one address such as https://admin.example.org, or leave it unset.`)
  const out = new Set<string>()
  for (const [i, entry] of allowedOrigins.entries()) {
    const origin = webOrigin(entry)
    if (!origin) throw new Error(`${prefix} entry ${i + 1} is not an http or https address. List addresses such as https://admin.example.org, or leave it unset.`)
    out.add(origin)
  }
  return [...out]
}

const NO_WARM: WarmResult = { attempted: 0, ok: 0, failed: 0, timedOut: 0, skipped: 0, deadlineReached: false }

const profileFor = (mode: RefreshMode, profile: TagProfile | undefined): TagProfile => (mode === 'expire' ? { expire: 0 } : (profile ?? 'max'))

export function makeEndpoints(opts: CacheRefreshOptions, serverURL?: string): Endpoint[] {
  const path = opts.endpointPath ?? DEFAULT_PATH
  const mode: RefreshMode = opts.mode === 'expire' ? 'expire' : 'stale'
  const cooldown = opts.cooldownMs ?? 5000
  let running = false
  let lastEnd = 0
  const configured = resolveAllowedOrigins(opts.allowedOrigins, serverURL)

  /** GET: what the button shows. Same guard as the refresh. */
  const status: Endpoint = {
    path,
    method: 'get',
    handler: async (req) => {
      await guard(req, opts)
      let changedCount: number | null = null
      if (opts.changedTags) {
        try {
          changedCount = cleanTags(await opts.changedTags({ req })).length
        } catch {
          changedCount = null
        }
      }
      return json({ allowed: true, mode, hasChanged: Boolean(opts.changedTags), changedCount, warms: Boolean(opts.warmPaths && opts.warmBaseUrl) })
    },
  }

  /** POST `{ confirm: true, scope?: 'changed' | 'all' }`: refresh. Without `confirm: true` nothing happens. */
  const refresh: Endpoint = {
    path,
    method: 'post',
    handler: async (req) => {
      const who = await guard(req, opts)
      const own = configured ? null : webOrigin(req.url)
      checkSameSite(req, configured ?? (own ? [own] : []))
      const body = await readBody(req)
      if (body.confirm !== true) return refuse('Confirm the refresh first.', 400, 'confirm')
      const scope: Scope = body.scope === 'all' || !opts.changedTags ? 'all' : 'changed'

      if (running) return refuse('A refresh is already running.', 429, 'busy')
      if (Date.now() - lastEnd < cooldown) return refuse('A refresh just finished. Wait a few seconds.', 429, 'cooldown')
      running = true
      try {
        let tags: string[]
        try {
          tags = await resolveTags(req, opts, scope)
        } catch (err) {
          log(req, 'error', `cache-refresh: the tag list failed, nothing was refreshed: ${describeThrown(err)}`)
          return refuse('The list of tags could not be read, so nothing was refreshed.', 500, 'tags')
        }

        // Every tag is tried, so one failure leaves as much of the site fresh as possible. Only the tags that
        // refreshed go to onRefresh, so a host clearing what it recorded clears just those.
        const done: string[] = []
        let failed = 0
        if (tags.length > 0) {
          let revalidateTag: (tag: string, profile: TagProfile) => unknown
          try {
            ;({ revalidateTag } = await import('next/cache.js'))
          } catch (err) {
            log(req, 'error', `cache-refresh: next/cache could not be loaded, nothing was refreshed: ${describeThrown(err)}`)
            return refuse('The site cache could not be reached, so nothing was refreshed.', 500, 'revalidate')
          }
          const profile = profileFor(mode, opts.profile)
          for (const tag of tags) {
            try {
              await revalidateTag(tag, profile)
              done.push(tag)
            } catch (err) {
              failed += 1
              log(req, 'error', `cache-refresh: refreshing the tag ${JSON.stringify(tag)} failed: ${describeThrown(err)}`)
            }
          }
        }

        const at = new Date().toISOString()
        let audited = true
        if (done.length > 0 && opts.onRefresh) {
          try {
            await opts.onRefresh({ who, at, count: done.length, failed, scope, mode, tags: done })
          } catch (err) {
            audited = false
            log(req, 'error', `cache-refresh: onRefresh failed after the refresh: ${describeThrown(err)}`)
          }
        }

        if (failed > 0) {
          // Warming is skipped: a page list can't say which pages belong to the tags that failed.
          const message = done.length > 0 ? `${done.length} of ${tags.length} tags were refreshed and ${failed} failed.` : 'No tags could be refreshed.'
          return json({ refreshed: false, error: message, reason: 'revalidate', count: done.length, failed, scope, mode, at, audited, warmed: { ...NO_WARM } }, 500)
        }
        const warmed = done.length > 0 ? await warm(req, opts, done, scope) : { ...NO_WARM }
        return json({ refreshed: true, count: done.length, failed: 0, scope, mode, at, audited, warmed })
      } finally {
        running = false
        lastEnd = Date.now()
      }
    },
  }

  return [status, refresh]
}

export const cacheRefreshPlugin =
  (opts: CacheRefreshOptions): Plugin =>
  (incoming: Config): Config => {
    if (typeof opts?.canRefresh !== 'function') throw new Error('payload-plugin-cache-refresh: `canRefresh` is required. Nobody may refresh until the host says who.')
    if (!opts.tags) throw new Error('payload-plugin-cache-refresh: `tags` is required.')
    const components = incoming.admin?.components
    return {
      ...incoming,
      endpoints: [...(incoming.endpoints ?? []), ...makeEndpoints(opts, incoming.serverURL)],
      admin:
        opts.adminButton === false
          ? incoming.admin
          : { ...incoming.admin, components: { ...components, beforeDashboard: [...(components?.beforeDashboard ?? []), BUTTON] } },
    }
  }

export default cacheRefreshPlugin
