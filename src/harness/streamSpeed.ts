import type { StreamSpeed } from './types.js'

export const MIN_STREAM_CHUNKS = 3
export const MIN_STREAM_MS = 1000
export const MIN_STREAM_TOKENS = 50

export function validStreamSpeed(speed: StreamSpeed | undefined): speed is StreamSpeed {
  return !!speed && (speed.source === 'api' || speed.source === 'local')
    && Number.isSafeInteger(speed.tokens) && speed.tokens >= MIN_STREAM_TOKENS
    && Number.isSafeInteger(speed.durationMs) && speed.durationMs >= MIN_STREAM_MS
    && Number.isSafeInteger(speed.chunks) && speed.chunks >= MIN_STREAM_CHUNKS
}
