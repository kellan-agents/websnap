import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertPlacement, listListeners, readProcListeners } from '../src/selfcheck.js'

// /proc/net/tcp fixtures. Little-endian hex per 32-bit word, exactly as the
// kernel prints it: 127.0.0.1 = 0100007F, 0.0.0.0 = 00000000, st 0A = LISTEN.
const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'

function tcpRow(local, st, inode) {
  return `  ${inode}: ${local} 00000000:0000 ${st} 00000000:00000000 00000 00000000 00000     0        0 ${inode} 1\n`
}

test('listListeners parses v4 LISTEN rows and ignores other states', () => {
  const text =
    TCP_HEADER +
    tcpRow('0100007F:1F90', '0A', 1001) + // 127.0.0.1:8080 LISTEN
    tcpRow('0100007F:270F', '01', 1002) + // 127.0.0.1:9999 ESTABLISHED — ignored
    tcpRow('00000000:0050', '0A', 1003) // 0.0.0.0:80 LISTEN
  const sockets = listListeners({ tcp: text, tcp6: '' })
  assert.deepEqual(
    sockets.map((s) => `${s.address}:${s.port}`),
    ['127.0.0.1:8080', '0.0.0.0:80']
  )
})

test('listListeners parses v6 loopback and wildcard LISTEN rows', () => {
  const TCP6_HEADER = '  sl  local_address                         remote_address                        st ...\n'
  const text =
    TCP6_HEADER +
    '  10: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A ...\n' + // [::1]:8000
    '  11: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A ...\n' // [::]:8000
  const sockets = listListeners({ tcp: '', tcp6: text })
  assert.deepEqual(
    sockets.map((s) => `${s.address}:${s.port}`),
    ['[::1]:8000', '[::]:8000']
  )
})

test('a foreign loopback listener is refused, named in the message, with the risk explained', () => {
  const text = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001) // 127.0.0.1:9999
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: text, tcp6: '' }) }),
    (err) => {
      assert.match(err.message, /127\.0\.0\.1:9999/)
      assert.match(err.message, /rendered page could reach/)
      assert.match(err.message, /WEBSNAP_ALLOW_LOCAL_LISTENERS/)
      return true
    }
  )
})

test('a foreign wildcard listener is refused; our own port is exempt', () => {
  const onlyOurs = TCP_HEADER + tcpRow('00000000:1F90', '0A', 1001) // 0.0.0.0:8080 = websnap itself
  assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: onlyOurs, tcp6: '' }) })
  const withOther = TCP_HEADER + tcpRow('00000000:0050', '0A', 1002) // 0.0.0.0:80
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: withOther, tcp6: '' }) }),
    /0\.0\.0\.0:80/
  )
})

test('the override continues with a warning that names the listeners and the risk', () => {
  const text = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001)
  const warnings = []
  assertPlacement({
    port: 8080,
    override: true,
    listListeners: () => listListeners({ tcp: text, tcp6: '' }),
    warn: (msg) => warnings.push(msg),
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /127\.0\.0\.1:9999/)
  assert.match(warnings[0], /rendered page could reach/)
})

test('a listener on a specific non-loopback interface is not grounds for refusal', () => {
  // e.g. 10.0.0.1 = 0100000A in kernel hex; not loopback, not wildcard.
  const text = TCP_HEADER + tcpRow('0100000A:1F90', '0A', 1001)
  assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: text, tcp6: '' }) })
})

test('a loopback listener is still refused when /proc/net/tcp6 is missing (no fail-open)', async () => {
  // Round-4: on a Linux host without IPv6 the tcp6 table is absent, and
  // reading tcp+tcp6 together degraded the WHOLE check to warn-and-continue
  // — the placement check must not fail open. Each table is read
  // independently; evidence from any readable table counts.
  const tcpText = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001) // 127.0.0.1:9999
  const readFiles = { '/proc/net/tcp': tcpText } // tcp6: absent
  const fakeFs = {
    readFileSync: (p) => {
      if (p in readFiles) return readFiles[p]
      const e = new Error('ENOENT')
      e.code = 'ENOENT'
      throw e
    },
  }
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => readProcListeners(fakeFs) }),
    (err) => {
      assert.match(err.message, /127\.0\.0\.1:9999/)
      return true
    }
  )
})

test('an IPv4-mapped loopback listener in tcp6 is refused (R4-E)', async () => {
  // ::ffff:127.0.0.1 — a listener spelled as v4-mapped is still loopback.
  const TCP6_HEADER = '  sl  local_address                         remote_address                        st ...\n'
  const tcp6Text =
    TCP6_HEADER +
    '  20: 0000000000000000FFFF00000100007F:270F 00000000000000000000000000000000:0000 0A ...\n'
  assert.throws(
    () => assertPlacement({
      port: 8080,
      listListeners: () => listListeners({ tcp: '', tcp6: tcp6Text }),
    }),
    (err) => {
      assert.match(err.message, /refusing to start/)
      assert.match(err.message, /:9999/)
      return true
    }
  )
})

test('missing /proc/net/tcp (non-Linux) warns and continues', () => {
  const warnings = []
  const fail = () => {
    const e = new Error('ENOENT')
    e.code = 'ENOENT'
    throw e
  }
  const realPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  try {
    assertPlacement({ port: 8080, listListeners: fail, warn: (msg) => warnings.push(msg) })
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform })
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /placement check unavailable/)
})

test('an EACCES on one /proc table does not abort the check when the other is readable (R5-4)', () => {
  const tcpText = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001) // 127.0.0.1:9999
  const readFiles = { '/proc/net/tcp': tcpText }
  const fakeFs = {
    readFileSync: (p) => {
      if (p in readFiles) return readFiles[p]
      const e = new Error('permission denied')
      e.code = 'EACCES'
      throw e
    },
  }
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => readProcListeners(fakeFs) }),
    (err) => {
      assert.match(err.message, /127\.0\.0\.1:9999/)
      return true
    }
  )
})

test('with the override set, an unreadable /proc continues with an honest warning, not a non-Linux excuse (R5-4)', () => {
  const fail = () => {
    const e = new Error('permission denied')
    e.code = 'EACCES'
    throw e
  }
  const warnings = []
  assertPlacement({ port: 8080, override: true, listListeners: fail, warn: (m) => warnings.push(m) })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /WEBSNAP_ALLOW_LOCAL_LISTENERS/)
  assert.doesNotMatch(warnings[0], /non-Linux/)
})

test('on Linux, an unreadable /proc/net/tcp refuses to start instead of failing open', () => {
  // Round-4: a Linux host where the tables cannot be read at all must not
  // skip the check — that is fail-open. Non-Linux platforms warn and
  // continue (there is nothing to read).
  const fail = () => {
    const e = new Error('ENOENT')
    e.code = 'ENOENT'
    throw e
  }
  const realPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'linux' })
  try {
    assert.throws(
      () => assertPlacement({ port: 8080, listListeners: fail }),
      (err) => {
        assert.match(err.message, /refusing to start/)
        assert.match(err.message, /cannot read/)
        return true
      }
    )
    // The override accepts the risk deliberately, with the honest wording.
    const warnings = []
    assertPlacement({ port: 8080, override: true, listListeners: fail, warn: (m) => warnings.push(m) })
    assert.match(warnings[0], /WEBSNAP_ALLOW_LOCAL_LISTENERS/)
    assert.match(warnings[0], /skipped/)
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform })
  }
})
