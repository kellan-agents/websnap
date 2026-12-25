# websnap — web screenshot and PDF service

Websnap is a small HTTP service that screenshots web pages and prints them
to PDF, at desktop defaults or with real device emulation (named Playwright
presets or a custom viewport). It exists for workflows that need to *see* a
rendered page but cannot run a browser themselves: AI coding agents on
browserless machines, CI pipelines checking layout regressions, chatops
commands that answer with an image. Layout truth lives in the rendered
page, not in the source — a button hidden by a responsive rule passes every
structural check of the HTML/CSS and still ships invisible on phones. You
`curl` a URL, save the PNG, and look at it (a vision model, a teammate, a
diff tool).

Design record: [`docs/design.md`](docs/design.md). An agent-facing usage
skill lives in [`skill/SKILL.md`](skill/SKILL.md).

## Setup

Requires Node ≥ 22.

```bash
npm ci
npx playwright install chromium   # ~150 MB, once
```

For a dev/test host that must stay browser-free, the unit tests run without
one: `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci && npm test`. The
browser-gated end-to-end tests skip with a printed reason there and run
where a Chromium is installed.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Listen port. |
| `WEBSNAP_TOKEN` | — | **Required.** Bearer token clients must present; the service refuses to start without it, so it never runs open. Generate one with `openssl rand -hex 32` and distribute it via an env file or secret store — never paste tokens into command lines, transcripts, or logs. |
| `ALLOW_PRIVATE_ADDRESSES` | unset (`false`) | Set to `true` to allow private/LAN/link-local targets (e.g. internal dev servers). Loopback is never allowed, regardless of this flag. |
| `WEBSNAP_CONCURRENCY` | `1` | How many pages render at once, as an integer 1–16 (recommended 2–4). The service refuses to start on any other value. See [Concurrency](#concurrency). |
| `WEBSNAP_PREVIEWS` | unset (disabled) | Optional alias map for the anonymous GET preview endpoints, as JSON — see [Anonymous GET previews](#anonymous-get-previews-opt-in). Invalid configuration refuses to start, and the variable is refused outright when `ALLOW_PRIVATE_ADDRESSES=true` or when `WEBSNAP_CONCURRENCY` is below 2 (a single anonymous render would otherwise be able to hold the only render slot). |

Start: `WEBSNAP_TOKEN=<token> node src/main.js`

**TLS:** the service speaks plain HTTP. Terminate TLS in front of it
(reverse proxy, load balancer, platform router) — the bearer token must
never cross an unencrypted hop.

## Concurrency

`WEBSNAP_CONCURRENCY` (integer 1–16, default 1) is how many pages one
Chromium renders at the same time. At the default 1 the service is exactly
the historical serial queue: one render at a time, and a long capture
(`settle_ms` up to 300000) holds everything behind it. At N:

- N renders execute concurrently; others wait in FIFO order.
- Admission capacity is 8×N accepted-but-unfinished requests (running +
  waiting) — the 503 `queue_full` beyond it reports the scaled capacity.
- **Peak render memory scales with N.** The per-request response budget and
  the transient fetch-buffering residual below apply to *every in-flight
  request*, so worst-case memory is roughly N× a serial render. On a
  memory-limited host size the cgroup/container limit for N slots.
- The crash-exit backstop still restarts the whole service, so a crash now
  drops every accepted job — the N rendering plus any waiting behind them
  (up to the 8×N admission bound; clients see a dropped connection, not a
  5xx) — so clients must treat both 5xx responses and reset connections as
  retryable either way.

2–4 suits a typical small host: renders are dominated by settle waits and
page load, which cost almost nothing to overlap, while full-page rasters
are CPU-heavy and worth keeping few.

## Endpoints

Every route requires `Authorization: Bearer $WEBSNAP_TOKEN`. Assume
`export WEBSNAP_URL=http://your-host:8080` below.

### `POST /screenshot`

Body: `{url (required, http/https), device? | viewport?, full_page?, selector?,
dark_mode?, wait_until? ("load"|"domcontentloaded"|"networkidle", default
"load"), timeout_ms? (default 30000, max 360000), settle_ms? (default 0, max
300000, must be < timeout_ms), format? ("png"|"jpeg"|"webp",
default "png"), quality? (jpeg/webp only, integer 1–100, default 80;
rejected for png — png is lossless), console? (bool), html? (bool),
network? (bool)}`.
`device` and `viewport` are mutually exclusive; so are `selector` and
`full_page`. Errors are JSON `{error, detail}`: 400 validation, 401 token,
404 selector not found, 413 body over 16 KB, 499 job cancelled (client
disconnected), 502 navigation failure, 503 queue full, 504 job exceeded
`timeout_ms`. `timeout_ms` bounds the **entire job** — navigation, selector
wait, and capture — not just the initial load. Note that a navigation
slower than `timeout_ms` reports **502 `navigation_failed`**, because the
navigation's own timeout fires first; the 504 `timeout` is what bounds
everything else. `settle_ms` adds a fixed wait **after** load (after the
selector is found, in selector captures) and before the screenshot — for
pages whose content develops over time (animations, generative art). It
runs inside the same `timeout_ms` budget, so it must be less than
`timeout_ms`. Up to `WEBSNAP_CONCURRENCY` pages render at a time (default
1); the queue holds 8×that many requests *including* the running ones, so
the rest wait in FIFO order before the 503s start.

Minimal:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/screenshot" -o shot.png
```

Named device preset (see `GET /devices` for names) — this is where
responsive bugs hide:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "device": "iPhone 15"}' \
  "$WEBSNAP_URL/screenshot" -o shot-mobile.png
```

Custom viewport with dark mode (use a custom width at a breakpoint edge,
e.g. 479 and 480, to check both sides of a media query):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "viewport": {"width": 390, "height": 844, "device_scale_factor": 3, "mobile": true, "touch": true}, "dark_mode": true}' \
  "$WEBSNAP_URL/screenshot" -o shot-dark.png
```

Console capture — JSON with base64 image, console log, page errors, final
URL, the landing page's HTTP status, elapsed ms (decode the image with
`base64 -d`):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "console": true}' \
  "$WEBSNAP_URL/screenshot" -o shot-with-console.json
```

Error statuses are reported, never enforced — a 404 or 500 page still
captures fine; the envelope's `http_status` (and `status_text`, empty for
HTTP/2) says what the pixels came from. A capture of a 204/205 reports
`http_status: null` (Playwright resolves the navigation with no response
there).

WebP — much smaller files than png/jpeg for the same capture; ideal when
the image is headed for a vision model. `quality` applies (default 80):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "format": "webp", "quality": 80}' \
  "$WEBSNAP_URL/screenshot" -o shot.webp
```

Rendered DOM — `html: true` returns the post-JS DOM (`page.content()`)
beside the image, in the same JSON envelope shape as `console: true`
(`image`, `html`, `console`, `page_errors`, `final_url`, `http_status`,
`status_text`, `elapsed_ms`;
`console` stays `null` unless you also ask for it). Opt in per capture — a
large page means a large reply:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "html": true}' \
  "$WEBSNAP_URL/screenshot" -o shot-with-dom.json
```

**Network log** — add `"network": true` to see why a page came out blank or
blocked. The envelope gains `network: {entries, dropped}`, one entry per
request and per redirect hop, in order: `method`, `url`, `type`, `redirect`,
`status`, `ms` and `outcome`. Outcomes are `ok` (a response arrived, whatever
its status), `redirected`, `blocked` (the address policy refused it, so it was
never sent), `too_large`, `too_many_redirects`, `failed`, or `null` for a
request still in flight at capture. A capture that fails returns the log beside
the error. No headers or bodies are recorded, but URLs are complete, so tokens
in query strings will appear. The log stops at 500 entries and counts the rest
in `dropped`.

### `POST /pdf`

Body: `{url, format? (Letter|Legal|Tabloid|Ledger|A0–A5, default A4),
print_background? (default true), timeout_ms?}` → PDF bytes. No
`device`/`viewport` on `/pdf`: Playwright's PDF layout renders at print
media and paper size, so emulation would be a silent no-op — the parameters
are absent rather than decorative.

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/pdf" -o page.pdf
```

### `POST /accessibility`

Textual accessibility tree of the rendered page (Playwright's
`ariaSnapshot` — a YAML tree of roles and names), for callers who need
content/structure ground truth without a vision call: "is the submit button
present and enabled?" is one string search here, not an image read.

Body: `{url, device? | viewport?, timeout_ms?, settle_ms?}` — exactly the
common capture options; anything else is rejected (the tree is not a
screenshot: no `full_page`, `selector`, or `format`). → JSON
`{snapshot, final_url, http_status, status_text, elapsed_ms}`. Errors map
exactly like `/screenshot`
(blocked address 400, navigation failure 502, timeout 504). `settle_ms`
waits after load before the tree is read, for pages that build their DOM
over time.

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/accessibility" | jq -r .snapshot
```

Use the image for **layout** questions and the tree for **content and
structure** questions; a DOM-heavy page answers both with one screenshot
(`html: true`) plus one tree call.

### `GET /health`

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" "$WEBSNAP_URL/health"
# {"ok":true,"chromium":"131.0.6778.108"}
```

### `GET /devices`

The device preset list (name, viewport, DPR, mobile, touch, user agent):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" "$WEBSNAP_URL/devices"
```

### Anonymous GET previews (opt-in)

**Disabled by default.** Set `WEBSNAP_PREVIEWS` to a JSON object mapping
aliases to deliberately-public targets, and websnap serves fresh rendered
screenshots of exactly those targets to anonymous callers — for vision
capability that can make ordinary HTTPS GETs but cannot send headers or POST
bodies (chat agents, documentation checkers):

```bash
export WEBSNAP_CONCURRENCY=4   # previews require >= 2
export WEBSNAP_PREVIEWS='{"example":{"url":"https://example.com/preview/"}}'
```

```bash
curl -sS "$WEBSNAP_URL/preview/example.png" -o shot.png
curl -sS "$WEBSNAP_URL/preview/example.png?viewport=desktop&settle_ms=2500" -o shot.png
curl -sS "$WEBSNAP_URL/preview/example.json"          # sanitized diagnostics
```

- **`GET /preview/<alias>.png`** → PNG bytes at a fixed preset:
  `viewport=phone` (390×844, DPR 1, mobile+touch, default) or
  `viewport=desktop` (1280×800). `settle_ms` (0–10000, default from the
  alias config, default 1000) waits after load before the capture.
  `fresh=1` skips the short server-side cache for a genuinely fresh render
  (concurrent identical requests still coalesce — an in-flight render is by
  definition fresh). Unknown or repeated query keys are refused — there is
  no open-ended parameter space.
- **`GET /preview/<alias>.json`** → diagnostics for the same render:
  `{ok, alias, viewport, settle_ms, http_status, status_text, console,
  page_errors, elapsed_ms, rendered_at}` — navigation status and
  console/page errors, capped and truncated with every URL redacted.
  Never rendered again from cache. **Read the operator note below before
  pointing this at anything but a deliberately-public page.**
- `HEAD` (and every other method) answers `405` without starting Chromium.

**Targets are operator config, not caller input.** Each alias is frozen at startup to one `https://` URL with no credentials,
query, or fragment, whose path must end in `/` and be canonical (dot
segments that URL parsing would normalize away are refused — they would
silently widen the approved prefix). A whole-origin target (path exactly
`/`) requires `"origin_wide": true` — an explicit acceptance that the
entire origin is deliberately public, which is only safe on a dedicated
origin, never on a shared host. Every render runs the normal screenshot pipeline with
a policy stricter than the default: every request the page makes —
navigation, redirect hops, subresources — must stay inside the target's
exact origin and under its approved path prefix, with `GET`/`HEAD` as the
only methods; WebSocket handshakes are refused outright. Cross-origin
subresources and redirects out of the prefix never leave the process.

**Anonymous ≠ unbounded.** Each response carries `Cache-Control: no-store`,
`Referrer-Policy: no-referrer`, `nosniff`, and `noindex`; errors are generic
codes with no URLs echoed. Renders are rate-limited (6/alias/minute, 18
per minute globally → `429` with `Retry-After`), concurrent identical
requests coalesce into one render, successful PNGs are cached ≤15 s, and a
small admission cap (2 running + 4 waiting previews → `503`) keeps a flood
of anonymous GETs — crawlers and prefetchers included — from starving the
authenticated queue. Previews require `WEBSNAP_CONCURRENCY` ≥ 2, and their
admission cap derives from it: at most `min(2, concurrency−1)` preview
renders run at once, so **at least one render slot always stays free for
authenticated captures**. The honest residual: an authenticated capture can
still *queue* behind up to that many preview renders — a delay bounded by
the alias timeout, seconds on a healthy target. When the last caller of a
coalesced render disconnects, the render is cancelled like any other job.
Diagnostics captures are capped at collection (200 console entries / 50
page errors), and every URL in a diagnostic entry — including
protocol-relative and mixed-case spellings, and the status text — is
replaced with `[url]` before it is returned.

Only register aliases whose content is intentionally public: anyone who can
reach the service can render (and read the diagnostics of) every configured
alias — and while there is no listing endpoint, alias *names* are not secret
once the feature is enabled (a probe distinguishes a known alias from an
unknown one; the startup log prints them to the operator's stdout). Aliases
must not point at capability-URL sites or anything private —
the confinement policy protects *others* from the rendered page, it does not
make a private target suitable for anonymous rendering.

**Operator note — the diagnostics endpoint republishes the target page's own
console output** (URLs redacted, entries capped). That is the point — a
browserless agent diagnosing *your* public page — but it means a compromised
target page could use diagnostics to publish anything it logs. Note the
honest equivalence: a compromised page can equally draw anything into the
pixels of its own screenshot, so hardening diagnostics beyond URL redaction
buys no real boundary — the guard is the same one the issue names: only
register deliberately-public targets.

Two smaller properties, stated plainly: the `X-Preview-Cache: hit|miss`
response header tells the caller whether the PNG came from the ≤15 s cache
(it also means one anonymous caller can observe that someone requested the
same alias+viewport+settle recently — accepted telemetry, not a secret), and
cache hits are bounded by bandwidth only, so an unauthenticated flood of
repeated GETs is a job for whatever fronts the service (CDN, platform
router), not the rate limiter. Disconnects cancel a shared render only when
the connection actually closes — a client that walks away without closing
lets its bounded render finish, like any authenticated capture.

### Caveat: challenge pages (datacenter IPs)

Websnap renders what its **deploy host's network position** sees. From a
datacenter IP range (most cloud/sprite hosts), Cloudflare-fronted and similar
sites commonly serve a challenge page instead of the content — the capture
faithfully shows the challenge, and that is the honest result. If a snapshot
shows an interstitial, report it as a challenge page rather than treating
it as the page's content. Operators who need residential-looking egress
can front the service with a residential proxy or an exit node — an
operator deployment decision, not a websnap feature.

## Deployment

Docker (the Playwright base image ships a matching Chromium):

```bash
docker build -t websnap .
# The Chromium sandbox needs user namespaces, which Docker's default
# seccomp profile blocks — without this the container exits at launch.
curl -sSLO https://raw.githubusercontent.com/microsoft/playwright/v1.65.1/utils/docker/seccomp_profile.json
docker run --rm -p 8080:8080 --security-opt seccomp=seccomp_profile.json \
  -e WEBSNAP_TOKEN=$(openssl rand -hex 32) websnap
```

Bare metal / VM: `npm ci`, `npx playwright install chromium --with-deps`,
then run `node src/main.js` under any supervisor (systemd unit, `docker
compose`, platform service) with `WEBSNAP_TOKEN` in its environment.
Put TLS and optionally rate limiting in front of it; the service itself
trusts the network it sits on apart from the token.

## First-call smoke check

After deploy: `GET /health` must answer `{"ok": true, ...}` (auth included),
then take one real screenshot and check the file starts with the PNG magic:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/screenshot" -o /tmp/smoke.png
head -c8 /tmp/smoke.png | od -An -tx1   # expect: 89 50 4e 47 0d 0a 1a 0a
```

## Testing

`npm test` runs everywhere: unit tests need no browser and no network
beyond loopback. Browser-gated end-to-end tests (real Playwright against a
local fixture page, including a redirect that must be refused) run on
hosts with a usable Chromium and skip with a printed reason where none is
installed. CI (`.github/workflows/ci.yml`) installs Chromium so the whole
suite runs on every push.

## Security posture

Websnap renders pages you don't control, so the threat to model is **the
pages being rendered**, not only the caller holding the token: a rendered
page can try timed navigations, popups, auto-submitted forms, WebSocket
handshakes, and redirect chains toward internal addresses.

**Safety comes from placement first; the in-app policy is defence in depth.**
SSRF is only worth anything if there is something private to reach. Run
websnap on a host whose loopback and private network hold nothing it must
protect — a dedicated host or VM where nothing else listens and no private
service is routable. websnap verifies the loopback part of that assumption
instead of trusting it:

- **Startup placement check:** at launch, websnap reads `/proc/net/tcp` and
  `/proc/net/tcp6` and **refuses to start** if any socket other than its own
  port is LISTENing on a loopback or wildcard address — exactly the
  colocated services a rendered page could reach. The failure names the
  offending address and port; `WEBSNAP_ALLOW_LOCAL_LISTENERS=1` accepts the
  risk deliberately, with a warning. Non-Linux hosts log a warning and
  continue. Startup also warns when `ALLOW_PRIVATE_ADDRESSES=true` is set.

Everything below is defence in depth — aimed at a rendered page probing
for something the placement already says is not there:

- The token is required on every route; a missing `WEBSNAP_TOKEN` at launch
  means the process refuses to start, so it never runs open.
- **In-process egress proxy:** with a policy wired (the default `main.js`
  does), every HTTP(S) request any page issues — main-frame navigations,
  every redirect hop, popups, form posts, subresources — is fetched by the
  service itself, and only after its target URL passes the address policy.
  Blocked targets are never contacted, open versus closed ports on them are
  indistinguishable (no internal port-scanning oracle), and the
  proxy-recorded landing URL — not the address bar, which `pushState` can
  fake — is re-checked before any bytes are returned. Redirect chains are
  followed inside the proxy (capped at 10 hops, RFC 7231 method handling so
  POSTs never double-fire, headers replaced per hop so credentials never
  cross origins). Every proxied fetch sends `accept-encoding: identity`, so
  the 128 MiB response cap cannot be defeated by compression, hop bodies
  are checked and disposed, and only main-frame navigations affect error
  mapping and the landing check — a blocked iframe or popup cannot change
  the job's answer.
- **WebSocket handshakes from pages and iframes are routed too:**
  `context.routeWebSocket` policy-checks every `ws://` / `wss://` target
  before the handshake is relayed; a refused one is closed locally (code
  1008) and never reaches its server. Connections opened from **Worker
  contexts are not interceptable** by Playwright's route layer — service
  workers are blocked outright, and for the rest the coverage is placement
  and the egress-filter guidance below, not the in-app check.
- **Loopback is never allowed for HTTP(S) egress, in any spelling.**
  `127.0.0.0/8`, `::1`, `0.0.0.0/8`, `localhost` and every `*.localhost` /
  trailing-dot form (which Chromium itself resolves to loopback, RFC 6761),
  and every IPv6 spelling that embeds a private or loopback v4 (v4-mapped,
  deprecated v4-compatible, 6to4, NAT64) are refused regardless of
  configuration. Unresolvable names fail closed. `ALLOW_PRIVATE_ADDRESSES=true`
  lifts exactly the private LAN and link-local ranges — needed to screenshot
  internal dev servers — never loopback. **Read the allowPrivate warning
  under "What this is not" before enabling it.**
- **WebRTC UDP is disabled by a launch flag** — the one browser channel that
  never enters any HTTP layer: `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`
  (a regression test asserts a loopback STUN listener receives zero
  packets). **QUIC is disabled the same way** (`--disable-quic`): WebTransport
  rides HTTP/3 and neither `context.route` nor `routeWebSocket` intercepts
  it, so without the flag a rendered page could open a WebTransport session
  to any public origin that the policy never sees. Both are flags, not the
  proxy; do not build a stronger claim on them.
- **The Chromium sandbox is on** (`chromiumSandbox: true`; Playwright's
  default is an unsandboxed browser), popups are closed as they open, a
  dead browser is relaunched automatically, and `timeout_ms` bounds the
  entire job — context setup included — with a hard deadline that also
  cancels work when the client disconnects, without leaking the browser or
  context if it fires during setup. Render memory is bounded three ways:
  the response cap above, device-pixel and full-page budgets (the document
  width and height are measured and the capture is clipped to the measured
  size, so a page that grows after the check cannot exceed the budget), and
  an unhandled rejection logs and exits so the supervisor restarts cleanly.
  **One honest caveat:** the bound does **not** cover console/page-error
  capture for authenticated jobs — those arrays grow with whatever the page
  logs over the visit, bounded only by `timeout_ms`. The anonymous preview
  jobs cap capture at collection (200 console entries / 50 page errors)
  precisely because their trigger is unauthenticated.
  **The response cap bounds what a page may render, not transient fetch
  memory:** the proxy fetch buffers a body before it can be refused, so an
  honest 2 GiB `content-length` briefly costs ~2 GiB — and a body with no
  declared length is not size-capped at all. **Compression amplifies this**:
  every proxied fetch asks for `accept-encoding: identity`, but servers that
  ignore it decode inside the fetch, so a 1 MB gzip can briefly cost 1–2 GB.
  All of this applies **per in-flight request**, so with
  `WEBSNAP_CONCURRENCY` at N the worst case is roughly N× one render. An
  overload crashes the process and the supervisor restarts it (dropping
  every in-flight job); on a memory-limited host put a cgroup or container
  limit under websnap sized for N slots.
  The startup placement check runs **once, at launch** — it is not a
  monitor, and it only sees loopback and wildcard listeners, not other
  interfaces. The Dockerfile pins the base image by digest and runs as a
  non-root user.
- **Anonymous preview endpoints (opt-in) inherit all of this and tighten it** —
  see [Anonymous GET previews](#anonymous-get-previews-opt-in). They are
  disabled unless `WEBSNAP_PREVIEWS` is set, refuse to activate alongside
  `ALLOW_PRIVATE_ADDRESSES=true`, and render only operator-configured
  https targets under a per-target origin-and-path confinement that also
  applies to every redirect hop and subresource, with the address policy
  composed underneath. The same residuals (DNS-rebinding window, transient
  fetch memory, Worker-context WebSocket coverage) apply to preview renders
  as they do to authenticated ones.
- **What this is not:** a hard network isolation guarantee. A DNS answer can
  still change between the proxy's policy check and its own fetch (both go
  through the host resolver, so the window is in-process and tiny, but not
  zero); CORS preflight OPTIONS requests never leave the browser while
  route interception is active (Playwright answers them locally), so
  non-simple cross-site requests — DELETEs, PUTs, JSON POSTs — reach servers
  unpreflighted; redirect chains followed inside the proxy are invisible to
  Chromium, so a console-mode `final_url` reflects the address bar, not
  necessarily the true landing page (the proxy-recorded landing URL is what
  the policy re-checks); there is no auth rate limiting; and `/health`
  reports the exact Chromium version to token holders.

  **If you set `ALLOW_PRIVATE_ADDRESSES=true`, assume any page you render
  can write to your LAN.** The flag lifts the refusal on private ranges, and
  the preflight residual above removes the browser's own cross-site-write
  guard from the picture: a rendered page can issue DELETE/PUT/JSON-POST
  requests to LAN services that rely on CORS preflight to block cross-site
  writes. Only enable it on networks where the websnap host is already
  trusted to talk to every service, and never rely on preflight as your
  only protection there.

  **On a host where private services ARE reachable, do not rely on the
  in-app policy alone** — put a real egress filter under websnap. Either an
  nftables ruleset matched to the websnap user (drop new outbound
  connections from its uid to loopback, RFC 1918, CGNAT `100.64.0.0/10`,
  link-local and ULA ranges, TCP and UDP alike — `skuid` matches in the
  output chain), or an external egress proxy that resolves, checks, and
  connects to the checked IP (Stripe's Smokescreen is the reference
  design). Do not expose the service to an untrusted network, and
  terminate TLS in front of it.

### Sprite deployment notes

The reference deployment is a dedicated sprite: websnap is the only managed
service on the machine, the sprite service manager restarts it on any crash
(~2 s to healthy), the bearer token lives in a mode-600 env file sourced by
the service wrapper, and `ALLOW_PRIVATE_ADDRESSES` is unset — screenshots go
to public URLs. The host also runs other interactive sessions with their own
loopback listeners, so this deployment deliberately sets
`WEBSNAP_ALLOW_LOCAL_LISTENERS=1`: the startup self-check then warns about
colocated listeners instead of refusing to start (out of the box it refuses).
The in-app policy still refuses loopback addresses on every request either
way. One
placement nuance, stated plainly: the in-app policy is not a hard barrier —
Worker-context WebSockets and the DNS-rebinding window can reach private
addresses that the policy refuses. If the host's private network carries
anything that matters (some hosting platforms run their own services
there), make the placement claim true by construction: a uid-matched
firewall rule that drops everything to the private ranges except DNS.
If a development server ever needs capturing, use its public URL,
not the private-address flag.

## History

This repository was exported from a private development repository at
publication (2026-12); its commit history starts fresh there. The full
development, review, and deployment records are kept in the maintainer's
private archive. The security-review rounds under `reviews/` are published
here with deployment-host details removed.

## License

MIT — see [LICENSE](LICENSE).
