# Security review, round 4: the placement-bar fixes

*Reviewer: Claude, 2026-12-02. Covers `7d5b00e..abb1d10`, ten commits
implementing the placement-based publish bar.*

**Method:**
- Ran the full suite as a non-root user with sandboxed Chromium.
- Ran the real service (`src/main.js`, `ALLOW_PRIVATE_ADDRESSES=true`,
  `WEBSNAP_ALLOW_LOCAL_LISTENERS=1`) against the attack harness.
- Exercised the self-check logic against this host's real `/proc/net/tcp`.
- Read the CI log for `abb1d10`.

## Verdict: `main` is broken, and CI didn't notice

**Blocking. The current `main` crashes on the first screenshot of any page.**
`src/core.js:157` (the R3-6 commit `a65d946`) calls `route.frame()`. Playwright's
`Route` has no `frame()` method (it's `route.request().frame()`), so every
request through the policy route throws. The crash-on-unhandled-rejection change
(`4c79d3b`, R3-8) then exits the process:

```
websnap listening on port 8080
unhandled rejection, exiting: TypeError: route.frame is not a function
    at file:///.../src/core.js:157:56
```

Reproduced: `/health` was ok, and one screenshot of an ordinary allowed page
returned an empty reply, after which the service was down. On the sprite, the
service manager would restart it every time, and every request would fail.
**Don't deploy `abb1d10`.**

**Even the obvious fix crashes.** `request.frame()` throws "Frame for this
navigation request is not available" for popup navigations, because the request
is issued before the popup's frame exists. A popup page crashed my locally
patched copy the same way. The fix must treat a frame-less navigation as "not
the main frame" (`try { frame = request.frame() } catch {}`).

**The route handler must never throw.** With R3-8 now exiting on any unhandled
rejection, a single uncaught exception in the per-request handler is a
whole-service crash. Wrap the handler body so that any unexpected error aborts
that one request.

**Why CI was green:** GitHub's Ubuntu runner can't start sandboxed Chromium
("No usable sandbox": AppArmor restricts unprivileged user namespaces). So
**all 13 browser tests, including every security regression test, report
`SKIP`**, and the job still passes. That's R2-14 (silent skips) happening for
real: the security suite hasn't actually run in CI. Fix by doing both:
- enable user namespaces on the runner (e.g. `sudo sysctl -w
  kernel.apparmor_restrict_unprivileged_userns=0` before the tests);
- make CI **fail** when Chromium is installed but can't launch sandboxed, so
  this can't recur silently.

**The unit tests missed it too:** their fake `route` objects implement a
`frame()` method that real Playwright routes don't have. Correcting the call
breaks 31 unit tests. It's the same lesson as round 2 ("fakes kinder than the
real API"): the fakes should mirror Playwright's real surface, ideally checked
against `playwright-core`'s types.

## Bar items, verified against a locally patched copy

To check the rest, I applied the guarded `request.frame()` fix **in a local test
copy only** and reran everything. With that patch, 9 of the 10 security browser
tests pass. (The WebSocket test fails on how the block is reported:
"ws timeout" instead of a local close. The harness WebSocket probe still got 0
upgrades.)

| Bar item | Status | Evidence |
|---|---|---|
| §1 Startup self-check | **Logic works; fails open** | Against real `/proc/net/tcp` with a decoy on `127.0.0.1:9999`: refused and named the ports; the override warned and continued. **But** it reads `/proc/net/tcp` and `/proc/net/tcp6` together, and *either* being missing (`ENOENT`) skips the whole check. On this Linux host `tcp6` is absent (no IPv6), so the real service started with "placement check unavailable… continuing". **Fix:** read each table independently; skip only when `process.platform !== 'linux'`; on Linux with `/proc/net/tcp` unreadable, refuse unless the override is set |
| §3 Full page (R2-7/R3-7) | **Fixed** | A 16000×16000 page is refused with `capture_too_large` |
| §3 Compression bomb (R3-1) | **Not fixed** | Peak Node RSS was **2.4 GB** for a 1 MB gzip / 1 GiB decoded image. `accept-encoding: identity` is only a *request*, and a hostile server sends gzip anyway. **Fix:** if a response comes back with a `content-encoding` other than identity, abort it (or cap decoded bytes) |
| §3 Hop caps / garbage length / dispose (R3-2/R3-3) | **In code; memory still unbounded for unknown lengths** | A 3 GB chunked body (no `content-length`) still reached **~10 GB** RSS. Under the placement bar that's an availability issue (the process runs out of memory and the service manager restarts it), but the README should say so |
| §3 Setup leak (R3-5) | **Not re-verified** | Covered by unit tests; no live replay this round |
| §3 Main frame only (R3-6) | **Broken** | This is the crash above |
| §3 `capture_failed` + strict test (R3-10) | **Passes with the patch** | The finding-2 browser test passes on the patched copy |
| §3 Error handler exits (R3-8) | **Implemented** | It works, which is what turns the R3-6 bug into a service crash. Pair it with a never-throwing route handler |
| §3 WebSockets (R3-4) | **Partly** | `routeWebSocket` added; the harness WebSocket probe got 0 upgrades, but the browser test fails on its assertion |
| §3 Stale comments (R3-9) | **Fixed** | — |
| §4 README | **Mostly; one gap** | Reframed around placement, with nftables/Smokescreen guidance and residuals documented (CORS preflight, `final_url`). But it doesn't reflect the **gateway services** found in the deployment-host scan (recorded in the maintainer's private archive), so "placement says nothing is there" isn't accurate for that host today |
| §5 Housekeeping | **Done** | `"private": true`; `SECURITY.md` added. The gateway scan is posted; it **reopened the decision** (pending Kellan) |

Unchanged from round 3: the 10 loopback spellings, timed navigation, meta
refresh, popups, page requests, open/closed redirects and WebRTC all give
0 victim hits (on the patched copy). The 303 body and cross-host `Authorization`
fixes hold. CORS preflight and `final_url` remain as documented residuals.

## Fix order

1. **The R3-6 crash:** `try { request.frame() } catch {}`, plus a never-throwing
   route handler. Add a browser regression test with a popup page.
2. **CI:** make the browser suite actually run (user namespaces), and fail when
   it can't. Don't merge another change until CI really runs the browser tests.
3. **Fakes:** make the unit-test fakes match Playwright's real `Route` and
   `Request` surface.
4. **Self-check:** stop failing open on a missing `tcp6`.
5. **Compression bomb:** refuse encoded responses; document the remaining
   memory risk for chunked bodies.
6. **Gateway:** the pending decision on the gateway services (Kellan's).

## Addendum 2: deeper pass over `b81105b`

*Run at high effort over `7d5b00e..b81105b`, in real sandboxed Chromium
(Playwright 1.65.1), run as non-root.* This corrects two rows of the table
above:
- **Full page is not fixed.** It is now broken in a new way.
- **The R3-5 setup leak has regressed.**

| # | Severity | Finding | Where | Status |
|---|---|---|---|---|
| R4-A | **High (correctness)** | Every `full_page` capture comes back **viewport-sized**. `{fullPage:false, clip}` is trimmed to the viewport by Playwright's screenshotter. Fix: keep `fullPage: true` *and* pass the clip (it is then trimmed to the measured page), and add a test of the real image size | `core.js:410` | Reproduced: a 900×3000 page with an 800×600 viewport returned an 800×600 PNG |
| R4-B | High | A deadline or client cancel no longer stops the render. The context is closed only when goto, the screenshot or the PDF finishes on its own, and `page.pdf` has no timeout. Abandoned contexts outlive their queue slot and stack past capacity. That breaks bar §3 "abandoned work never runs after its job has returned". Fix: close the context from `runBounded`'s finally when the deadline or the abort wins | `core.js:345` | Reproduced: cancelled at 1.6 s, and the page kept fetching every second for at least 5 s more while new jobs ran |
| R4-C | Medium (defence in depth) | WebSockets opened from a **Worker** skip `routeWebSocket`, which patches only frames' main worlds through init scripts. The README claim that every ws/wss target is checked is false. Fix: correct the README (the gateway firewall rule or IP pinning is the real control), and set `serviceWorkers: 'block'` | `core.js:275` | Reproduced: a Worker's `ws://` reached a policy-blocked port; the same connection from the page itself or an iframe was blocked |
| R4-D | Medium (availability) | The 128 MiB cap is checked only after `route.fetch` has buffered the whole body, so an *honest* 2 GiB `content-length` costs about 2 GiB or more before it is refused. The same holds for hop bodies. The same class as the gzip and chunked residuals. Fix: refuse on the headers, or document that the cap doesn't bound memory | `core.js:205` | Code reading (Playwright's fetch concatenates the whole body before it resolves) |
| R4-E | Medium | The self-check misses IPv4-mapped loopback listeners (`::ffff:127.0.0.1` in `tcp6`). Fix: classify the embedded v4 address | `selfcheck.js:56` | Code reading |
| R4-F | Low | The self-check runs once, before listen. It ignores listeners on the host's own non-loopback addresses and anything on websnap's port. The README and sprite notes should say "at startup" | `selfcheck.js:98` | Code reading |
| R4-G | Low | `guards.blocked` is never reset, so an earlier blocked self-navigation turns a later invalid selector (400) into `capture_failed` (502) | `core.js:435` | Code reading |
| R4-H | Low | If `route.fulfill` throws, the body is never disposed, and with R4-B the context lives longer | `core.js:212` | Code reading |

**Fix order for this addendum:** R4-A and R4-B first (both real regressions,
and both need a real-browser test, which the CI-skip problem currently hides).
Then R4-C in the README, then R4-D, merged with item 4 above.
