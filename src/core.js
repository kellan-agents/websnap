import { chromium as playwrightChromium } from 'playwright'
import { WebsnapError } from './errors.js'
import { createQueue } from './queue.js'
import { buildShotPlan, buildPdfPlan, buildAccessibilityPlan } from './plan.js'
import { MAX_DEVICE_PIXELS } from './validate.js'

let probePromise = null

// Redirect statuses the proxy follows at all. Anything else a server sends
// (300, 304, 305, …) is delivered to the browser as a final response, the
// way a browser treats it.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

// Per-entry clip applied ONLY when a capture cap is in effect (preview jobs):
// bounds the size of a single hostile console message, not just the count.
const CAPTURE_ENTRY_MAX_CHARS = 2000

// route.fetch buffers the whole response body in Node before it is
// fulfilled — a huge subresource would balloon RSS (round-2 review R2-1).
// Oversized responses (by content-length) are dropped instead; the page
// renders without them. Length-unknown (chunked) bodies pass through — the
// documented residual; the guard there is the crash-exit backstop in
// main.js plus the supervisor restart, with identity encoding (R3-1)
// making the declared length honest for compressed responses.
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024

// Launch-and-close probe: returns the Chromium version, or null when no
// usable browser exists on this host. Cached module-level so repeated
// browser-gated checks do not relaunch.
// One network log per capture. Bounded, because the page decides how many
// requests it makes and how long their URLs are.
const NETWORK_MAX_ENTRIES = 500
const NETWORK_MAX_URL = 2048

function createNetworkLog() {
  const entries = []
  let dropped = 0
  return {
    // Starts an entry; the returned function fills in how it ended. Recorded
    // when the request starts, so one still in flight at capture shows up
    // with a null outcome instead of not at all.
    start({ method, url, type, redirect = false }) {
      if (entries.length >= NETWORK_MAX_ENTRIES) {
        dropped += 1
        return () => {}
      }
      const startedAt = Date.now()
      const entry = {
        method,
        url: url.length > NETWORK_MAX_URL ? `${url.slice(0, NETWORK_MAX_URL)}…` : url,
        type,
        redirect,
        outcome: null,
        status: null,
        ms: null,
      }
      entries.push(entry)
      return (outcome, status = null) => {
        if (entry.outcome !== null) return
        Object.assign(entry, { outcome, status, ms: Date.now() - startedAt })
      }
    },
    // A copy: requests may still be finishing when the capture is sent.
    snapshot: () => ({ entries: entries.map((e) => ({ ...e })), dropped }),
  }
}

export function probeChromium() {
  if (probePromise === null) {
    probePromise = (async () => {
      try {
      const browser = await playwrightChromium.launch({
        chromiumSandbox: true,
        args: [
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          // WebTransport rides QUIC and neither context.route nor
          // routeWebSocket intercepts it; disabling QUIC breaks its
          // handshakes (panel round 2, Ergo F5).
          '--disable-quic',
        ],
      })
        const version = browser.version()
        await browser.close()
        return version
      } catch (err) {
        // Distinguish the two skip reasons: a missing browser vs a browser
        // that cannot launch with the required sandbox config.
        console.error(`probe: Chromium launch failed (sandbox/WebRTC flags): ${String(err?.message ?? err)}`)
        return null
      }
    })()
  }
  return probePromise
}

// policy (wired in main.js): { assertUrl(url) }, async, throwing
// WebsnapError on refusal (an assertIp hook was removed with the
// unimplementable serverAddr check — the policy is URL-level, and the
// residual rebinding window is documented in the README). Enforcement is
// request-level: every request any page in the context issues — navigations,
// redirects, popups, form posts, subresources — is resolved and checked in
// a context.route handler BEFORE it is sent (WebSocket handshakes in a
// routeWebSocket handler); blocked requests are aborted, so the internal
// target never sees them.
export function createCore({ chromium, policy: policyDefault, concurrency = 1 } = {}) {
  const engine = chromium ?? playwrightChromium
  const queue = createQueue({ capacity: 8 * concurrency, concurrency })
  let browser = null
  let stopped = false

  // A browser that crashed or was killed must not take the service down
  // with it: the handle is dropped on disconnect and the next job relaunches.
  // Up to `concurrency` jobs run at once, so several can hit a dead browser
  // together — concurrent callers share the in-flight launch promise instead
  // of racing a second browser (R3-5).
  let launchPromise = null
  async function ensureBrowser() {
    if (stopped) throw new WebsnapError('not_started', 500, null)
    if (browser !== null && browser.isConnected()) return
    if (launchPromise === null) {
      launchPromise = engine
        .launch({
          chromiumSandbox: true,
          // WebRTC is UDP and never enters the HTTP interception/proxy layer:
          // without this flag a rendered page can STUN-probe internal UDP
          // services (round-2 review R2-2). The policy disables all UDP that
          // does not go through a proxy — and there is no UDP proxy here.
          // QUIC is disabled for the same class of reason: WebTransport
          // bypasses route/routeWebSocket entirely, and no page we render
          // legitimately needs HTTP/3.
          args: [
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
            '--disable-quic',
          ],
        })
        .then(async (b) => {
          if (stopped) {
            await b.close().catch(() => {})
            throw new WebsnapError('not_started', 500, null)
          }
          b.on('disconnected', () => {
            if (browser === b) browser = null
          })
          browser = b
          return b
        })
        .finally(() => {
          launchPromise = null
        })
    }
    return launchPromise
  }

  return {
    async start() {
      stopped = false
      await ensureBrowser()
    },

    async stop() {
      stopped = true
      if (browser !== null) {
        const b = browser
        browser = null
        await b.close()
      }
    },

    health() {
      const connected = browser !== null && browser.isConnected()
      return { ok: connected, chromium: connected ? browser.version() : null }
    },

    screenshot(req, opts) {
      return queue.run(() => screenshotJob(req, opts?.signal, opts?.policy))
    },

    pdf(req, opts) {
      return queue.run(() => pdfJob(req, opts?.signal))
    },

    accessibility(req, opts) {
      return queue.run(() => accessibilityJob(req, opts?.signal))
    },
  }

  // jobPolicy: an optional PER-JOB policy override (the anonymous preview
  // endpoints use a confinement policy stricter than the global one). When
  // absent, the core's construction-time policy applies — the authenticated
  // routes' behavior is exactly as before.
  async function newPage(contextOptions, guards, jobPolicy) {
    const policy = jobPolicy ?? policyDefault
    await ensureBrowser()
    if (browser === null) {
      throw new WebsnapError('not_started', 500, null)
    }
    // serviceWorkers: 'block' — a service worker is a persistent,
    // page-surviving execution context that neither context.route nor
    // routeWebSocket intercepts; blocking it removes that whole class
    // (round-4 R4-C).
    const context = await browser.newContext({ ...contextOptions, serviceWorkers: 'block' })
    // R5-3: anything failing after the context exists (route registration,
    // page creation) must not leak it — the caller only sees {context, page}
    // on success, so the failure path closes here.
    try {
      let mainPage = null
      if (policy !== undefined) {
      // In-process egress proxy. Chromium follows server-side redirects
      // BELOW the interception layer (verified against Playwright 1.65 /
      // headless-shell: no hop after a continued or fulfilled request ever
      // re-enters the route), so the handler fetches every request itself,
      // policy-checking the target and every redirect hop's Location BEFORE
      // it is fetched, and fulfills only the final response. Redirect hop
      // hygiene mirrors browser semantics (per RFC 7231 + fetch): only POST
      // converts to GET on 301/302 (303 always GET, dropping the body),
      // credentials (Authorization/Cookie) do not cross origins, and only
      // 301/302/303/307/308 are followed at all. Only NAVIGATION aborts are
      // recorded for error mapping, so a blocked subresource cannot change
      // a job's error class.
      await context.route('**', async (route) => {
        // The handler must NEVER throw: with the crash-exit backstop (R3-8)
        // an exception escaping a per-request handler is a whole-service
        // crash. Any error — even from Playwright's own objects — degrades
        // to aborting this one request (round-4).
        const safeAbort = async () => {
          try {
            await route.abort()
          } catch {
            // Already handled (e.g. the fulfill raced a target close) —
            // never let a double-handle rejection escape the handler.
          }
        }
        try {
          const request = route.request()
          // R3-6: isNavigationRequest() is true for iframe and popup
          // navigations too. Only the MAIN FRAME's navigations may map a
          // refusal to blocked_address or update the landing URL — a blocked
          // subframe must not change the job's error class, and a popup's
          // URL must not replace the one the post-capture re-check validates.
          // Frame identity comes from the REQUEST (route.frame() does not
          // exist on Playwright's Route — verified against the pinned
          // source and on the sprite); requests without a frame (service
          // workers) are never the main frame.
          let requestFrame = null
          try {
            requestFrame = request.frame()
          } catch {
            // Service-worker requests have no associated frame.
          }
          const isMainFrame = mainPage !== null && requestFrame === mainPage.mainFrame()
          const isNavigation = request.isNavigationRequest() && isMainFrame
          let logged = () => {}
          const logStart = (hopUrl, hopMethod, redirect) => {
            if (!guards.network) return
            logged = guards.network.start({
              method: hopMethod, url: hopUrl, type: request.resourceType(), redirect,
            })
          }
          const recordBlocked = (blockedUrl) => {
            if (isNavigation) guards.blocked.push(blockedUrl)
          }
          const target = request.url()
          let url = target
          let method = request.method()
          let headers = { ...request.headers() }
          // R3-1: route.fetch buffers the DECODED body while content-length
          // holds the compressed size, so a gzip bomb passed the 128 MiB cap.
          // With identity encoding the declared length is the real one.
          headers['accept-encoding'] = 'identity'
          let postData = request.postDataBuffer() ?? undefined
        try {
          logStart(url, method, false)
          try {
            // The method rides along so a policy can refuse non-GET/HEAD
            // requests (the preview confinement policy does); the address
            // policy ignores it.
            await policy.assertUrl(url, { method })
          } catch {
            logged('blocked')
            recordBlocked(url)
            await safeAbort()
            return
          }
          let response = await route.fetch({ url, method, headers, postData, maxRedirects: 0, timeout: guards.fetchTimeoutMs })
          for (let hop = 0; ; hop++) {
            const status = response.status()
            const location = REDIRECT_STATUSES.has(status) ? response.headers()['location'] : undefined
            if (location == null) {
              // R3-3: only a valid finite integer length is knowable — a
              // missing, garbage or negative content-length is an
              // unknown-length body and passes (documented residual).
              // Note: NO content-encoding refusal here — route.fetch has
              // already downloaded and decoded the body before this check
              // runs, so refusing encoded responses bounds nothing and only
              // breaks ordinary pages (round-5 R5-1). The identity request
              // stays (honest servers declare truthful lengths); the
              // compression amplifier is a documented memory residual.
              const declared = Number(response.headers()['content-length'])
              if (Number.isInteger(declared) && declared > MAX_RESPONSE_BYTES) {
                logged('too_large', status)
                await safeAbort()
                await response.dispose?.()
                return
              }
              if (isNavigation) guards.landingUrl = url
              logged('ok', status)
              // R4-H: the buffered body is freed even if fulfillment
              // fails — a throw here must not leak it.
              try {
                await route.fulfill({ response })
              } finally {
                await response.dispose?.().catch(() => {})
              }
              return
            }
            // A redirect response: only its status and Location are ever
            // used, so its buffered body is freed immediately, and it is
            // size-checked like any other response before the hop is
            // followed (R3-2/R3-3).
            await response.dispose?.()
            {
              const declared = Number(response.headers()['content-length'])
              if (Number.isInteger(declared) && declared > MAX_RESPONSE_BYTES) {
                logged('too_large', status)
                await safeAbort()
                return
              }
            }
            logged(hop >= 10 ? 'too_many_redirects' : 'redirected', status)
            if (hop >= 10) {
              // A chain longer than we will follow: refuse rather than let
              // Chromium follow the rest below interception.
              await safeAbort()
              return
            }
            // Compute the hop's method BEFORE the policy check: the check
            // judges the request that would actually be made (POST converts
            // to GET on 301/302, always on 303).
            const next = new URL(location, url).toString()
            const crossOrigin = new URL(next).origin !== new URL(url).origin
            let hopMethod = method
            let hopData = postData
            const hopHeaders = { ...headers }
            if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
              hopMethod = 'GET'
              // route.fetch falls back to the ORIGINAL body unless an empty
              // one is passed explicitly (verified in the pinned source).
              hopData = Buffer.alloc(0)
              for (const h of ['content-length', 'content-type', 'content-encoding']) delete hopHeaders[h]
            }
            if (crossOrigin) {
              for (const h of ['authorization', 'cookie', 'proxy-authorization']) delete hopHeaders[h]
            }
            logStart(next, hopMethod, true)
            try {
              await policy.assertUrl(next, { method: hopMethod })
            } catch {
              logged('blocked')
              recordBlocked(next)
              await safeAbort()
              return
            }
            url = next
            method = hopMethod
            postData = hopData
            headers = hopHeaders
            response = await route.fetch({ url, method, headers, postData, maxRedirects: 0, timeout: guards.fetchTimeoutMs })
          }
        } catch {
          // A fetch failure on an allowed URL (unreachable, TLS): abort so
          // the page sees a failed request; goto maps it to 502.
          logged('failed')
          await safeAbort()
        }
        } catch {
          // The never-throw boundary (round-4): anything unexpected — a
          // broken request object, an API surprise — degrades to aborting
          // this one request instead of escaping as an unhandled rejection,
          // which the crash-exit backstop would turn into a service crash.
          await safeAbort()
        }
      })
      // R3-4: WebSocket handshakes never enter context.route — the one
      // request class that bypassed the policy entirely. They get their own
      // route: the target is policy-checked before the handshake is relayed,
      // so a refused ws:// or wss:// address is closed locally (code 1008)
      // and never reaches its server. Allowed targets relay transparently.
      await context.routeWebSocket('**', async (ws) => {
        const logged = guards.network?.start({ method: 'GET', url: ws.url(), type: 'websocket' })
        try {
          await policy.assertUrl(ws.url())
        } catch {
          logged?.('blocked')
          await ws.close({ code: 1008, reason: 'blocked by address policy' })
          return
        }
        logged?.('ok') // allowed and relayed; its own status is not visible here
        await ws.connectToServer()
      })
    }
    const page = await context.newPage()
      mainPage = page
      // Popups make requests too (their context route covers them); closing
      // them immediately also keeps no orphan pages holding resources.
      page.on('popup', (p) => {
        p.close().catch(() => {})
      })
      return { context, page }
    } catch (err) {
      await context.close().catch(() => {})
      throw err
    }
  }

  // The URL the rendered content actually came from is judged twice — after
  // goto and after capture. Proxied redirects fulfill at the original
  // request URL, so page.url() can lag the truth: the handler records the
  // final fetched URL of navigations (guards.landingUrl) and that is the
  // authoritative landing URL; page.url() is checked alongside it for what
  // a post-load JavaScript navigation leaves in the address bar.
  function assertLandingUrl(page, guards, jobPolicy) {
    const policy = jobPolicy ?? policyDefault
    if (policy === undefined) return
    return policy.assertUrl(guards.landingUrl ?? page.url())
  }

  async function gotoOr502(page, req, gotoOptions, guards) {
    try {
      return await page.goto(req.url, gotoOptions)
    } catch {
      if (guards.blocked.length > 0) {
        // A policy abort stopped the navigation before it was sent.
        throw new WebsnapError('blocked_address', 400, { url: req.url })
      }
      // Any navigation failure — DNS, timeout, TLS — is a bad gateway from
      // this service's point of view.
      throw new WebsnapError('navigation_failed', 502, { url: req.url })
    }
  }

  // One job-wide deadline: timeout_ms bounds the entire job — navigation,
  // selector wait, and capture — plus a fixed 1s grace so a phase that is
  // about to report its own specific error (404 selector_not_found, 502
  // navigation_failed) wins the race. A client abort (its signal) cancels
  // the same way. Either way the context close in the caller's finally stops
  // in-flight page work.
  async function runBounded(req, signal, workFactory) {
    let timer = null
    let onAbort = null
    // Shared job state: the work registers its context the moment it exists
    // and reads state.settled to notice it resolved late; runBounded closes
    // the registered context when the deadline or an abort wins the race,
    // so the abandoned render stops immediately instead of outliving its
    // queue slot (round-4 R4-B).
    const state = { settled: false, context: null }
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new WebsnapError('timeout', 504, { timeout_ms: req.timeout_ms }))
      }, req.timeout_ms + 1000)
    })
    const aborts = new Promise((_, reject) => {
      if (signal?.aborted) {
        reject(new WebsnapError('cancelled', 499, null))
        return
      }
      if (signal) {
        onAbort = () => reject(new WebsnapError('cancelled', 499, null))
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    let workWon = false
    const running = workFactory(state)
    // If the race is settled by the deadline or an abort, the abandoned
    // work promise still rejects later (context close) — keep it handled.
    running.catch(() => {})
    try {
      return await Promise.race([running.then((value) => {
        workWon = true
        return value
      }), deadline, aborts])
    } finally {
      state.settled = true
      if (!workWon && state.context !== null) {
        // The deadline or a client abort answered the caller: close the
        // abandoned work's context NOW — goto, screenshot and pdf stop
        // in flight instead of running to completion on their own.
        await state.context.close().catch(() => {})
      }
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async function screenshotJob(req, signal, jobPolicy) {
    const plan = buildShotPlan(req)
    const startedAt = Date.now()
    const guards = {
      blocked: [],
      fetchTimeoutMs: req.timeout_ms,
      network: plan.captureNetwork ? createNetworkLog() : null,
    }
    // Context setup sits INSIDE the bounded window: a hung launch or context
    // creation is cut off by the same deadline as everything else (R2-10).
    // The work owns its context lifecycle: if the deadline settles first,
    // the outer finally has already run, so anything the abandoned work
    // resolves late must be torn down by the work itself (R3-5).
    try {
    return await runBounded(req, signal, async (state) => {
      let created
      try {
        created = await newPage(plan.contextOptions, guards, jobPolicy)
      } catch (err) {
        // A setup failure outside the page (route registration, page
        // creation) is a server-side capture failure, not a client error
        // (R5-3 path: the context is closed inside newPage).
        if (err instanceof WebsnapError) throw err
        throw new WebsnapError('capture_failed', 502, null)
      }
      if (state.settled) {
        // The job already answered its caller (deadline or abort): close
        // the late context and never touch the page again.
        await created.context.close().catch(() => {})
        throw new WebsnapError('cancelled', 499, null)
      }
      const context = created.context
      state.context = context
      const { page } = created
      try {
      let logs = null
      let pageErrors = null
      if (plan.captureConsole) {
        logs = []
        pageErrors = []
        // Capture caps (plan-level, set by the anonymous preview jobs so a
        // hostile or compromised target cannot balloon Node heap with an
        // unbounded console/page-error stream — panel round 2, Ergo F2).
        // Authenticated jobs set no caps and capture exactly as before.
        const consoleCap = plan.consoleCap
        const errorCap = plan.pageErrorCap
        const capped = (list, cap) => cap !== null && list.length >= cap
        const clipCapture = (text, cap) => {
          const s = String(text)
          return cap !== null && s.length > CAPTURE_ENTRY_MAX_CHARS
            ? s.slice(0, CAPTURE_ENTRY_MAX_CHARS)
            : s
        }
        page.on('console', (m) => {
          if (capped(logs, consoleCap)) return
          logs.push({ type: m.type(), text: clipCapture(m.text(), consoleCap) })
        })
        page.on('pageerror', (e) => {
          if (capped(pageErrors, errorCap)) return
          pageErrors.push(clipCapture(e, errorCap))
        })
      }
      const response = await gotoOr502(page, req, plan.gotoOptions, guards)
      await assertLandingUrl(page, guards, jobPolicy)
      // R4-G: capture_failed is for interruptions DURING the capture — an
      // earlier aborted navigation must not claim a later selector error.
      guards.blocked.length = 0

      // Post-load settle for the plain flow: wait, then measure (fullPage) and
      // capture, so the shot reflects the page at settle time. The selector
      // flow settles AFTER the selector is found, below. Both waits run
      // inside the job deadline.
      if (plan.settleMs > 0 && plan.selector === null) {
        await page.waitForTimeout(plan.settleMs)
      }

      if (plan.screenshotOptions.fullPage) {
        // A full-page capture rasters the document size x DPR^2 device
        // pixels, and the page controls BOTH dimensions (round-2 R2-7: a
        // 16000-wide document passed a viewport-width budget). Measure both,
        // refuse over-budget pages, and pin the capture to the measured size
        // with an explicit clip — a page that keeps growing after the check
        // cannot raster more pixels than were budgeted (round-3 R3-7).
        const measured = await page.evaluate(() => {
          const doc = document.documentElement
          const body = document.body
          return {
            width: Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0),
            height: Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0),
          }
        })
        const width = Math.max(measured.width, plan.contextOptions.viewport.width)
        const height = Math.max(measured.height, 1)
        const dpr = plan.contextOptions.deviceScaleFactor ?? 1
        if (width * height * dpr * dpr > MAX_DEVICE_PIXELS) {
          throw new WebsnapError('capture_too_large', 400, { max_device_pixels: MAX_DEVICE_PIXELS })
        }
        plan.screenshotOptions = {
          ...plan.screenshotOptions,
          // fullPage STAYS true: with fullPage false the screenshotter trims
          // the clip to the viewport and the capture comes back viewport-sized
          // (round-4 R4-A). With fullPage true, the clip bounds the full-page
          // shot to the measured size.
          clip: { x: 0, y: 0, width, height },
        }
      }

      let image
      if (plan.selector !== null) {
        try {
          const options = { timeout: req.timeout_ms, type: plan.screenshotOptions.type }
          if (plan.screenshotOptions.quality !== undefined) {
            options.quality = plan.screenshotOptions.quality
          }
          const locator = page.locator(plan.selector)
          await locator.waitFor({ timeout: req.timeout_ms })
          if (plan.settleMs > 0) {
            await page.waitForTimeout(plan.settleMs)
          }
          image = await locator.screenshot(options)
        } catch (err) {
          // Phase-scoped: only selector-phase timeouts are 404; everything
          // else about the selector (syntax, not attached) is a 400.
          if (err.name === 'TimeoutError') {
            throw new WebsnapError('selector_not_found', 404, { selector: plan.selector })
          }
          // A policy abort interrupted the in-flight capture — a mid-capture
          // self-navigation to a blocked URL, aborted at the proxy, tears down
          // the selector capture with a non-timeout error. The selector was
          // fine; the capture was not. 502, not a client error (R3-10).
          if (guards.blocked.length > 0) {
            throw new WebsnapError('capture_failed', 502, null)
          }
          throw new WebsnapError('invalid_selector', 400, { selector: plan.selector })
        }
      } else {
        try {
          image = await page.screenshot(plan.screenshotOptions)
        } catch (err) {
          // A raw capture failure — often a self-navigation the policy
          // aborted mid-shot, or a page that tore itself down. No bytes were
          // produced; shape it as 502, not an unstructured 500.
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
      }

      await assertLandingUrl(page, guards, jobPolicy)

      if (!plan.captureConsole && !plan.captureHtml && !plan.captureNetwork) {
        return image
      }
      // The DOM is read after the post-capture landing check, so the html
      // layer reports the page the image came from — captured AFTER the
      // screenshot, like every other evidence layer in this envelope.
      const envelope = {
        image: image.toString('base64'),
        console: logs,
        page_errors: pageErrors,
        final_url: page.url(),
        // The landing page's HTTP status, from the same goto response
        // final_url's truth comes from — reported, never enforced, so a
        // deliberate capture of an error page keeps working (issue #2).
        // Under the policy proxy the route handler fulfills the FINAL
        // response at the original URL, so this is the landing status. A
        // null response (204/205) reports null rather than a guess.
        http_status: response ? response.status() : null,
        status_text: response ? response.statusText() : null,
        elapsed_ms: Date.now() - startedAt,
      }
      if (plan.captureHtml) {
        // The DOM read is a capture-phase step like the screenshot itself: a
        // page that self-navigates or tears down between the landing check
        // and this read must map to capture_failed 502, never a raw 500.
        try {
          envelope.html = await page.content()
        } catch (err) {
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
      }
      if (guards.network) envelope.network = guards.network.snapshot()
      return envelope
      } finally {
        await context.close().catch(() => {})
      }
    })
    } catch (err) {
      if (guards.network && err instanceof WebsnapError) err.network = guards.network.snapshot()
      throw err
    }
  }

  async function pdfJob(req, signal) {
    const plan = buildPdfPlan(req)
    const guards = { blocked: [], fetchTimeoutMs: req.timeout_ms }
    // Same ownership rule as screenshotJob (R3-5): the work tears down its
    // own context, including one that resolves after the job has answered;
    // runBounded closes it at deadline/abort time (R4-B).
    return await runBounded(req, signal, async (state) => {
      let created
      try {
        created = await newPage(plan.contextOptions, guards)
      } catch (err) {
        // A setup failure outside the page (route registration, page
        // creation) is a server-side capture failure, not a client error
        // (R5-3 path: the context is closed inside newPage).
        if (err instanceof WebsnapError) throw err
        throw new WebsnapError('capture_failed', 502, null)
      }
      if (state.settled) {
        await created.context.close().catch(() => {})
        throw new WebsnapError('cancelled', 499, null)
      }
      const context = created.context
      state.context = context
      const { page } = created
      try {
        const response = await gotoOr502(page, req, plan.gotoOptions, guards)
        await assertLandingUrl(page, guards)
        let doc
        try {
          doc = await page.pdf(plan.pdfOptions)
        } catch (err) {
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
        await assertLandingUrl(page, guards)
        return doc
      } finally {
        await context.close().catch(() => {})
      }
    })
  }

  // The tree capture follows the pdfJob skeleton (same ownership and
  // deadline rules); the capture phase is the ariaSnapshot instead of a
  // raster, so the same error mapping applies — a blocked navigation is
  // blocked_address, a dead target is navigation_failed/capture_failed,
  // and the deadline/abort races behave exactly like a screenshot's.
  async function accessibilityJob(req, signal) {
    const plan = buildAccessibilityPlan(req)
    const startedAt = Date.now()
    const guards = { blocked: [], fetchTimeoutMs: req.timeout_ms }
    return await runBounded(req, signal, async (state) => {
      let created
      try {
        created = await newPage(plan.contextOptions, guards)
      } catch (err) {
        if (err instanceof WebsnapError) throw err
        throw new WebsnapError('capture_failed', 502, null)
      }
      if (state.settled) {
        await created.context.close().catch(() => {})
        throw new WebsnapError('cancelled', 499, null)
      }
      const context = created.context
      state.context = context
      const { page } = created
      try {
        const response = await gotoOr502(page, req, plan.gotoOptions, guards)
        await assertLandingUrl(page, guards)
        if (plan.settleMs > 0) {
          await page.waitForTimeout(plan.settleMs)
        }
        let snapshot
        try {
          snapshot = await page.locator('body').ariaSnapshot()
        } catch (err) {
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
        await assertLandingUrl(page, guards)
        return {
          snapshot,
          // The proxy fulfills server-side redirects at the ORIGINAL request
          // URL, so page.url() lags the true landing page (the documented
          // console-mode residual) — this new endpoint reports the
          // proxy-recorded landing URL, which is also what the landing check
          // validates, from day one.
          final_url: guards.landingUrl ?? page.url(),
          // Same authority as final_url: the landing status from the goto
          // response (the proxy fulfills the final response at the original
          // URL, so this is the status of the page that rendered, not the
          // redirect's). Reported, never enforced (issue #2).
          http_status: response ? response.status() : null,
          status_text: response ? response.statusText() : null,
          elapsed_ms: Date.now() - startedAt,
        }
      } finally {
        await context.close().catch(() => {})
      }
    })
  }
}
