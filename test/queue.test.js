import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebsnapError } from '../src/errors.js'
import { createQueue } from '../src/queue.js'

const wait = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms))

test('jobs run strictly serially in FIFO order', async () => {
  const q = createQueue({ capacity: 8 })
  const events = []
  const a = q.run(async () => {
    events.push('a-start')
    await wait(30)
    events.push('a-end')
    return 'a'
  })
  const b = q.run(async () => {
    events.push('b-start')
    await wait(5)
    events.push('b-end')
    return 'b'
  })
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b'])
  // b must not start until a has finished: the queue is serial, not racing.
  assert.deepEqual(events, ['a-start', 'a-end', 'b-start', 'b-end'])
})

test('at most one job is ever in flight', async () => {
  const q = createQueue({ capacity: 8 })
  let active = 0
  let maxActive = 0
  const jobs = Array.from({ length: 8 }, (_, i) =>
    q.run(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await wait(10)
      active--
      return i
    })
  )
  const results = await Promise.all(jobs)
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(maxActive, 1)
})

test('the 9th run while 8 are pending rejects immediately with 503 queue_full', async () => {
  const q = createQueue({ capacity: 8 })
  const running = Array.from({ length: 8 }, (_, i) => q.run(() => wait(50, i)))
  assert.equal(q.pending, 8)
  await assert.rejects(q.run(() => wait(50, 'x')), (err) => {
    assert.ok(err instanceof WebsnapError)
    assert.equal(err.code, 'queue_full')
    assert.equal(err.status, 503)
    assert.deepEqual(err.detail, { capacity: 8 })
    return true
  })
  assert.deepEqual(await Promise.all(running), [0, 1, 2, 3, 4, 5, 6, 7])
})

test('after draining, capacity is free again', async () => {
  const q = createQueue({ capacity: 8 })
  const first = Array.from({ length: 8 }, (_, i) => q.run(() => wait(5, i)))
  await Promise.all(first)
  assert.equal(q.pending, 0)
  assert.equal(await q.run(() => wait(5, 'after')), 'after')
})

test('a failing job frees its queue slot and does not break the chain', async () => {
  const q = createQueue({ capacity: 1 })
  const boom = q.run(async () => {
    throw new Error('boom')
  })
  await assert.rejects(boom)
  assert.equal(await q.run(() => wait(5, 'next')), 'next')
})

test('with concurrency 2, two jobs run interleaved instead of serially', async () => {
  const q = createQueue({ capacity: 8, concurrency: 2 })
  const events = []
  const a = q.run(async () => {
    events.push('a-start')
    await wait(30)
    events.push('a-end')
    return 'a'
  })
  const b = q.run(async () => {
    events.push('b-start')
    await wait(5)
    events.push('b-end')
    return 'b'
  })
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b'])
  // Both must start before either ends: the slots ran in parallel.
  assert.deepEqual(events.slice(0, 2), ['a-start', 'b-start'])
  assert.deepEqual(events.slice(2), ['b-end', 'a-end'])
})

test('with concurrency 3 and 10 jobs, at most 3 are active and starts are FIFO', async () => {
  const q = createQueue({ capacity: 16, concurrency: 3 })
  let active = 0
  let maxActive = 0
  const starts = []
  const jobs = Array.from({ length: 10 }, (_, i) =>
    q.run(async () => {
      starts.push(i)
      active++
      maxActive = Math.max(maxActive, active)
      await wait(10)
      active--
      return i
    })
  )
  const results = await Promise.all(jobs)
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(maxActive, 3)
  // Job start order is FIFO: the first three start immediately, later
  // ones in submission order as slots free.
  assert.deepEqual(starts, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('with concurrency 2 and capacity 16, the 17th run rejects with queue_full and the scaled capacity', async () => {
  const q = createQueue({ capacity: 16, concurrency: 2 })
  const running = Array.from({ length: 16 }, (_, i) => q.run(() => wait(50, i)))
  assert.equal(q.pending, 16)
  await assert.rejects(q.run(() => wait(50, 'x')), (err) => {
    assert.ok(err instanceof WebsnapError)
    assert.equal(err.code, 'queue_full')
    assert.equal(err.status, 503)
    assert.deepEqual(err.detail, { capacity: 16 })
    return true
  })
  assert.deepEqual(await Promise.all(running), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
})

test('with concurrency 2, a failing job frees its slot without stalling the other lane', async () => {
  const q = createQueue({ capacity: 8, concurrency: 2 })
  const events = []
  const boom = q.run(async () => {
    events.push('boom-start')
    await wait(5)
    throw new Error('boom')
  })
  const ok1 = q.run(async () => {
    events.push('ok1-start')
    await wait(20)
    events.push('ok1-end')
    return 'ok1'
  })
  // Submitted after the failure will have happened, so this one must still
  // get a slot: the failure poisoned neither the other lane nor the FIFO.
  const ok2 = q.run(async () => {
    events.push('ok2-start')
    await wait(5)
    events.push('ok2-end')
    return 'ok2'
  })
  await assert.rejects(boom)
  assert.equal(await ok1, 'ok1')
  assert.equal(await ok2, 'ok2')
  assert.ok(events.indexOf('ok2-start') > events.indexOf('boom-start'))
})

test('a job that throws synchronously rejects through the promise, never out of run()', async () => {
  const q = createQueue({ capacity: 8 })
  let result = null
  // run() must not throw even for a sync-throwing job: the caller sees a
  // rejected promise, exactly as for any async failure.
  assert.doesNotThrow(() => {
    result = q.run(() => {
      throw new Error('sync boom')
    })
  })
  await assert.rejects(result, (err) => {
    assert.equal(err.message, 'sync boom')
    return true
  })
  assert.equal(q.pending, 0, 'the sync failure must restore pending')
})

test('a sync-throwing job frees its slot and the FIFO continues', async () => {
  const q = createQueue({ capacity: 8, concurrency: 1 })
  const boom = q.run(() => {
    throw new Error('sync boom')
  })
  const after = q.run(() => wait(5, 'after'))
  await assert.rejects(boom)
  assert.equal(await after, 'after')
  // The settle path frees the admission credit one microtask after the
  // caller's continuation runs (the .finally ordering), so yield once
  // before reading the counter.
  await wait(1)
  assert.equal(q.pending, 0)
})

test('a queued sync-throwing job neither crashes the process nor stalls later jobs', async () => {
  // The failure is queued behind a running job: when its slot comes up it
  // throws synchronously inside the settle path. The rejection must reach
  // only its own caller (no unhandledRejection — the service exits on
  // those), and the next waiter must still start.
  const rejections = []
  const onUnhandled = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const q = createQueue({ capacity: 8, concurrency: 1 })
    const slow = q.run(() => wait(20, 'slow'))
    const boom = q.run(() => {
      throw new Error('queued sync boom')
    })
    const after = q.run(() => wait(5, 'after'))
    assert.equal(await slow, 'slow')
    await assert.rejects(boom, (err) => {
      assert.equal(err.message, 'queued sync boom')
      return true
    })
    assert.equal(await after, 'after')
    // Same one-microtask settle ordering as above: yield before reading.
    await wait(1)
    assert.equal(q.pending, 0)
    // Give any escaped rejection a turn to surface before the assertion.
    await wait(10)
    assert.deepEqual(rejections, [], 'no rejection may escape unobserved')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
