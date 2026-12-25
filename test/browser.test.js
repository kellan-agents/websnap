import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import { createCore, probeChromium } from '../src/core.js'
import { createApp } from '../src/server.js'
import { parsePreviewsConfig } from '../src/previews.js'
import { resolveDevice } from '../src/devices.js'
import { parseScreenshotBody, parsePdfBody } from '../src/validate.js'
import { assertAllowedHost, assertAllowedIp } from '../src/addresses.js'
import { WebsnapError } from '../src/errors.js'

const FIXTURE_HTML = `<!doctype html><html><head>
<!-- Without this tag, mobile Chrome renders the page at its 980px fallback
     layout width (zoomed out to fit the screen), so innerWidth would not
     report the emulated viewport. -->
<meta name="viewport" content="width=device-width">
</head><body>
<div id="hero" style="width:100vw;height:10px;background:rebeccapurple"></div>
<script>
  // Report the 100vw marker's width, not window.innerWidth: innerWidth
  // includes the scrollbar, which desynchronizes it from the emulated
  // viewport on some presets.
  console.log('viewport ' + document.getElementById('hero').getBoundingClientRect().width)
  setTimeout(() => { throw new Error('fixture-page-error') }, 0)
</script>
</body></html>`

let fixturePromise = null
let fixtureServer = null
async function getFixture() {
  if (fixturePromise === null) {
    fixturePromise = new Promise((resolve) => {
      fixtureServer = http.createServer((req, res) => {
        if (req.url === '/tall') {
          // R4-A fixture: a document 900 wide and 3000 tall (zero body
          // margin so the measured scroll size is exactly 900x3000), for
          // asserting the REAL captured image dimensions against the viewport.
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<!doctype html><body style="margin:0"><div style="width:900px;height:3000px;background:rebeccapurple"></div></body>')
          return
        }
        if (req.url === '/late') {
          // settle_ms fixture: an empty page that logs 'late-marker' and
          // reveals #late exactly 3s after load. A capture with
          // settle_ms >= 3000 must see both; one without settle must not.
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body style="margin:0;background:#111"><script>
            setTimeout(() => {
              console.log('late-marker')
              const d = document.createElement('div')
              d.id = 'late'
              d.style.cssText = 'width:50px;height:50px;background:#4ff'
              document.body.appendChild(d)
            }, 3000)
          <\/script></body>`)
          return
        }
        if (req.url === '/slow-late') {
          // Watchdog fixture: responds ~2s late with the late-marker page.
          // With settle_ms 2900 and timeout_ms 3000, goto ends ~2.1s and the
          // settle would end ~5s — past the timeout_ms + 1s deadline — so the
          // job watchdog must fire mid-settle (504 timeout), proving the
          // settle wait runs inside the job deadline.
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'text/html' })
            res.end(`<!doctype html><body style="margin:0;background:#111"><script>
              setTimeout(() => { console.log('late-marker') }, 3000)
            <\/script></body>`)
          }, 2000)
          return
        }
        if (req.url === '/redirect-a11y') {
          // Redirect fixture: 302 to /a11y, for asserting the landing URL
          // the proxy records when it follows server-side redirects itself.
          res.writeHead(302, { Location: '/a11y' })
          res.end()
          return
        }
        if (req.url === '/a11y') {
          // Accessibility fixture: a heading and a named button, so the
          // ariaSnapshot tree has distinctive roles and names to assert on.
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<!doctype html><body><main><h1>Tree Fixture</h1><button>Do the thing</button></main></body>')
          return
        }
        if (req.url === '/notfound') {
          // http_status fixture: a real 404 with a reason phrase, so the
          // console envelope can be asserted against an error status.
          res.writeHead(404, { 'Content-Type': 'text/plain' })
          res.end('no such piece')
          return
        }
        if (req.url === '/flood') {
          // Capture-cap fixture: floods console and page errors for the whole
          // visit, logging its own URL, so capping at collection is
          // observable and URL sanitization has real URLs to strip.
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><script>
            for (let i = 0; i < 400; i++) console.log('flood-' + i + ' from ' + location.href)
            throw new Error('flood-error at ' + location.href)
          <\/script></body>`)
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(FIXTURE_HTML)
      })
      fixtureServer.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${fixtureServer.address().port}/`)
      })
    })
  }
  return fixturePromise
}

// PNG IHDR: bytes 16-23 hold width and height as big-endian uint32.
function pngDimensions(buffer) {
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  }
}

let corePromise = null
async function getCore() {
  if (corePromise === null) {
    corePromise = (async () => {
      const core = createCore()
      await core.start()
      return core
    })()
  }
  return corePromise
}

// ---------------------------------------------------------------------------
// Security regression tests: re-run each reproduction from the security
// review (reviews/2026-12-01-security-review.md) as a browser test.
//
// Shape: attack pages are served from an origin the policy ALLOWS (a LAN
// address, with allowPrivate: true), and every victim is a loopback listener
// — the always-refused class, lifted by no flag. If any page-driven request
// (navigation, popup, form post, redirect hop) reaches the victim, or any
// internal bytes are returned, the test fails.
// ---------------------------------------------------------------------------

// UDP listener for the WebRTC regression: counts every packet that reaches
// a loopback port.
const udpSockets = []
const udpHits = []
let stunPort = 0

function lanAddress() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces ?? []) {
      if (i.family === 'IPv4' && !i.internal) return i.address
    }
  }
  return null
}

// The "internal service": loopback listener that logs everything it sees.
let victim = null
const victimLog = []
async function getVictim() {
  if (victim === null) {
    victim = await new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        victimLog.push(`${req.method} ${req.url}`)
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<pre>internal-secret</pre>')
      })
      server.listen(0, '127.0.0.1', () =>
        resolve({ server, port: server.address().port })
      )
    })
  }
  return victim
}

// Attack-page origin: bound to all interfaces, addressed by LAN IP — allowed
// under allowPrivate, unlike the loopback victims.
let attack = null
async function getAttack() {
  if (attack === null) {
    attack = await new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        // Every page-driven attack below targets the loopback victim — the
        // always-refused class — from this allowed origin.
        const victimTarget = (path) => `http://127.0.0.1:${victim ? victimPort() : 1}/${path}`
        if (req.url === '/attack-nav') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><pre>attack</pre>
<script>setTimeout(() => { location.href = '${victimTarget('nav-target')}' }, 100)</script></body>`)
        } else if (req.url === '/attack-popup') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><pre>attack</pre>
<script>
  window.open('${victimTarget('popup')}')
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = '${victimTarget('popup-post')}'
  form.target = '_blank'
  const field = document.createElement('input')
  field.name = 'payload'
  field.value = 'x'
  form.appendChild(field)
  document.body.appendChild(form)
  form.submit()
</script></body>`)
        } else if (req.url === '/webrtc-attack') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><pre>attack</pre><script>
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${stunPort}' }] })
    pc.createDataChannel('x')
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {})
  } catch (e) { console.log('webrtc-failed ' + e) }
</script></body>`)
        } else if (req.url === '/attack-preflight') {
          // Cross-origin target: the LAN-addressed victim is allowed under
          // allowPrivate (unlike the loopback victims) and sits on a different
          // port, hence a different origin.
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><pre id="status">pending</pre>
<script>
  fetch('${lanVictimTarget('preflight-delete')}', { method: 'DELETE', headers: { 'X-Custom': '1', 'Content-Type': 'application/json' } })
    .then((r) => { document.getElementById('status').textContent = 'done ' + r.status })
    .catch((e) => { document.getElementById('status').textContent = 'err ' + e })
    .finally(() => { document.getElementById('status').classList.add('settled') })
</script></body>`)
        } else if (req.url === '/attack-ws') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!doctype html><body><pre id="status">pending</pre>
<script>
  const w = new WebSocket('${lanVictimTarget('wsprobe')}')
  const outcome = (o) => { console.log('ws ' + o); document.getElementById('status').classList.add('settled') }
  w.onopen = () => outcome('open')
  w.onerror = () => outcome('error')
  w.onclose = (e) => outcome('close ' + e.code)
  setTimeout(() => outcome('timeout'), 4000)
</script></body>`)
        } else if (req.url === '/redirect-to-open' || req.url === '/redirect-to-closed') {
          const port = req.url === '/redirect-to-open' ? victimPort() : 9 // closed
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirect-landing` })
          res.end()
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<pre>attack</pre>')
        }
      })
      server.listen(0, '0.0.0.0', () =>
        resolve({ server, port: server.address().port })
      )
    })
  }
  return attack
}

const victimPort = () => victim.server.address().port

// LAN-addressed victim for the CORS preflight probe: unlike the loopback
// victims, this one is allowed under allowPrivate, which is the configuration
// where the R2-3 residual bites. Different port ⇒ different origin from the
// attack pages, so cross-origin requests from them are genuine CORS requests.
let lanVictim = null
const lanVictimLog = []
async function getLanVictim() {
  if (lanVictim === null) {
    lanVictim = await new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        lanVictimLog.push(`${req.method} ${req.url}`)
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' })
        res.end()
      })
      server.listen(0, '0.0.0.0', () =>
        resolve({ server, port: server.address().port })
      )
    })
  }
  return lanVictim
}
const lanVictimPort = () => lanVictim.server.address().port
const lanVictimTarget = (path) => `http://${lanAddress()}:${lanVictim ? lanVictimPort() : 1}/${path}`

const realPolicy = {
  assertUrl: (u) => assertAllowedHost(u, { allowPrivate: true }),
  assertIp: (ip) => assertAllowedIp(ip, { allowPrivate: true }),
}

let securityCorePromise = null
async function getSecurityCore() {
  if (securityCorePromise === null) {
    securityCorePromise = (async () => {
      const core = createCore({ policy: realPolicy })
      await core.start()
      return core
    })()
  }
  return securityCorePromise
}

// For the R3-4 regression: like the security core (allowPrivate, so the LAN
// attack origin is reachable), but the LAN victim's own port is refused by
// the policy. Pre-fix, a WebSocket to that refused address bypassed the
// policy entirely and reached the server; Chromium's Local Network Access
// does not block LAN-to-LAN, so the block must come from routeWebSocket.
let wsCorePromise = null
async function getWsCore() {
  if (wsCorePromise === null) {
    wsCorePromise = (async () => {
      const core = createCore({
        policy: {
          assertUrl: async (u) => {
            if (lanVictim !== null && u.includes(`:${lanVictimPort()}/`)) {
              throw new WebsnapError('blocked_address', 400, { url: u })
            }
            return assertAllowedHost(u, { allowPrivate: true })
          },
          assertIp: (ip) => assertAllowedIp(ip, { allowPrivate: true }),
        },
      })
      await core.start()
      return core
    })()
  }
  return wsCorePromise
}

function assertBlocked(promise) {
  return assert.rejects(promise, (err) => {
    assert.ok(err instanceof WebsnapError, `expected WebsnapError, got ${err}`)
    assert.equal(err.code, 'blocked_address')
    assert.equal(err.status, 400)
    return true
  })
}

test('review finding 1: *.localhost and trailing-dot names cannot reach loopback', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const { port } = await getVictim()
  const core = await getSecurityCore()
  for (const host of ['foo.localhost', 'FOO.LOCALHOST', 'a.b.localhost', 'localhost.', 'LOCALHOST.']) {
    await assertBlocked(core.screenshot(shot({ url: `http://${host}:${port}/secret`, timeout_ms: 10000 })))
  }
  assert.equal(victimLog.length, 0, 'the loopback listener must never see a request')
})

test('review finding 2: a timed navigation after goto cannot capture internal pages', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  await getVictim()
  const { port } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  const core = await getSecurityCore()
  const logBefore = victimLog.length
  // The selector keeps the job open past the timer; on the old code the
  // screenshot captured the loopback page after the final-URL check ran.
  // Secure outcomes: the aborted navigation leaves the page on the allowed
  // origin — if the capture races the timer and wins, the image of the
  // ALLOWED page is returned; if the navigation tears the capture down, the
  // job refuses with capture_failed (R3-10: an interrupted capture is 502,
  // not a selector client error). If the navigation had been allowed to
  // commit, the landing check refuses it (blocked_address).
  let refused = false
  let captured = null
  let failure = null
  try {
    captured = await core.screenshot(
      shot({ url: `http://${lan}:${port}/attack-nav`, selector: 'pre', timeout_ms: 10000, console: true })
    )
  } catch (err) {
    refused = true
    failure = err
  }
  if (refused) {
    assert.ok(
      failure instanceof WebsnapError && ['blocked_address', 'capture_failed'].includes(failure.code),
      'refusal must be blocked_address or capture_failed, got ' + (failure?.code ?? failure)
    )
  } else {
    assert.ok(
      !captured.final_url.includes('127.0.0.1'),
      'the rendered page must not be the internal one'
    )
  }
  assert.equal(victimLog.slice(logBefore).length, 0, 'the navigation to the loopback victim must never be sent')
})

test('review finding 3: popups and form POSTs never reach the internal listener', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  await getVictim()
  const { port } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  const core = await getSecurityCore()
  const logBefore = victimLog.length
  const result = await core.screenshot(
    shot({ url: `http://${lan}:${port}/attack-popup`, timeout_ms: 10000, console: true })
  )
  assert.ok(result.final_url.startsWith(`http://${lan}:`), 'the main frame stays on the allowed origin')
  assert.equal(victimLog.slice(logBefore).length, 0, 'neither the popup GET nor the form POST may arrive')
})

test('review finding 5: redirects to loopback give one answer for open and closed ports (no oracle)', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  await getVictim()
  const { port } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  const core = await getSecurityCore()
  const logBefore = victimLog.length
  const errors = []
  for (const path of ['/redirect-to-open', '/redirect-to-closed']) {
    try {
      await core.screenshot(shot({ url: `http://${lan}:${port}${path}`, timeout_ms: 10000 }))
    } catch (err) {
      errors.push(err)
    }
  }
  assert.equal(errors.length, 2, 'both redirects must be refused')
  for (const err of errors) {
    assert.equal(err.code, 'blocked_address')
    assert.equal(err.status, 400)
  }
  assert.equal(errors[0].code, errors[1].code, 'open and closed ports must be indistinguishable')
  assert.equal(victimLog.slice(logBefore).length, 0, 'the redirect hop must be aborted before it is sent')
})

test('R2-3 probe: CORS preflight OPTIONS never reaches the route handler (documented residual)', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const { port } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  await getLanVictim()
  // The security core runs with allowPrivate: true, so the LAN victim is
  // deliberately allowed by the address policy — this isolates the CORS
  // mechanism. A page on the attack origin issues a non-simple cross-origin
  // DELETE (custom header + JSON content-type force a preflight in a normal
  // browser); the pre.settled marker appears only once the fetch settles.
  const core = await getSecurityCore()
  const logBefore = lanVictimLog.length
  await core.screenshot(
    shot({ url: `http://${lan}:${port}/attack-preflight`, selector: 'pre.settled', timeout_ms: 10000 })
  )
  const entries = lanVictimLog.slice(logBefore)
  const options = entries.filter((e) => e.startsWith('OPTIONS ')).length
  const deletes = entries.filter((e) => e.startsWith('DELETE ')).length
  // Known residual (R2-3, security review 2): while route interception is
  // active, Playwright answers CORS preflights locally with a permissive
  // response, so the OPTIONS never reaches the handler or the network, and
  // the non-simple DELETE then goes out unpreflighted. This characterization
  // pins that residual: under allowPrivate a hostile page can write to LAN
  // services that rely on preflight to block cross-site writes. See the
  // allowPrivate warning in README. If this assertion ever fails — an OPTIONS
  // reaches the handler — the residual is fixable by forwarding it like any
  // other request.
  assert.equal(options, 0, 'the preflight OPTIONS must never reach the LAN victim (if it does, R2-3 is fixable)')
  assert.equal(deletes, 1, 'the DELETE itself must be observed for the probe to be meaningful')
})

test('review finding R3-4: a WebSocket to a policy-refused address never reaches the server', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const { port } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  await getLanVictim()
  // The core's policy refuses the LAN victim's port while allowing the
  // attack origin, so any block observed is websnap's, not Chromium's Local
  // Network Access (which does not apply LAN-to-LAN).
  const core = await getWsCore()
  const logBefore = lanVictimLog.length
  const result = await core.screenshot(
    shot({ url: `http://${lan}:${port}/attack-ws`, selector: 'pre.settled', timeout_ms: 10000, console: true })
  )
  const entries = lanVictimLog.slice(logBefore)
  assert.equal(
    entries.filter((e) => e.includes('wsprobe')).length,
    0,
    'the refused WebSocket handshake must never reach the LAN victim'
  )
  const outcome = result.console.find((m) => m.text.startsWith('ws '))
  assert.ok(outcome, 'the page must report the WebSocket outcome')
  assert.equal(
    outcome.text,
    'ws close 1008',
    'the policy block closes the WebSocket locally with code 1008 — it must never open (a pre-fix run would report ws open)'
  )
  await core.stop()
})

test('review finding R2-2: WebRTC STUN cannot send UDP to a loopback listener', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const dgram = await import('node:dgram')
  const { port: lanPort } = await getAttack()
  const lan = lanAddress()
  if (lan === null) return t.skip('no non-internal IPv4 address — cannot stage an allowed attack origin')
  // A UDP listener on loopback — the always-refused class.
  stunPort = await new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    sock.on('error', () => {})
    sock.on('message', (msg) => udpHits.push(msg))
    sock.bind(0, '127.0.0.1', () => resolve(sock.address().port))
    udpSockets.push(sock)
  })
  const core = await getSecurityCore()
  // The page (served from an allowed origin) creates a peer connection
  // whose STUN server is loopback; with WebRTC UDP disabled it must
  // generate zero packets.
  await core.screenshot(
    shot({ url: `http://${lan}:${lanPort}/webrtc-attack`, timeout_ms: 10000, console: true })
  )
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(udpHits.length, 0, 'the loopback STUN listener must receive 0 packets')
  await core.stop()
})

after(async () => {
  // Stop the browser before closing the fixture server: open keep-alive
  // connections from Chromium keep server.close() from settling.
  if (corePromise !== null) {
    const core = await corePromise
    await core.stop()
  }
  if (securityCorePromise !== null) {
    const core = await securityCorePromise
    await core.stop()
  }
  if (wsCorePromise !== null) {
    const core = await wsCorePromise
    await core.stop()
  }
  if (fixtureServer !== null) {
    await new Promise((resolve) => fixtureServer.close(resolve))
  }
  if (victim !== null) {
    await new Promise((resolve) => victim.server.close(resolve))
  }
  if (lanVictim !== null) {
    await new Promise((resolve) => lanVictim.server.close(resolve))
  }
  if (attack !== null) {
    await new Promise((resolve) => attack.server.close(resolve))
  }
  for (const sock of udpSockets.splice(0)) {
    try { sock.close() } catch {}
  }
})

async function closedPortUrl() {
  const server = http.createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return `http://127.0.0.1:${port}/`
}

function shot(body) {
  return parseScreenshotBody(body).req
}

test('screenshot of the fixture page produces a real PNG', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const image = await core.screenshot(shot({ url: await getFixture() }))
  assert.ok(Buffer.isBuffer(image))
  assert.deepEqual(image.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
})

test('webp screenshot produces real RIFF/WEBP bytes', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const image = await core.screenshot(shot({ url: await getFixture(), format: 'webp' }))
  assert.ok(Buffer.isBuffer(image))
  assert.equal(image.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(image.subarray(8, 12).toString('ascii'), 'WEBP')
})

test('accessibility final_url reports the post-redirect landing page under the proxy', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  // A permissive policy still wires the in-process egress proxy — the
  // production path, where server-side redirects are followed by route.fetch
  // and the response is fulfilled at the ORIGINAL request URL, so page.url()
  // lags the true landing page (the known console-mode residual).
  const core = createCore({ policy: { assertUrl: async () => {} } })
  await core.start()
  try {
    const base = await getFixture()
    const result = await core.accessibility({ url: `${base}redirect-a11y`, device: null, viewport: null, timeout_ms: 30000, settle_ms: 0 })
    assert.ok(result.final_url.endsWith('/a11y'), `final_url must be the landing page, got ${result.final_url}`)
  } finally {
    await core.stop()
  }
})

test('console envelope reports http_status for a 404 page', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const result = await core.screenshot(shot({ url: `${await getFixture()}notfound`, console: true }))
  assert.equal(result.http_status, 404, `a 404 capture must say so in the envelope, got ${result.http_status}`)
  assert.equal(result.status_text, 'Not Found')
})

test('http_status follows the proxied redirect chain to the landing status', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  // Proxy semantics (the production path): the route handler follows the
  // 302 itself and fulfills the FINAL response at the original URL, so the
  // goto response carries the LANDING status — the same authority the
  // accessibility final_url reports, and the thing a plain (no-policy) test
  // can never exercise because Chromium follows redirects natively there.
  const core = createCore({ policy: { assertUrl: async () => {} } })
  await core.start()
  try {
    const base = await getFixture()
    const result = await core.screenshot(shot({ url: `${base}redirect-a11y`, console: true }))
    assert.equal(result.http_status, 200, 'the proxied 302 must report the landing status, not the redirect\'s')
  } finally {
    await core.stop()
  }
})

test('accessibility reply carries the landing http status', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = createCore({ policy: { assertUrl: async () => {} } })
  await core.start()
  try {
    const base = await getFixture()
    const result = await core.accessibility({ url: `${base}redirect-a11y`, device: null, viewport: null, timeout_ms: 30000, settle_ms: 0 })
    assert.equal(result.http_status, 200)
    assert.ok(result.final_url.endsWith('/a11y'))
  } finally {
    await core.stop()
  }
})

test('accessibility returns the fixture page tree', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const base = await getFixture()
  const result = await core.accessibility({ url: `${base}a11y`, device: null, viewport: null, timeout_ms: 30000, settle_ms: 0 })
  assert.equal(typeof result.snapshot, 'string')
  assert.ok(result.snapshot.includes('heading "Tree Fixture"'), 'tree carries the fixture heading')
  assert.ok(result.snapshot.includes('button "Do the thing"'), 'tree carries the fixture button')
  assert.ok(result.final_url.includes('/a11y'))
  assert.ok(Number.isInteger(result.elapsed_ms) && result.elapsed_ms >= 0)
})

test('html:true returns the rendered DOM beside the image', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const result = await core.screenshot(shot({ url: await getFixture(), html: true }))
  assert.equal(Buffer.isBuffer(result), false, 'html:true returns the JSON envelope')
  assert.ok(result.html.includes('id="hero"'), 'the rendered DOM carries the fixture markup')
  assert.equal(Buffer.from(result.image, 'base64').subarray(0, 4).toString('hex'), '89504e47')
  assert.equal(result.console, null, 'console stays null when console:false')
  assert.ok(result.final_url.includes('127.0.0.1'))
  assert.ok(Number.isInteger(result.elapsed_ms))
})

test('settle_ms holds the page long enough to see the 3s marker', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const base = await getFixture()
  const late = await core.screenshot(shot({ url: `${base}late`, settle_ms: 5000, timeout_ms: 20000, console: true }))
  assert.equal(Buffer.isBuffer(late), false, 'console:true returns the envelope')
  assert.ok(late.console.some((m) => m.text === 'late-marker'), 'the 3s marker must be captured')
  assert.equal(Buffer.from(late.image, 'base64').subarray(0, 4).toString('hex'), '89504e47')
  const early = await core.screenshot(shot({ url: `${base}late`, console: true, timeout_ms: 20000 }))
  assert.equal(early.console.some((m) => m.text === 'late-marker'), false, 'without settle the capture must beat the 3s marker')
})

test('settle_ms waits in the selector flow after the element appears', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const base = await getFixture()
  const result = await core.screenshot(shot({ url: `${base}late`, selector: '#late', settle_ms: 5000, timeout_ms: 20000, console: true }))
  assert.ok(result.console.some((m) => m.text === 'late-marker'), 'the selector capture must run after the marker fired')
  assert.equal(Buffer.from(result.image, 'base64').subarray(0, 4).toString('hex'), '89504e47')
})

test('settle_ms runs inside the job deadline, not past it', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const base = await getFixture()
  // Validation-legal request whose work genuinely exceeds the deadline:
  // the fixture responds ~2s late, so goto ends ~2.1s and the 2900ms settle
  // would end ~5s — past the timeout_ms + 1s job deadline. The watchdog
  // must fire mid-settle with 504 timeout, never let the settle outlive
  // the budget. (An illegal settle_ms >= timeout_ms is rejected at
  // validation and can never reach this path — that is a different test.)
  await assert.rejects(
    core.screenshot(shot({ url: `${base}slow-late`, settle_ms: 2900, timeout_ms: 3000 })),
    (err) => err.code === 'timeout' && err.status === 504,
  )
})

test('with concurrency 2, two slow captures overlap instead of queueing', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = createCore({ concurrency: 2 })
  await core.start()
  try {
    const base = await getFixture()
    // The fixture answers slow-late after ~2s, so two captures in parallel
    // land in ~2.2s total while a serial queue needs ~4.3s. The threshold
    // sits deliberately close under the serial bound: on a small or loaded
    // runner two genuinely-overlapping renders can stretch well past the
    // 1.5x-of-one mark, and a false "did not overlap" failure is worse
    // review noise than a slightly looser bound — anything under the serial
    // sum still proves overlap.
    const started = Date.now()
    const [a, b] = await Promise.all([
      core.screenshot(shot({ url: `${base}slow-late`, timeout_ms: 20000 })),
      core.screenshot(shot({ url: `${base}slow-late`, timeout_ms: 20000 })),
    ])
    const elapsed = Date.now() - started
    assert.ok(Buffer.isBuffer(a))
    assert.ok(Buffer.isBuffer(b))
    assert.ok(elapsed < 4000, `two ~2s-delayed captures took ${elapsed}ms - they did not overlap`)
  } finally {
    await core.stop()
  }
})

test('a device preset reaches the page as real emulation', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const { descriptor } = resolveDevice('iPhone 15')
  const result = await core.screenshot(shot({ url: await getFixture(), device: 'iPhone 15', console: true }))
  const entry = result.console.find((m) => m.text.startsWith('viewport '))
  assert.ok(entry, 'fixture must report its viewport width')
  // The page reports the same width the preset asked for: emulation held.
  assert.equal(Number(entry.text.slice('viewport '.length)), descriptor.viewport.width)
})

test('console capture collects the fixture log and page error', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const url = await getFixture()
  const result = await core.screenshot(shot({ url, console: true }))
  const entry = result.console.find((m) => m.text.startsWith('viewport '))
  assert.ok(entry)
  assert.equal(entry.type, 'log')
  assert.ok(result.page_errors.some((e) => e.includes('fixture-page-error')))
  assert.equal(result.final_url, url)
})

test('a selector that never appears is 404 selector_not_found', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  await assert.rejects(
    core.screenshot(shot({ url: await getFixture(), selector: '#never-there', timeout_ms: 500 })),
    (err) => {
      assert.ok(err instanceof WebsnapError)
      assert.equal(err.code, 'selector_not_found')
      assert.equal(err.status, 404)
      return true
    }
  )
})

test('an unreachable URL is 502 navigation_failed', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  await assert.rejects(
    core.screenshot(shot({ url: await closedPortUrl(), timeout_ms: 2000 })),
    (err) => {
      assert.ok(err instanceof WebsnapError)
      assert.equal(err.code, 'navigation_failed')
      assert.equal(err.status, 502)
      return true
    }
  )
})

test('a full-page capture returns the real document size, not the viewport (R4-A)', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const base = await getFixture()
  const image = await core.screenshot(
    shot({ url: `${base}tall`, full_page: true, viewport: { width: 800, height: 600 } })
  )
  const { width, height } = pngDimensions(image)
  assert.equal(width, 900, 'the capture is document-wide, not viewport-wide')
  assert.equal(height, 3000, 'the capture is full-document height, not viewport height')
})

test('pdf of the fixture page produces a real PDF', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const core = await getCore()
  const doc = await core.pdf(parsePdfBody({ url: await getFixture(), timeout_ms: 10000 }).req)
  assert.ok(Buffer.isBuffer(doc))
  assert.equal(doc.subarray(0, 4).toString(), '%PDF')
})

// The redirect barrier is covered by the security regression test for
// review finding 5 ("redirects to loopback give one answer for open and
// closed ports"), which stages a real redirect with the real policy wired
// the way main.js wires it. The earlier hook-based version of this test
// used the removed assertAllowed API.

// ---------------------------------------------------------------------------
// Anonymous GET preview endpoints: confinement end-to-end with the real
// in-process proxy and real Chromium.
//
// The alias target is a loopback fixture site. The base policy is the
// permissive stub (per the established test pattern: createCore({policy})
// activates the proxy without address refusals, which loopback fixtures
// need), so it is the PREVIEW CONFINEMENT POLICY that must block everything
// outside the approved origin + path prefix, refuse non-GET/HEAD methods,
// and close WebSockets. A second loopback server plays the cross-origin
// party; if any blocked request or POST reaches either counter, the test
// fails.
// ---------------------------------------------------------------------------

const previewFixtureServers = []
after(async () => {
  for (const server of previewFixtureServers.splice(0)) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function startPreviewFixtures() {
  const crossHits = { count: 0 }
  const postHits = { count: 0 }
  const site = http.createServer((req, res) => {
    if (req.url === '/site/collect' || req.url === '/redir-in/collect') {
      if (req.method === 'POST') postHits.count++
      res.writeHead(204)
      res.end()
      return
    }
    if (req.url === '/redir-in/' || req.url === '/redir-in/real/') {
      // In-prefix server-side redirect: /redir-in/ -> /redir-in/real/
      if (req.url === '/redir-in/') {
        res.writeHead(302, { Location: '/redir-in/real/' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<!doctype html><body style="margin:0"><div style="width:50px;height:50px;background:#4a6">in-prefix landing</div></body>')
      return
    }
    if (req.url === '/redir-out/') {
      // Cross-origin server-side redirect, staged at the alias target itself.
      res.writeHead(302, { Location: `http://127.0.0.1:${crossServer.address().port}/caught.png` })
      res.end()
      return
    }
    // The main alias target page: a cross-origin subresource, a same-origin
    // POST subresource, and a marker log line.
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<!doctype html><body style="margin:0"><div id="ok" style="width:40px;height:40px;background:#46a">site</div>
      <img src="http://127.0.0.1:${crossServer.address().port}/sub.png">
      <script>
        console.log('preview-marker')
        fetch('/site/collect', { method: 'POST', body: 'x' }).catch(() => {})
      <\/script></body>`)
  })
  const crossServer = http.createServer((req, res) => {
    crossHits.count++
    if (req.url.endsWith('.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end()
      return
    }
    res.writeHead(200)
    res.end('cross-origin bytes')
  })
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => crossServer.listen(0, '127.0.0.1', resolve))
  previewFixtureServers.push(site, crossServer)
  return {
    site: `http://127.0.0.1:${site.address().port}`,
    crossHits,
    postHits,
  }
}

async function startPreviewApp(fixtures, previewsRaw) {
  const core = createCore({ policy: { assertUrl: async () => {} } })
  // The config Map is built directly (the way other tests bypass loadConfig):
  // the https-only rule is the production parser's gate (unit-tested in
  // config.test.js); loopback fixtures are http, and the confinement policy
  // is origin-match based, so http origins exercise it identically.
  const previews = new Map(
    Object.entries(JSON.parse(previewsRaw)).map(([alias, t]) => {
      const url = new URL(t.url)
      return [alias, Object.freeze({
        url: t.url,
        origin: url.origin,
        pathPrefix: url.pathname,
        timeoutMs: t.timeout_ms ?? 30000,
        settleMs: t.settle_ms ?? 1000,
      })]
    })
  )
  const config = {
    port: 0,
    token: 'secret',
    allowPrivateAddresses: false,
    concurrency: 4,
    previews,
  }
  const server = http.createServer(
    createApp({ config, core, previewBasePolicy: { assertUrl: async () => {} } })
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  previewFixtureServers.push(server)
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    core,
    async stop() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await core.stop()
    },
  }
}

test('preview: anonymous GET renders the confined target at the phone preset', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const fixtures = await startPreviewFixtures()
  const previewsRaw = JSON.stringify({ t: { url: `${fixtures.site}/site/`, timeout_ms: 20000 } })
  const app = await startPreviewApp(fixtures, previewsRaw)
  try {
    const res = await fetch(`${app.base}/preview/t.png`)
    assert.equal(res.status, 200)
    assert.ok((res.headers.get('content-type') ?? '').startsWith('image/png'))
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const png = Buffer.from(await res.arrayBuffer())
    assert.deepEqual(pngDimensions(png), { width: 390, height: 844 })
    // The cross-origin subresource and the same-origin POST never reached
    // their servers: confinement, not the permissive base policy, stopped
    // them.
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(fixtures.crossHits.count, 0, 'cross-origin subresource must be refused')
    assert.equal(fixtures.postHits.count, 0, 'POST subresource must be refused')
  } finally {
    await app.stop()
  }
})

test('preview: a navigation redirected out of the approved origin is refused, sanitized', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const fixtures = await startPreviewFixtures()
  const previewsRaw = JSON.stringify({ red: { url: `${fixtures.site}/redir-out/`, timeout_ms: 20000 } })
  const app = await startPreviewApp(fixtures, previewsRaw)
  try {
    const res = await fetch(`${app.base}/preview/red.png`)
    assert.equal(res.status, 400)
    const body = await res.text()
    const json = JSON.parse(body)
    assert.equal(json.error, 'blocked_address')
    assert.equal(json.detail, null)
    assert.ok(!body.includes('127.0.0.1'), 'no internal URL may appear in the response')
    assert.equal(fixtures.crossHits.count, 0, 'the redirect target must never be fetched')
  } finally {
    await app.stop()
  }
})

test('preview: a redirect that stays inside the approved prefix renders', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const fixtures = await startPreviewFixtures()
  const previewsRaw = JSON.stringify({ inred: { url: `${fixtures.site}/redir-in/`, timeout_ms: 20000 } })
  const app = await startPreviewApp(fixtures, previewsRaw)
  try {
    const res = await fetch(`${app.base}/preview/inred.png`)
    assert.equal(res.status, 200)
    const png = Buffer.from(await res.arrayBuffer())
    assert.deepEqual(pngDimensions(png), { width: 390, height: 844 })
  } finally {
    await app.stop()
  }
})

test('preview: diagnostics JSON reports navigation status and console, sanitized', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  const fixtures = await startPreviewFixtures()
  const previewsRaw = JSON.stringify({ t: { url: `${fixtures.site}/site/`, timeout_ms: 20000 } })
  const app = await startPreviewApp(fixtures, previewsRaw)
  try {
    const res = await fetch(`${app.base}/preview/t.json`)
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.alias, 't')
    assert.equal(json.http_status, 200)
    assert.ok(json.console.some((entry) => entry.text.includes('preview-marker')))
    assert.ok(!JSON.stringify(json).includes('127.0.0.1'), 'no internal URLs in diagnostics')
  } finally {
    await app.stop()
  }
})

test('preview: a console-flooding target is capped at capture and sanitized in diagnostics', async (t) => {
  const version = await probeChromium()
  if (!version) return t.skip('no usable Chromium — browser-gated test skipped')
  // The capture cap is a plan-level knob the preview service sets; exercised
  // directly against the core here, and end-to-end through the diagnostics
  // route below.
  const fixture = await getFixture()
  const core = await getCore()
  const envelope = await core.screenshot({
    url: `${fixture}flood`,
    full_page: false,
    selector: null,
    dark_mode: false,
    wait_until: 'load',
    settle_ms: 0,
    format: 'png',
    quality: null,
    console: true,
    html: false,
    console_cap: 200,
    page_error_cap: 50,
    timeout_ms: 20000,
  })
  assert.ok(envelope.console.length <= 200, `console capture must be capped at 200, got ${envelope.console.length}`)
  assert.ok(envelope.console.length >= 100, 'the flood fixture logs hundreds of entries before the cap')
  assert.ok(envelope.page_errors.length <= 50)
})

// Two ports on one host: `site` is allowed, `refused` is what the policy
// blocks. `refused` counts hits, so "blocked" is checked at the target too.
async function withNetworkSite(run) {
  let refusedHits = 0
  const listen = (handler) => new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
  const refused = await listen((req, res) => { refusedHits += 1; res.end('secret') })
  const refusedUrl = `http://127.0.0.1:${refused.address().port}/internal`
  const site = await listen((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      return res.end(`<!doctype html><link rel="icon" href="data:,"><img src="/missing.png"><img src="/hop"><img src="/leak"><img src="${refusedUrl}">`)
    }
    if (req.url === '/hop') return res.writeHead(302, { Location: '/end.png' }).end()
    if (req.url === '/leak') return res.writeHead(302, { Location: refusedUrl }).end()
    if (req.url === '/blocked-page') return res.writeHead(302, { Location: refusedUrl }).end()
    if (req.url === '/end.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end()
    res.writeHead(404).end()
  })
  const core = createCore({
    policy: {
      assertUrl: async (u) => {
        if (u.startsWith(new URL(refusedUrl).origin)) throw new WebsnapError('blocked_address', 400, { url: u })
      },
    },
  })
  await core.start()
  try {
    await run({ core, base: `http://127.0.0.1:${site.address().port}`, refusedUrl, hits: () => refusedHits })
  } finally {
    await core.stop?.()
    site.close()
    refused.close()
  }
}

test('network log: every request and redirect hop, with how each ended (issue #5)', async (t) => {
  if (!(await probeChromium())) return t.skip('no usable Chromium — browser-gated test skipped')
  await withNetworkSite(async ({ core, base, refusedUrl, hits }) => {
    const { image, network } = await core.screenshot(shot({ url: `${base}/`, network: true, wait_until: 'networkidle' }))
    assert.ok(image.length > 0)
    assert.equal(network.dropped, 0)
    const seen = network.entries.map((e) => [e.url.replace(base, ''), e.type, e.redirect, e.outcome, e.status])
    const has = (row) => assert.ok(seen.some((r) => JSON.stringify(r) === JSON.stringify(row)), `${JSON.stringify(row)} not in ${JSON.stringify(seen)}`)
    has(['/', 'document', false, 'ok', 200])
    has(['/missing.png', 'image', false, 'ok', 404])
    has(['/hop', 'image', false, 'redirected', 302])
    has(['/end.png', 'image', true, 'ok', 200])
    has(['/leak', 'image', false, 'redirected', 302])
    has([refusedUrl, 'image', true, 'blocked', null])
    has([refusedUrl, 'image', false, 'blocked', null])
    assert.equal(hits(), 0, 'a blocked request must never reach its target')
    assert.ok(network.entries.every((e) => e.outcome === null || e.ms >= 0))
  })
})

test('network log: comes back with a failed capture, and only when asked for', async (t) => {
  if (!(await probeChromium())) return t.skip('no usable Chromium — browser-gated test skipped')
  await withNetworkSite(async ({ core, base, refusedUrl }) => {
    await assert.rejects(core.screenshot(shot({ url: `${base}/blocked-page`, network: true })), (err) => {
      assert.equal(err.code, 'blocked_address')
      assert.deepEqual(err.network.entries.map((e) => [e.url, e.outcome]), [
        [`${base}/blocked-page`, 'redirected'],
        [refusedUrl, 'blocked'],
      ])
      return true
    })
    await assert.rejects(core.screenshot(shot({ url: `${base}/blocked-page` })), (err) => err.network === null)
    const plain = await core.screenshot(shot({ url: `${base}/`, console: true }))
    assert.ok(!('network' in plain))
  })
})
