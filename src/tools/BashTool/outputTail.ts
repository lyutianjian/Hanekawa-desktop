import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { redactApiKeyFields, REDACTED_API_KEY } from '../../config/apiKeys.js'

// Keep extra context for masking before slicing, independent of the foreground
// stream caps. Trim in batches so tiny writes don't copy the tail each time.
const CAPACITY = 64 * 1024
const MULTILINE_API_KEY = /"apiKey"[^\S\n]*(?::[^\S\n]*)?\n/
export type BashOutputStream = 'stdout' | 'stderr'

export class BashOutputTail {
  private readonly decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  private readonly streams = { stdout: '', stderr: '' }
  private previous?: BashOutputStream
  private interrupted = false
  private text = ''
  private clipped = false

  append(stream: BashOutputStream, data: Buffer): void {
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

  // A running pipe may still be spelling a configured secret. A newline on
  // the other pipe does not terminate that value.
  livePreview(redact = redactApiKeyFields): string {
    if (!this.interrupted) {
      return terminalTail(this.text.slice(0, this.text.lastIndexOf('\n') + 1), this.clipped, redact, 30, 2_000)
    }
    if (Object.values(this.streams).some(text => text && !text.endsWith('\n'))) return REDACTED_API_KEY
    return this.preview(redact)
  }

  preview(redact = redactApiKeyFields, maxLines = 30, maxChars = 2_000): string {
    // stderr can interrupt a secret halfway through stdout (and vice versa).
    // The merged representation alone can no longer recognize that secret.
    if (this.streams.stdout && this.streams.stderr) {
      for (const stream of Object.values(this.streams)) {
        const plain = terminalText(stream)
        // Even a switch at a line boundary can split a pretty-printed field.
        if (this.clipped && possibleContinuation(plain)) return REDACTED_API_KEY
        if (MULTILINE_API_KEY.test(plain) || (this.interrupted && maskShellOutput(plain, redact) !== plain)) return REDACTED_API_KEY
      }
    }
    return terminalTail(this.text, this.clipped, redact, maxLines, maxChars)
  }
}

function terminalText(raw: string): string {
  return stripVTControlCharacters(raw).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')
}

export function maskShellOutput(plain: string, redact: (text: string) => string): string {
  // A still-running command can be halfway through printing a JSON field.
  return redactApiKeyFields(redact(plain)).replace(/("apiKey"\s*:\s*")(?:\\.|[^"\\])*\\?$/, '$1[REDACTED]')
}

// A clipped key may have been followed by whitespace, a colon and the
// quoted value on separate lines. The first retained line alone isn't proof
// that its continuation is safe to show.
function possibleContinuation(plain: string): boolean {
  const newline = plain.indexOf('\n')
  return newline >= 0 && /^\s*(?::\s*)?"/.test(plain.slice(newline + 1))
}

export function terminalTail(
  raw: string, clipped: boolean, redact: (text: string) => string, maxLines: number, maxChars: number,
): string {
  // Never publish the suffix of a line whose field name fell out of the buffer.
  const plain = terminalText(raw)
  const newline = plain.indexOf('\n')
  if (clipped && newline < 0) return ''
  if (clipped && possibleContinuation(plain)) return REDACTED_API_KEY
  // The displayed text can interleave streams. Once another line splits
  // a field from its value, do not assume the rest of the preview is safe.
  if (MULTILINE_API_KEY.test(plain)) return REDACTED_API_KEY
  const masked = maskShellOutput(clipped ? plain.slice(newline + 1) : plain, redact)
  const lines = masked.trimEnd().split('\n').slice(-maxLines).join('\n')
  return lines.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, '')
}
