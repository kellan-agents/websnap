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
