import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PREVIEW_VIEWPORTS, parsePreviewQuery, createPreviewPolicy } from '../src/previews.js'
import { WebsnapError } from '../src/errors.js'

// The preview service tests (routing, rate limits, cache, coalescing,
// sanitization) live alongside the server tests where they run against a
// fakeCore; these are the pure units.

const target = Object.freeze({
  url: 'https://kellan-agents.github.io/reedbank/',
  origin: 'https://kellan-agents.github.io',
  pathPrefix: '/reedbank/',
  timeoutMs: 30000,
  settleMs: 1000,
})

const q = (s) => new URL(`https://x/x?${s}`).searchParams

// ---------------------------------------------------------------------------
// parsePreviewQuery
// ---------------------------------------------------------------------------

test('parsePreviewQuery defaults: phone viewport, alias settle, not fresh', () => {
  assert.deepEqual(parsePreviewQuery(q(''), target), {
    viewport: 'phone',
    settle_ms: 1000,
    fresh: false,
  })
})

test('parsePreviewQuery accepts the full documented parameter set', () => {
  assert.deepEqual(parsePreviewQuery(q('viewport=desktop&settle_ms=2500'), target), {
    viewport: 'desktop',
    settle_ms: 2500,
    fresh: false,
  })
  assert.deepEqual(parsePreviewQuery(q('fresh=1'), target), {
    viewport: 'phone',
    settle_ms: 1000,
    fresh: true,
  })
})

test('parsePreviewQuery refuses unknown keys (no cache-busting nonce space)', () => {
  for (const bad of ['v=123', 'width=390', 't=1699999999', 'url=https://example.com', 'token=x', 'DEBUG=1']) {
    assert.throws(
      () => parsePreviewQuery(q(bad), target),
      (err) => err instanceof WebsnapError && err.code === 'invalid_query' && err.status === 400,
      `expected refusal for ${bad}`
    )
  }
})

test('parsePreviewQuery refuses repeated keys', () => {
  assert.throws(
    () => parsePreviewQuery(q('viewport=phone&viewport=desktop'), target),
    (err) => err.code === 'invalid_query'
  )
})

test('parsePreviewQuery refuses unknown viewport names', () => {
  for (const bad of ['tablet', 'Phone', '390x844', 'custom', 'constructor', '__proto__']) {
    assert.throws(
      () => parsePreviewQuery(q(`viewport=${encodeURIComponent(bad)}`), target),
      (err) => err.code === 'invalid_query',
      `expected refusal for viewport ${bad}`
    )
  }
})

test('parsePreviewQuery refuses out-of-bounds and non-integer settle_ms', () => {
  for (const bad of ['-1', '10001', '1.5', 'abc', '', '0x10', ' 100', '1e3']) {
    assert.throws(
      () => parsePreviewQuery(q(`settle_ms=${encodeURIComponent(bad)}`), target),
      (err) => err.code === 'invalid_query',
      `expected refusal for settle_ms ${JSON.stringify(bad)}`
    )
  }
  // settle_ms must also stay under the alias timeout
  const shortTarget = { ...target, timeoutMs: 5000 }
  assert.throws(
    () => parsePreviewQuery(q('settle_ms=5000'), shortTarget),
    (err) => err.code === 'invalid_query'
  )
})

test('parsePreviewQuery refuses fresh values other than exactly "1"', () => {
  for (const bad of ['true', '0', '2', 'yes', '']) {
    assert.throws(
      () => parsePreviewQuery(q(`fresh=${encodeURIComponent(bad)}`), target),
      (err) => err.code === 'invalid_query',
      `expected refusal for fresh ${JSON.stringify(bad)}`
    )
  }
})

test('PREVIEW_VIEWPORTS exposes only phone and desktop presets', () => {
  assert.deepEqual(Object.keys(PREVIEW_VIEWPORTS).sort(), ['desktop', 'phone'])
  assert.deepEqual(PREVIEW_VIEWPORTS.phone, {
    width: 390, height: 844, device_scale_factor: 1, mobile: true, touch: true,
  })
  assert.deepEqual(PREVIEW_VIEWPORTS.desktop, {
    width: 1280, height: 800, device_scale_factor: 1, mobile: false, touch: false,
  })
})

// ---------------------------------------------------------------------------
// createPreviewPolicy
// ---------------------------------------------------------------------------

test('preview policy allows the configured target and paths under its prefix', async () => {
  const policy = createPreviewPolicy(target, undefined)
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/')
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/journey.js')
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/assets/tex.png?v=ignored-query-is-fine')
})

test('preview policy refuses other origins, other paths, and non-https schemes', async () => {
  const policy = createPreviewPolicy(target, undefined)
  for (const bad of [
    'https://evil.example.com/reedbank/',
    'https://kellan-agents.github.io/',
    'https://kellan-agents.github.io/other-repo/',
    'https://kellan-agents.github.io/reedbank-evil/x',
    'http://kellan-agents.github.io/reedbank/',
    'ws://kellan-agents.github.io/reedbank/ws',
    'wss://kellan-agents.github.io/reedbank/ws',
    'data:text/html,<script>',
    'file:///etc/passwd',
    'not a url',
  ]) {
    await assert.rejects(
      () => policy.assertUrl(bad),
      (err) => err instanceof WebsnapError && err.status === 400,
      `expected refusal for ${bad}`
    )
  }
})

test('preview policy refuses non-GET/HEAD methods', async () => {
  const policy = createPreviewPolicy(target, undefined)
  const inPrefix = 'https://kellan-agents.github.io/reedbank/api'
  await policy.assertUrl(inPrefix, { method: 'GET' })
  await policy.assertUrl(inPrefix, { method: 'HEAD' })
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    await assert.rejects(
      () => policy.assertUrl(inPrefix, { method }),
      (err) => err instanceof WebsnapError && err.code === 'blocked_method',
      `expected refusal for ${method}`
    )
  }
})

test('preview policy delegates to the base address policy (defence in depth)', async () => {
  let delegated = []
  const base = { assertUrl: async (url) => { delegated.push(url) } }
  const policy = createPreviewPolicy(target, base)
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/')
  assert.deepEqual(delegated, ['https://kellan-agents.github.io/reedbank/'])
  delegated = []
  const refusingBase = { assertUrl: async () => { throw new WebsnapError('blocked_address', 400, null) } }
  const strict = createPreviewPolicy(target, refusingBase)
  await assert.rejects(() => strict.assertUrl('https://kellan-agents.github.io/reedbank/'))
})

test('preview policy never allows a private target even if an operator configures one directly', async () => {
  // Confinement is per-target; the composed address policy is what refuses
  // private addresses. Simulate it with the real classifier.
  const { assertAllowedHost } = await import('../src/addresses.js')
  const privateTarget = Object.freeze({
    url: 'https://127.0.0.1:9/x/',
    origin: 'https://127.0.0.1:9',
    pathPrefix: '/x/',
    timeoutMs: 30000,
    settleMs: 1000,
  })
  const policy = createPreviewPolicy(privateTarget, {
    assertUrl: (url) => assertAllowedHost(url, { allowPrivate: false }),
  })
  await assert.rejects(
    () => policy.assertUrl('https://127.0.0.1:9/x/'),
    (err) => err.code === 'blocked_address'
  )
})

// ---------------------------------------------------------------------------
// Service level: createApp with a fakeCore, exercising the anonymous
// routing, bounds, coalescing, sanitization, and diagnostics end to end.
// Browser-gated confinement (real proxy + real Chromium) lives in
// test/browser.test.js.
// ---------------------------------------------------------------------------

import http from 'node:http'
import { createApp } from '../src/server.js'
import { parsePreviewsConfig } from '../src/previews.js'

// A raw client whose disconnect is deterministic: destroying the request
// destroys the socket, so the server's res 'close' fires with the response
// unfinished — unlike undici fetch+AbortController, which may leave the
// connection open and merely discard the late response.
function rawGet(url) {
  const req = http.request(url, { method: 'GET' }, (res) => {
    res.resume()
    res.on('end', () => req.emit('done', res.statusCode))
  })
  req.on('error', () => {})
  req.end()
  return req
}

const liveServers = []
// after() at module scope handles the harness servers.
import { after } from 'node:test'
after(async () => {
  for (const server of liveServers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

const STUB_BASE_POLICY = { assertUrl: async () => {} }

async function startPreviewServer({ previewsRaw, limits, coreScreenshot, coreDelay, concurrency = 4 } = {}) {
  const seen = []
  const core = {
    health: () => ({ ok: true, chromium: '117.0.fake' }),
    screenshot: async (req, opts) => {
      seen.push(['screenshot', req, opts])
      if (coreDelay) await coreDelay
      if (coreScreenshot) return coreScreenshot(req, opts)
      if (req.console) {
        return {
          image: Buffer.from('fakepng').toString('base64'),
          console: [],
          page_errors: [],
          final_url: 'https://a.example/x/',
          http_status: 200,
          status_text: 'OK',
          elapsed_ms: 1,
        }
      }
      return Buffer.from('fakepng')
    },
  }
  const previews = previewsRaw === null ? null : parsePreviewsConfig(previewsRaw)
  const config = { port: 0, token: 'secret', allowPrivateAddresses: false, concurrency, previews }
  const server = http.createServer(createApp({ config, core, previewBasePolicy: STUB_BASE_POLICY, previewLimits: limits }))
  // limits are injected by re-creating the service when needed; the app
  // factory accepts them for tests.
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  liveServers.push(server)
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, seen, async stop() { server.closeAllConnections(); await new Promise((r) => server.close(r)) } }
}

const PREVIEWS_ONE = JSON.stringify({ a: { url: 'https://a.example/x/' } })

async function get(base, path, { method = 'GET', signal } = {}) {
  const res = await fetch(`${base}${path}`, { method, signal })
  const contentType = res.headers.get('content-type') ?? ''
  const text = method === 'HEAD' ? '' : await res.text()
  const json = contentType.includes('application/json') && text !== '' ? JSON.parse(text) : null
  return { status: res.status, contentType, text, json, headers: res.headers }
}

test('preview endpoints: enabled app serves an anonymous PNG with security headers', async () => {
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE })
  const r = await get(s.base, '/preview/a.png')
  assert.equal(r.status, 200)
  assert.ok(r.contentType.startsWith('image/png'))
  assert.equal(r.text, 'fakepng')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  assert.match(r.headers.get('x-robots-tag') ?? '', /noindex/)
  // exactly one render, with the frozen alias request and the confinement policy
  assert.equal(s.seen.length, 1)
  const [name, req, opts] = s.seen[0]
  assert.equal(name, 'screenshot')
  assert.equal(req.url, 'https://a.example/x/')
  assert.equal(req.full_page, false)
  assert.equal(req.format, 'png')
  assert.equal(req.console, false)
  assert.equal(req.timeout_ms, 30000)
  assert.equal(req.settle_ms, 1000)
  assert.deepEqual(req.viewport, { width: 390, height: 844, device_scale_factor: 1, mobile: true, touch: true })
  assert.equal(typeof opts?.policy?.assertUrl, 'function')
  await s.stop()
})

test('preview endpoints: authenticated routes keep requiring the token in the same app', async () => {
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE })
  const anon = await get(s.base, '/health')
  assert.equal(anon.status, 401)
  const withToken = await fetch(`${s.base}/health`, { headers: { authorization: 'Bearer secret' } })
  assert.equal(withToken.status, 200)
  const anonShot = await fetch(`${s.base}/screenshot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://93.184.216.34/' }),
  })
  assert.equal(anonShot.status, 401)
  await s.stop()
})

test('preview endpoints: disabled app keeps the old behavior exactly', async () => {
  const s = await startPreviewServer({ previewsRaw: null })
  const anon = await get(s.base, '/preview/a.png')
  assert.equal(anon.status, 401)
  assert.equal(anon.json.error, 'unauthorized')
  const tokened = await fetch(`${s.base}/preview/a.png`, { headers: { authorization: 'Bearer secret' } })
  assert.equal(tokened.status, 404)
  await s.stop()
})

test('preview endpoints: unknown aliases and shapes are 404, never a listing', async () => {
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE })
  for (const path of ['/preview/b.png', '/preview/a.txt', '/preview/a', '/preview/', '/preview', '/preview/A.png', '/preview/a.png/', '/preview/%61.png']) {
    const r = await get(s.base, path)
    assert.equal(r.status, 404, path)
    assert.deepEqual(r.json, { error: 'not_found', detail: null }, path)
  }
  assert.equal(s.seen.length, 0)
  await s.stop()
})

test('preview endpoints: strict query validation on the wire', async () => {
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE })
  for (const bad of ['?v=1', '?viewport=tablet', '?settle_ms=-1', '?settle_ms=abc', '?fresh=true', '?viewport=phone&viewport=phone']) {
    const r = await get(s.base, `/preview/a.png${bad}`)
    assert.equal(r.status, 400, bad)
    assert.equal(r.json.error, 'invalid_query', bad)
    assert.equal(r.json.detail, null)
  }
  // the good spellings still work
  const ok = await get(s.base, '/preview/a.png?viewport=desktop&settle_ms=2500')
  assert.equal(ok.status, 200)
  await s.stop()
})

test('preview endpoints: HEAD and other methods never start a render', async () => {
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE })
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
    const r = await get(s.base, '/preview/a.png', { method })
    assert.equal(r.status, 405, method)
    // HEAD responses carry no body (node suppresses it); the others say why.
    if (method !== 'HEAD') {
      assert.equal(r.json?.error, 'method_not_allowed', method)
    }
  }
  const head = await fetch(`${s.base}/preview/a.png`, { method: 'HEAD' })
  assert.equal(head.headers.get('allow'), 'GET')
  assert.equal(s.seen.length, 0)
  await s.stop()
})

test('preview endpoints: identical PNG requests coalesce into one render and then cache', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const s = await startPreviewServer({ previewsRaw: PREVIEWS_ONE, coreDelay: gate })
  const p1 = get(s.base, '/preview/a.png')
  const p2 = get(s.base, '/preview/a.png')
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(s.seen.length, 1)
  // within the TTL the second completed request is served from cache
  const r3 = await get(s.base, '/preview/a.png')
  assert.equal(r3.status, 200)
  assert.equal(s.seen.length, 1)
  // fresh=1 bypasses the cache and renders again
  const r4 = await get(s.base, '/preview/a.png?fresh=1')
  assert.equal(r4.status, 200)
  assert.equal(s.seen.length, 2)
  await s.stop()
})

test('preview endpoints: render rate limit per alias and globally with Retry-After', async () => {
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { aliasMaxRenders: 2, globalMaxRenders: 100 },
  })
  // fresh=1 each time forces real renders
  const r1 = await get(s.base, '/preview/a.png?fresh=1')
  const r2 = await get(s.base, '/preview/a.png?fresh=1')
  const r3 = await get(s.base, '/preview/a.png?fresh=1')
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r3.status, 429)
  assert.equal(r3.json.error, 'rate_limited')
  const retryAfter = Number(r3.headers.get('retry-after'))
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1)
  await s.stop()
})

test('preview endpoints: admission cap protects the queue beyond maxConcurrent', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreDelay: gate,
    limits: { maxConcurrent: 1, maxWaiting: 0 },
  })
  const p1 = get(s.base, '/preview/a.png?settle_ms=100')
  const p2 = get(s.base, '/preview/a.png?settle_ms=200')
  const r2 = await p2
  assert.equal(r2.status, 503)
  assert.equal(r2.json.error, 'busy')
  release()
  const r1 = await p1
  assert.equal(r1.status, 200)
  await s.stop()
})

test('preview endpoints: client disconnect aborts a coalesced render once no waiter remains', async () => {
  let renderCalls = 0
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: (req, opts) => {
      renderCalls++
      // the first render stays pending until its signal is aborted; later
      // renders behave normally so the recovery request can succeed
      if (renderCalls === 1) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(new WebsnapError('cancelled', 499, null)), { once: true })
        })
      }
      return Promise.resolve(Buffer.from('fakepng'))
    },
  })
  const p = rawGet(`${s.base}/preview/a.png`)
  // let the request reach the render
  await new Promise((r) => setTimeout(r, 50))
  p.destroy()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.seen.length, 1)
  assert.ok(s.seen[0][2].signal.aborted)
  // the aborted in-flight entry is cleaned up: a new request starts a fresh render
  const r2 = await get(s.base, '/preview/a.png?fresh=1')
  assert.equal(r2.status, 200)
  assert.equal(s.seen.length, 2)
  await s.stop()
})

test('preview endpoints: errors are sanitized — no internal or target URLs in any body', async () => {
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: () => { throw new WebsnapError('navigation_failed', 502, { url: 'https://a.example/x/' }) },
  })
  const r = await get(s.base, '/preview/a.png')
  assert.equal(r.status, 502)
  assert.deepEqual(r.json, { error: 'navigation_failed', detail: null })
  assert.ok(!r.text.includes('a.example'))
  const s2 = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: () => { throw new Error('boom https://internal-detail/') },
  })
  const r2 = await get(s2.base, '/preview/a.png')
  assert.equal(r2.status, 500)
  assert.deepEqual(r2.json, { error: 'internal', detail: null })
  assert.ok(!r2.text.includes('internal-detail'))
  await s.stop()
  await s2.stop()
})

test('preview policy refuses encoded path separators that could escape the prefix at the origin', async () => {
  const policy = createPreviewPolicy(target, undefined)
  // %2f / %5c are not decoded by WHATWG parsing, so a literal startsWith
  // would pass them while an origin server that decodes %2f resolves the
  // request OUTSIDE the approved prefix ("canonical path checks", issue #15).
  for (const bad of [
    'https://kellan-agents.github.io/reedbank/..%2fadmin',
    'https://kellan-agents.github.io/reedbank/%2fadmin',
    'https://kellan-agents.github.io/reedbank/%2Fadmin',
    'https://kellan-agents.github.io/reedbank/x%5cy',
    'https://kellan-agents.github.io/reedbank/%5C',
  ]) {
    await assert.rejects(
      () => policy.assertUrl(bad),
      (err) => err instanceof WebsnapError && err.code === 'blocked_address',
      `expected refusal for ${bad}`
    )
  }
  // ordinary encoded characters in asset names stay allowed
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/a%20b.png')
  await policy.assertUrl('https://kellan-agents.github.io/reedbank/caf%C3%A9.js')
})

test('preview endpoints: sustained contention drains cleanly and the admission counter returns to zero', async () => {
  // Regression for the semaphore double-increment wedge (panel finding F1):
  // every waiter handoff must add exactly one to `running`, or the counter
  // inflates until no request can ever take the fast path again and the
  // endpoints hang forever. With admission at 2 running + 4 waiting, a burst
  // of 12 gets bounded 503s — retried after the drain, everything must still
  // render.
  const gates = []
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { maxConcurrent: 2, maxWaiting: 4, aliasMaxRenders: 100, globalMaxRenders: 100 },
    // a slow-but-self-releasing render: enough wall time for real queueing,
    // no manual gate bookkeeping
    coreScreenshot: async () => {
      await new Promise((r) => setTimeout(r, 25))
      return Buffer.from('fakepng')
    },
  })
  const paths = []
  for (let i = 0; i < 12; i++) paths.push(`/preview/a.png?fresh=1&settle_ms=${100 + i}`)
  const burst = await Promise.all(paths.map((p) => get(s.base, p)))
  // bounded admission: at most 2 running + 4 waiting in flight; the overflow
  // is refused, never dropped on the floor
  for (const r of burst) assert.ok(r.status === 200 || r.status === 503, `unexpected ${r.status}`)
  const retried = await Promise.all(burst.map((r, i) => {
    if (r.status === 200) return r
    return get(s.base, paths[i])
  }))
  for (const r of retried) assert.equal(r.status, 200)
  assert.equal(s.seen.length, 12, 'every distinct key renders exactly once')
  // the service is still live and admits new work — no wedge
  const after = await get(s.base, '/preview/a.png?fresh=1&settle_ms=9000')
  assert.equal(after.status, 200)
  await s.stop()
})

test('preview endpoints: a queued request whose client disconnects never starts a render', async () => {
  let releaseFirst
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { maxConcurrent: 1, maxWaiting: 4, aliasMaxRenders: 100, globalMaxRenders: 100 },
    coreScreenshot: (req, opts) => {
      if (!releaseFirst) {
        return new Promise((resolve) => { releaseFirst = () => resolve(Buffer.from('fakepng')) })
      }
      return Buffer.from('fakepng')
    },
  })
  const first = get(s.base, '/preview/a.png?fresh=1&settle_ms=100')
  await new Promise((r) => setTimeout(r, 50))
  // a second request queues behind the held slot, then its client vanishes
  const queuedReq = rawGet(`${s.base}/preview/a.png?fresh=1&settle_ms=200`)
  await new Promise((r) => setTimeout(r, 50))
  queuedReq.destroy()
  await new Promise((r) => setTimeout(r, 50))
  releaseFirst()
  const done = await first
  assert.equal(done.status, 200)
  await new Promise((r) => setTimeout(r, 50))
  // the disconnected queued request must not have burned a render
  assert.equal(s.seen.length, 1)
  const next = await get(s.base, '/preview/a.png?fresh=1&settle_ms=300')
  assert.equal(next.status, 200)
  assert.equal(s.seen.length, 2)
  await s.stop()
})

test('preview endpoints: an admission 503 does not burn rate-limit tokens', async () => {
  let releaseFirst
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { maxConcurrent: 1, maxWaiting: 0, aliasMaxRenders: 3, globalMaxRenders: 100 },
    coreScreenshot: (req, opts) => {
      if (!releaseFirst) {
        return new Promise((resolve) => { releaseFirst = () => resolve(Buffer.from('fakepng')) })
      }
      return Buffer.from('fakepng')
    },
  })
  const first = get(s.base, '/preview/a.png?fresh=1&settle_ms=100')
  await new Promise((r) => setTimeout(r, 50))
  const refused = await get(s.base, '/preview/a.png?fresh=1&settle_ms=200')
  assert.equal(refused.status, 503)
  releaseFirst()
  assert.equal((await first).status, 200)
  // three renders allowed per window; one already ran, the 503 must not
  // have counted, so two more fit — the second one proves the token math.
  const second = await get(s.base, '/preview/a.png?fresh=1&settle_ms=300')
  const third = await get(s.base, '/preview/a.png?fresh=1&settle_ms=400')
  assert.equal(second.status, 200)
  assert.equal(third.status, 200)
  await s.stop()
})
test('preview endpoints: diagnostics sanitize URLs out of console and page-error text', async () => {
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: (req) => {
      assert.equal(req.console, true)
      return {
        image: '',
        console: [
          { type: 'error', text: 'Failed to load https://a.example/x/final resource' },
          { type: 'log', text: 'stack: at fn (wss://a.example/x/final:1:1)' },
        ],
        page_errors: ['Uncaught Error: boom at https://a.example/x/final:10:5'],
        final_url: 'https://a.example/x/final',
        http_status: 200,
        status_text: 'OK',
        elapsed_ms: 5,
      }
    },
  })
  const r = await get(s.base, '/preview/a.json')
  assert.equal(r.status, 200)
  const body = r.text
  assert.ok(!body.includes('a.example'), 'no raw URLs may appear in diagnostics')
  assert.ok(body.includes('[url]'), 'URLs are visibly replaced, not silently dropped')
  assert.equal(r.json.console.length, 2)
  assert.equal(r.json.page_errors.length, 1)
  await s.stop()
})

test('preview endpoints: a live request for a key whose queued render was aborted still gets a response', async () => {
  // Panel round 2 (Ergo F4): client A queues key K and disconnects; the
  // entry is aborted but lingers in the in-flight table. A live client B
  // asking for K must not attach to the doomed entry and hang — it must get
  // a fresh render (or an error), never silence.
  let releaseFirst
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { maxConcurrent: 1, maxWaiting: 4, aliasMaxRenders: 100, globalMaxRenders: 100 },
    coreScreenshot: (req, opts) => {
      if (!releaseFirst) {
        return new Promise((resolve) => { releaseFirst = () => resolve(Buffer.from('fakepng')) })
      }
      return Buffer.from('fakepng')
    },
  })
  const first = get(s.base, '/preview/a.png?fresh=1&settle_ms=100')
  await new Promise((r) => setTimeout(r, 50))
  const doomed = rawGet(`${s.base}/preview/a.png?fresh=1&settle_ms=200`)
  await new Promise((r) => setTimeout(r, 50))
  doomed.destroy()
  await new Promise((r) => setTimeout(r, 50))
  // a LIVE client asks for the same key the aborted one queued
  const live = get(s.base, '/preview/a.png?fresh=1&settle_ms=200')
  await new Promise((r) => setTimeout(r, 50))
  releaseFirst()
  assert.equal((await first).status, 200)
  const liveResult = await live
  assert.ok(liveResult.status === 200 || liveResult.status === 503, `expected a response, got silence-risk ${liveResult.status}`)
  assert.equal(liveResult.status, 200, 'the live client gets its own render')
  await s.stop()
})
test('preview endpoints: at the minimum concurrency, previews leave a slot for authenticated traffic', async () => {
  // Panel round 3 (DeepSeek F1): with WEBSNAP_CONCURRENCY=2 (the minimum the
  // config gate allows), previews must not be able to occupy BOTH render
  // slots — the admission cap derives as concurrency-1.
  const gates = []
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    concurrency: 2,
    coreScreenshot: () => new Promise((resolve) => gates.push(() => resolve(Buffer.from('fakepng')))),
  })
  const p1 = get(s.base, '/preview/a.png?fresh=1&settle_ms=100')
  const p2 = get(s.base, '/preview/a.png?fresh=1&settle_ms=200')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(s.seen.length, 1, 'only one preview render runs at concurrency 2 — one slot stays free')
  gates[0]()
  assert.equal((await p1).status, 200)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.seen.length, 2, 'the queued preview renders after the first completes')
  gates[1]()
  assert.equal((await p2).status, 200)
  await s.stop()
})

test('preview endpoints: a settled stale entry cannot evict a newer in-flight entry for the same key', async () => {
  // Panel round 3 (DeepSeek F4): E1's abort removes it from the in-flight
  // table; a live request creates E2 for the same key. When E1 later
  // settles, its cleanup must not delete E2 — a third request must still
  // coalesce onto E2 rather than start a duplicate render.
  const gates = []
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    limits: { maxConcurrent: 2, maxWaiting: 4, aliasMaxRenders: 100, globalMaxRenders: 100 },
    coreScreenshot: () => new Promise((resolve) => gates.push(() => resolve(Buffer.from('fakepng')))),
  })
  const fill1 = get(s.base, '/preview/a.png?fresh=1&settle_ms=900')
  const fill2 = get(s.base, '/preview/a.png?fresh=1&settle_ms=901')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.seen.length, 2, 'both slots are held')
  const doomed = rawGet(`${s.base}/preview/a.png?fresh=1&settle_ms=200`)
  await new Promise((r) => setTimeout(r, 50))
  doomed.destroy()
  await new Promise((r) => setTimeout(r, 50))
  const live = get(s.base, '/preview/a.png?fresh=1&settle_ms=200')
  await new Promise((r) => setTimeout(r, 50))
  gates[0]() // fill1 completes; the doomed entry wakes, sees its aborted
  // signal, settles, and its cleanup runs HERE — between E2's registration
  // and E2's render.
  await new Promise((r) => setTimeout(r, 100))
  const third = get(s.base, '/preview/a.png?fresh=1&settle_ms=200')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.seen.length, 3, 'the third request coalesced onto the live E2, not a duplicate')
  for (const g of gates.splice(0)) g()
  assert.equal((await fill2).status, 200)
  assert.equal((await live).status, 200)
  assert.equal((await third).status, 200)
  await s.stop()
})

test('preview endpoints: diagnostics sanitize status_text and scheme-relative or mixed-case URLs', async () => {
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: (req) => ({
      image: '',
      console: [
        { type: 'log', text: 'mixed case HTTPS://A.EXAMPLE/x/y here' },
        { type: 'log', text: 'protocol relative //a.example/z/path here' },
      ],
      page_errors: [],
      final_url: 'https://a.example/x/',
      http_status: 200,
      status_text: 'OK — from https://a.example/x/',
      elapsed_ms: 1,
    }),
  })
  const r = await get(s.base, '/preview/a.json')
  assert.equal(r.status, 200)
  const body = r.text
  assert.ok(!body.includes('a.example'), 'no raw or case-variant URLs in diagnostics')
  assert.ok(body.includes('[url]'))
  await s.stop()
})

test('createApp refuses a preview-enabled app that loadConfig would refuse (defence in depth)', () => {
  const previews = parsePreviewsConfig(PREVIEWS_ONE)
  const core = { health: () => ({ ok: true, chromium: 'fake' }), screenshot: async () => Buffer.alloc(0) }
  assert.throws(
    () => createApp({ config: { port: 0, token: 'secret', allowPrivateAddresses: false, concurrency: 1, previews }, core }),
    (err) => /WEBSNAP_CONCURRENCY/.test(err.message)
  )
  assert.throws(
    () => createApp({ config: { port: 0, token: 'secret', allowPrivateAddresses: true, concurrency: 4, previews }, core }),
    (err) => /ALLOW_PRIVATE_ADDRESSES/.test(err.message)
  )
  // and the production shape still constructs
  const app = createApp({ config: { port: 0, token: 'secret', allowPrivateAddresses: false, concurrency: 4, previews }, core })
  assert.equal(typeof app, 'function')
})

test('preview endpoints: diagnostics JSON reports status and console, capped, without URLs or image bytes', async () => {
  const s = await startPreviewServer({
    previewsRaw: PREVIEWS_ONE,
    coreScreenshot: (req) => {
      assert.equal(req.console, true)
      return {
        image: 'QkFTRTY0SU1BR0VET1ROVFRIRVNUQQ==',
        console: Array.from({ length: 80 }, (_, i) => ({ type: 'log', text: `line-${i}-` + 'x'.repeat(500) })),
        page_errors: ['err-' + 'y'.repeat(600)],
        final_url: 'https://a.example/x/final',
        http_status: 404,
        status_text: 'Not Found',
        elapsed_ms: 42,
      }
    },
  })
  const r = await get(s.base, '/preview/a.json')
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.alias, 'a')
  assert.deepEqual(r.json.viewport, { name: 'phone', width: 390, height: 844 })
  assert.equal(r.json.http_status, 404)
  assert.equal(r.json.status_text, 'Not Found')
  assert.equal(r.json.console.length, 50)
  assert.ok(r.json.console[0].text.length <= 400)
  assert.ok(r.json.page_errors.length <= 20)
  assert.ok(r.json.page_errors[0].length <= 400)
  assert.equal(r.json.elapsed_ms, 42)
  assert.ok(typeof r.json.rendered_at === 'string')
  const body = r.text
  assert.ok(!body.includes('final'), 'no final_url in body')
  assert.ok(!body.includes('QkFTRTY0'), 'no image bytes in body')
  assert.ok(!body.includes('a.example'), 'no target URL in body')
  // diagnostics are never cached: every request renders
  await get(s.base, '/preview/a.json')
  assert.equal(s.seen.length, 2)
  await s.stop()
})
