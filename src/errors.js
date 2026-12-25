export class WebsnapError extends Error {
  constructor(code, status, detail = null) {
    super(`${status} ${code}`)
    this.name = 'WebsnapError'
    this.code = code
    this.status = status
    this.detail = detail
    // The network log of a failed capture that asked for one: why a page
    // would not load is exactly what the log is for.
    this.network = null
  }
}
