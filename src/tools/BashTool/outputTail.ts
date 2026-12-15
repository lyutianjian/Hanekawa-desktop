import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { redactApiKeyFields, REDACTED_API_KEY } from '../../config/apiKeys.js'

// Keep extra context for masking before slicing, independent of the foreground
// stream caps. Trim in batches so tiny writes don't copy the tail each time.
const CAPACITY = 64 * 1024
type Stream = 'stdout' | 'stderr'

export class BashOutputTail {
  private readonly decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  private readonly streams = { stdout: '', stderr: '' }
  private previous?: Stream
  private interrupted = false
  private text = ''
  private clipped = false

  append(stream: Stream, data: Buffer): void {
    const chunk = this.decoders[stream].write(data)
    if (!chunk) return
    if (this.previous && this.previous !== stream && !this.text.endsWith('\n')) this.interrupted = true
    this.previous = stream
    this.streams[stream] += chunk
    this.text += chunk
    if (this.text.length > CAPACITY * 2) {
      this.text = this.text.slice(-CAPACITY)
      this.streams.stdout = this.streams.stdout.slice(-CAPACITY)
      this.streams.stderr = this.streams.stderr.slice(-CAPACITY)
      this.clipped = true
    }
  }

  preview(redact = redactApiKeyFields): string {
    // stderr can interrupt a secret halfway through stdout (and vice versa).
    // The merged representation alone can no longer recognize that secret.
    if (this.interrupted) {
      for (const stream of Object.values(this.streams)) {
        const plain = terminalText(stream)
        if (mask(plain, redact) !== plain) return REDACTED_API_KEY
      }
    }
    return terminalTail(this.text, this.clipped, redact, 30, 2_000)
  }
}

function terminalText(raw: string): string {
  return stripVTControlCharacters(raw).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')
}

function mask(plain: string, redact: (text: string) => string): string {
  // A still-running command can be halfway through printing a JSON field.
  return redactApiKeyFields(redact(plain)).replace(/("apiKey"\s*:\s*")(?:\\.|[^"\\])*\\?$/, '$1[REDACTED]')
}

export function terminalTail(
  raw: string, clipped: boolean, redact: (text: string) => string, maxLines: number, maxChars: number,
): string {
  // Never publish the suffix of a line whose field name fell out of the buffer.
  const newline = raw.indexOf('\n')
  if (clipped && newline < 0) return ''
  const complete = clipped ? raw.slice(newline + 1) : raw
  const masked = mask(terminalText(complete), redact)
  const lines = masked.trimEnd().split('\n').slice(-maxLines).join('\n')
  return lines.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, '')
}
