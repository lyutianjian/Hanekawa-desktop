import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { maskShellOutput } from '../../tools/BashTool/outputTail.js'

// The file itself is capped at 5 MB. Bound unfinished lines as well, without
// ever publishing the prefix of a secret just to free space.
const MAX_PENDING_CHARS = 8 * 1024 * 1024
const PENDING_KEY = /"apiKey"\s*(?::\s*)?$/

/** One decoder per pipe. Only combine stdout and stderr after masking. */
export class OutputLines {
  private readonly decoder = new StringDecoder('utf8')
  private pending = ''
  private skipping = false

  constructor(private readonly redact: (text: string) => string) {}

  get hasPending(): boolean {
    return this.pending.length > 0
  }

  append(data: Buffer): string {
    let text = this.decoder.write(data)
    if (this.skipping) {
      const newline = text.indexOf('\n')
      if (newline < 0) return ''
      this.skipping = false
      text = text.slice(newline + 1)
    }
    const end = text.lastIndexOf('\n') + 1
    let ready = ''
    if (end) {
      // Decode and strip control sequences after joining fragments. A pretty
      // printed JSON field may still be waiting for its colon or quoted value.
      const complete = stripVTControlCharacters(this.pending + text.slice(0, end))
      const key = PENDING_KEY.exec(complete)
      const boundary = key ? complete.lastIndexOf('\n', key.index) + 1 : complete.length
      ready = maskShellOutput(complete.slice(0, boundary), this.redact)
      this.pending = complete.slice(boundary)
    }
    this.pending += text.slice(end)
    if (this.pending.length > MAX_PENDING_CHARS) ready += this.skipIncompleteLine()
    return ready
  }

  /** The foreground capture cap left a gap. Never join text across it. */
  skipIncompleteLine(): string {
    this.pending = ''
    this.skipping = true
    return '[Output omitted: incomplete line]\n'
  }

  end(): string {
    const last = this.pending + this.decoder.end()
    this.pending = ''
    return this.skipping ? '' : maskShellOutput(stripVTControlCharacters(last), this.redact)
  }
}
