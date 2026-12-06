import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createApp } from '../src/server.js'
import { WebsnapError } from '../src/errors.js'

// Every server lands in a module-level after() so a failing assertion that
// skips a test's own stop() cannot leave a listener holding the event loop.
const live = []
after(async () => {
  for (const server of live.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function startServer({ configOverrides = {}, coreOverrides = {} } = {}) {
  const seen = []
  const core = {
    health: () => (coreOverrides.health ? coreOverrides.health() : { ok: true, chromium: '117.0.fake' }),
    screenshot: async (req, opts) => {
      seen.push(['screenshot', req])
      if (coreOverrides.screenshot) return coreOverrides.screenshot(req, opts)
      if (req.console) {
        // The core's contract: console mode returns the JSON payload.
        return {
          image: Buffer.from('fakepng').toString('base64'),
          console: [],
          page_errors: [],
          final_url: 'http://93.184.216.34/final',
          elapsed_ms: 1,
        }
      }
      return Buffer.from('fakepng')
    },
    pdf: async (req, opts) => {
      seen.push(['pdf', req])
      if (coreOverrides.pdf) return coreOverrides.pdf(req, opts)
      return Buffer.from('%PDF-fake')
    },
    accessibility: async (req, opts) => {
      seen.push(['accessibility', req])
      if (coreOverrides.accessibility) return coreOverrides.accessibility(req, opts)
      return { snapshot: '- button "fake"', final_url: 'http://93.184.216.34/final', elapsed_ms: 1 }
    },
  }
  const config = { port: 0, token: 'secret', allowPrivateAddresses: false, ...configOverrides }
  const server = http.createServer(createApp({ config, core }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  live.push(server)
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    seen,
    async stop() {
      // fetch keeps idle connections alive, and close() would wait out the
      // keep-alive timeout per test; drop them so teardown is immediate.
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function call(base, { method = 'GET', path = '/health', body, token = 'secret' } = {}) {
  const headers = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  let payload = body
  if (body !== undefined && typeof body === 'object') {
    payload = JSON.stringify(body)
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload })
  const contentType = res.headers.get('content-type') ?? ''
  const text = await res.text()
  const json = contentType.includes('application/json') ? JSON.parse(text) : null
  return { status: res.status, contentType, text, json }
}

test('every route requires the bearer token', async () => {
  const s = await startServer()
  for (const callSpec of [
    { method: 'GET', path: '/health' },
    { method: 'GET', path: '/devices' },
    { method: 'POST', path: '/screenshot', body: { url: 'http://93.184.216.34/' } },
    { method: 'POST', path: '/pdf', body: { url: 'http://93.184.216.34/' } },
    { method: 'POST', path: '/accessibility', body: { url: 'http://93.184.216.34/' } },
  ]) {
    for (const token of [null, 'wrong']) {
      const { status, json } = await call(s.base, { ...callSpec, token })
      assert.equal(status, 401, `${callSpec.path} with token=${token}`)
      assert.equal(json.error, 'unauthorized')
    }
  }
  await s.stop()
})

test('valid token reaches /health', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, { path: '/health' })
  assert.equal(status, 200)
  assert.deepEqual(json, { ok: true, chromium: '117.0.fake' })
  await s.stop()
})

test('POST /screenshot returns raw png bytes', async () => {
  const s = await startServer()
  const { status, contentType, text } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/' },
  })
  assert.equal(status, 200)
  assert.ok(contentType.startsWith('image/png'))
  assert.equal(text, 'fakepng')
  assert.equal(s.seen.length, 1)
  assert.equal(s.seen[0][0], 'screenshot')
  await s.stop()
})

test('jpeg screenshots come back as image/jpeg', async () => {
  const s = await startServer()
  const { status, contentType } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', format: 'jpeg' },
  })
  assert.equal(status, 200)
  assert.ok(contentType.startsWith('image/jpeg'))
  await s.stop()
})

test('webp screenshots come back as image/webp', async () => {
  const s = await startServer()
  const { status, contentType } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', format: 'webp' },
  })
  assert.equal(status, 200)
  assert.ok(contentType.startsWith('image/webp'))
  await s.stop()
})

test('console mode returns JSON carrying the core result', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', console: true },
  })
  assert.equal(status, 200)
  assert.equal(Buffer.from(json.image, 'base64').toString(), 'fakepng')
  await s.stop()
})

test('POST /accessibility returns the tree JSON', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/accessibility',
    body: { url: 'http://93.184.216.34/' },
  })
  assert.equal(status, 200)
  assert.equal(json.snapshot, '- button "fake"')
  assert.equal(s.seen[0][0], 'accessibility')
  await s.stop()
})

test('accessibility bodies reject screenshot-only keys', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/accessibility',
    body: { url: 'http://93.184.216.34/', full_page: true },
  })
  assert.equal(status, 400)
  assert.equal(json.error, 'unknown_field')
  assert.deepEqual(json.detail, { field: 'full_page' })
  await s.stop()
})

test('html:true without console still returns the JSON envelope', async () => {
  const s = await startServer({
    coreOverrides: {
      screenshot: async () => ({
        image: Buffer.from('fakepng').toString('base64'),
        html: '<html><body>rendered</body></html>',
        console: null,
        page_errors: null,
        final_url: 'http://93.184.216.34/final',
        elapsed_ms: 1,
      }),
    },
  })
  const { status, contentType, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', html: true },
  })
  assert.equal(status, 200)
  assert.ok(contentType.startsWith('application/json'))
  assert.equal(Buffer.from(json.image, 'base64').toString(), 'fakepng')
  assert.equal(json.html, '<html><body>rendered</body></html>')
  await s.stop()
})

test('device and viewport together is a 400 invalid_request', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', device: 'iPhone 15', viewport: { width: 10, height: 10 } },
  })
  assert.equal(status, 400)
  assert.equal(json.error, 'invalid_request')
  assert.deepEqual(json.detail, { field: 'device' })
  assert.equal(s.seen.length, 0)
  await s.stop()
})

test('an oversized body is rejected with 413 body_too_large', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://93.184.216.34/', pad: 'x'.repeat(17000) },
  })
  assert.equal(status, 413)
  assert.equal(json.error, 'body_too_large')
  assert.equal(s.seen.length, 0)
  await s.stop()
})

test('garbage JSON is rejected with 400 invalid_json', async () => {
  const s = await startServer()
  const res = await fetch(`${s.base}/screenshot`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
    body: '{nope',
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, 'invalid_json')
  await s.stop()
})

test('core navigation failure maps to 502, queue full to 503', async () => {
  const failing = {
    screenshot: () => Promise.reject(new WebsnapError('navigation_failed', 502, { url: 'http://93.184.216.34/' })),
  }
  const s = await startServer({ coreOverrides: failing })
  const r502 = await call(s.base, { method: 'POST', path: '/screenshot', body: { url: 'http://93.184.216.34/' } })
  assert.equal(r502.status, 502)
  assert.equal(r502.json.error, 'navigation_failed')
  assert.deepEqual(r502.json.detail, { url: 'http://93.184.216.34/' })
  await s.stop()

  const full = {
    screenshot: () => Promise.reject(new WebsnapError('queue_full', 503, { capacity: 8 })),
  }
  const s2 = await startServer({ coreOverrides: full })
  const r503 = await call(s2.base, { method: 'POST', path: '/screenshot', body: { url: 'http://93.184.216.34/' } })
  assert.equal(r503.status, 503)
  assert.equal(r503.json.error, 'queue_full')
  await s2.stop()
})

test('a private URL is blocked before the core and never reaches it', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://localhost/x' },
  })
  assert.equal(status, 400)
  assert.equal(json.error, 'blocked_address')
  assert.equal(s.seen.length, 0, 'the core must not see a blocked request')
  await s.stop()
})

test('allowPrivateAddresses lets private LAN targets through to the core', async () => {
  const s = await startServer({ configOverrides: { allowPrivateAddresses: true } })
  const { status, text } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://192.168.1.1/x' },
  })
  assert.equal(status, 200)
  assert.equal(text, 'fakepng')
  assert.equal(s.seen.length, 1)
  await s.stop()
})

test('loopback stays blocked even with allowPrivateAddresses', async () => {
  const s = await startServer({ configOverrides: { allowPrivateAddresses: true } })
  const { status, json } = await call(s.base, {
    method: 'POST',
    path: '/screenshot',
    body: { url: 'http://localhost/x' },
  })
  assert.equal(status, 400)
  assert.equal(json.error, 'blocked_address')
  assert.equal(s.seen.length, 0, 'the core must not see a loopback request')
  await s.stop()
})

test('POST /pdf returns pdf bytes', async () => {
  const s = await startServer()
  const { status, contentType, text } = await call(s.base, {
    method: 'POST',
    path: '/pdf',
    body: { url: 'http://93.184.216.34/' },
  })
  assert.equal(status, 200)
  assert.ok(contentType.startsWith('application/pdf'))
  assert.equal(text, '%PDF-fake')
  await s.stop()
})

test('GET /devices lists the registry', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, { path: '/devices' })
  assert.equal(status, 200)
  assert.ok(Array.isArray(json.devices))
  assert.ok(json.devices.length > 0)
  assert.equal(typeof json.devices[0].name, 'string')
  await s.stop()
})

test('an unknown route is 404 not_found', async () => {
  const s = await startServer()
  const { status, json } = await call(s.base, { path: '/nope' })
  assert.equal(status, 404)
  assert.equal(json.error, 'not_found')
  await s.stop()
})

test('each job is handed a live abort signal', async () => {
  const seen = []
  const s = await startServer({
    coreOverrides: {
      screenshot: async (req, opts) => {
        seen.push(opts)
        return Buffer.from('fakepng')
      },
    },
  })
  const { status } = await call(s.base, { method: 'POST', path: '/screenshot', body: { url: 'http://93.184.216.34/' } })
  assert.equal(status, 200)
  assert.ok(seen[0].signal instanceof AbortSignal, 'the core receives an AbortSignal')
  assert.equal(seen[0].signal.aborted, false)
  await s.stop()
})

test('a client that disconnects mid-job gets its job cancelled', async () => {
  let aborted = false
  const s = await startServer({
    coreOverrides: {
      screenshot: (req, { signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true
            reject(new WebsnapError('cancelled', 499, null))
          })
        }),
    },
  })
  const port = Number(new URL(s.base).port)
  const body = JSON.stringify({ url: 'http://93.184.216.34/' })
  const sock = net.connect(port, '127.0.0.1')
  sock.write(
    `POST /screenshot HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer secret\r\ncontent-type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  )
  // Let the request reach the (never-resolving) core job, then hang up.
  await new Promise((resolve) => setTimeout(resolve, 100))
  sock.destroy()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(aborted, true, 'the job must be cancelled when the client vanishes')
  await s.stop()
})

test('an unexpected core exception is 500 and the server keeps serving', async () => {
  const s = await startServer({
    coreOverrides: {
      screenshot: () => Promise.reject(new Error('surprise')),
      health: () => ({ ok: true, chromium: 'still-alive' }),
    },
  })
  const r500 = await call(s.base, { method: 'POST', path: '/screenshot', body: { url: 'http://93.184.216.34/' } })
  assert.equal(r500.status, 500)
  assert.equal(r500.json.error, 'internal')
  const rHealth = await call(s.base, { path: '/health' })
  assert.equal(rHealth.status, 200)
  assert.deepEqual(rHealth.json, { ok: true, chromium: 'still-alive' })
  await s.stop()
})
