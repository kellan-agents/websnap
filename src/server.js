import { createHash, timingSafeEqual } from 'node:crypto'
import { WebsnapError } from './errors.js'
import { parseScreenshotBody, parsePdfBody, parseAccessibilityBody, readJsonBody } from './validate.js'
import { assertAllowedHost } from './addresses.js'
import { listDevices } from './devices.js'
import { createPreviewService } from './previews.js'

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function createApp({ config, core, previewBasePolicy, previewLimits }) {
  const tokenHash = createHash('sha256').update(config.token).digest()

  // Anonymous preview endpoints, only when the operator configured aliases
  // (WEBSNAP_PREVIEWS). The preview renders compose the confinement policy
  // with the SAME address policy the authenticated routes enforce.
  // Defence in depth: loadConfig enforces the same combination, but a
  // programmatic embedder constructing createApp directly gets the same
  // refusal — previews never activate beside lifted private addresses or on
  // a core too small to keep a slot free for authenticated captures.
  if (config.previews != null) {
    if (config.allowPrivateAddresses === true) {
      throw new Error('WEBSNAP_PREVIEWS cannot be used with ALLOW_PRIVATE_ADDRESSES=true: anonymous preview renders must not be able to reach private addresses. Refusing to construct the app.')
    }
    const c = config.concurrency ?? 1
    if (!Number.isInteger(c) || c < 2) {
      throw new Error('WEBSNAP_PREVIEWS requires WEBSNAP_CONCURRENCY >= 2: at lower concurrency a single anonymous preview render would hold the only render slot and delay every authenticated capture behind it. Refusing to construct the app.')
    }
  }
  // Preview admission derives from the core's capacity: previews occupy at
  // most concurrency-1 (capped at 2) render slots, so at least one slot
  // always remains for authenticated captures (panel round 3, DeepSeek F1).
  const previewService = config.previews
    ? createPreviewService({
        targets: config.previews,
        basePolicy:
          previewBasePolicy ??
          { assertUrl: (url) => assertAllowedHost(url, { allowPrivate: config.allowPrivateAddresses }) },
        core,
        limits: previewLimits ?? { maxConcurrent: Math.min(2, (config.concurrency ?? 2) - 1) },
      })
    : null

  function authorized(req) {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    if (!match) return false
    // Compare digests so token length leaks nothing and the compare is
    // constant-time.
    const presented = createHash('sha256').update(match[1]).digest()
    return timingSafeEqual(tokenHash, presented)
  }

  async function handle(req, res) {
    // Preview routes are the ONE unauthenticated surface, and they exist
    // only when configured. When previews are disabled, /preview/* falls
    // through to the token gate below, exactly like any unknown path.
    if (previewService !== null && (req.url.split('?')[0] + '/').startsWith('/preview/')) {
      return previewService.handle(req, res)
    }
    if (!authorized(req)) {
      return sendJson(res, 401, { error: 'unauthorized', detail: null })
    }
    const route = `${req.method} ${req.url}`
    if (route === 'GET /health') return sendJson(res, 200, core.health())
    if (route === 'GET /devices') return sendJson(res, 200, { devices: listDevices() })
    if (route === 'POST /screenshot') return await handleScreenshot(req, res)
    if (route === 'POST /pdf') return await handlePdf(req, res)
    if (route === 'POST /accessibility') return await handleAccessibility(req, res)
    throw new WebsnapError('not_found', 404, { path: req.url })
  }

  async function handleScreenshot(req, res) {
    const parsed = parseScreenshotBody(await readJsonBody(req))
    if (!parsed.ok) throw new WebsnapError(parsed.code, 400, { field: parsed.field })
    const request = parsed.req
    await assertAllowedHost(request.url, { allowPrivate: config.allowPrivateAddresses })
    // If the client vanishes mid-job, cancel the render so the slot frees
    // instead of grinding through work nobody will collect.
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const result = await core.screenshot(request, { signal: controller.signal })
    if (request.console || request.html || request.network) {
      return sendJson(res, 200, result)
    }
    const contentType = request.format === 'jpeg'
      ? 'image/jpeg'
      : request.format === 'webp' ? 'image/webp' : 'image/png'
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': result.length })
    res.end(result)
  }

  async function handlePdf(req, res) {
    const parsed = parsePdfBody(await readJsonBody(req))
    if (!parsed.ok) throw new WebsnapError(parsed.code, 400, { field: parsed.field })
    const request = parsed.req
    await assertAllowedHost(request.url, { allowPrivate: config.allowPrivateAddresses })
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const result = await core.pdf(request, { signal: controller.signal })
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': result.length })
    res.end(result)
  }

  async function handleAccessibility(req, res) {
    const parsed = parseAccessibilityBody(await readJsonBody(req))
    if (!parsed.ok) throw new WebsnapError(parsed.code, 400, { field: parsed.field })
    const request = parsed.req
    await assertAllowedHost(request.url, { allowPrivate: config.allowPrivateAddresses })
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const result = await core.accessibility(request, { signal: controller.signal })
    return sendJson(res, 200, result)
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      const e = err instanceof WebsnapError ? err : new WebsnapError('internal', 500, null)
      if (!res.headersSent) {
        sendJson(res, e.status, {
          error: e.code,
          detail: e.detail,
          ...(e.network && { network: e.network }),
        })
      } else {
        // Bytes already went out; the best recovery is ending the stream.
        res.destroy()
      }
    })
  }
}
