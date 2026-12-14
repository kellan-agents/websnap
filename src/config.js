import { parsePreviewsConfig } from './previews.js'

export function loadConfig(env) {
  const token = (env.WEBSNAP_TOKEN ?? '').trim()
  if (token === '') {
    throw new Error('WEBSNAP_TOKEN is required: set it to the bearer token clients must present. Refusing to start.')
  }
  const port = env.PORT !== undefined ? Number(env.PORT) : 8080
  // Concurrency must be an exact integer string: no floats, signs, or
  // surrounding whitespace, and within the 1-16 range — anything else
  // refuses to start rather than silently degrading to a guess.
  const concurrencyRaw = env.WEBSNAP_CONCURRENCY
  let concurrency = 1
  if (concurrencyRaw !== undefined) {
    if (!/^[1-9][0-9]*$/.test(concurrencyRaw) || Number(concurrencyRaw) > 16) {
      throw new Error('WEBSNAP_CONCURRENCY must be an integer between 1 and 16 (recommended 2-4). Refusing to start.')
    }
    concurrency = Number(concurrencyRaw)
  }
  // Anonymous preview rendering is only safe on a placement where nothing
  // private answers; it must not activate on a deployment that lifted the
  // private-address refusal (issue #15).
  const previews = parsePreviewsConfig(env.WEBSNAP_PREVIEWS)
  if (previews !== null && env.ALLOW_PRIVATE_ADDRESSES === 'true') {
    throw new Error('WEBSNAP_PREVIEWS cannot be used with ALLOW_PRIVATE_ADDRESSES=true: anonymous preview renders must not be able to reach private addresses. Refusing to start.')
  }
  if (previews !== null && concurrency < 2) {
    throw new Error('WEBSNAP_PREVIEWS requires WEBSNAP_CONCURRENCY >= 2: at concurrency 1 a single anonymous preview render would hold the only render slot and delay every authenticated capture behind it (panel review, round 2 finding 1). Refusing to start.')
  }
  return {
    port,
    token,
    allowPrivateAddresses: env.ALLOW_PRIVATE_ADDRESSES === 'true',
    allowLocalListeners: env.WEBSNAP_ALLOW_LOCAL_LISTENERS === '1' || env.WEBSNAP_ALLOW_LOCAL_LISTENERS === 'true',
    concurrency,
    previews,
  }
}
