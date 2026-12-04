import { WebsnapError } from './errors.js'

// A bounded admission queue with a fixed number of execution slots:
// accepted jobs start immediately while a slot is free, otherwise they
// wait in FIFO order. capacity bounds ACCEPTED-but-unfinished jobs
// (running + waiting) — a run past it rejects with 503 — and defaults
// to 8. concurrency bounds how many jobs execute at once and defaults
// to 1: the historical strictly-serial queue.
export function createQueue({ capacity = 8, concurrency = 1 } = {}) {
  let pending = 0
  let running = 0
  const waiting = []

  // The settle path swallows outcomes so one failed job cannot stall the
  // others — neither the remaining slots nor the FIFO (the invariant the
  // old promise chain carried).
  function start(head) {
    running++
    // A job may throw (or return a non-promise) synchronously: normalize the
    // invocation so the failure settles exactly like an async one — through
    // head.reject — and the slot plus admission credit are freed in the same
    // step. Without this, the throw escapes run(), wedges the counters, and
    // (for a queued job) rejects the discarded settle promise, which the
    // crash-exit backstop turns into a whole-service exit.
    let jobPromise
    try {
      jobPromise = Promise.resolve(head.job())
    } catch (err) {
      running--
      pending--
      head.reject(err)
      const next = waiting.shift()
      if (next !== undefined) start(next)
      return
    }
    jobPromise
      .then(
        (value) => head.resolve(value),
        (err) => head.reject(err)
      )
      .finally(() => {
        running--
        pending--
        const next = waiting.shift()
        if (next !== undefined) start(next)
      })
  }

  return {
    run(job) {
      if (pending >= capacity) {
        return Promise.reject(new WebsnapError('queue_full', 503, { capacity }))
      }
      pending++
      const head = { job }
      const result = new Promise((resolve, reject) => {
        head.resolve = resolve
        head.reject = reject
      })
      if (running < concurrency) {
        start(head)
      } else {
        waiting.push(head)
      }
      return result
    },
    get pending() {
      return pending
    },
  }
}
