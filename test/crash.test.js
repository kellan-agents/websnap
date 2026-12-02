import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crashExit } from '../src/crash.js'

test('an unhandled rejection is logged with its stack and exits 1 for the supervisor', async () => {
  const logged = []
  const exits = []
  const err = new Error('render exploded')
  crashExit(err, { log: (msg) => logged.push(msg), exit: (code) => exits.push(code) })
  assert.deepEqual(exits, [1], 'exit code 1 so the service manager restarts websnap')
  assert.equal(logged.length, 1)
  assert.match(logged[0], /unhandled rejection, exiting/)
  assert.match(logged[0], /render exploded/)
  // A non-Error reason is stringified, not dereferenced.
  crashExit('bare string reason', { log: (msg) => logged.push(msg), exit: (code) => exits.push(code) })
  assert.match(logged[1], /bare string reason/)
  assert.deepEqual(exits, [1, 1])
})
