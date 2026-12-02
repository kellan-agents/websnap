# Security review, round 5: the round-4 fixes

*Reviewer: Claude, 2026-12-02. Covers `b81105b..9b5e47f`, five fix commits.*

**Method:**
- Ran the full suite as non-root with the Chromium sandbox on: **236/236, 0
  skipped**. CI agrees: job 143412439029, `# skipped 0`.
- Started the real service and replayed the whole harness: a victim on
  loopback, attacker origins, an "other host", and a gzip bomb.
- Ran the startup self-check against a decoy listener, on a host without
  `/proc/net/tcp6`.
- Ran a high-effort code review of the diff, with 60 randomized aborts in
  real Chromium.

## Verdict

**Real progress. CI now actually runs the browser suite, and both round-4
regressions are fixed.** One fix doesn't work as intended (R5-1). The README
gateway paragraph overclaims (R5-2), and it can't be made true until Kellan
decides the gateway question.

## Round-4 items: status

| # | Item | Status | Evidence |
|---|---|---|---|
| — | CI skips browser tests | **Fixed** | User namespaces enabled. The job fails on any skip, and a crashed test file fails it under `pipefail` |
| R4-A | Full page viewport-sized | **Fixed** | A 900×3000 page at an 800×600 viewport → a **900×3000** PNG. 16000² is still refused with `capture_too_large` |
| R4-B | Cancel doesn't stop the render | **Fixed** | Client abort at 1.6 s: 0 page requests afterwards. 60 randomized aborts left no open context and no unhandled rejection |
| R4-C | Worker WebSockets | **Documented** | `serviceWorkers: 'block'` is set on both paths, and the README scopes the Worker gap honestly. But see R5-2 |
| R4-D, R4-F | Cap and self-check honesty | **Fixed (docs)** | The README says the cap bounds what is rendered, not fetch memory, and that the check runs once, at launch |
| R4-E | v4-mapped loopback | **Fixed** | `::ffff:127.0.0.1` and `::ffff:0.0.0.0` are classified correctly |
| R4-G, R4-H | Guard reset; dispose on throw | **Fixed** | Code review found no remaining path |
| Self-check | Fails open on missing tcp6 | **Fixed** | No tcp6 on this host, decoy on 127.0.0.1:9999: refuses and names it |
| Bomb | Compression bomb | **Not fixed** | See R5-1. Peak Node RSS **2.1 GB** for 1 MB gzip / 1 GiB decoded |
| Chunked | Unknown-length bodies | **Documented residual** | 3 GB chunked → about 10 GB RSS, as the README now states |

The battery is unchanged: **0 victim hits** across timed navigation, meta
refresh, popups, subresources, WebSocket, WebRTC, open and closed redirects,
and the 10 loopback spellings. Chromium is sandboxed, with the WebRTC flag set.
CORS preflight is still the documented residual.

## New findings

| # | Severity | Finding | Where |
|---|---|---|---|
| R5-1 | **High** | The encoded-response refusal runs after `route.fetch` has already decoded the body, so it doesn't bound memory. It also breaks ordinary pages | `core.js:216` |
| R5-2 | **High (docs/decision)** | The README says the gateway's services are "covered by the policy, WebSockets included". Worker WebSockets and DNS rebinding bypass that policy, and it understates that one of those services has no authentication | `README.md` (sprite notes) |
| R5-3 | Low | `state.context` is registered only after `newPage()` returns, so a deadline during setup followed by a `newPage` failure leaks the context (pre-existing). The comment says "the moment it exists" | `core.js:420`, `:534` |
| R5-4 | Nit | An EACCES on one `/proc` table aborts the check even with the override set. With the override set and nothing readable, the warning says "non-Linux?" | `selfcheck.js:115`, `:147` |
| R5-5 | Nit | The `serviceWorkers` and R4-B close tests cover screenshot only, not pdf | `test/core.test.js:703` |
| R5-6 | Nit | A slow navigation at `timeout_ms` returns 502 `navigation_failed` (by design: goto's own timeout beats the 1 s grace). The README describes 504 as "job exceeded `timeout_ms`" | `README.md` |

### R5-1. The encoded-response refusal neither bounds memory nor leaves pages working

**What:** `route.fetch` downloads and decompresses the whole body before it
resolves. The `content-encoding` check runs on that result.

**Effect:**
- **The bomb still costs 2.1 GB.** It is refused only afterwards.
- **It breaks normal sites:** any server that ignores `accept-encoding:
  identity` gets a main-document 502. Its subresources (images, CSS, scripts)
  silently vanish. It even refuses `content-encoding: identity`. Reproduced in
  real Chromium: valid gzipped HTML → 502 in 62 ms.

**Fix (the simple option, in keeping with the placement bar):**
- Remove the refusal (or at least allow `identity`).
- Document the compression amplifier with the other memory residuals: a 1 MB
  response can briefly cost about 1–2 GB.
- Recommend a cgroup memory limit, as the README already does.

Bounding it for real needs a streaming fetch, which is the proxy question
again. It isn't needed under this bar.

### R5-2. The gateway paragraph overclaims

**What:** the sprite notes say the gateway's services are "nothing a rendered
page can reach, because the in-app policy refuses every private range,
WebSockets included". Two paths contradict this:
- the README's own Worker-WebSocket caveat, a few lines earlier;
- DNS rebinding between `assertUrl` and `route.fetch`, a documented residual.

**Fix:** depends on Kellan's pending gateway decision.
- With a uid-matched firewall rule (gateway except :53), the sentence becomes
  true by placement. Say so.
- Without it, state plainly what can reach the gateway: Worker WebSockets and
  rebinding.

## Bar status

Met:
- §1 (self-check)
- §3 (fixes), except the bomb, which becomes an accepted residual if R5-1
  is resolved as suggested
- §5 (housekeeping)

Not met:
- §4 (docs), on R5-2
- §5's gateway scan reopened the decision

**Not clear to publish until Kellan decides the gateway question and the README
matches.**
