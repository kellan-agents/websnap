import fs from 'node:fs'

// Publish bar §1: placement is verified, not assumed. The safety argument for
// websnap-on-a-sprite is that a rendered page has nothing private to reach;
// a colocated loopback listener would break that assumption, so startup
// refuses to run beside one unless the operator explicitly accepts the risk.

// /proc/net/tcp rows print addresses as little-endian hex per 32-bit word:
// 127.0.0.1 = 0100007F, 0.0.0.0 = 00000000; tcp6 uses four such words.
// State 0A is LISTEN.

function hexToV4(hex) {
  const word = Number.parseInt(hex, 16)
  return [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff]
}

function hexToV6(hex) {
  const bytes = []
  for (let w = 0; w < 4; w++) {
    const word = Number.parseInt(hex.slice(w * 8, w * 8 + 8), 16)
    bytes.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff)
  }
  return bytes
}

const joinV4 = (bytes) => bytes.join('.')
function joinV6(bytes) {
  const groups = []
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1])
  // RFC 5952 compression: replace the longest run of two or more zero
  // groups with :: (leftmost on ties).
  let bestStart = -1
  let bestLen = 0
  let runStart = -1
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === 0) {
      if (runStart < 0) runStart = i
    } else if (runStart >= 0) {
      const len = i - runStart
      if (len >= 2 && len > bestLen) { bestStart = runStart, bestLen = len }
      runStart = -1
    }
  }
  if (bestStart < 0) return `[${groups.map((g) => g.toString(16)).join(':')}]`
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':')
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':')
  return `[${head}::${tail}]`
}

function classify(bytes, family) {
  if (family === 4) {
    return { isLoopback: bytes[0] === 127, isWildcard: bytes.every((b) => b === 0) }
  }
  const allZero = bytes.every((b) => b === 0)
  // R4-E: an IPv4-mapped listener (::ffff:127.0.0.1) is loopback exactly
  // when its embedded v4 address is — the v6 spelling must not hide it.
  const isV4Mapped =
    bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  if (isV4Mapped) {
    return {
      isLoopback: bytes[12] === 127,
      isWildcard: bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0,
    }
  }
  return {
    isLoopback: bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0),
    isWildcard: allZero,
  }
}

function parseTable(text, family) {
  const listeners = []
  const lines = text.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/)
    if (parts.length < 4) continue
    // parts: sl, local_address, rem_address, st, ...
    const localHex = parts[1]
    const state = parts[3]
    if (state !== '0A') continue
    const colon = localHex.indexOf(':')
    const ipHex = localHex.slice(0, colon)
    const port = Number.parseInt(localHex.slice(colon + 1), 16)
    const bytes = family === 4 ? hexToV4(ipHex) : hexToV6(ipHex)
    const { isLoopback, isWildcard } = classify(bytes, family)
    listeners.push({
      address: family === 4 ? joinV4(bytes) : joinV6(bytes),
      port,
      isLoopback,
      isWildcard,
    })
  }
  return listeners
}

export function listListeners({ tcp, tcp6 }) {
  return [...parseTable(tcp, 4), ...parseTable(tcp6, 6)]
}

export function assertPlacement({ port, override = false, listListeners: read = null, warn = console.warn }) {
  let sockets
  try {
    sockets = (read ?? defaultListListeners)()
  } catch (err) {
    if (override) {
      // R5-4: the override accepts the risk deliberately, including an
      // unreadable /proc — warn honestly about what was skipped, never with
      // the non-Linux excuse.
      warn(
        `websnap: startup placement check skipped (${String(err?.message ?? err)}) — ` +
          'WEBSNAP_ALLOW_LOCAL_LISTENERS is set, accepting the risk.'
      )
      return
    }
    if (err?.code === 'ENOENT') {
      // Nothing was readable at all. On Linux that must not fail the check
      // open (round-4): the tables exist there, so unreadable means
      // something is wrong — refuse unless the operator accepted the risk.
      if (process.platform === 'linux') {
        throw new Error(
          'websnap: refusing to start — cannot read /proc/net/tcp on this Linux host, ' +
            'and the placement check must not be skipped. Set WEBSNAP_ALLOW_LOCAL_LISTENERS=1 to accept the risk.'
        )
      }
      warn('websnap: startup placement check unavailable (/proc/net/tcp not found — non-Linux?); continuing without it')
      return
    }
    throw err
  }
  const foreign = sockets.filter((s) => s.port !== port && (s.isLoopback || s.isWildcard))
  if (foreign.length === 0) return
  const described = foreign.map((s) => `${s.address}:${s.port}`).join(', ')
  if (override) {
    warn(`websnap: colocated listeners ${described} — a rendered page could reach them. Continuing because WEBSNAP_ALLOW_LOCAL_LISTENERS is set.`)
    return
  }
  throw new Error(
    `websnap: refusing to start — other services are listening on loopback or wildcard addresses (${described}). ` +
      'A rendered page could reach those services, which is exactly the placement this tool assumes away. ' +
      'If this host is deliberately colocated, set WEBSNAP_ALLOW_LOCAL_LISTENERS=1 to accept the risk.'
  )
}

// Each /proc table is read independently (round-4): a missing tcp6 (no
// IPv6 on the host) must not degrade the whole check to unavailable —
// evidence from any readable table counts. Only when NOTHING is readable
// does this throw an ENOENT-shaped error for the caller to reason about.
export function readProcListeners(fsModule = fs) {
  const sockets = []
  let anyRead = false
  for (const [file, family] of [['/proc/net/tcp', 4], ['/proc/net/tcp6', 6]]) {
    try {
      const text = fsModule.readFileSync(file, 'utf8')
      anyRead = true
      sockets.push(...parseTable(text, family))
    } catch (err) {
      // R5-4: an unreadable table (ENOENT or EACCES) is skipped per-file —
      // evidence from the readable one still counts; only nothing-at-all
      // degrades to the caller's unavailable path.
      if (err?.code !== 'ENOENT' && err?.code !== 'EACCES') throw err
    }
  }
  if (!anyRead) {
    const e = new Error('no /proc/net/tcp tables readable')
    e.code = 'ENOENT'
    throw e
  }
  return sockets
}

function defaultListListeners() {
  return readProcListeners()
}
