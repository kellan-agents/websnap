# Security review: websnap, before open-sourcing

*Reviewer: Claude, 2026-12-01, adversarial pass at `b42ec80` (whole repo, ~2.2k
lines). Bypasses reproduced against a loopback listener on 127.0.0.1, using
Playwright 1.63 and Chromium 158; the project pins 1.65.1, which wasn't available
here.*

## Verdict

**Not ready to publish.** The repo is clean: one squashed commit, no secrets, MIT
license, sensible metadata. But the README's central security promise, that
loopback is "always refused" and a token holder "can never probe the deploy host's
localhost services", doesn't hold. Chromium also runs unsandboxed, as root.

## Threat model

The README frames the address policy as protection against token holders. The
larger threat is **the pages being rendered.** Every bypass below is driven by the
page itself (timed navigation, `window.open`, a self-submitting form), not by the
request body.

So even with fully trusted token holders, a prompt-injected agent asked to render
an attacker's URL gives that page websnap's network position. For an
open-source release this matters more: operators will deploy next to admin
panels, dev servers and internal APIs.

**Cloud metadata is lower risk than it looks.** AWS IMDSv2, GCP and Azure metadata
all require headers or a PUT that a browser can't send cross-origin. Only hosts
with IMDSv1 enabled are exposed. The realistic targets are *unauthenticated*
internal HTTP services on the private network.

## Decisions this review assumes

These were agreed with Kellan on 2026-12-01 and shape the fix list:

1. **Enforcement moves from URL checks to request checks.** URL validation in the
   app can't win against Chromium's own DNS, redirects and navigations. websnap
   should check *every request* with `context.route`, and fail closed when a name
   doesn't resolve.
2. **The hard guarantee is isolation, and the docs say so.** Run websnap on a
   network where internal addresses aren't routable, or behind an egress-filtering
   proxy that resolves, checks and connects to the checked IP (Stripe's
   Smokescreen is the reference). That proxy also closes DNS rebinding. Present it
   as optional, documented hardening.
3. **The README stops promising "never".** New wording, roughly: "websnap blocks
   requests to private and loopback addresses at the request level; for a hard
   guarantee, run it on an isolated network."
4. **The Chromium sandbox goes on, and the service runs non-root.** This is cheap,
   and it is what serious self-hosted setups do. gVisor or a VM per job is out of
   scope.
5. **Keep Chromium current.** Playwright bundles Chromium, so bump Playwright on a
   regular cadence.

Hosted screenshot and browser services follow the same pattern as far as is
publicly known: isolation first, with URL rules as a courtesy layer.

## Findings

| # | Severity | Finding | Where | Status |
|---|---|---|---|---|
| 1 | **Blocking** | `*.localhost` / `localhost.` reach loopback (DNS check fails open) | `src/addresses.js:141` | Reproduced |
| 2 | **Blocking** | Page navigates to loopback after the final-URL check | `src/core.js:100` | Reproduced |
| 3 | **Blocking** | Popups and form POSTs reach internal addresses unchecked | `src/core.js:62` | Reproduced |
| 4 | **Blocking** | Chromium runs unsandboxed, as root | `src/core.js:34`, `Dockerfile` | Confirmed (`ps`) |
| 5 | High | Redirects to internal hosts are sent; errors give a port-scan oracle | `src/core.js:69` | Code + existing test |
| 6 | High | DNS rebinding: checks never see the IP Chromium connected to | `src/core.js:80` | Code reading |
| 7 | High | Dead browser never recovers; `/health` still ok | `src/core.js:45` | Reproduced |
| 8 | High | Jobs outlive `timeout_ms` and client disconnects | `src/core.js:109` | Code reading |
| 9 | Pre-publish | Docs overclaim; `docs/design.md` exposes the internal deployment | `README.md:175`, `docs/design.md` | — |
| 10 | Pre-publish | CI actions and base image pinned by mutable tag; no CI permissions | `.github/workflows/ci.yml`, `Dockerfile` | — |

### 1. `*.localhost` and `localhost.` reach loopback, blocking

**What:** `assertAllowedHost` *allows* the URL when Node's `lookup()` fails. Node
can't resolve `foo.localhost` or `localhost.`, but Chromium maps every
`*.localhost` name and `localhost.` to 127.0.0.1. The post-goto check fails open
the same way.

**Reproduced:** with `ALLOW_PRIVATE_ADDRESSES` unset, `POST /screenshot
{"url":"http://foo.localhost:9001/secret"}` returned a PNG of a 127.0.0.1-bound
server's secret page. `http://localhost.:9001/` and `LOCALHOST.` also worked
through `/pdf`. `http://127.0.0.1:9001/` was correctly blocked.

**Fix:**
- Fail closed when a lookup fails.
- Refuse `localhost`, `*.localhost` and their trailing-dot forms (any case) before
  any lookup.
- Apply both inside the `context.route` check (decision 1).

### 2. Navigation after the final-URL check, blocking

**What:** `assertFinalUrl` checks `page.url()` once, right after goto. The selector
wait (up to `timeout_ms` again) and `page.screenshot`/`page.pdf` then capture
whatever is loaded by that point, unchecked.

**Reproduced:** a page body of
`<script>setTimeout(()=>location='http://127.0.0.1:9001/race',300)</script>` with
selector `pre` returned `final_url: http://127.0.0.1:9001/race` and an image of
the loopback secret.

**Fix:** decision 1 (a `context.route` check stops the navigation from happening
at all). Also re-check `page.url()` after capture, before returning bytes.

### 3. Popups and form POSTs reach internal addresses, blocking

**What:** there's no request interception and no `popup` handling, so only the
main frame's final URL is ever checked. Chromium's Local Network Access blocked
*subresource* requests in this build, but it doesn't cover top-level navigations,
popups, or pages served from a private origin.

**Reproduced:** a page running `window.open('http://127.0.0.1:9001/popup')` plus
an auto-submitted `<form method=POST target=_blank action=…>` made the victim log
`GET /popup` and `POST /popup-post`. The job still returned 200: blind requests,
with side effects.

**Fix:** a context-wide `context.route` check covering navigations, popups and
subresources. Close popups (`page.on('popup', p => p.close())`), or route them
through the same check.

### 4. Chromium unsandboxed, as root, blocking

**What:** Playwright's default `chromiumSandbox: false` gives `--no-sandbox
--no-zygote-sandbox`, confirmed with `ps`. The Dockerfile has no `USER`. websnap
renders attacker-chosen pages, and `/health` publishes the exact Chromium version.

**Effect:** one renderer bug, often an already-public one, means code execution as
container root, holding `WEBSNAP_TOKEN` and websnap's network position.

**Fix (decision 4):**
- `chromium.launch({ chromiumSandbox: true })`;
- `USER pwuser` in the Dockerfile, plus Playwright's recommended seccomp profile;
- pin the base image by digest.

Consider dropping the Chromium version from `/health`.

### 5. Redirects to internal hosts are sent, and the errors scan ports, high

**What:** goto follows a redirect and *sends* the request before `assertFinalUrl`
rejects the landing URL. `test/browser.test.js:177` shows the hook sees the
landing URL, which means Chromium already fetched it. A closed port fails goto
(502 `navigation_failed`); an open port reaches the check (400
`blocked_address`).

**Effect:** a public URL that 302s to `http://10.0.0.5:6379/` sends the GET, and
looping over ports maps open versus closed. That's an internal port scanner that
needs only the token.

**Fix:** decision 1 (intercept navigation requests, including each redirect hop,
before they're sent). Return the same error for "blocked" and "failed to connect
to a blocked address".

### 6. DNS rebinding, high

**What:** both host checks run their own fresh Node `lookup()`, and the first runs
before queueing, possibly minutes earlier. Neither validates the IP Chromium
actually connected to.

**Effect:** a TTL-0 domain answers "public" to Node and `10.0.0.5` to Chromium.
The internal page is rendered and returned, and both checks pass.

**Fix:** checking in `context.route` narrows the window but can't fully close it,
since Chromium still resolves independently. Also check the connected address
(`response.serverAddr()`) and fail closed. The complete fix is an egress proxy
(decision 2). Document the residual risk.

### 7. Dead browser never recovers, high

**What:** the browser is launched once and never relaunched on `disconnected`.
`health()` returns ok without checking `isConnected()`.

**Reproduced:** after killing the Chromium process, `/health` still returned
`{"ok":true,…}`, and every render returned 500 `internal` until a manual restart.
A token holder who can crash the renderer, for example with a huge DPR or a huge
full-page capture, takes the service down permanently.

**Fix:** on `browser.on('disconnected')`, relaunch, or exit so a supervisor
restarts the process. Make `/health` report `isConnected()`.

### 8. Jobs outlive `timeout_ms` and client disconnects, high

**What:** `timeout_ms` limits only goto. The selector wait gets another full
`timeout_ms`, `page.screenshot` uses Playwright's 30 s default, and `page.pdf` has
no timeout. Jobs run one at a time and aren't cancelled when the client goes away.

**Effect:** `{timeout_ms:120000, selector:'#never'}` holds the single render slot
for about 240 s. Eight such requests lock everyone out for about 30 minutes, even
after the attacker disconnects. Also: the queue capacity of 8 includes the running
job, so 7 wait, not the "8 waiting" the README states.

**Fix:**
- one job-wide deadline that closes the context (AbortSignal or `Promise.race`);
- cap the pixel area (width × height × DPR², and the full-page height);
- cancel the job on `req`/`res` close;
- fix the README number.

### 9. Docs: overclaims and internal deployment details, pre-publish

- **The guarantee:** README line 175, `docs/design.md` and `skill/SKILL.md` all
  repeat the "always refused / can never probe" promise. Replace it with the
  decision-3 wording once findings 1–3 and 5 are fixed. Add a short "Deployment
  security" section: run isolated, sandbox on, non-root, optional egress proxy.
- **`docs/design.md`:** this is the internal design record. It names sprites,
  evener, lunaroute, `~/.config/evener/websnap.env`, "partner decision" and the
  "trusted home network" deployment. Rewrite it as a public design doc, or drop it
  and keep the useful parts (approaches considered, the address policy, the queue)
  in the README.
- **`skill/SKILL.md`:** fine to ship, but tone down its address-policy claims to
  match.

### 10. Supply chain, pre-publish

- `actions/checkout@v4` and `actions/setup-node@v4` are pinned by mutable tag, and
  the workflow has no `permissions:` block.
- `mcr.microsoft.com/playwright:v1.65.1` is pinned only by tag.

**Fix:** pin the actions by commit SHA, add `permissions: contents: read`, and pin
the image by digest.

## Suggested order

1. **Finding 4** (sandbox and non-root): small, independent and highest-leverage.
2. **Request-level enforcement** with `context.route` and fail-closed lookups.
   Closes findings 1, 2, 3 and 5, and narrows 6. Add a browser test for each
   reproduced bypass: `.localhost`, `localhost.`, timed navigation, popup, form
   POST, and a redirect to loopback. Each should fail before the fix and pass
   after it.
3. **Findings 7 and 8:** robustness.
4. **Findings 9 and 10:** docs and pinning, right before publishing.

## How to close this review

Re-run the reproductions above against the fixed code, as regression tests in
`test/browser.test.js`, not only new unit tests. Mark a finding fixed only when its
original exploit fails.
