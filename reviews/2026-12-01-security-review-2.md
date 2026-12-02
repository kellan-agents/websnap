# Security review, round 2: websnap fix verification

*Reviewer: Claude, 2026-12-01. Re-review of `304c948..620b8c7`, five fix commits.
Each original exploit was replayed against the **running service**
(`src/main.js`, with `ALLOW_PRIVATE_ADDRESSES=true` as in the real deployment, run
as a non-root user with the sandbox on), plus an adversarial pass over the diff.*

## Verdict

**The original eight findings are fixed**, and the replays prove it. The fix
introduced a new architecture, though: an in-process egress proxy built on
`context.route` and `route.fetch`. That proxy brings its own blocking problems.

- **One request crashes the service.** Every response is copied into Node's
  memory before Chromium gets it, so a large file kills the process.
- **WebRTC sends UDP to loopback.**
- **The proxy breaks browser security semantics.** Preflights are answered
  locally, credentials follow redirects to other hosts, and POST bodies carry
  over on 303.

**Not ready to publish.** See the recommendation at the end: the decision-2
design (a real forward proxy that streams) fixes most of the new findings
structurally.

## Original findings: status

| # | Finding | Status | Evidence |
|---|---|---|---|
| 1 | `*.localhost` / `localhost.` | **Fixed** | All 10 loopback spellings refused with 400: `foo.localhost`, `localhost.`, `LOCALHOST.`, `[::ffff:127.0.0.1]`, `0.0.0.0`, `127.1`, `2130706433`, `[::1]`, `[::ffff:7f00:1]`, `0x7f000001`. Victim log: 0 hits |
| 2 | Navigation after the check | **Fixed** | Timed navigation to 127.0.0.1 and meta refresh: 404 `selector_not_found`, 0 victim hits |
| 3 | Popups / form POSTs | **Fixed** | `window.open` plus an auto-submitted POST: 200, 0 hits. iframe, img, fetch and `sendBeacon` to loopback: 0 hits |
| 4 | Sandbox / root | **Fixed** | `ps`: no `--no-sandbox`; Chromium runs as the non-root user; Dockerfile has `USER pwuser`. But see R2-9: the README's `docker run` no longer starts |
| 5 | Redirect oracle | **Fixed** | Redirects to an open and a closed loopback port both give 400 `blocked_address`, 0 hits |
| 6 | DNS rebinding | **Partly** | The README now states the residual window honestly. But `policy.assertIp` and `serverAddr()` are never called, despite comments in `main.js` and `core.js` saying they are, and `route.fetch` does its own fresh DNS lookup after `assertUrl`. See R2-12 |
| 7 | Dead browser | **Fixed** | Relaunch on disconnect; `/health` reports `isConnected()` |
| 8 | Job bounds | **Partly** | Deadline and cancellation added, but browser launch and context setup sit outside the deadline (R2-10), and full-page is unbounded (R2-7) |
| 9 | Docs | **Mostly** | Good "What this is not" section pointing to isolation and Smokescreen. Two overclaims remain (R2-13), plus two leftover "partner" references |
| 10 | Supply chain | **Fixed** | Base image pinned by digest, actions pinned by SHA, `permissions: contents: read` |

## New findings

| # | Severity | Finding | Where | Status |
|---|---|---|---|---|
| R2-1 | **Blocking** | One large response crashes the service | `core.js:114–148` | Reproduced ×2 |
| R2-2 | **Blocking** | WebRTC STUN sends UDP to loopback | (no WebRTC policy) | Reproduced |
| R2-3 | **Blocking** | CORS preflights answered locally: DELETE/PUT/JSON POST reach hosts unpreflighted | `core.js:97` | Reproduced |
| R2-4 | **Blocking** | POST body (e.g. a password) sent to another host on 303 | `core.js:139` | Reproduced |
| R2-5 | **Blocking** | `Authorization` forwarded across hosts on redirect | `core.js:143` | Reproduced |
| R2-6 | High | Redirected navigations render under the original URL's origin | `core.js:119` | Reproduced |
| R2-7 | High | Full-page capture unbounded (page controls scroll size) | `validate.js:88` | Reproduced, 4.4 GB |
| R2-8 | High | Any response slower than 30 s fails, whatever `timeout_ms` says | `core.js:114` | Reproduced |
| R2-9 | High | README `docker run` no longer starts (sandbox needs a seccomp profile) | `README.md:140` | Code + Dockerfile comment |
| R2-10 | Medium | Launch and context setup sit outside the deadline; early client disconnects missed | `core.js:223`, `server.js` | Code reading |
| R2-11 | Medium | Unrelated blocked subresources turn a public URL into 400 `blocked_address` | `core.js:173` | Reproduced |
| R2-12 | Medium | Rebinding: dead `assertIp` code, and comments claim the window is closed | `main.js:12`, `core.js:96` | Code reading |
| R2-13 | Medium | README still claims "no network connections of its own" and "loopback never allowed" | `README.md:180,190` | Disproven by R2-2 |
| R2-14 | Low | Browser security tests skip silently when the sandbox can't start; one test is flaky | `core.js:15`, `test/browser.test.js` | Reproduced (1 fail in 4 runs) |
| R2-15 | Low | Server unit tests need real public DNS (fail-closed lookup of `example.com`) | `test/server.test.js` | 8 failures in a no-DNS sandbox |

### R2-1. One large response crashes the service, blocking

**What:** `route.fetch` buffers the entire response body in the Node process
before `route.fulfill`. Nothing caps it.

**Effect:** a page with `<img src=/bigbody>` (a 3 GB body) drove websnap's
Node RSS to **~10.2 GB in ~11 s**. The process then died on an unhandled
rejection, `route.abort: Route is already handled!` (`core.js:148`), raised from
the handler's `catch`. Reproduced twice. The service stays down until restarted,
because there's no supervisor inside the process.

**Who can trigger it:** this needs no attacker. Any normal page that autoplays a
large video does it, and on a small deploy machine it runs out of memory much
sooner.

**Fix:** stop buffering. The structural fix is decision 2: a real streaming
forward proxy, passed to Chromium via the `proxy` launch option. Until then:
- cap the response size (check `content-length`, abort over budget);
- wrap every `route.*` call in the handler in its own `try`;
- add `process.on('unhandledRejection')` logging, and run under a supervisor
  that restarts the process.

### R2-2. WebRTC STUN sends UDP to loopback, blocking

**What:** WebRTC traffic is UDP and never goes through the request handler.

**Effect:** a page creating
`new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:9003'}]})` delivered
**2 UDP packets to a 127.0.0.1 listener**. That's blind probing of internal UDP
services (DNS, statsd, memcached), and TURN messages carry more
attacker-chosen content. The README's "browser makes no network connections of
its own" is false.

**Fix:** launch Chromium with
`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, or disable
WebRTC. Add a regression test: a STUN server on loopback must receive 0
packets.

*Checked and not a finding:* WebSocket to 127.0.0.1 got 0 upgrades in three
tries, blocked by Chromium's Local Network Access. That's Chromium's behaviour,
not websnap's, so don't claim it as websnap's.

### R2-3. CORS preflights answered locally, blocking

**What:** while `context.route('**')` is active, Playwright answers OPTIONS
preflights itself with a permissive 204. The real request then goes out through
`route.fetch`.

**Effect:** a page ran `fetch(other/api/delete, {method:'DELETE', headers:
{'X-Custom':'1','Content-Type':'application/json'}})`. The other host logged
the DELETE with its body and **never saw an OPTIONS**. With private addresses
allowed, a hostile page can write to LAN services that rely on preflight to
block cross-site writes.

**Fix:** in the handler, refuse non-simple cross-origin requests, or send the
OPTIONS with `route.fetch` and enforce the server's answer. A real forward
proxy avoids this entirely, because Chromium then does CORS itself.

### R2-4. POST body sent to another host on 303, blocking

**What:** `postData = undefined` doesn't clear the body. `route.fetch` falls
back to the original `request.postDataBuffer()`. The unit test's fake doesn't
model that fallback.

**Effect:** a login form POSTed `password=hunter2`, the server answered
303 to `other-host`, and other-host logged **`GET /after303` with
`body="password=hunter2"`** and the form content-type.

**Fix:** pass an explicit empty body, and drop the `content-*` headers on
method-changing hops.

### R2-5. `Authorization` forwarded across hosts, blocking

**What:** every hop reuses `request.headers()`.

**Effect:** `fetch('/redir307', {headers:{Authorization:'Bearer SECRET'}})`,
answered with a 307 to another host: the other host logged
**`auth=Bearer SECRET`**.

**Also wrong:**
- PUT and DELETE become GET on 301/302; browsers only convert POST.
- 300, 304 and 305 are followed; browsers render them.

**Fix:**
- strip `Authorization`, `Cookie` and `Proxy-Authorization` on cross-origin
  hops;
- convert only POST on 301/302;
- follow only 301, 302, 303, 307 and 308.

### R2-6. Redirected navigations keep the original origin, high

**What:** the proxy collapses navigation redirects and answers the original
request with the final response, so the document keeps the *requested* URL and
origin.

**Effect:** `final_url` is wrong. Relative links, cookies, Secure and HSTS
behaviour, and secure-context APIs all run against the wrong origin. An
http→https redirect renders an https page as http.

**Fix:** for navigation requests, return the 3xx with a policy-checked
`Location`, so Chromium starts a new navigation that goes back through the route.
Only collapse redirects for subresources.

### R2-7. Full-page capture unbounded, high

**What:** the new pixel budget checks only the viewport. A full-page capture is
as large as the document, which the page controls. With no `viewport`, or with
a `device`, there's no check at all.

**Effect:** `{full_page:true}` on a page holding a 16000×16000 px div returned
a 256M-pixel PNG, **30× the budget**, at ~4.4 GB RSS.

**Fix:** measure the scroll size in core before capture, and refuse or `clip`
over budget, whatever produced the dimensions.

### R2-8. Responses slower than 30 s fail, high

**What:** `route.fetch` uses the context's default 30 s timeout.

**Effect:** a 35 s page with `timeout_ms: 60000` returned 502 after 30.07 s.
Before the proxy, it worked.

**Fix:** pass `timeout` to `route.fetch` from `req.timeout_ms`, or set
`context.setDefaultTimeout`.

### R2-9. README `docker run` no longer starts, high

**What:** with the sandbox on, Chromium needs user namespaces, which Docker's
default seccomp profile blocks. The Dockerfile's own comment says so. The
README's run command still omits the flag.

**Effect:** the launch fails, `main.js` exits 1, and the container
restart-loops.

**Fix:** add `--security-opt seccomp=<playwright profile>` to the README command,
and fail with a clear "sandbox unavailable" message.

### R2-10 to R2-15

- **R2-10, setup outside the deadline:** `newPage` (including a relaunch, with
  Playwright's 180 s launch timeout) runs outside `runBounded`, and
  `context.close()` is unbounded. In `server.js`, the client-close listener is
  added after awaiting body parsing and DNS, so an early disconnect is missed.
  **Fix:** move setup inside the deadline, set a launch timeout, register the
  listener first.
- **R2-11, wrong error for public URLs:** `guards.blocked` collects *any*
  refused request, so a refused or unresolvable subresource turns an unrelated
  navigation failure into 400 `blocked_address`, which clients read as a
  permanent refusal. **Fix:** record only main-frame navigation requests.
- **R2-12, rebinding claims:** `policy.assertIp` is wired in `main.js` but never
  called. The comments in `main.js:12` and `core.js:96` say rebinding is closed;
  the README rightly says it isn't. **Fix:** remove the dead code and the false
  comments, or, with decision 2's proxy, connect to the checked IP.
- **R2-13, README overclaims:** README line 180 says "the browser makes no
  network connections of its own", and line 190 says "loopback is never
  allowed, in any spelling". R2-2 disproves both. Per decision 3, describe it
  as request-level blocking and leave the hard guarantee to isolation. Remove
  "the partner" from `docs/design.md:70` and `skill/SKILL.md:91`.
- **R2-14, tests that can silently skip:**
  - `probeChromium` returns null both when Chromium is missing and when a
    sandboxed launch fails, so every security regression test can skip
    silently. Ubuntu 24.04's AppArmor userns restriction is one way that
    happens. CI promises these tests "run, not skip". **Fix:** tell the two
    cases apart, and fail CI when Chromium exists but can't launch sandboxed.
  - The finding-2 regression test failed once in 4 full runs. Deflake it, for
    example by awaiting the victim-log check rather than relying on timing.
- **R2-15, unit tests need DNS:** `test/server.test.js` posts
  `https://example.com/` through the real fail-closed lookup, so 8 tests fail
  on any machine without public DNS. **Fix:** inject a stub resolver.

## Recommendation

R2-1, R2-3, R2-4, R2-5, R2-6, R2-8 and part of R2-12 all come from one choice:
re-implementing HTTP inside a `route.fetch` handler. The design agreed in round 1
(decision 2) avoids the whole class. That design:
- runs a small **streaming forward proxy** (CONNECT for https), started next to
  the service;
- passes it to Chromium with the `proxy` launch option;
- has the proxy resolve each host once, check the IP, and **connect to that
  IP**.

Chromium then keeps its own CORS, redirect, credential, origin and streaming
behaviour; nothing is buffered in Node; and rebinding is closed. Keep
`context.route` only as a cheap first filter (it can abort, but should not
fetch). Pair it with the WebRTC flag (R2-2) and the full-page cap (R2-7).

## How to close this round

1. Add regression tests that reproduce R2-1 to R2-5 and R2-7. R2-1 needs a
   large response; R2-2 a loopback STUN listener; R2-3 a non-simple
   cross-origin DELETE with an OPTIONS counter; R2-4 a 303 after a POST; R2-5
   a 307 with an Authorization header. Each must fail on `620b8c7`.
2. Run the browser suite on a host where sandboxed Chromium actually launches,
   and include the output. A skip is not a pass.
