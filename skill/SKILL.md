---
name: websnap-visual-checks
description: Use when making or reviewing a change that affects how a web page looks or behaves (CSS, layout, responsive rules, markup, UI copy), when asked to confirm a design change or a reported layout bug (e.g. "the button is hidden on mobile"), when writing or reviewing frontend code with media queries, or when about to claim a frontend change is done and verified. Covers taking page snapshots at device presets (screenshots incl. webp, PDFs, console/DOM capture, accessibility tree) with a websnap service and reading them with vision.
---

# Visual verification of web pages (websnap)

Browserless environments can't verify layout: layout bugs live in the
**rendered page**, not in the source. A button hidden by a responsive rule
passes every structural check of the HTML/CSS and still ships invisible on
phones. The ground truth for "does it look right" is a rendered image, and
rendering is websnap's job — a Playwright-Chromium HTTP service, callable
with curl.

This skill assumes a websnap service is deployed somewhere reachable and
its address and token are in the environment: `WEBSNAP_URL` and
`WEBSNAP_TOKEN` (source them from an env file if needed — never paste a
token inline into a command, so it never lands in a transcript or log). If
neither variable is set, stop and report that the visual check cannot be
performed rather than substituting a source review.

## The check

```sh
set -a; . ~/.config/websnap/websnap.env; set +a   # or wherever the env lives
# Phone preset — this is where responsive bugs hide
curl -s -m 180 -X POST -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","device":"iPhone 15","console":true}' \
  "$WEBSNAP_URL/screenshot" -o shot-phone.json
# Desktop for comparison
curl -s -m 180 -X POST -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}' \
  "$WEBSNAP_URL/screenshot" -o shot-desktop.png
```

`console:false` (default) returns raw PNG/JPEG/WebP bytes — save as
`.png`/`.webp` and read with a vision model or image tool; `format:"webp"`
(with `quality`, default 80) makes files several times smaller, ideal when
the image is headed for a vision model — keep png for lossless needs.
`console:true` returns JSON: `image` (base64 — decode with `base64 -d`),
`console`, `page_errors`, `final_url`, `elapsed_ms`; `html:true` returns the
same envelope plus the rendered post-JS DOM in `html` — diffable evidence
beside the pixels. For content/structure questions ("is the button present
and enabled?") skip the image entirely: `POST /accessibility` with the same
`url`/`device`/`viewport` body returns a YAML accessibility tree
(`snapshot`) that answers with a string search, not a vision call. Print
jobs: `POST /pdf` with `{"url":"...","format":"A4"}` returns PDF bytes.
`GET /devices` lists presets; `GET /health` checks liveness. A custom width
beats a preset at a breakpoint edge: `{"url":...,"viewport":{"width":479,
"height":800,"device_scale_factor":2,"mobile":true,"touch":true}}`. Use
`-m 420` (not the tighter default) so a slow first render or a raised
`timeout_ms` near its 360000 max doesn't truncate the reply.

Always compare **at least one phone preset and one desktop** view. If the
change involves a breakpoint, render both sides of it (e.g. 479px and 480px).

## Reaching the page

| Target | How |
|---|---|
| Public URL | Snapshot directly |
| Local change | Deploy a preview first and snapshot the preview URL — websnap on its default config blocks private addresses, so a dev server on a LAN or loopback is not reachable unless the operator set `ALLOW_PRIVATE_ADDRESSES=true` (which still never lifts loopback). `data:` URLs are rejected too (http/https only) |
| Auth-gated page (login-walled app) | Websnap cannot authenticate as a user — it sees only the unauthenticated view. Say so in the report instead of passing off a login screen as the app |
| Single element | `{"url":...,"selector":"#the-button"}` screenshots just that element; a missing selector is a 404 `selector_not_found` |

## Report shape

A frontend-change report IS: the verdict, then the rendered evidence
(viewports checked, image paths), then an explicit list of what was **not**
verified (interactions/clicks, non-Chromium engines like iOS Safari, other
pages/states). If no render happened, the report says "not visually
verified" with the reason — a structural check of the source is never
presented as visual verification, and "done" is never claimed on structural
checks alone when the change affects layout.

## Rationalizations this skill exists to close

| Thought | Reality |
|---|---|
| "No browser available, so a structural check is the verification" | Rendering is a service call away — browser-free here is exactly why websnap exists. Structural checks passed the canonical bug: a button hidden on mobile |
| "The DOM/markup has the button, so it's visible" | Responsive rules hide rendered elements that exist in the DOM. Only the image shows visibility |
| "The change is one CSS rule, too small to verify" | A single media query was the whole bug in the case that motivated this skill |
| "It's on localhost, can't check" | Deploy a preview, or report the visual check as not performed with that reason — don't substitute a source review |
| "Tests pass" | Unit/structural tests don't execute the layout engine. They pass while the button is invisible |

## Gotchas

- First bytes of a PNG reply are `\x89PNG`; if the body starts with
  `{"error"` instead, read the error — `blocked_address`,
  `navigation_failed` (502, includes DNS — and a navigation slower than
  `timeout_ms` reports this, not `timeout`, because the navigation's own
  timeout fires first), `capture_failed` (502, the render
  was interrupted), `queue_full` (503, retry), `timeout` (504, the whole job
  exceeded `timeout_ms`).
- Vision descriptions are model reads, not pixel diffs: have vision answer a
  concrete question ("is the menu button fully visible and unoverlapped?")
  rather than "describe the page".
- If a snapshot shows a Cloudflare-style challenge page (deploy hosts sit on
  datacenter IPs, which such sites often challenge), say so in the report —
  it is the honest result from that network position, not the page's
  content.
- Keep snapshots in the session scratch directory so the user can open
  them via chat links; clean them up when the check is done.
