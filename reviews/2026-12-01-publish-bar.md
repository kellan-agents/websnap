# Decision: the bar for publishing websnap

**Decided by Kellan, 2026-12-01 (final revision, based on the placement
checks on the deployment host).** This is a settled decision: don't reopen it without new
information, and don't change it in a commit message. If a requirement turns out
to be impractical, raise it for Kellan.

## The decision: safety comes from placement; no proxy

Earlier versions of this file required a streaming forward proxy. **That
requirement is withdrawn.** The placement checks on the deployment host all
passed:

1. **Loopback:** the only listener is websnap on `:8080`; there are no UDP or
   Unix-socket listeners. (Anything the host itself manages over non-TCP
   surfaces is recorded in the maintainer's private archive, not here.)
2. **Private network:** the deployment host's private link is point-to-point
   to its gateway only, nothing else on it answers, the cloud metadata
   addresses time out, and the gateway answers DNS only (on the ports probed
   at the time; see §5).
3. **`ALLOW_PRIVATE_ADDRESSES`** is not set on the deployment.
4. **Crash recovery:** the sprite service manager restarts websnap after a
   crash (`/health` back in 2 s).

SSRF only matters when there's something private to reach, and on the target
deployment there isn't. The in-app address policy stays as **defence in
depth**, but websnap's safety on a sprite comes from where it runs. The proxy
would add a second long-running process and new security-critical code, and
protect nothing.

## The bar

### 1. Placement is verified, not assumed: a startup self-check

- **What it checks:** at startup, websnap reads `/proc/net/tcp` and
  `/proc/net/tcp6`. It **refuses to start** if any socket is LISTENing on a
  loopback or wildcard address, other than websnap's own port, unless the
  operator sets an explicit override (e.g. `WEBSNAP_ALLOW_LOCAL_LISTENERS=1`).
- **The failure message** names the offending address and port, and explains
  the risk: a rendered page could reach that service.
- **Tests:** a test with fixture `/proc/net/tcp*` contents covering
  pass, fail and override. Linux only; on other platforms, log a clear warning
  and continue.
- **Optional:** also warn at startup when `ALLOW_PRIVATE_ADDRESSES=true`.

### 2. Keep the deployment as it is

- **Placement:** websnap stays alone on its sprite, with
  `ALLOW_PRIVATE_ADDRESSES` unset.
- **Restarts:** it stays supervised by the sprite service manager.
- **Dev servers:** if a dev server ever needs screenshots, use its public
  sprite URL, never the private-address flag. Raise any exception with Kellan.

### 3. Reliability and correctness fixes (from round 3)

- **Full page:** measure `scrollWidth` as well as `scrollHeight` (R2-7). Capture
  with an explicit clip of the measured size, or check the captured image's
  size, so a page that keeps growing can't pass (R3-7).
- **Compression bomb:** send `accept-encoding: identity` on proxied fetches
  (R3-1). Apply the size cap to redirect hops (R3-2). Treat a missing, garbage
  or negative `content-length` as unknown, and dispose of `route.fetch`
  responses (R3-3).
- **Setup timeouts:** a deadline during setup doesn't leak browsers or
  contexts, and abandoned work never runs after its job has returned (R3-5).
- **Main frame only:** only main-frame navigations affect error mapping and the
  landing check (R3-6).
- **Interrupted captures:** map them to `capture_failed`, and restore the strict
  finding-2 test, asserting `refused` (R3-10).
- **Error handler:** `unhandledRejection` exits after logging, so the service
  manager restarts websnap, or is narrowed to known target-closed errors (R3-8).
- **Comments:** remove the stale `assertIp` / `serverAddr` comments (R3-9).
- **WebSockets:** either check them with `routeWebSocket` or block them (R3-4),
  or document plainly that the in-app policy doesn't cover them. Under this bar
  it's defence in depth, so documenting is acceptable.

### 4. Docs

- **Reframe the README's security section around placement:**
  - websnap is safe on a host where nothing private answers;
  - the startup self-check enforces the loopback part;
  - the in-app policy is defence in depth;
  - **for hosts where private services are reachable**, run websnap behind an
    egress filter: a uid-matched nftables snippet (drop new outbound to
    loopback, private, CGNAT, link-local and ULA ranges, TCP and UDP), or an
    external egress proxy such as Smokescreen.
- **Keep the documented residuals honest:** CORS preflight, DNS rebinding,
  WebSockets if not routed, and the `ALLOW_PRIVATE_ADDRESSES` warning.
- **Add short sprite deployment notes:** a dedicated sprite, the service
  manager, where the token lives, and `ALLOW_PRIVATE_ADDRESSES` unset.

### 5. Pre-publish housekeeping

- **Gateway port scan:** do a full TCP port scan of the deployment host's
  gateway from the websnap user, and record the result in the maintainer's
  private archive. Anything other than DNS answering reopens this decision.
- **npm:** `websnap` is taken on npm. Rename or scope the package, or set
  `"private": true`.
- **`SECURITY.md`:** add a private route for reporting vulnerabilities.
- **`reviews/`:** ship it only once every finding in it is fixed, or listed as
  an accepted residual in the README. Otherwise remove it before publishing.
- **Live sprite:** redeploy it with the published build.

## Out of scope (deployment platform, not websnap)

Findings about the deployment platform itself belong to that platform's
operator, not to this repository; they are kept in the maintainer's private
archive. Within websnap, keep the Chromium sandbox on.

## How it's verified

Claude's review loop:
- runs the suite and the exploit replays (as defence-in-depth regression);
- tests the self-check against a deliberately added loopback listener, which
  must refuse to start, and the override, which must start;
- checks each §3 item and the README framing;
- reads the gateway scan report (kept in the private archive).

websnap is clear to publish when a round reports this bar met with no new
blocking or high findings.
