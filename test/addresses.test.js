import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebsnapError } from '../src/errors.js'
import { isBlockedIp, assertAllowedHost, classifyIp, isLocalhostName } from '../src/addresses.js'

const blockedIps = [
  '127.0.0.1',
  '10.0.0.5',
  '192.168.1.1',
  '172.16.0.1',
  '169.254.169.254',
  '100.64.0.1',
  '0.0.0.0',
  '::1',
  'fe80::1',
  'fc00::1',
  'fd12::1',
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  '::ffff:7f00:1',
  '::ffff:a9fe:a9fe',
  // IPv4-compatible ::a.b.c.d (deprecated) embeds v4 in the low 96 bits.
  '::127.0.0.1',
  '::10.0.0.1',
  '::192.168.0.1',
  '::7f00:1',
  '::a9fe:a9fe',
  // 6to4 2002::/16 embeds v4 in bits 16–47.
  '2002:7f00:1::',
  '2002:a9fe:a9fe::',
  // NAT64 64:ff9b::/96 embeds v4 in the low 96 bits.
  '64:ff9b::7f00:1',
  '64:ff9b::a9fe:a9fe',
  // Unspecified — never a valid destination.
  '::',
  '0::0',
  // Reserved/benchmark/multicast/documentation v4 ranges.
  '198.18.0.1',
  '198.19.255.1',
  '224.0.0.1',
  '239.1.2.3',
  '240.1.2.3',
  '255.255.255.255',
  '192.0.0.1',
  '192.0.2.1',
  '198.51.100.1',
  '203.0.113.1',
  '::ffff:192.0.2.1',
]

for (const ip of blockedIps) {
  test(`isBlockedIp blocks ${ip}`, () => {
    assert.equal(isBlockedIp(ip), true)
  })
}

const allowedIps = ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::8.8.8.8', '2002:0808:0808::', '64:ff9b::1.1.1.1']

for (const ip of allowedIps) {
  test(`isBlockedIp allows ${ip}`, () => {
    assert.equal(isBlockedIp(ip), false)
  })
}

test('isBlockedIp rejects things that are not IP literals', () => {
  assert.equal(isBlockedIp('example.com'), false)
})

async function assertBlocked(url) {
  await assert.rejects(assertAllowedHost(url, { allowPrivate: false }), (err) => {
    assert.ok(err instanceof WebsnapError)
    assert.equal(err.code, 'blocked_address')
    assert.equal(err.status, 400)
    return true
  })
}

test('localhost is blocked (resolves to loopback without network)', async () => {
  await assertBlocked('http://localhost/x')
})

test('a public IP literal passes', async () => {
  await assertAllowedHost('http://8.8.8.8/', { allowPrivate: false })
})

test('an IPv6 loopback literal is blocked', async () => {
  await assertBlocked('http://[::1]/')
})

test('an IPv6 private literal is blocked', async () => {
  await assertBlocked('http://[fc00::1]/')
})

test('v4-mapped private IPv6 literals are blocked in every URL form', async () => {
  // Node's URL parser re-serializes dotted v4-mapped forms to hex, so the
  // policy must catch both spellings through assertAllowedHost.
  await assertBlocked('http://[::ffff:127.0.0.1]/')
  await assertBlocked('http://[::ffff:7f00:1]/')
  await assertBlocked('http://[::ffff:a9fe:a9fe]/')
  await assertBlocked('http://[::ffff:10.0.0.1]/')
})

test('v4-compatible IPv6 literals are blocked in every URL form', async () => {
  // The deprecated ::a.b.c.d spelling embeds the v4 address in the low 96
  // bits and must never classify as public.
  await assertBlocked('http://[::127.0.0.1]/')
  await assertBlocked('http://[::7f00:1]/')
  await assertBlocked('http://[::10.0.0.1]/')
  await assertBlocked('http://[::192.168.0.1]/')
  await assertBlocked('http://[::a9fe:a9fe]/')
})

test('6to4 and NAT64 literals embedding private v4 are blocked', async () => {
  await assertBlocked('http://[2002:7f00:1::]/')
  await assertBlocked('http://[2002:a9fe:a9fe::]/')
  await assertBlocked('http://[64:ff9b::7f00:1]/')
  await assertBlocked('http://[64:ff9b::a9fe:a9fe]/')
})

test('the unspecified address is blocked', async () => {
  await assertBlocked('http://[::]/')
  await assertBlocked('http://[0::0]/')
})

test('reserved and documentation v4 ranges are blocked', async () => {
  for (const u of [
    'http://198.18.0.1/',
    'http://198.19.255.1/',
    'http://224.0.0.1/',
    'http://239.1.2.3/',
    'http://240.1.2.3/',
    'http://255.255.255.255/',
    'http://192.0.0.1/',
    'http://192.0.2.1/',
    'http://198.51.100.1/',
    'http://203.0.113.1/',
  ]) {
    await assertBlocked(u)
  }
})

test('own loopback stays blocked even with allowPrivate', async () => {
  for (const u of [
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://localhost/x',
    // Every v4-embedding spelling of loopback, and 0.0.0.0 ("this host",
    // which Linux connects to loopback), stays refused under allowPrivate.
    'http://[::127.0.0.1]/',
    'http://[::7f00:1]/',
    'http://[2002:7f00:1::]/',
    'http://[64:ff9b::7f00:1]/',
    'http://0.0.0.0/',
  ]) {
    await assert.rejects(assertAllowedHost(u, { allowPrivate: true }), (err) => {
      assert.ok(err instanceof WebsnapError)
      assert.equal(err.code, 'blocked_address')
      assert.equal(err.status, 400)
      return true
    })
  }
})

test('allowPrivate lifts private LAN and link-local but not loopback', async () => {
  await assertAllowedHost('http://192.168.1.1/', { allowPrivate: true })
  await assertAllowedHost('http://10.0.0.5/', { allowPrivate: true })
  await assertAllowedHost('http://[fc00::1]/', { allowPrivate: true })
  await assertAllowedHost('http://[fe80::1]/', { allowPrivate: true })
  await assertAllowedHost('http://[fd12::1]/', { allowPrivate: true })
})

test('classifyIp: 0.0.0.0 is loopback, never lifted by allowPrivate', () => {
  assert.equal(classifyIp('0.0.0.0'), 'loopback')
})

test('assertAllowedIp judges a connected address directly', async () => {
  const { assertAllowedIp } = await import('../src/addresses.js')
  await assertAllowedIp('8.8.8.8', { allowPrivate: false })
  await assertAllowedIp('10.0.0.1', { allowPrivate: true })
  await assert.rejects(assertAllowedIp('10.0.0.1', { allowPrivate: false }), (err) => {
    assert.equal(err.code, 'blocked_address')
    return true
  })
  await assert.rejects(assertAllowedIp('127.0.0.1', { allowPrivate: true }), (err) => {
    assert.equal(err.code, 'blocked_address')
    return true
  })
})

test('an unresolvable hostname is refused — the check fails closed', async () => {
  // A name that doesn't resolve for the service must not reach Chromium,
  // which may resolve it anyway (its own resolver, *.localhost handling).
  await assertBlocked('http://no-such-host-websnap.invalid/')
})

test('localhost and *.localhost names are refused before any lookup', async () => {
  // Chromium maps every *.localhost name and trailing-dot form to loopback
  // (RFC 6761), regardless of the system resolver — so the policy must
  // refuse them by name, not depend on the resolver's answer. The name rule
  // is asserted directly so the test holds even on resolvers that map
  // .localhost themselves (which would mask a missing rule).
  for (const h of ['localhost', 'foo.localhost', 'FOO.LOCALHOST', 'a.b.localhost', 'localhost.', 'LOCALHOST.']) {
    assert.equal(isLocalhostName(h), true, h)
  }
  for (const h of ['example.com', 'localhost.com', 'evil-localhost.example', 'notlocalhost.org']) {
    assert.equal(isLocalhostName(h), false, h)
  }
  // And the URL-level refusal, resolver-independent for the same reason.
  for (const u of [
    'http://localhost/x',
    'http://foo.localhost/x',
    'http://FOO.LOCALHOST/x',
    'http://a.b.localhost/x',
    'http://localhost./x',
    'http://LOCALHOST./x',
  ]) {
    await assertBlocked(u)
  }
})

test('localhost names stay refused even with allowPrivate', async () => {
  for (const u of ['http://localhost/x', 'http://foo.localhost/x', 'http://localhost./x']) {
    await assert.rejects(assertAllowedHost(u, { allowPrivate: true }), (err) => {
      assert.ok(err instanceof WebsnapError)
      assert.equal(err.code, 'blocked_address')
      assert.equal(err.status, 400)
      return true
    })
  }
})
