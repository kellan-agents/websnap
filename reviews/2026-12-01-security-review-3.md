# Security review, round 3: verifying the round-2 response

*Reviewer: Claude, 2026-12-01. Covers `ff6bb5b..550ca93`, eight commits.*

**Setup:**
- Full suite run as a non-root user with the Chromium sandbox on: **205/205
  passing, none skipped.**
- Every round-1 and round-2 exploit replayed against the running service, with
  `ALLOW_PRIVATE_ADDRESSES=true`, a victim on 127.0.0.1, an attacker origin, and
  a second "other host" origin that refuses CORS preflights.
- An adversarial pass over the diff.

## The decision this round surfaces

Round 2 recommended replacing the `context.route` + `route.fetch` handler with a
**streaming forward proxy**, passed through Chromium's `proxy` launch option,
that connects to the IP it checked. This was decision 2 from round 1. The agent
agreed in its PR #2 comment ("On the recommendation — agreed"). Commit `8942dc2`
then says **"streaming is the declined structural fix."** The handler design was
patched instead, and the remaining gaps were documented in the README as
residuals.

The documentation is honest, and much of the patching is good. But this changes
an agreed decision, and that's Kellan's call, not an agent's. This round shows
why the decision matters: every patch to the handler design has opened or left
another gap. The new findings below are mostly more of the same class.

**Options for Kellan:**
1. **Hold to decision 2.** Build the streaming forward proxy. That closes
   R2-1, R2-3, R2-6, R3-1, R3-2, R3-3 and R3-4 structurally, plus DNS
   rebinding.
2. **Accept the residuals and publish with them documented.** In that case,
   treat `ALLOW_PRIVATE_ADDRESSES=true` as unsafe (the README already says
   so). Still fix R2-6, R2-7, R3-5, R3-6, R3-7, R3-8, and the memory findings
   (R2-1, R3-1 to R3-4) that make small hosts run out of memory.

## Round-2 findings: status

| # | Finding | Status | Evidence |
|---|---|---|---|
| R2-1 | Large response crashes the service | **Partly** | No crash now (the service stays healthy), but a 3 GB chunked body with no `content-length` took Node RSS to **9.5 GB**. The 128 MB cap only checks the declared length. Small hosts would still run out of memory. See R3-1 to R3-4 |
| R2-2 | WebRTC UDP to loopback | **Fixed** | `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` in the launch flags; the loopback STUN listener got 0 packets |
| R2-3 | CORS preflights answered locally | **Not fixed (documented residual)** | A cross-origin DELETE with a JSON body reached a host that answers OPTIONS with 403, and no OPTIONS was ever sent. The README now warns that LAN writes are possible under `ALLOW_PRIVATE_ADDRESSES=true` |
| R2-4 | POST body on 303 | **Fixed** | The GET after a 303 has an empty body. A stray `content-type: application/octet-stream` remains on the GET (minor) |
| R2-5 | `Authorization` across hosts | **Fixed** | The 307 to another host arrived without `Authorization` |
| R2-6 | Redirected navigation keeps the original origin | **Not fixed** | After a 302 to another host, `final_url` is still the requested URL |
| R2-7 | Full-page unbounded | **Not fixed (bug)** | The new check measures `scrollHeight` only. A 16000×16000 page returned a **16000×16000 PNG** (256M px, about 30× the budget). See also R3-7 |
| R2-8 | 30 s fetch timeout | **Fixed** | A 35 s page with `timeout_ms: 60000` returned 200 |
| R2-9 | README `docker run` broken | **Fixed (docs)** | The quickstart now includes the seccomp option. Not run here (no Docker) |
| R2-10 | Setup outside the deadline | **Fixed, with a new leak** | Setup is inside the deadline now, but see R3-5 |
| R2-11 | Unrelated blocks become 400 | **Partly** | Now navigation-only, but iframe and popup navigations count as the main frame's. See R3-6 |
| R2-12 | Dead `assertIp` / rebinding claims | **Mostly** | The wiring is removed; stale comments remain (R3-9) |
| R2-13 | README overclaims | **Partly** | Much more precise now, but the WebSocket claim is false (R3-8) |
| R2-14 | Silent skips / flaky test | **Partly** | No skips in this run. The finding-2 test was loosened instead of fixed (R3-10) |
| R2-15 | Unit tests need live DNS | **Fixed** | Server tests are hermetic and pass with no DNS |

All round-1 reproductions still hold: 10 loopback spellings, timed navigation,
meta refresh, popups, form POSTs and subresources all give 0 victim hits.
Open-port and closed-port redirects give the same answer. Chromium runs
sandboxed and non-root.

## New findings

| # | Severity | Finding | Where | Status |
|---|---|---|---|---|
| R3-1 | **Blocking** | Compression bomb: the cap checks the compressed `content-length`, but the body was already decoded in Node | `core.js:158` | Reproduced: 1 MB gzip took RSS from 553 MB to 2.7 GB |
| R3-2 | High | Redirect-hop bodies are never size-checked or disposed | `core.js:199` | Reproduced: 400 MB hop body, ~850 MB RSS |
| R3-3 | High | The cap is applied after the full download; no total per job; NaN or negative lengths pass; responses never disposed | `core.js:153` | Code + replay (9.5 GB) |
| R3-4 | High | WebSockets bypass the policy: `context.route` doesn't intercept them, despite the README claim | `README.md:192` | Reproduced: an upgrade reached a port the policy refuses |
| R3-5 | High | A deadline during setup leaks the browser/context, and the orphaned work keeps running outside the queue | `core.js:287` | Reproduced: 2 extra browsers, 2 unclosed contexts, goto after 504 |
| R3-6 | Medium | Iframe and popup navigations are treated as the main frame's (wrong error class; landing check on the wrong URL) | `core.js:128` | Code reading |
| R3-7 | Medium | Full-page check-then-capture race: a page that keeps growing passes the check | `core.js:305` | Code reading |
| R3-8 | Medium | `unhandledRejection` handler hides real defects; it doesn't cover the OOM / `RangeError` path the comment claims | `main.js:9` | Code reading |
| R3-9 | Low | Stale comments still describe `assertIp` / `serverAddr` checks | `addresses.js:144`, `core.js:46` | Code reading |
| R3-10 | Low | The finding-2 test accepts `invalid_selector` for a valid selector; `refused` is never asserted | `test/browser.test.js:262` | Code reading |

### R3-1. Compression bomb, blocking

**What:** `route.fetch` decodes gzip, brotli and deflate before the
`content-length` check runs, and that header is the *compressed* size.

**Effect:** `<img src=/bomb>` served as gzip, 1 MB on the wire and 1 GiB
decoded, passed the 128 MB check and took Node RSS from 553 MB to **2.7 GB**.

**Fix:** send `accept-encoding: identity` on proxied fetches, or stream and
count decoded bytes. A streaming proxy makes this disappear: Chromium decodes,
and nothing is buffered in Node.

### R3-2 and R3-3. Memory is still unbounded, high

**What:**
- Bodies of 3xx hop responses aren't checked against the cap and aren't
  disposed.
- The final-response cap runs only after `route.fetch` has buffered the whole
  body.
- There's no total per job.
- `Number()` of a garbage or negative `content-length` passes.
- Responses are never `dispose()`d, so they stay in memory until the context
  closes.
- Chunked bodies with no length aren't capped at all.

**Effect:** a 400 MB redirect-hop body was followed (about 850 MB RSS). Twenty
120 MB images pass one by one (about 2.4 GB). A 3 GB chunked body reached
9.5 GB.

**Fix:** enforce a byte budget *while streaming*, per response and per job,
hops included, and dispose each response. Or use the streaming proxy.

### R3-4. WebSockets bypass the policy, high

**What:** `context.route` doesn't intercept WebSocket handshakes. The README's
"WebRTC UDP is the one channel outside it" is false.

**Effect:** with the policy refusing one port, `new WebSocket('ws://<host>:<refused port>/wsprobe')`
reached the server (`UPGRADE /wsprobe`), and the policy never saw the URL.
Loopback WebSockets were stopped in this run, but by Chromium's Local Network
Access, not by websnap.

**Fix:** use `context.routeWebSocket` with the policy check, or block ws/wss.
Add a regression test with a policy-refused LAN port, and correct the README.

### R3-5. A deadline during setup leaks the browser and context, high

**What:** `context` is assigned only after `newPage` resolves. If the deadline
fires first, `finally` sees null, the late context and page are never closed,
and the abandoned work runs goto and capture *after* the queue has moved on.
`ensureBrowser` also launches again while `browser` is still null.

**Effect:** with a 1.5 s injected launch after a disconnect, two
`timeout_ms: 100` jobs left **3 launches, 2 browsers still connected and 2
unclosed contexts**, and goto ran twice after both jobs had returned 504.

**Fix:**
- share the in-flight launch promise;
- pass a settled flag or signal into `newPage`, and close anything that
  resolves late.

### R3-6. Iframe and popup navigations count as the main frame's, medium

**What:** `isNavigationRequest()` is also true for iframes and popups.

**Effect:**
- A blocked iframe plus a slow load returns 400 `blocked_address` instead of
  502.
- A popup opened after load becomes `landingUrl`, so the post-capture check
  checks the popup, not the main frame.

**Fix:** also require `request.frame() === page.mainFrame()`, and check both
`landingUrl` and `page.url()`.

### R3-7. Full-page race, medium

**What:** the size is measured with `evaluate`, then `fullPage` measures again
at capture time.

**Effect:** a page that grows after the measurement passes the check.

**Fix:** capture with an explicit `clip` of the measured size, or check the
captured image's size. Also fix R2-7: measure `scrollWidth` as well.

### R3-8 to R3-10

- **R3-8, `unhandledRejection` handler:** it swallows every rejection, so
  defects no longer fail fast and `/health` keeps saying ok. It also doesn't
  cover the OOM or uncaught `RangeError` from a huge chunked body, which the
  `core.js` comment says it does. **Fix:** exit after logging (let a supervisor
  restart), or restrict the handler to known target-closed errors. Correct the
  comment.
- **R3-9, stale comments:** `addresses.js:144` still describes validating
  `serverAddr()` after goto, and `core.js:46` still describes
  `{ assertUrl, assertIp }`. Both mislead readers into thinking DNS rebinding is
  closed. **Fix:** update both.
- **R3-10, loosened test:** the finding-2 test now accepts `invalid_selector`,
  but `'pre'` is a valid selector, so the code is misclassifying an
  interrupted capture as a client error. `refused` is never asserted. **Fix:**
  map the interrupted capture to `capture_failed`, and tighten the test back.

## Pre-publish checklist (unchanged from the earlier discussion)

- **npm name:** `websnap` is taken on npm (v1.1.2), and `package.json` has
  `"private": false`. Rename or scope it, or set `"private": true`.
- **`SECURITY.md`:** add a private vulnerability-reporting route.
- **`reviews/`:** decide whether it ships. It lists exploits, which is fine
  once they're fixed and a roadmap if they aren't.
- **Live sprite:** it still runs the pre-review build. Redeploy before
  publishing.
