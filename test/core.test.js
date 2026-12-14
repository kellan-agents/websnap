import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebsnapError } from '../src/errors.js'
import { createCore } from '../src/core.js'
import { parseScreenshotBody, parsePdfBody } from '../src/validate.js'

const url = 'https://example.com/'

// The one main frame every fake request belongs to by default; requests
// from iframes or popups pass a different frame object.
const MAINFRAME = {}

// A fake Playwright chromium stack: launch -> browser -> newContext -> page.
// Failure injection is configured per test through the overrides.
function fakeChromium(overrides = {}) {
  const listeners = {}
  const calls = { launch: [], newContext: [], contextCloses: [], goto: [], screenshot: [], pdf: [], route: [], routeWebSocket: [] }
  let routeHandler = null
  let wsHandler = null
  // Each launch makes a fresh browser handle; a relaunch is observable via
  // calls.launch.length, and "disconnecting" flips the connected flag.
  let connected = true
  let latestBrowser = null
  const makeBrowser = () => ({
    version: () => '117.0.fake',
    isConnected: () => connected,
    on: (evt, fn) => {
      listeners['browser:' + evt] = fn
    },
    newContext: async (opts) => {
      calls.newContext.push(opts)
      if (overrides.hangContext) return new Promise(() => {})
      return {
    newPage: async () => {
      if (overrides.newPageFails) throw new Error('page creation failed')
      return page
    },
    close: async () => {
      calls.contextCloses.push(opts)
    },
        route: async (pattern, handler) => {
          calls.route.push(pattern)
          routeHandler = handler
        },
        routeWebSocket: async (pattern, handler) => {
          calls.routeWebSocket.push(pattern)
          wsHandler = handler
        },
      }
    },
    close: async () => {},
  })
  latestBrowser = makeBrowser()
  const page = {
    on: (evt, fn) => {
      listeners[evt] = fn
    },
    mainFrame: () => MAINFRAME,
    goto: async (gotoUrl, opts) => {
      calls.goto.push({ url: gotoUrl, opts })
      // The fake honors a registered context route the way Chromium does:
      // the request is checked before it is "sent", and an abort fails goto.
      if (routeHandler) {
        let aborted = false
        await routeHandler({
          request: () => ({
            url: () => gotoUrl,
            method: () => 'GET',
            postDataBuffer: () => null,
            headers: () => ({}),
            isNavigationRequest: () => true,
            frame: () => MAINFRAME,
          }),
          fetch: async () => ({ status: () => 200, headers: () => ({}) }),
          fulfill: async () => {},
          abort: async () => {
            aborted = true
          },
        })
        if (aborted) throw new Error('net::ERR_FAILED')
      }
      if (overrides.goto) return overrides.goto(gotoUrl, opts)
      // A loaded page emits console output and sometimes page errors.
      listeners.console?.({ type: () => 'log', text: () => 'from fixture' })
      listeners.pageerror?.(new Error('fixture page error'))
      // A real goto resolves with the navigation Response (or null for a
      // 204/205) — always carrying status()/statusText(), like Playwright's.
      return { status: () => 200, statusText: () => 'OK' }
    },
    screenshot: async (opts) => {
      calls.screenshot.push(opts)
      if (overrides.screenshot) return overrides.screenshot(opts)
      return Buffer.from('fakepng')
    },
    pdf: async (opts) => {
      calls.pdf.push(opts)
      if (overrides.pdf) return overrides.pdf(opts)
      return Buffer.from('%PDF-fake')
    },
    locator: (sel) => ({
      waitFor: async (opts) => {
        if (overrides.locatorWaitFor) return overrides.locatorWaitFor(sel, opts)
      },
      screenshot: async (opts) => {
        if (overrides.locatorScreenshot) return overrides.locatorScreenshot(sel, opts)
        return Buffer.from('fakepng-element')
      },
    }),
    url: () => (typeof overrides.finalUrl === 'function' ? overrides.finalUrl() : (overrides.finalUrl ?? 'https://example.com/final')),
    waitForTimeout: async (ms) => {
      calls.waitForTimeout = calls.waitForTimeout || []
      calls.waitForTimeout.push(ms)
    },
    evaluate: async (fn) => (overrides.evaluate ? overrides.evaluate(fn) : { width: 100, height: 100 }),
    content: async () => {
      if (overrides.content) return overrides.content()
      return '<html><body>fake rendered DOM</body></html>'
    },
  }
  return {
    chromium: { launch: async (launchOpts) => {
      calls.launch.push(launchOpts ?? {})
      if (overrides.launchDelayMs) await new Promise((resolve) => setTimeout(resolve, overrides.launchDelayMs))
      latestBrowser = makeBrowser()
      return latestBrowser
    } },
    get browser() { return latestBrowser },
    page,
    calls,
    listeners,
    getRouteHandler: () => routeHandler,
    getWsHandler: () => wsHandler,
    disconnect: () => {
      connected = false
      listeners['browser:disconnected']?.()
      connected = true
    },
  }
}

const shot = (body) => parseScreenshotBody(body).req

const allowAllPolicy = { assertUrl: async () => {}, assertIp: async () => {} }
const blockPrivatePolicy = {
  assertUrl: async (u) => {
    if (u.includes('192.168.1.1')) throw new WebsnapError('blocked_address', 400, { url: u })
  },
  assertIp: async (ip) => {
    if (ip === '10.0.0.5') throw new WebsnapError('blocked_address', 400, { ip })
  },
}
// A successful goto needs a response with a public connected address, or the
// fail-closed serverAddr rule would refuse it.
const gotoPublicIp = { goto: async () => ({ serverAddr: () => ({ ipAddress: '93.184.216.34', port: 443 }) }) }

async function makeCore(overrides, policy, concurrency) {
  const fake = fakeChromium(overrides)
  const core = createCore({ chromium: fake.chromium, policy, concurrency })
  await core.start()
  return { core, fake }
}

async function assertRejectsWith(promise, { code, status }) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof WebsnapError)
    assert.equal(err.code, code)
    assert.equal(err.status, status)
    return true
  })
}

test('screenshot returns the page image and drives goto with the plan', async () => {
  const { core, fake } = await makeCore()
  const result = await core.screenshot(shot({ url }))
  assert.ok(Buffer.isBuffer(result))
  assert.equal(result.toString(), 'fakepng')
  assert.deepEqual(fake.calls.goto, [{ url, opts: { waitUntil: 'load', timeout: 30000 } }])
  assert.equal(fake.calls.newContext.length, 1)
  assert.deepEqual(fake.calls.newContext[0].viewport, { width: 1280, height: 720 })
})

test('each screenshot gets a fresh context', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url }))
  await core.screenshot(shot({ url }))
  assert.equal(fake.calls.newContext.length, 2)
})

test('goto failure surfaces as 502 navigation_failed', async () => {
  const { core } = await makeCore({ goto: () => Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED')) })
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'navigation_failed', status: 502 })
})

test('a timeout waiting for the selector is 404 selector_not_found', async () => {
  const { core } = await makeCore({
    locatorWaitFor: () => {
      const err = new Error('locator wait timeout')
      err.name = 'TimeoutError'
      return Promise.reject(err)
    },
  })
  await assertRejectsWith(core.screenshot(shot({ url, selector: '#missing' })), { code: 'selector_not_found', status: 404 })
})

test('a timeout on the selector screenshot is 404 selector_not_found', async () => {
  const { core } = await makeCore({
    locatorScreenshot: () => {
      const err = new Error('locator timeout')
      err.name = 'TimeoutError'
      return Promise.reject(err)
    },
  })
  await assertRejectsWith(core.screenshot(shot({ url, selector: '#missing' })), { code: 'selector_not_found', status: 404 })
})

test('settle_ms waits before the capture in the plain flow', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url, settle_ms: 2000, timeout_ms: 20000 }))
  assert.deepEqual(fake.calls.waitForTimeout, [2000])
  assert.equal(fake.calls.screenshot.length, 1, 'capture still runs after the settle')
})

test('settle_ms waits in the selector flow after the selector is found', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url, selector: '#hero', settle_ms: 1500, timeout_ms: 20000 }))
  assert.deepEqual(fake.calls.waitForTimeout, [1500])
  assert.equal(fake.calls.screenshot.length, 0, 'element capture, not page capture')
})

test('no settle happens when settle_ms is absent', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url }))
  assert.deepEqual(fake.calls.waitForTimeout ?? [], [])
})

test('a non-timeout selector error is 400 invalid_selector', async () => {
  const { core } = await makeCore({
    locatorScreenshot: () => Promise.reject(new Error('unexpected token')),
  })
  await assertRejectsWith(core.screenshot(shot({ url, selector: '<<' })), { code: 'invalid_selector', status: 400 })
})

test('console capture returns base64 image, logs, errors, final url, elapsed', async () => {
  const { core } = await makeCore()
  const result = await core.screenshot(shot({ url, console: true }))
  assert.equal(Buffer.isBuffer(result), false)
  assert.equal(Buffer.from(result.image, 'base64').toString(), 'fakepng')
  assert.deepEqual(result.console, [{ type: 'log', text: 'from fixture' }])
  assert.deepEqual(result.page_errors, ['Error: fixture page error'])
  assert.equal(result.final_url, 'https://example.com/final')
  assert.equal(typeof result.elapsed_ms, 'number')
  assert.ok(result.elapsed_ms >= 0)
})

test('a DOM read that fails after the capture maps to capture_failed, not a raw error', async () => {
  const { core } = await makeCore({ content: () => { throw new Error('target closed') } })
  await assertRejectsWith(core.screenshot(shot({ url, html: true })), { code: 'capture_failed', status: 502 })
})

test('html capture returns the rendered DOM in the envelope', async () => {
  const { core } = await makeCore()
  const result = await core.screenshot(shot({ url, html: true }))
  assert.equal(result.html, '<html><body>fake rendered DOM</body></html>')
  assert.equal(Buffer.from(result.image, 'base64').toString(), 'fakepng')
  assert.equal(result.console, null)
})

test('console envelope reports the landing http status from the goto response', async () => {
  const { core } = await makeCore({
    goto: async () => ({ status: () => 404, statusText: () => 'Not Found' }),
  })
  const result = await core.screenshot(shot({ url, console: true }))
  assert.equal(result.http_status, 404)
  assert.equal(result.status_text, 'Not Found')
})

test('a goto that resolves without a response reports http_status null', async () => {
  // Playwright resolves goto with null for a 204/205 response: the capture
  // still succeeds, and the honest status report is null, not a guess.
  const { core } = await makeCore({ goto: async () => null })
  const result = await core.screenshot(shot({ url, console: true }))
  assert.equal(result.http_status, null)
  assert.equal(result.status_text, null)
})

test('a selector shot requests the element screenshot', async () => {
  const { core, fake } = await makeCore()
  const result = await core.screenshot(shot({ url, selector: '#hero' }))
  assert.equal(result.toString(), 'fakepng-element')
  assert.equal(fake.calls.screenshot.length, 0, 'page.screenshot must not run for selector shots')
})

test('pdf returns the page pdf and passes plan options', async () => {
  const { core, fake } = await makeCore()
  const req = parsePdfBody({ url }).req
  const result = await core.pdf(req)
  assert.equal(result.toString(), '%PDF-fake')
  assert.deepEqual(fake.calls.pdf, [{ format: 'A4', printBackground: true }])
})

test('pdf navigation failure surfaces as 502 navigation_failed', async () => {
  const { core } = await makeCore({ goto: () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')) })
  const req = parsePdfBody({ url }).req
  await assertRejectsWith(core.pdf(req), { code: 'navigation_failed', status: 502 })
})

test('health reports the browser version', async () => {
  const { core } = await makeCore()
  assert.deepEqual(core.health(), { ok: true, chromium: '117.0.fake' })
})

test('health reports ok:false and no version once the browser dies', async () => {
  const { core, fake } = await makeCore()
  fake.disconnect()
  assert.deepEqual(core.health(), { ok: false, chromium: null })
  await core.stop()
})

test('a dead browser is relaunched for the next job', async () => {
  const { core, fake } = await makeCore()
  const launchesBefore = fake.calls.launch.length
  fake.disconnect()
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng')
  assert.equal(fake.calls.launch.length, launchesBefore + 1, 'exactly one relaunch')
  await core.stop()
})

test('Chromium launches with the sandbox on, WebRTC UDP disabled, and QUIC disabled', async () => {
  const { core, fake } = await makeCore()
  await core.stop()
  assert.deepEqual(fake.calls.launch, [{
    chromiumSandbox: true,
    // R2-2: WebRTC is UDP and never enters the HTTP proxy; without this
    // flag a page can STUN-probe internal UDP services (127.0.0.1, LAN).
    // QUIC carries WebTransport — the one browser channel besides WebSocket
    // that neither context.route nor routeWebSocket intercepts; disabling it
    // breaks WebTransport handshakes entirely (panel round 2, Ergo F5).
    args: [
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-quic',
    ],
  }])
})

test('every context registers a request-level policy route', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.screenshot(shot({ url }))
  assert.deepEqual(fake.calls.route, ['**'], 'one catch-all route per context')
  assert.equal(fake.calls.newContext.length, 1)
  await core.stop()
})

test('a request the policy refuses is aborted, never continued', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  assert.ok(handler, 'a route handler must be registered')
  const stub = (u) => {
    const s = {
      request: () => ({ url: () => u, method: () => 'GET', postDataBuffer: () => null, headers: () => ({}), isNavigationRequest: () => false, frame: () => MAINFRAME }),
      fetched: [],
      fulfilled: null,
      aborted: false,
      fetch: async (opts) => {
        s.fetched.push(opts.url)
        return { status: () => 200, headers: () => ({}) }
      },
      fulfill: async (opts) => {
        s.fulfilled = opts.response
      },
      abort: async () => {
        s.aborted = true
      },
    }
    return s
  }
  const blocked = stub('http://192.168.1.1/secret')
  await handler(blocked)
  assert.equal(blocked.aborted, true, 'blocked request aborted')
  assert.equal(blocked.fetched.length, 0, 'blocked request never fetched')
  assert.equal(blocked.fulfilled, null)
  const allowed = stub('https://example.com/')
  await handler(allowed)
  assert.equal(allowed.fetched.length, 1, 'allowed request fetched once')
  assert.ok(allowed.fulfilled, 'allowed request fulfilled')
  assert.equal(allowed.aborted, false)
  await core.stop()
})

test('a redirect Location the policy refuses is aborted before the hop is fetched', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://example.com/redirect', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    { 'https://example.com/redirect': () => ({ status: () => 302, headers: () => ({ location: 'http://192.168.1.1/inner' }) }) }
  )
  await handler(s)
  assert.equal(s.aborted, true, 'the redirect is aborted at the Location check')
  assert.deepEqual(s.fetched.map((f) => f.url), ['https://example.com/redirect'], 'the blocked hop must never be fetched')
  assert.equal(s.fulfilled, null, 'nothing is fulfilled to the browser')
  await core.stop()
})

// A route stub whose fetch models the REAL route.fetch fallback semantics:
// any option not explicitly overridden falls back to the original request
// (the class of bug the round-2 review caught — fakes kinder than the API).
function hopStub(req, responses) {
  const s = {
    request: () => ({
      url: () => req.url,
      method: () => req.method,
      postDataBuffer: () => req.postDataBuffer,
      headers: () => req.headers,
      isNavigationRequest: () => req.isNavigationRequest(),
      // Model the real API: frames come from the REQUEST, not the route
      // (Route has no frame() method — caught on the sprite after the
      // unit fakes modeled a nonexistent one and the real suite failed).
      frame: () => (req.frame ? req.frame() : MAINFRAME),
    }),
    fetched: [],
    fulfilled: null,
    aborted: false,
    fetch: async (opts) => {
      s.fetched.push({
        url: opts.url ?? req.url,
        method: opts.method ?? req.method,
        postData: opts.postData ?? req.postDataBuffer,
        headers: { ...(opts.headers ?? req.headers) },
        timeout: opts.timeout,
      })
      const maker = responses[opts.url ?? req.url]
      return maker ? maker() : { status: () => 200, headers: () => ({}) }
    },
    fulfill: async (opts) => {
      s.fulfilled = opts.response
    },
    abort: async () => {
      s.aborted = true
    },
  }
  return s
}

test('every route fetch gets the job timeout_ms, not Playwright default 30s', async () => {
  // R2-8 (round-2 review): route.fetch inherits the API request context's
  // 30s default, so a response slower than 30s failed even when timeout_ms
  // explicitly allowed more — the hidden cap contradicted the documented
  // contract. The handler must forward the job's timeout_ms to every fetch;
  // the job-wide deadline in runBounded still bounds the total.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url, timeout_ms: 95000 }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://example.com/slow', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    {}
  )
  await handler(s)
  assert.equal(s.fetched.length, 1)
  assert.equal(s.fetched[0].timeout, 95000, 'the fetch gets the job budget, not the hidden 30s default')
  await core.stop()
})

test('every proxied fetch sends accept-encoding: identity (no compression bombs)', async () => {
  // R3-1: route.fetch buffers the DECODED body in Node while content-length
  // holds the compressed size, so a gzip bomb passed the 128 MiB cap. With
  // identity encoding there is no decode: the declared length is the real
  // one, and the cap bites.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    {
      url: 'https://a.example/x',
      method: 'GET',
      postDataBuffer: null,
      headers: { 'accept-encoding': 'gzip, deflate, br' },
      isNavigationRequest: () => false,
    },
    { 'https://a.example/x': () => ({ status: () => 302, headers: () => ({ location: 'https://b.example/y' }) }) }
  )
  await handler(s)
  assert.equal(s.fetched.length, 2, 'the hop is followed inside the proxy')
  assert.equal(s.fetched[0].headers['accept-encoding'], 'identity')
  assert.equal(s.fetched[1].headers['accept-encoding'], 'identity')
  await core.stop()
})

test('an oversized redirect-hop body is refused before the hop is followed', async () => {
  // R3-2: hop responses were never size-checked — a huge 3xx body stayed
  // buffered in Node until the context closed.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://a.example/r', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    {
      'https://a.example/r': () => ({
        status: () => 302,
        headers: () => ({ location: 'https://b.example/y', 'content-length': String(200 * 1024 * 1024) }) }),
    }
  )
  await handler(s)
  assert.equal(s.fetched.length, 1, 'the hop with the oversized body must never be fetched')
  assert.equal(s.aborted, true, 'the request is aborted, not fulfilled')
  await core.stop()
})

test('every fetched response is disposed once the handler is done with it', async () => {
  // R3-3: responses were never dispose()d, so every buffered body stayed
  // in Node until the context closed.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const hopResp = { status: () => 302, headers: () => ({ location: 'https://b.example/end' }) }
  const finalResp = { status: () => 200, headers: () => ({}) }
  const disposed = []
  hopResp.dispose = async () => { disposed.push('hop') }
  finalResp.dispose = async () => { disposed.push('final') }
  const s = hopStub(
    { url: 'https://a.example/chain', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    { 'https://a.example/chain': () => hopResp, 'https://b.example/end': () => finalResp }
  )
  await handler(s)
  assert.equal(s.fulfilled, finalResp, 'the final response is fulfilled to the browser')
  assert.deepEqual(disposed, ['hop', 'final'], 'the hop buffer is freed before following; the final buffer after fulfilling')
  await core.stop()
})

test('a garbage or negative content-length is treated as unknown and passes the cap', async () => {
  // The bar's R3-3 rule: missing, garbage or negative lengths are unknown,
  // and unknown lengths pass (documented residual — the unhandledRejection
  // handler exits and the supervisor restarts). Only a valid integer above
  // the cap may abort.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  for (const bad of ['garbage', '-5', 'NaN', '1.5e400']) {
    const s = hopStub(
      { url: 'https://a.example/f', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
      { 'https://a.example/f': () => ({ status: () => 200, headers: () => ({ 'content-length': bad }) }) }
    )
    await handler(s)
    assert.equal(s.aborted, false, `garbage length ${bad} must not abort`)
    assert.ok(s.fulfilled, `garbage length ${bad} must be fulfilled as an unknown-length body`)
  }
  await core.stop()
})

test('a blocked iframe navigation does not change the main frame error class (R3-6)', async () => {
  // isNavigationRequest() is true for iframes and popups too; a blocked
  // subframe navigation must not make the job answer blocked_address when
  // the MAIN frame failed for an unrelated reason.
  const { core, fake } = await makeCore(
    {
      goto: async () => {
        const handler = fake.getRouteHandler()
        await handler(
          hopStub(
            { url: 'http://192.168.1.1/frame', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true, frame: () => ({ id: 'iframe-1' }) },
            {}
          )
        )
        throw new Error('net::ERR_TIMED_OUT')
      },
    },
    blockPrivatePolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'navigation_failed', status: 502 })
  await core.stop()
})

test('a popup navigation does not replace the landing URL the re-check validates (R3-6)', async () => {
  // Rebinding model: the main frame's landing was allowed at fetch time but
  // must be re-validated after capture. A popup that loads mid-capture must
  // not overwrite that landing URL — the re-check must still catch the flip.
  let rebindFlipped = false
  const rebindPolicy = {
    assertUrl: async (u) => {
      if (u === 'http://victim.example/' && rebindFlipped) {
        throw new WebsnapError('blocked_address', 400, { url: u })
      }
    },
  }
  const { core, fake } = await makeCore(
    {
      goto: async () => ({}),
      finalUrl: () => 'http://victim.example/',
      screenshot: async () => {
        rebindFlipped = true
        const handler = fake.getRouteHandler()
        await handler(
          hopStub(
            { url: 'https://popup.example/', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true, frame: () => ({ id: 'popup' }) },
            { 'https://popup.example/': () => ({ status: () => 200, headers: () => ({}) }) }
          )
        )
        return Buffer.from('fakepng')
      },
    },
    rebindPolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url: 'http://victim.example/' })), { code: 'blocked_address', status: 400 })
  await core.stop()
})

test('a selector capture interrupted by a policy abort is capture_failed, not invalid_selector (R3-10)', async () => {
  // The finding-2 scenario: the selector is valid and present, but the page
  // navigates itself to a blocked URL mid-capture, the proxy aborts the
  // navigation, and the in-flight selector capture is torn down with a
  // non-timeout error. That is an interrupted capture (502), not a client
  // error about the selector (400).
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      locatorScreenshot: async () => {
        const handler = fake.getRouteHandler()
        await handler(
          hopStub(
            { url: 'http://192.168.1.1/selfnav', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true, frame: () => MAINFRAME },
            {}
          )
        )
        throw new Error('Target page, context or browser has been closed')
      },
    },
    blockPrivatePolicy
  )
  await assertRejectsWith(
    core.screenshot(shot({ url, selector: 'pre' })),
    { code: 'capture_failed', status: 502 }
  )
  await core.stop()
})

test('a policy-refused WebSocket target is closed before the handshake is relayed (R3-4)', async () => {
  // WebSocket handshakes never enter context.route — they were the one
  // request class that bypassed the policy entirely. routeWebSocket closes
  // a refused ws:// target locally; an allowed one is relayed normally.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const wsHandler = fake.getWsHandler()
  assert.ok(wsHandler, 'a WebSocket route handler must be registered')
  const closed = []
  const connected = []
  const ws = (u) => ({
    url: () => u,
    close: async (opts) => closed.push({ u, opts }),
    connectToServer: async () => connected.push(u),
  })
  await wsHandler(ws('ws://192.168.1.1/wsprobe'))
  await wsHandler(ws('wss://example.com/ws'))
  assert.equal(closed.length, 1, 'the refused target is closed, never relayed')
  assert.equal(closed[0].u, 'ws://192.168.1.1/wsprobe')
  assert.equal(closed[0].opts.code, 1008)
  assert.deepEqual(connected, ['wss://example.com/ws'], 'allowed WebSocket targets are relayed to their servers')
  await core.stop()
})

test('an earlier blocked navigation does not turn a later bad selector into capture_failed (R4-G)', async () => {
  // guards.blocked records the whole job: without a reset at the start of
  // the selector phase, an EARLIER aborted self-navigation made any later
  // selector error map to capture_failed (502) instead of invalid_selector
  // (400). Only interruptions DURING the capture may claim capture_failed.
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      goto: async () => {
        const handler = fake.getRouteHandler()
        await handler(
          hopStub(
            { url: 'http://192.168.1.1/early-nav', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true, frame: () => MAINFRAME },
            {}
          )
        )
        return { serverAddr: () => ({ ipAddress: '93.184.216.34', port: 443 }) }
      },
      locatorScreenshot: () => {
        const err = new Error('invalid selector: unmatched parenthesis')
        return Promise.reject(err)
      },
    },
    blockPrivatePolicy
  )
  await assertRejectsWith(
    core.screenshot(shot({ url, selector: 'pre(' })),
    { code: 'invalid_selector', status: 400 }
  )
  await core.stop()
})

test('a cancelled job closes its context immediately, not when the abandoned render finishes (R4-B)', async () => {
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      screenshot: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return Buffer.from('late-fakepng')
      },
    },
    allowAllPolicy
  )
  const controller = new AbortController()
  const job = core.screenshot(shot({ url, timeout_ms: 10000 }), { signal: controller.signal })
  // Let the work get past newPage + goto, then cancel the client.
  const startedAt = Date.now()
  while (fake.calls.newContext.length === 0 && Date.now() - startedAt < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(fake.calls.newContext.length, 1, 'the job must reach its context before the cancel')
  controller.abort()
  await assertRejectsWith(job, { code: 'cancelled', status: 499 })
  assert.equal(
    fake.calls.contextCloses.length,
    1,
    'the context is closed at cancel time — the abandoned render must not keep it alive past its queue slot'
  )
  await core.stop()
})

test('the route handler never throws: a broken request object degrades to an abort', async () => {
  // With the crash-exit backstop (R3-8), an exception escaping the
  // per-request handler is a whole-service crash. Any error — even from
  // Playwright's own request object — must abort that one request instead.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://example.com/x', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    {}
  )
  const originalUrl = s.request().url
  s.request = () => {
    throw new Error('request object exploded')
  }
  await handler(s) // must not reject
  assert.equal(s.aborted, true, 'a broken request degrades to an abort, never a thrown escape')
  await core.stop()
})

test('an encoded response passes through: the amplifier is a documented residual (R5-1)', async () => {
  // Round-5 verdict on the round-4 bomb refusal: route.fetch has already
  // downloaded and DECODED the body before any header check runs, so
  // refusing content-encoding responses bounds nothing — and it broke
  // ordinary pages (valid gzipped HTML -> 502; servers may even echo
  // 'content-encoding: identity'). The refusal is gone; the identity
  // REQUEST stays (honest servers then declare truthful lengths). The
  // amplification (a 1 MB gzip briefly costing 1-2 GB decoded) is a
  // documented memory residual like the chunked-body one.
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  for (const encoding of ['gzip', 'identity']) {
    const s = hopStub(
      { url: 'https://example.com/doc', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
      {
        'https://example.com/doc': () => ({
          status: () => 200,
          headers: () => ({ 'content-encoding': encoding }),
        }),
      }
    )
    await handler(s)
    assert.equal(s.aborted, false, `an encoded (or identity-echoed) response is not refused`)
    assert.ok(s.fulfilled, 'the page gets its content; the amplifier is the documented residual')
  }
  await core.stop()
})

test('a fulfill failure still disposes the fetched response (R4-H)', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const resp = { status: () => 200, headers: () => ({}) }
  const disposed = []
  resp.dispose = async () => { disposed.push('final') }
  const s = hopStub(
    { url: 'https://example.com/x', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    { 'https://example.com/x': () => resp }
  )
  s.fulfill = async () => {
    throw new Error('Route is already handled!')
  }
  await handler(s) // must not reject (the never-throwing handler)
  assert.deepEqual(disposed, ['final'], 'the buffered body is freed even when fulfillment fails')
  await core.stop()
})

test('contexts are created with serviceWorkers blocked (R4-C)', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.screenshot(shot({ url }))
  assert.equal(fake.calls.newContext[0].serviceWorkers, 'block')
  await core.stop()
})

test('a newPage failure after context creation closes the context (R5-3)', async () => {
  // A deadline during setup plus a page-creation failure used to leak the
  // context: state.context is registered only after newPage() RETURNS, and
  // newPage itself never closed what it had created before throwing.
  const { core, fake } = await makeCore({ newPageFails: true }, allowAllPolicy)
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'capture_failed', status: 502 })
  assert.equal(fake.calls.contextCloses.length, 1, 'the context created before the failure is closed')
  await core.stop()
})

test('a failed pdf job also closes the context it created (R5-3)', async () => {
  const { core, fake } = await makeCore({ newPageFails: true }, allowAllPolicy)
  await assertRejectsWith(core.pdf(parsePdfBody({ url, timeout_ms: 10000 }).req), { code: 'capture_failed', status: 502 })
  assert.equal(fake.calls.contextCloses.length, 1)
  await core.stop()
})

test('pdf contexts also get serviceWorkers blocked (R5-5)', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.pdf(parsePdfBody({ url, timeout_ms: 10000 }).req)
  assert.equal(fake.calls.newContext[0].serviceWorkers, 'block')
  await core.stop()
})

test('a cancelled pdf job closes its context immediately (R5-5)', async () => {
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      pdf: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return Buffer.from('%PDF-late')
      },
    },
    allowAllPolicy
  )
  const controller = new AbortController()
  const job = core.pdf(parsePdfBody({ url, timeout_ms: 10000 }).req, { signal: controller.signal })
  const startedAt = Date.now()
  while (fake.calls.newContext.length === 0 && Date.now() - startedAt < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  controller.abort()
  await assertRejectsWith(job, { code: 'cancelled', status: 499 })
  assert.equal(fake.calls.contextCloses.length, 1, 'the pdf context closes at cancel time, not when the abandoned render finishes')
  await core.stop()
})

test('a 303 hop sends no body, strips content headers, and drops cross-origin credentials', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const req = {
    url: 'https://a.example/login',
    method: 'POST',
    postDataBuffer: Buffer.from('password=hunter2'),
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Bearer SECRET', cookie: 'sid=1', 'content-length': '16' },
    isNavigationRequest: () => false,
  }
  const s = hopStub(req, {
    'https://a.example/login': () => ({ status: () => 303, headers: () => ({ location: 'https://b.example/after' }) }),
  })
  await handler(s)
  assert.equal(s.fetched.length, 2, 'the hop is followed inside the proxy')
  const hop = s.fetched[1]
  assert.equal(hop.url, 'https://b.example/after')
  assert.equal(hop.method, 'GET', '303 always becomes GET')
  assert.equal(hop.postData?.length ?? 0, 0, 'no body may follow a 303')
  assert.equal(hop.headers['content-type'], undefined, 'content-type must not follow the hop')
  assert.equal(hop.headers['content-length'], undefined)
  assert.equal(hop.headers.authorization, undefined, 'credentials must not cross origins')
  assert.equal(hop.headers.cookie, undefined)
  await core.stop()
})

test('301 and 302 convert only POST; PUT and DELETE keep method and body', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  for (const [status, method, expectMethod] of [
    [301, 'PUT', 'PUT'],
    [302, 'DELETE', 'DELETE'],
    [301, 'POST', 'GET'],
  ]) {
    const req = {
      url: 'https://a.example/x',
      method,
      postDataBuffer: Buffer.from('p=1'),
      headers: { 'content-type': 'text/plain' },
      isNavigationRequest: () => false,
    }
    const s = hopStub(req, {
      'https://a.example/x': () => ({ status: () => status, headers: () => ({ location: 'https://a.example/y' }) }),
    })
    await handler(s)
    assert.equal(s.fetched[1].method, expectMethod, `${status} on ${method}`)
    if (expectMethod === method) {
      assert.equal(s.fetched[1].postData?.toString(), 'p=1', 'body kept on same-method hop')
    } else {
      assert.equal(s.fetched[1].postData?.length ?? 0, 0, 'body dropped on method-changing hop')
    }
  }
  await core.stop()
})

test('same-origin redirects keep credentials; cross-origin 307 keeps method and body', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const req = {
    url: 'https://a.example/x',
    method: 'PUT',
    postDataBuffer: Buffer.from('p=1'),
    headers: { authorization: 'Bearer S', 'content-type': 'text/plain' },
    isNavigationRequest: () => false,
  }
  const s = hopStub(req, {
    'https://a.example/x': () => ({ status: () => 307, headers: () => ({ location: 'https://a.example/y' }) }),
  })
  await handler(s)
  assert.equal(s.fetched[1].method, 'PUT', '307 keeps the method')
  assert.equal(s.fetched[1].headers.authorization, 'Bearer S', 'same-origin redirect keeps credentials')
  assert.equal(s.fetched[1].postData?.toString(), 'p=1', '307 keeps the body')
  await core.stop()
})

test('only 301/302/303/307/308 are followed — 300 and 305 are fulfilled as-is', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  for (const status of [300, 305]) {
    const req = { url: 'https://a.example/x', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false }
    const s = hopStub(req, {
      'https://a.example/x': () => ({ status: () => status, headers: () => ({ location: 'https://a.example/y' }) }),
    })
    await handler(s)
    assert.equal(s.fetched.length, 1, `${status} must not be followed`)
    assert.ok(s.fulfilled, `${status} is delivered to the browser`)
    assert.equal(s.aborted, false)
  }
  await core.stop()
})

test('a blocked subresource abort never flips a navigation failure into blocked_address', async () => {
  // R2-11: goto fails for its own reason while an unrelated subresource was
  // blocked — the job must report navigation_failed, not blocked_address.
  const { core, fake } = await makeCore(
    { goto: () => Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED')) },
    blockPrivatePolicy
  )
  // Register the handler via a first (failing) job.
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'navigation_failed', status: 502 })
  // Then, let a blocked subresource abort through the handler.
  const handler = fake.getRouteHandler()
  const sub = {
    url: 'http://192.168.1.1/tracker.png',
    method: 'GET',
    postDataBuffer: null,
    headers: {},
    isNavigationRequest: () => false,
  }
  const s = hopStub(sub, {})
  await handler(s)
  assert.equal(s.aborted, true)
  // Then the navigation itself fails with a network error.
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'navigation_failed', status: 502 })
  await core.stop()
})

test('the navigation landing check judges the URL the proxy actually fetched', async () => {
  // R2-6: proxied redirects fulfill at the original URL, so page.url() can
  // lie about what was rendered. The handler records the true final URL of
  // navigations, and the landing checks judge that.
  const seen = []
  const policy = {
    assertUrl: async (u) => {
      seen.push(u)
      if (u.includes('192.168.1.1')) throw new WebsnapError('blocked_address', 400, { url: u })
    },
    assertIp: async () => {},
  }
  const { core, fake } = await makeCore(gotoPublicIp, policy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const navReq = {
    url: 'https://a.example/start',
    method: 'GET',
    postDataBuffer: null,
    headers: {},
    isNavigationRequest: () => true,
  }
  const s = hopStub(navReq, {
    'https://a.example/start': () => ({ status: () => 302, headers: () => ({ location: 'http://192.168.1.1/landing' }) }),
  })
  await handler(s)
  assert.equal(s.aborted, true, 'the blocked hop is aborted')
  assert.ok(seen.includes('http://192.168.1.1/landing'), 'the hop URL was judged')
  await core.stop()
})

test('a navigation the policy aborts is blocked_address, not navigation_failed', async () => {
  // Same error whether the blocked port is open or closed: the request is
  // never sent, so there is nothing to distinguish (no port-scan oracle).
  const { core } = await makeCore({}, blockPrivatePolicy)
  await assertRejectsWith(core.screenshot(shot({ url: 'http://192.168.1.1/x' })), { code: 'blocked_address', status: 400 })
})

test('the policy guards pdf jobs the same way', async () => {
  const { core } = await makeCore({}, blockPrivatePolicy)
  const req = parsePdfBody({ url: 'http://192.168.1.1/x' }).req
  await assertRejectsWith(core.pdf(req), { code: 'blocked_address', status: 400 })
})

test('popups are closed', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url }))
  let popupClosed = false
  fake.listeners.popup?.({ close: async () => { popupClosed = true } })
  assert.equal(popupClosed, true, 'a popup must be closed as soon as it opens')
  await core.stop()
})

// The connected-address check is gone by design: with the in-process egress
// proxy the browser never makes its own connections (and Chromium's
// response.serverAddr() is empty on this stack anyway), so the per-request
// and per-hop policy checks in the route handler are the connected-address
// enforcement.

test('the landing check judges the URL the proxy fetched, not the address bar', async () => {
  // A page can lie in the address bar (pushState) without loading anything —
  // that is harmless. What the landing checks must judge is the URL the
  // proxy actually fetched and rendered, which the handler records.
  const seen = []
  const policy = {
    assertUrl: async (u) => {
      seen.push(u)
      if (u.includes('192.168.1.1')) throw new WebsnapError('blocked_address', 400, { url: u })
    },
    assertIp: async () => {},
  }
  const { core } = await makeCore(
    { ...gotoPublicIp, finalUrl: 'http://192.168.1.1/pushstate-lie' },
    policy
  )
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng', 'a lying address bar is harmless — no content was fetched from it')
  assert.ok(seen.includes('https://example.com/'), 'the proxy-recorded landing URL is what gets judged')
  await core.stop()
})


test('a mid-capture navigation to a blocked host is aborted at the proxy and the original capture returns', async () => {
  // Post-capture semantics under the proxy: content is only ever what the
  // proxy fetched, and a self-navigation to a blocked URL is aborted by the
  // handler before anything is fetched. The address bar alone (page.url())
  // is not evidence of rendered content, so the job returns the original
  // capture — the blocked navigation simply never loaded.
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      finalUrl: () => 'http://192.168.1.1/after',
      screenshot: async () => {
        // The page tries to navigate itself mid-capture.
        const handler = fake.getRouteHandler()
        if (handler) {
          await handler(
            hopStub(
              { url: 'https://example.com/self-nav', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true },
              { 'https://example.com/self-nav': () => ({ status: () => 302, headers: () => ({ location: 'http://192.168.1.1/after' }) }) }
            )
          )
        }
        return Buffer.from('fakepng')
      },
    },
    blockPrivatePolicy
  )
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng', 'the original page is returned — the blocked navigation never loaded')
  await core.stop()
})

test('a mid-capture navigation in a pdf job is aborted the same way', async () => {
  const { core, fake } = await makeCore(
    {
      ...gotoPublicIp,
      finalUrl: () => 'http://192.168.1.1/after',
      pdf: async () => {
        const handler = fake.getRouteHandler()
        if (handler) {
          await handler(
            hopStub(
              { url: 'https://example.com/self-nav', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => true },
              { 'https://example.com/self-nav': () => ({ status: () => 302, headers: () => ({ location: 'http://192.168.1.1/after' }) }) }
            )
          )
        }
        return Buffer.from('%PDF-fake')
      },
    },
    blockPrivatePolicy
  )
  const req = parsePdfBody({ url }).req
  const doc = await core.pdf(req)
  assert.equal(doc.toString(), '%PDF-fake', 'the original document is returned — the blocked navigation never loaded')
  await core.stop()
})

test('a fetched response over the size budget is aborted, never fulfilled', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://example.com/big', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    { 'https://example.com/big': () => ({ status: () => 200, headers: () => ({ 'content-length': '500000000' }) }) }
  )
  await handler(s)
  assert.equal(s.aborted, true, 'an oversized response is aborted before it is buffered')
  assert.equal(s.fulfilled, null, 'an oversized response must never be fulfilled')
  await core.stop()
})

test('a response without content-length is fulfilled as usual', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = hopStub(
    { url: 'https://example.com/chunked', method: 'GET', postDataBuffer: null, headers: {}, isNavigationRequest: () => false },
    { 'https://example.com/chunked': () => ({ status: () => 200, headers: () => ({}) }) }
  )
  await handler(s)
  assert.ok(s.fulfilled, 'unknown-length responses pass through')
  assert.equal(s.aborted, false)
  await core.stop()
})

test('a full-page capture over the device-pixel budget is refused', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, evaluate: async () => ({ width: 2000, height: 20000 }) },
    allowAllPolicy
  )
  await assertRejectsWith(
    core.screenshot(shot({ url, full_page: true, viewport: { width: 2000, height: 4000 } })),
    { code: 'capture_too_large', status: 400 }
  )
})

test('a full-page capture is refused on WIDTH alone — the document width is measured, not the viewport (R2-7)', async () => {
  // The round-2 bug: the budget used the viewport width while the capture
  // rasters the document — a 16000x16000 page passed a 33.5M-px budget with
  // a 1000px viewport.
  const { core } = await makeCore(
    { ...gotoPublicIp, evaluate: async () => ({ width: 16000, height: 16000 }) },
    allowAllPolicy
  )
  await assertRejectsWith(
    core.screenshot(shot({ url, full_page: true, viewport: { width: 1000, height: 800 } })),
    { code: 'capture_too_large', status: 400 }
  )
})

test('an allowed full-page capture is pinned to the measured size by an explicit clip (R3-7, R4-A)', async () => {
  // A page that keeps growing after the measurement must not be able to
  // raster more pixels than were budgeted. The clip pins the area — but
  // fullPage must STAY true: with fullPage false, Playwright's screenshotter
  // trims the clip to the viewport and the capture comes back viewport-sized
  // (round-4 R4-A, reproduced: a 900x3000 page with an 800x600 viewport
  // returned 800x600). With fullPage true the clip bounds the full-page
  // shot instead.
  const { core, fake } = await makeCore(
    { ...gotoPublicIp, evaluate: async () => ({ width: 2000, height: 2000 }) },
    allowAllPolicy
  )
  const result = await core.screenshot(shot({ url, full_page: true, viewport: { width: 1000, height: 800 } }))
  assert.equal(result.toString(), 'fakepng')
  const opts = fake.calls.screenshot[0]
  assert.equal(opts.fullPage, true, 'fullPage stays true — the clip bounds it')
  assert.deepEqual(opts.clip, { x: 0, y: 0, width: 2000, height: 2000 })
  await core.stop()
})

test('a modest full-page capture is allowed', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, evaluate: async () => ({ width: 1000, height: 2000 }) },
    allowAllPolicy
  )
  const result = await core.screenshot(shot({ url, full_page: true, viewport: { width: 1000, height: 800 } }))
  assert.equal(result.toString(), 'fakepng')
  await core.stop()
})

test('a hung context setup is cut off by the job deadline', async () => {
  const { core } = await makeCore({ hangContext: true }, allowAllPolicy)
  await assertRejectsWith(core.screenshot(shot({ url, timeout_ms: 100 })), { code: 'timeout', status: 504 })
})

test('a deadline during a relaunch leaks no browser or context and runs no late goto (R3-5)', async () => {
  const { core, fake } = await makeCore({ launchDelayMs: 1500, ...gotoPublicIp }, allowAllPolicy)
  // Kill the healthy start-up browser so the next job relaunches, slowly —
  // slower than the deadline plus its 1s grace (100ms job + 1000ms).
  fake.disconnect()
  // Job 1's deadline fires while the launch is still in flight.
  await assertRejectsWith(core.screenshot(shot({ url, timeout_ms: 100 })), { code: 'timeout', status: 504 })
  // The queue frees immediately; job 2 runs while job 1's launch is pending.
  const second = await core.screenshot(shot({ url, timeout_ms: 10000 }))
  assert.equal(second.toString(), 'fakepng')
  assert.equal(
    fake.calls.launch.length,
    2,
    'exactly one relaunch: start-up + one shared in-flight launch, never one per job'
  )
  assert.equal(fake.calls.goto.length, 1, 'the abandoned job must never run goto after its 504')
  assert.equal(
    fake.calls.contextCloses.length,
    fake.calls.newContext.length,
    'every created context must be closed, including one that resolved after its job returned'
  )
  await core.stop()
})

test('without a policy, no request-level checks run (main.js always wires one)', async () => {
  const { core } = await makeCore({ finalUrl: 'http://192.168.1.1/redirected' })
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng')
  await core.stop()
})

test('with concurrency 2, two jobs render at the same time', async () => {
  let active = 0
  let maxActive = 0
  const { core } = await makeCore(
    {
      ...gotoPublicIp,
      screenshot: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 40))
        active--
        return Buffer.from('fakepng')
      },
    },
    allowAllPolicy,
    2
  )
  const [a, b] = await Promise.all([core.screenshot(shot({ url })), core.screenshot(shot({ url }))])
  assert.equal(a.toString(), 'fakepng')
  assert.equal(b.toString(), 'fakepng')
  assert.equal(maxActive, 2, 'both jobs must be in flight at once when concurrency is 2')
  await core.stop()
})

test('without concurrency, two jobs still render serially (default unchanged)', async () => {
  let active = 0
  let maxActive = 0
  const { core } = await makeCore(
    {
      ...gotoPublicIp,
      screenshot: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 40))
        active--
        return Buffer.from('fakepng')
      },
    },
    allowAllPolicy
  )
  const [a, b] = await Promise.all([core.screenshot(shot({ url })), core.screenshot(shot({ url }))])
  assert.equal(a.toString(), 'fakepng')
  assert.equal(b.toString(), 'fakepng')
  assert.equal(maxActive, 1, 'the default must stay strictly serial')
  await core.stop()
})

test('with concurrency 2, a disconnect under two in-flight jobs relaunches exactly once (R3-5)', async () => {
  const { core, fake } = await makeCore({ ...gotoPublicIp }, allowAllPolicy, 2)
  // Kill the healthy start-up browser; both jobs below must share the one
  // in-flight relaunch instead of racing a second browser.
  fake.disconnect()
  const [a, b] = await Promise.all([core.screenshot(shot({ url })), core.screenshot(shot({ url }))])
  assert.equal(a.toString(), 'fakepng')
  assert.equal(b.toString(), 'fakepng')
  assert.equal(fake.calls.launch.length, 2, 'startup + exactly one shared relaunch, never one per job')
  assert.equal(fake.calls.newContext.length, 2, 'each job gets its own context on the relaunched browser')
  await core.stop()
})

test('a raw capture failure is 502 capture_failed, not an unshaped 500', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => { throw new Error('Target closed') } },
    allowAllPolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'capture_failed', status: 502 })
})

test('a job cannot outlive timeout_ms — a hung capture is cut off with 504 timeout', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => new Promise(() => {}) },
    allowAllPolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url, timeout_ms: 100 })), { code: 'timeout', status: 504 })
})

test('aborting the client signal cancels the job with 499 cancelled', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => new Promise(() => {}) },
    allowAllPolicy
  )
  const controller = new AbortController()
  const pending = core.screenshot(shot({ url, timeout_ms: 5000 }), { signal: controller.signal })
  controller.abort()
  await assertRejectsWith(pending, { code: 'cancelled', status: 499 })
})

test('stop closes the browser', async () => {
  let closed = false
  const fake = fakeChromium()
  const core = createCore({ chromium: fake.chromium })
  await core.start()
  fake.browser.close = async () => {
    closed = true
  }
  await core.stop()
  assert.equal(closed, true)
})
