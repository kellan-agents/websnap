import http from 'node:http'
import { loadConfig } from './config.js'
import { createCore } from './core.js'
import { createApp } from './server.js'
import { assertAllowedHost } from './addresses.js'
import { assertPlacement } from './selfcheck.js'
import { installCrashOnUnhandledRejection } from './crash.js'

// Backstop: an unhandled rejection is a service defect, so the process exits
// and the supervisor restarts it (R3-8) — it never lingers in a half-broken
// state with /health still saying ok. The route handler guards its own
// calls; the byte budgets in core.js bound render memory before this fires.
installCrashOnUnhandledRejection()

try {
  const config = loadConfig(process.env)
  // Publish bar §1: placement is verified, not assumed — refuse to run
  // beside another loopback or wildcard listener (a rendered page could
  // reach it) unless the operator explicitly accepted the risk.
  assertPlacement({
    port: config.port,
    override: config.allowLocalListeners,
    warn: (msg) => console.error(msg),
  })
  if (config.allowPrivateAddresses) {
    console.error(
      'websnap: WARNING: ALLOW_PRIVATE_ADDRESSES=true lifts the refusal of private LAN/link-local addresses — ' +
        'a rendered page can reach (and, per the CORS-preflight residual, write to) private services. See the README.'
    )
  }
  // Request-level policy: every URL any page issues — navigations, redirect
  // hops, popups, form posts, subresources — is resolved and checked in the
  // core's route handler BEFORE it is fetched. This is the enforcement
  // boundary; the residual DNS-rebinding window between the check and the
  // fetch is in-process and small, and is documented in the README rather
  // than claimed closed.
  const policy = {
    assertUrl: (url) => assertAllowedHost(url, { allowPrivate: config.allowPrivateAddresses }),
  }
  const core = createCore({ policy, concurrency: config.concurrency })
  await core.start()
  const server = http.createServer(createApp({ config, core, previewBasePolicy: policy }))
  server.listen(config.port)
  console.log(`websnap listening on port ${config.port}`)
  if (config.previews !== null) {
    console.log(`websnap: anonymous preview aliases enabled: ${[...config.previews.keys()].sort().join(', ')}`)
  }

  let shuttingDown = false
  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    server.closeAllConnections()
    server.close(() => {
      core.stop().finally(() => process.exit(0))
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} catch (err) {
  console.error(String(err?.message ?? err))
  process.exit(1)
}
