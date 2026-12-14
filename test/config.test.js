import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.js'

test('refuses to start when WEBSNAP_TOKEN is missing', () => {
  assert.throws(() => loadConfig({}))
})

test('refuses to start when WEBSNAP_TOKEN is whitespace only', () => {
  assert.throws(() => loadConfig({ WEBSNAP_TOKEN: '   ' }))
})

test('defaults port to 8080 and allowPrivateAddresses to false', () => {
  assert.deepEqual(loadConfig({ WEBSNAP_TOKEN: 't' }), {
    port: 8080,
    token: 't',
    allowPrivateAddresses: false,
    allowLocalListeners: false,
    concurrency: 1,
    previews: null,
  })
})

test('PORT overrides the port', () => {
  const cfg = loadConfig({ WEBSNAP_TOKEN: 't', PORT: '9100' })
  assert.equal(cfg.port, 9100)
})

test('ALLOW_PRIVATE_ADDRESSES is true only for the exact string "true"', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', ALLOW_PRIVATE_ADDRESSES: 'true' }).allowPrivateAddresses, true)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', ALLOW_PRIVATE_ADDRESSES: 'TRUE' }).allowPrivateAddresses, false)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', ALLOW_PRIVATE_ADDRESSES: '1' }).allowPrivateAddresses, false)
})

test('token is trimmed', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: ' t ' }).token, 't')
})

test('WEBSNAP_ALLOW_LOCAL_LISTENERS is true for 1 or true, else false', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_ALLOW_LOCAL_LISTENERS: '1' }).allowLocalListeners, true)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_ALLOW_LOCAL_LISTENERS: 'true' }).allowLocalListeners, true)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_ALLOW_LOCAL_LISTENERS: '0' }).allowLocalListeners, false)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't' }).allowLocalListeners, false)
})

test('WEBSNAP_CONCURRENCY defaults to 1 when absent', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't' }).concurrency, 1)
})

test('WEBSNAP_CONCURRENCY accepts integers 1 through 16', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '1' }).concurrency, 1)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '4' }).concurrency, 4)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '16' }).concurrency, 16)
})

test('WEBSNAP_CONCURRENCY refuses invalid values, naming the variable and range', () => {
  for (const bad of ['0', '-1', '2.5', 'abc', '', '17', ' 4', '4 ', '+4']) {
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: bad }),
      (err) => {
        assert.match(err.message, /WEBSNAP_CONCURRENCY/)
        assert.match(err.message, /1/)
        assert.match(err.message, /16/)
        return true
      },
      `expected refusal for ${JSON.stringify(bad)}`
    )
  }
})

// ---------------------------------------------------------------------------
// WEBSNAP_PREVIEWS: the operator-configured alias map behind the anonymous
// GET /preview/<alias>.png|json endpoints. Disabled when unset; every
// malformed shape refuses to start rather than degrading to a guess.
// ---------------------------------------------------------------------------

test('WEBSNAP_PREVIEWS absent leaves previews disabled', () => {
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't' }).previews, null)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: '' }).previews, null)
  assert.equal(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: '  ' }).previews, null)
})

test('WEBSNAP_PREVIEWS parses a valid alias map with defaults', () => {
  const cfg = loadConfig({
    WEBSNAP_TOKEN: 't',
    WEBSNAP_CONCURRENCY: '2',
    WEBSNAP_PREVIEWS: '{"reedbank":{"url":"https://kellan-agents.github.io/reedbank/"}}',
  })
  assert.equal(cfg.previews.size, 1)
  assert.deepEqual(cfg.previews.get('reedbank'), {
    url: 'https://kellan-agents.github.io/reedbank/',
    origin: 'https://kellan-agents.github.io',
    pathPrefix: '/reedbank/',
    timeoutMs: 30000,
    settleMs: 1000,
  })
})

test('WEBSNAP_PREVIEWS accepts explicit timeout_ms and settle_ms within bounds', () => {
  const cfg = loadConfig({
    WEBSNAP_TOKEN: 't',
    WEBSNAP_CONCURRENCY: '2',
    WEBSNAP_PREVIEWS:
      '{"a":{"url":"https://example.com/x/","timeout_ms":45000,"settle_ms":2500}}',
  })
  const t = cfg.previews.get('a')
  assert.equal(t.timeoutMs, 45000)
  assert.equal(t.settleMs, 2500)
})

test('WEBSNAP_PREVIEWS parses multiple aliases', () => {
  const cfg = loadConfig({
    WEBSNAP_TOKEN: 't',
    WEBSNAP_CONCURRENCY: '2',
    WEBSNAP_PREVIEWS:
      '{"reedbank":{"url":"https://example.com/r/"},"other":{"url":"https://example.com/o/"}}',
  })
  assert.deepEqual([...cfg.previews.keys()].sort(), ['other', 'reedbank'])
})

test('WEBSNAP_PREVIEWS refuses non-JSON, non-object, and empty maps', () => {
  for (const bad of ['{', 'null', '[]', '"str"', '123', '{}', '"[]"']) {
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: bad }),
      (err) => /WEBSNAP_PREVIEWS/.test(err.message),
      `expected refusal for ${JSON.stringify(bad)}`
    )
  }
})

test('WEBSNAP_PREVIEWS refuses invalid alias names', () => {
  for (const bad of ['Upper', 'with space', 'a'.repeat(33), '-leading', 'trailing-', 'a_b', '.dot', 'a.b']) {
    const raw = JSON.stringify({ [bad]: { url: 'https://example.com/x/' } })
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: raw }),
      (err) => /WEBSNAP_PREVIEWS/.test(err.message) && /[Aa]lias/.test(err.message),
      `expected refusal for alias ${JSON.stringify(bad)}`
    )
  }
})

test('WEBSNAP_PREVIEWS refuses non-https, credentialed, query/fragment, and non-slash-terminated targets', () => {
  for (const bad of [
    'http://example.com/x/',
    'https://user:pw@example.com/x/',
    'https://user@example.com/x/',
    'https://example.com/x/?q=1',
    'https://example.com/x/#frag',
    'https://example.com/x',
    'https://example.com',
    'not a url',
    '',
  ]) {
    const raw = JSON.stringify({ a: { url: bad } })
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: raw }),
      (err) => /WEBSNAP_PREVIEWS/.test(err.message) && /url/.test(err.message),
      `expected refusal for url ${JSON.stringify(bad)}`
    )
  }
})

test('WEBSNAP_PREVIEWS refuses out-of-bounds timeout_ms and settle_ms', () => {
  for (const target of [
    { url: 'https://example.com/x/', timeout_ms: 4999 },
    { url: 'https://example.com/x/', timeout_ms: 60001 },
    { url: 'https://example.com/x/', timeout_ms: '30000' },
    { url: 'https://example.com/x/', settle_ms: -1 },
    { url: 'https://example.com/x/', settle_ms: 10001 },
    { url: 'https://example.com/x/', settle_ms: '1' },
    { url: 'https://example.com/x/', timeout_ms: 5000, settle_ms: 5000 },
  ]) {
    const raw = JSON.stringify({ a: target })
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: raw }),
      (err) => /WEBSNAP_PREVIEWS/.test(err.message),
      `expected refusal for target ${JSON.stringify(target)}`
    )
  }
})

test('WEBSNAP_PREVIEWS refuses unknown target keys', () => {
  const raw = JSON.stringify({ a: { url: 'https://example.com/x/', viewport: 'phone' } })
  assert.throws(
    () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: raw }),
    (err) => /WEBSNAP_PREVIEWS/.test(err.message) && /viewport/.test(err.message)
  )
})

test('WEBSNAP_PREVIEWS refuses target URLs whose dot segments normalize away', () => {
  // The raw string must be canonical: new URL() normalizes '/tenant/../'
  // and '/a/%2e%2e/' to '/', which would silently widen the approved prefix
  // to the whole origin (panel round 3, DeepSeek finding 3).
  for (const bad of [
    'https://example.com/tenant/../',
    'https://example.com/a/%2e%2e/',
    'https://example.com/a/b/../../',
  ]) {
    const raw = JSON.stringify({ a: { url: bad } })
    assert.throws(
      () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '2', WEBSNAP_PREVIEWS: raw }),
      (err) => /WEBSNAP_PREVIEWS/.test(err.message) && /canonical/i.test(err.message),
      `expected refusal for url ${JSON.stringify(bad)}`
    )
  }
})

test('whole-origin targets require an explicit origin_wide: true', () => {
  // A root prefix approves the ENTIRE origin — on a shared origin that is
  // exactly the 'origin is not a tenant boundary' trap, so it must be an
  // explicit operator decision, and the flag is meaningless (refused) for
  // scoped targets.
  assert.throws(
    () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '2', WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/"}}' }),
    (err) => /origin_wide/.test(err.message)
  )
  const cfg = loadConfig({
    WEBSNAP_TOKEN: 't',
    WEBSNAP_CONCURRENCY: '2',
    WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/","origin_wide":true}}',
  })
  assert.equal(cfg.previews.get('a').pathPrefix, '/')
  assert.throws(
    () => loadConfig({
      WEBSNAP_TOKEN: 't',
      WEBSNAP_CONCURRENCY: '2',
      WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/x/","origin_wide":true}}',
    }),
    (err) => /origin_wide/.test(err.message)
  )
  assert.throws(
    () => loadConfig({
      WEBSNAP_TOKEN: 't',
      WEBSNAP_CONCURRENCY: '2',
      WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/x/","origin_wide":"yes"}}',
    }),
    (err) => /origin_wide/.test(err.message)
  )
})

test('previews refuse to activate when WEBSNAP_CONCURRENCY is below 2', () => {
  const previews = '{"a":{"url":"https://example.com/x/"}}'
  assert.throws(
    () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '1', WEBSNAP_PREVIEWS: previews }),
    (err) => /WEBSNAP_CONCURRENCY/.test(err.message) && /preview/i.test(err.message)
  )
  // absent concurrency defaults to 1 — also refused
  assert.throws(
    () => loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_PREVIEWS: previews }),
    (err) => /WEBSNAP_CONCURRENCY/.test(err.message)
  )
  // the gate is about the combination: concurrency 2 or more is fine
  const cfg = loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '4', WEBSNAP_PREVIEWS: previews })
  assert.equal(cfg.previews.size, 1)
})
test('previews refuse to activate when ALLOW_PRIVATE_ADDRESSES is true', () => {
  assert.throws(
    () => loadConfig({
      WEBSNAP_TOKEN: 't',
      ALLOW_PRIVATE_ADDRESSES: 'true',
      WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/x/"}}',
    }),
    (err) => /ALLOW_PRIVATE_ADDRESSES/.test(err.message) && /preview/i.test(err.message)
  )
  // The refusal is about the combination: either alone is fine.
  assert.notEqual(loadConfig({ WEBSNAP_TOKEN: 't', ALLOW_PRIVATE_ADDRESSES: 'true' }).previews, undefined)
  assert.notEqual(loadConfig({ WEBSNAP_TOKEN: 't', WEBSNAP_CONCURRENCY: '2', WEBSNAP_PREVIEWS: '{"a":{"url":"https://example.com/x/"}}' }).previews, null)
})
