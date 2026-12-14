import { WebsnapError } from './errors.js'

// Anonymous GET preview support (disabled unless WEBSNAP_PREVIEWS is set).
//
// The preview endpoints render a FIXED, operator-configured set of targets:
// the alias map below is the only thing an anonymous caller can ask for, the
// target set is frozen at startup, and every malformed configuration refuses
// to start (fail closed). Aliases must name deliberately-public sites — an
// anonymous GET here triggers a real Chromium render, so the surface is
// bounded by rate limits, admission, and coalescing (see createPreviewService).

// Fixed viewport presets: an anonymous caller picks a name, never numbers.
export const PREVIEW_VIEWPORTS = {
  phone: { width: 390, height: 844, device_scale_factor: 1, mobile: true, touch: true },
  desktop: { width: 1280, height: 800, device_scale_factor: 1, mobile: false, touch: false },
}

const ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/

function refuse(message) {
  throw new Error(`WEBSNAP_PREVIEWS: ${message} Refusing to start.`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Parses the WEBSNAP_PREVIEWS environment value: a JSON object mapping an
// alias to { url, timeout_ms?, settle_ms? }. Returns null when unset/blank
// (the feature is disabled by default), or a Map of alias -> frozen target.
export function parsePreviewsConfig(raw) {
  if (raw === undefined || raw.trim() === '') return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    refuse('must be valid JSON mapping aliases to targets.')
  }
  if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
    refuse('must be a JSON object with at least one alias -> target entry.')
  }
  const targets = new Map()
  for (const [alias, target] of Object.entries(parsed)) {
    if (!ALIAS_RE.test(alias)) {
      refuse(`alias ${JSON.stringify(alias)} is invalid: use 1-32 chars of lowercase letters, digits, or hyphens (no leading/trailing hyphen).`)
    }
    if (!isPlainObject(target)) {
      refuse(`target for alias ${JSON.stringify(alias)} must be a JSON object.`)
    }
    for (const key of Object.keys(target)) {
      if (key !== 'url' && key !== 'timeout_ms' && key !== 'settle_ms' && key !== 'origin_wide') {
        refuse(`unknown key ${JSON.stringify(key)} in target for alias ${JSON.stringify(alias)}.`)
      }
    }
    if (target.origin_wide !== undefined && typeof target.origin_wide !== 'boolean') {
      refuse(`origin_wide for alias ${JSON.stringify(alias)} must be a boolean.`)
    }
    if (typeof target.url !== 'string') {
      refuse(`target url for alias ${JSON.stringify(alias)} must be a string.`)
    }
    let url
    try {
      url = new URL(target.url)
    } catch {
      refuse(`target url for alias ${JSON.stringify(alias)} is not a valid URL.`)
    }
    if (url.protocol !== 'https:') {
      refuse(`target url for alias ${JSON.stringify(alias)} must be https.`)
    }
    if (url.username !== '' || url.password !== '') {
      refuse(`target url for alias ${JSON.stringify(alias)} must not carry credentials.`)
    }
    if (url.search !== '' || url.hash !== '') {
      refuse(`target url for alias ${JSON.stringify(alias)} must not carry a query or fragment.`)
    }
    // The RAW url must end with "/": new URL() normalizes a bare origin to
    // pathname "/", so judging the parsed form would silently accept a sloppy
    // root target. A whole-origin target must be written explicitly with its
    // trailing slash; everything else must name its site prefix.
    if (!target.url.endsWith('/')) {
      refuse(`target url for alias ${JSON.stringify(alias)} must end with "/" so the approved path prefix is unambiguous.`)
    }
    // Canonical path check (panel round 3, DeepSeek finding 3): a raw
    // target like "/tenant/../" URL-normalizes to "/", silently widening
    // the approved prefix to the whole origin. The configured string must be
    // its own canonical form.
    const rawPath = target.url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/, '')
    if (url.pathname !== rawPath) {
      refuse(`target url for alias ${JSON.stringify(alias)} must be canonical: dot segments and encoded segments that URL parsing normalizes away would silently widen the approved path prefix.`)
    }
    if (url.pathname === '/' && target.origin_wide !== true) {
      refuse(`target url for alias ${JSON.stringify(alias)} approves the ENTIRE origin: on a shared origin that is exactly the "origin is not a tenant boundary" trap. Set "origin_wide": true to accept this explicitly (only for a dedicated public origin).`)
    }
    if (url.pathname !== '/' && target.origin_wide !== undefined) {
      refuse(`origin_wide for alias ${JSON.stringify(alias)} is only valid for a whole-origin target (url path "/").`)
    }
    const timeoutMs = target.timeout_ms === undefined ? 30000 : target.timeout_ms
    if (!Number.isInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 60000) {
      refuse(`timeout_ms for alias ${JSON.stringify(alias)} must be an integer between 5000 and 60000.`)
    }
    const settleMs = target.settle_ms === undefined ? 1000 : target.settle_ms
    if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 10000) {
      refuse(`settle_ms for alias ${JSON.stringify(alias)} must be an integer between 0 and 10000.`)
    }
    if (settleMs >= timeoutMs) {
      refuse(`settle_ms for alias ${JSON.stringify(alias)} must be less than timeout_ms.`)
    }
    targets.set(alias, Object.freeze({
      url: target.url,
      origin: url.origin,
      pathPrefix: url.pathname,
      timeoutMs,
      settleMs,
    }))
  }
  return targets
}

// Strict query parsing for GET /preview/<alias>.png|json: a fixed, small
// parameter set. Unknown or repeated keys are refused — there is deliberately
// NO open-ended nonce/cache-busting space; `fresh=1` is the only freshness
// knob. Returns { viewport, settle_ms, fresh }.
export function parsePreviewQuery(searchParams, target) {
  const out = { viewport: 'phone', settle_ms: target.settleMs, fresh: false }
  const seen = new Set()
  for (const [key, value] of searchParams) {
    if (seen.has(key)) throw new WebsnapError('invalid_query', 400, null)
    seen.add(key)
    if (key === 'viewport') {
      // Object.hasOwn: 'constructor'/'__proto__' must be unknown names, not
      // inherited members.
      if (!Object.hasOwn(PREVIEW_VIEWPORTS, value)) {
        throw new WebsnapError('invalid_query', 400, null)
      }
      out.viewport = value
    } else if (key === 'settle_ms') {
      // Digits only, then range-checked: no signs, floats, exponents, or
      // whitespace spellings.
      if (!/^[0-9]{1,5}$/.test(value)) {
        throw new WebsnapError('invalid_query', 400, null)
      }
      const n = Number(value)
      if (n > 10000 || n >= target.timeoutMs) {
        throw new WebsnapError('invalid_query', 400, null)
      }
      out.settle_ms = n
    } else if (key === 'fresh') {
      if (value !== '1') {
        throw new WebsnapError('invalid_query', 400, null)
      }
      out.fresh = true
    } else {
      throw new WebsnapError('invalid_query', 400, null)
    }
  }
  return out
}

// The anonymous GET preview service. Bounded by design: a fixed target set,
// strict query parsing, per-alias and global render rate limits, a short TTL
// micro-cache with coalescing of concurrent identical requests, and a small
// admission cap in front of the shared core queue so a flood of anonymous
// GETs (crawlers, prefetchers) can never starve authenticated clients.
// Every response carries no-store/no-referrer/nosniff/noindex, and every
// error is sanitized to its code alone — no internal or target URLs are ever
// echoed to an anonymous caller.
const PREVIEW_SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
}

const DEFAULT_LIMITS = {
  maxConcurrent: 2, // preview renders running at once
  maxWaiting: 4, // preview requests waiting for a render slot
  cacheTtlMs: 15_000,
  cacheMaxEntries: 16,
  aliasWindowMs: 60_000,
  aliasMaxRenders: 6,
  globalWindowMs: 60_000,
  globalMaxRenders: 18,
}

// Diagnostics caps: console/page-error entries are sanitized, truncated and
// capped so a chatty or hostile page cannot balloon an anonymous JSON
// response — and so no URL the page logs (capability URLs, internal
// addresses) is ever republished to an anonymous caller.
const CONSOLE_MAX_ENTRIES = 50
const PAGE_ERROR_MAX_ENTRIES = 20
const ENTRY_MAX_CHARS = 400
// Capture caps the preview service passes to the core: the same bounds,
// applied at COLLECTION, so the arrays cannot grow unbounded in Node heap
// either (panel round 2, Ergo F2).
const CONSOLE_CAPTURE_MAX = 200
const PAGE_ERROR_CAPTURE_MAX = 50

// Every http(s)/wss URL in console text or page errors is replaced with
// [url]: pageerror strings routinely carry the page's script URLs, and a
// public page may log anything — diagnostics must not republish it raw to
// an anonymous caller. Case-insensitive, and covering protocol-relative
// //host/path spellings (panel round 3, DeepSeek finding 5).
const DIAGNOSTIC_URL_RE = /\b(?:https?|wss?):\/\/[^\s'"`<>]+|(?:(?<=\s)|^)\/\/[^\s'"`<>]+/gi

const PREVIEW_PATH_RE = /^\/preview\/([a-z0-9][a-z0-9-]{0,31})\.(png|json)$/

function clip(text, max) {
  const s = String(text)
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export function createPreviewService({ targets, basePolicy, core, limits = {}, now = Date.now }) {
  const L = { ...DEFAULT_LIMITS, ...limits }
  const policies = new Map([...targets].map(([alias, t]) => [alias, createPreviewPolicy(t, basePolicy)]))

  // Sliding-window render counters. Only actual renders are counted — cache
  // hits and coalesced attachments are nearly free and never burn a token.
  const renderTimes = new Map()
  let globalRenderTimes = []
  function pruneWindow(list, t, windowMs) {
    while (list.length > 0 && list[0] <= t - windowMs) list.shift()
  }
  function limiterCheck(alias) {
    const t = now()
    pruneWindow(globalRenderTimes, t, L.globalWindowMs)
    const aliasTimes = renderTimes.get(alias) ?? []
    pruneWindow(aliasTimes, t, L.aliasWindowMs)
    if (aliasTimes.length >= L.aliasMaxRenders || globalRenderTimes.length >= L.globalMaxRenders) {
      const oldest = Math.min(
        aliasTimes.length > 0 ? aliasTimes[0] : Infinity,
        globalRenderTimes.length > 0 ? globalRenderTimes[0] : Infinity
      )
      return Math.max(1, oldest + Math.max(L.aliasWindowMs, L.globalWindowMs) - t)
    }
    return null
  }
  function limiterRecord(alias) {
    const t = now()
    if (!renderTimes.has(alias)) renderTimes.set(alias, [])
    renderTimes.get(alias).push(t)
    globalRenderTimes.push(t)
  }

  // The micro-cache: insertion-ordered, TTL-bounded, oldest-evicted.
  const cache = new Map()
  function cacheGet(key) {
    const entry = cache.get(key)
    if (entry === undefined) return null
    if (now() >= entry.expiresAt) {
      cache.delete(key)
      return null
    }
    return entry.png
  }
  function cacheSet(key, png) {
    if (cache.size >= L.cacheMaxEntries) {
      cache.delete(cache.keys().next().value)
    }
    cache.set(key, { png, expiresAt: now() + L.cacheTtlMs })
  }

  // In-flight renders for coalescing: identical concurrent requests attach to
  // the same render. The shared AbortController fires when the last awaiting
  // client disconnects, so an abandoned coalesced render stops immediately.
  const inFlight = new Map()

  // Admission: a small semaphore so previews can never fill the shared core
  // queue. Beyond maxConcurrent running + maxWaiting queued, refuse. A slot
  // hands off exactly once per release — releaseSlot() increments for the
  // waiter it wakes, and the waiter's own path does NOT increment again (the
  // double increment wedged the counter permanently under sustained
  // contention; panel review finding F1).
  let running = 0
  const waiters = []
  function acquireSlot() {
    if (running < L.maxConcurrent && waiters.length === 0) {
      running++
      return Promise.resolve()
    }
    if (waiters.length >= L.maxWaiting) {
      return Promise.reject(new WebsnapError('busy', 503, null))
    }
    return new Promise((resolve) => waiters.push(resolve))
  }
  function releaseSlot() {
    running--
    const next = waiters.shift()
    if (next !== undefined) {
      running++
      next()
    }
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      ...PREVIEW_SECURITY_HEADERS,
      ...extraHeaders,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  function sendPng(res, png, cacheState) {
    res.writeHead(200, {
      ...PREVIEW_SECURITY_HEADERS,
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'X-Preview-Cache': cacheState,
    })
    res.end(png)
  }

  function startRender(alias, kind, opts, key) {
    const controller = new AbortController()
    const entry = { refs: 0, controller, promise: null, key }
    entry.promise = (async () => {
      await acquireSlot()
      try {
        // A queued request whose client vanished while waiting for the slot
        // must not burn one: the abort is already on the controller, and the
        // render below would reject immediately anyway (panel finding F3).
        if (controller.signal.aborted) {
          throw new WebsnapError('cancelled', 499, null)
        }
        // Rate limiting sits AFTER admission so a flood refused with 503
        // never consumes a legitimate caller's render tokens (panel finding
        // F4). check-then-record is atomic (no await between them).
        const retryAfterMs = limiterCheck(alias)
        if (retryAfterMs !== null) {
          throw new WebsnapError('rate_limited', 429, { retry_after_ms: retryAfterMs })
        }
        limiterRecord(alias)
        const target = targets.get(alias)
        return await core.screenshot(
          {
            url: target.url,
            viewport: PREVIEW_VIEWPORTS[opts.viewport],
            full_page: false,
            selector: null,
            dark_mode: false,
            wait_until: 'load',
            timeout_ms: target.timeoutMs,
            settle_ms: opts.settle_ms,
            format: 'png',
            quality: null,
            console: kind === 'json',
            html: false,
            console_cap: CONSOLE_CAPTURE_MAX,
            page_error_cap: PAGE_ERROR_CAPTURE_MAX,
          },
          { signal: controller.signal, policy: policies.get(alias) }
        )
      } finally {
        releaseSlot()
      }
    })()
    // Settled renders leave the in-flight table even if every waiter vanished.
    entry.promise.catch(() => {}).then(() => {
      // Settled renders leave the in-flight table even if every waiter
      // vanished. Identity-checked: by settle time a newer entry may already
      // hold this key, and evicting it would break coalescing for it (panel
      // round 3, DeepSeek F4).
      if (inFlight.get(key) === entry) {
        inFlight.delete(key)
      }
    })
    return entry
  }

  function attach(res, entry) {
    entry.refs++
    res.on('close', () => {
      entry.refs--
      if (entry.refs <= 0 && !res.writableEnded) {
        entry.controller.abort()
        // The aborted entry can never produce a result for a future
        // attacher: drop it from the in-flight table so a live request for
        // the same key starts a fresh render instead of hanging on a doomed
        // one (panel round 2, Ergo F4). Identity-checked: a newer entry may
        // already hold this key (panel round 3, DeepSeek F4).
        if (inFlight.get(entry.key) === entry) {
          inFlight.delete(entry.key)
        }
      }
    })
  }

  function sanitizeDiagnosticEntry(text) {
    return clip(String(text).replace(DIAGNOSTIC_URL_RE, '[url]'), ENTRY_MAX_CHARS)
  }

  function buildDiagnostics(alias, opts, envelope) {
    return {
      ok: true,
      alias,
      viewport: { name: opts.viewport, ...dimensionsOf(opts.viewport) },
      settle_ms: opts.settle_ms,
      http_status: envelope.http_status ?? null,
      status_text: envelope.status_text != null ? sanitizeDiagnosticEntry(envelope.status_text) : null,
      console: (envelope.console ?? []).slice(0, CONSOLE_MAX_ENTRIES).map((m) => ({
        type: m.type,
        text: sanitizeDiagnosticEntry(m.text),
      })),
      page_errors: (envelope.page_errors ?? []).slice(0, PAGE_ERROR_MAX_ENTRIES).map(sanitizeDiagnosticEntry),
      elapsed_ms: envelope.elapsed_ms,
      rendered_at: new Date(now()).toISOString(),
    }
  }

  async function handle(req, res) {
    // All /preview/* responses flow through here with the same security
    // headers and sanitization; the method gate comes first so a HEAD or
    // POST from a prefetcher or browser probe never starts Chromium work.
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'method_not_allowed', detail: null }, { Allow: 'GET' })
    }
    const pathname = req.url.split('?')[0]
    const match = PREVIEW_PATH_RE.exec(pathname)
    if (match === null) {
      return sendJson(res, 404, { error: 'not_found', detail: null })
    }
    const alias = match[1]
    const kind = match[2]
    const target = targets.get(alias)
    if (target === undefined) {
      return sendJson(res, 404, { error: 'not_found', detail: null })
    }
    let opts
    try {
      opts = parsePreviewQuery(new URL(req.url, 'http://x').searchParams, target)
    } catch (err) {
      const e = err instanceof WebsnapError ? err : new WebsnapError('invalid_query', 400, null)
      return sendJson(res, e.status, { error: e.code, detail: null })
    }
    const key = `${kind}|${alias}|${opts.viewport}|${opts.settle_ms}`
    try {
      if (kind === 'png' && !opts.fresh) {
        const hit = cacheGet(`${key}|c`)
        if (hit !== null) {
          return sendPng(res, hit, 'hit')
        }
      }
      let entry = inFlight.get(key)
      if (entry === undefined) {
        entry = startRender(alias, kind, opts, key)
        inFlight.set(key, entry)
      }
      attach(res, entry)
      const result = await entry.promise
      if (kind === 'png') {
        cacheSet(`${key}|c`, result)
        return sendPng(res, result, 'miss')
      }
      return sendJson(res, 200, buildDiagnostics(alias, opts, result))
    } catch (err) {
      if (err instanceof WebsnapError && err.code === 'cancelled') {
        // Every client of this render is gone; if a socket is somehow still
        // open, answer it — never leave a live client hanging (Ergo F4).
        if (!res.destroyed) sendJson(res, 499, { error: 'cancelled', detail: null })
        return
      }
      const e = err instanceof WebsnapError ? err : new WebsnapError('internal', 500, null)
      // Retry-After comes from the error's internal detail; the body never
      // carries it — sanitized to the code alone.
      const retryAfterMs = err instanceof WebsnapError ? err.detail?.retry_after_ms : undefined
      const extraHeaders = Number.isFinite(retryAfterMs)
        ? { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }
        : {}
      sendJson(res, e.status, { error: e.code, detail: null }, extraHeaders)
    }
  }

  return { handle }
}

function dimensionsOf(viewportName) {
  const vp = PREVIEW_VIEWPORTS[viewportName]
  return { width: vp.width, height: vp.height }
}
// Every request any page in the job's context issues — navigations, redirect
// hops, subresources, WebSocket handshakes — must stay inside the target's
// exact origin AND under its approved path prefix, and GET/HEAD are the only
// methods. Because a ws:// or wss:// URL never shares an https origin, all
// WebSockets are refused outright. A path prefix like "/reedbank/" cannot be
// spoofed by sibling paths ("/reedbank-evil/" fails the startsWith check).
export function createPreviewPolicy(target, basePolicy) {
  return {
    async assertUrl(url, info) {
      let parsed
      try {
        parsed = new URL(url)
      } catch {
        throw new WebsnapError('blocked_address', 400, null)
      }
      if (parsed.origin !== target.origin || !parsed.pathname.startsWith(target.pathPrefix)) {
        throw new WebsnapError('blocked_address', 400, null)
      }
      // Canonical path check (issue #15): WHATWG parsing does NOT decode
      // %2f/%5c, so a pathname like "/prefix/..%2fescape" passes a literal
      // startsWith while an origin server that decodes %2f would resolve it
      // OUTSIDE the approved prefix. Encoded separators are refused outright;
      // ordinary encoded characters in asset names (spaces, UTF-8) are fine —
      // WHATWG parsing already normalizes dot segments, including %2e%2e.
      if (/%2f|%5c/i.test(parsed.pathname)) {
        throw new WebsnapError('blocked_address', 400, null)
      }
      if (info?.method !== undefined && info.method !== 'GET' && info.method !== 'HEAD') {
        throw new WebsnapError('blocked_method', 400, null)
      }
      if (basePolicy !== undefined) {
        await basePolicy.assertUrl(url)
      }
    },
  }
}
