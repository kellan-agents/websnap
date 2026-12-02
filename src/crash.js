// R3-8: an unhandled rejection is a defect in the service, not a request
// to degrade — swallowing every rejection hides bugs behind an "ok" /health
// while state rots. Log it and exit: the service manager restarts websnap
// (verified: /health back within ~2s on the sprite). This does NOT cover
// out-of-memory kills — those never become JS rejections; the byte budgets
// in core.js are the first line of defence and the supervisor is the last.
export function crashExit(reason, { log = console.error, exit = process.exit } = {}) {
  log(`unhandled rejection, exiting: ${String(reason?.stack ?? reason)}`)
  exit(1)
}

export function installCrashOnUnhandledRejection() {
  process.on('unhandledRejection', crashExit)
}
