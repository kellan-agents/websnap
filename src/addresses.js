import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { WebsnapError } from './errors.js'

function v4Blocked(ip) {
  const [a, b, c] = ip.split('.').map(Number)
  if (a === 0) return true // 0.0.0.0/8 — "this host"; Linux connects it to loopback
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224 && a <= 239) return true // 224.0.0.0/4 (multicast)
  if (a >= 240) return true // 240.0.0.0/4 (reserved + limited broadcast)
  return false
}

function classifyV4(ip) {
  const a = Number(ip.split('.')[0])
  // "This host" and loopback are the same class: neither is ever lifted by
  // allowPrivateAddresses — Linux routes 0.0.0.0 connections to loopback.
  if (a === 0 || a === 127) return 'loopback'
  if (v4Blocked(ip)) return 'private'
  return 'public'
}

// Parse an IPv6 literal into 8 hextet numbers, expanding '::' and an embedded
// dotted quad. Node's URL parser re-serializes v4-mapped addresses in hex
// (::ffff:7f00:1), so the dotted form must never be assumed.
function parseV6Groups(ip) {
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const left = halves.length === 2 ? halves[0] : ip
  const right = halves.length === 2 ? halves[1] : null
  const leftGroups = left === '' ? [] : left.split(':')
  const rightGroups = right == null || right === '' ? [] : right.split(':')
  const expand = (groups) => {
    const out = []
    for (const g of groups) {
      if (g.includes('.')) {
        const quads = g.split('.').map(Number)
        if (quads.length !== 4 || quads.some((q) => !Number.isInteger(q) || q < 0 || q > 255)) return null
        out.push((quads[0] << 8) | quads[1], (quads[2] << 8) | quads[3])
      } else {
        const v = parseInt(g, 16)
        if (Number.isNaN(v)) return null
        out.push(v)
      }
    }
    return out
  }
  const l = expand(leftGroups)
  const r = expand(rightGroups)
  if (l === null || r === null) return null
  const total = l.length + r.length
  if (total > 8) return null
  if (halves.length !== 2 && total !== 8) return null
  return [...l, ...new Array(8 - total).fill(0), ...r]
}

function classifyV6(groups) {
  if (groups.slice(0, 7).every((x) => x === 0) && groups[7] === 1) return 'loopback'
  const embeddedV4 = (hi, lo) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`
  // ::ffff:0:0/96 — v4-mapped: judge the embedded v4 address.
  if (groups.slice(0, 5).every((x) => x === 0) && groups[5] === 0xffff) {
    return classifyV4(embeddedV4(groups[6], groups[7]))
  }
  // ::/96 — deprecated IPv4-compatible (::a.b.c.d): the low 32 bits are the
  // v4 destination; judge them. This also covers '::' (unspecified), whose
  // embedded 0.0.0.0 classifies as loopback.
  if (groups.slice(0, 6).every((x) => x === 0)) {
    return classifyV4(embeddedV4(groups[6], groups[7]))
  }
  // 2002::/16 — 6to4: v4 embedded in bits 16–47.
  if (groups[0] === 0x2002) {
    return classifyV4(embeddedV4(groups[1], groups[2]))
  }
  // 64:ff9b::/96 — NAT64: v4 embedded in the low 96 bits.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((x) => x === 0)) {
    return classifyV4(embeddedV4(groups[6], groups[7]))
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return 'private' // fc00::/7 unique-local
  if ((groups[0] & 0xffc0) === 0xfe80) return 'private' // fe80::/10 link-local
  return 'public'
}

// 'loopback' | 'private' | 'public' — the policy's three classes. Own
// loopback is always refused; private/link-local unless allowPrivate.
export function classifyIp(ip) {
  const kind = isIP(ip)
  if (kind === 4) return classifyV4(ip)
  if (kind === 6) {
    const groups = parseV6Groups(ip.toLowerCase())
    // Unparseable literals fail closed: blocked by default.
    return groups === null ? 'private' : classifyV6(groups)
  }
  return 'public'
}

export function isBlockedIp(ip) {
  return classifyIp(ip) !== 'public'
}

export function isLoopbackIp(ip) {
  return classifyIp(ip) === 'loopback'
}

// Judge a connected address directly (no name, no lookup): a public helper
// for embedders and tests. The default main.js wiring uses only assertUrl —
// no post-connect check exists on this stack (response.serverAddr() is
// always empty on the pinned Playwright, so the one attempted was removed).
// Async so callers always get a promise (the policy interface is awaitable).
export async function assertAllowedIp(ip, { allowPrivate }) {
  assertAddress(ip, ip, allowPrivate)
}

function blockedError(hostname) {
  return new WebsnapError('blocked_address', 400, { host: hostname })
}

// Chromium resolves every *.localhost name — and every trailing-dot form of
// localhost — to loopback itself (RFC 6761), regardless of the system
// resolver. Hosts whose resolver special-cases .localhost mask this, but
// plain containers (the open-source deployment context) do not: the name
// must be refused before any lookup, by rule.
export function isLocalhostName(hostname) {
  const h = hostname.toLowerCase()
  const bare = h.endsWith('.') ? h.slice(0, -1) : h
  return bare === 'localhost' || bare.endsWith('.localhost')
}

function assertAddress(address, hostname, allowPrivate) {
  if (isLoopbackIp(address)) throw blockedError(hostname)
  if (!allowPrivate && isBlockedIp(address)) throw blockedError(hostname)
}

// The target host is resolved once, here; the route handler resolves it
// again before its own fetch, both through the host resolver. That leaves a
// small in-process DNS-rebinding window between the check and the fetch —
// it is NOT closed (a response.serverAddr() check was removed as
// unimplementable on this Playwright stack, and comments must not imply
// otherwise). Enforcement is request-level: every request the page issues
// is checked in a context.route handler before it is sent, and every
// WebSocket handshake in a routeWebSocket handler, so in-page post-load
// activity is stopped at the request level, not just at the URL level. The
// window is documented as a residual in the README.
export async function assertAllowedHost(url, { allowPrivate }) {
  const { hostname: rawHost } = new URL(url)
  // URL.hostname keeps brackets on IPv6 literals ([::1]), which isIP rejects.
  const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (isLocalhostName(hostname)) throw blockedError(hostname)
  if (isIP(hostname) !== 0) {
    assertAddress(hostname, hostname, allowPrivate)
    return
  }
  let answers
  try {
    answers = await lookup(hostname, { all: true })
  } catch {
    // Fail closed: a name that doesn't resolve for this process must never
    // reach Chromium, whose resolver may answer it anyway.
    throw blockedError(hostname)
  }
  for (const { address } of answers) {
    assertAddress(address, hostname, allowPrivate)
  }
}
