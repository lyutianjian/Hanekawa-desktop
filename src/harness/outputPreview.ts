import { stripVTControlCharacters } from 'node:util'

const MAX_CHARS = 4_000
const MAX_LINES = 40
const MAX_SECTIONS = 12

/** Keep exact source coordinates even when an unstructured log is one long line. */
export function outputPreview(content: string, command: boolean): string {
  if (command) {
    const summary = commandSummary(stripVTControlCharacters(content))
    if (summary) return summary
  }
  const half = MAX_CHARS / 2
  const head = content.slice(0, half).split('\n').slice(0, MAX_LINES / 2).join('\n')
  const tail = content.slice(-half).split('\n').slice(-MAX_LINES / 2).join('\n')
  if (head.length + tail.length >= content.length) return content
  return [head, `[omitted characters ${head.length + 1}–${content.length - tail.length}]`, tail].join('\n')
}

function excerpts(title: string, sections: string[]): string {
  const width = Math.floor((MAX_CHARS - title.length) / Math.max(1, sections.length))
  const body = sections.map(section => section.length > width ? section.slice(0, width) + '…' : section)
  return [title, ...body, '[Selected excerpts, other output omitted]'].join('\n')
}

const TEST_COUNT = /^(?:ℹ|#)\s+(pass|fail|skipped)\s+(\d+)\s*$/
const FAILURE = /^(?:not ok \d+\b|✖ (?!failing tests:)|FAIL\s+\S)/
const DIAGNOSTIC = /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*[-:]\s*((?:error|warning) TS\d+: .+)/
const BUILD = /^(?:✓ built in |webpack .+ compiled |Build (?:failed|succeeded)\b|error during build:|✘ \[ERROR\]|ERROR in |(?:npm error|Error):? )/i

function failureDetails(text: string, start: number): string {
  const details = []
  for (const line of text.slice(start, start + MAX_CHARS).split(/\r?\n/, 32)) {
    if (/^(?:ok |not ok |✔|✖|ℹ|# Subtest:|FAIL |PASS )/.test(line)) break
    if (/^\s+\S|Error\b|:\d+:\d+/.test(line)) details.push(line.trim().slice(0, 300))
  }
  return details.join('\n')
}

/** Scan once, bounding both retained sections and lookahead independently of log size. */
function commandSummary(text: string): string | undefined {
  const counts = new Map<string, number>()
  const failures: string[] = []
  const diagnostics = new Map<string, string>()
  const builds: string[] = []
  const diffs: string[] = []
  let currentDiff = -1
  let number = 0
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    const line = text.slice(start, Math.min(end, start + MAX_CHARS)).trimEnd()
    start = end + 1
    number++
    if (!line) continue

    const count = TEST_COUNT.exec(line)
    if (count) {
      counts.set(count[1]!, Number(count[2]))
    } else if (failures.length < MAX_SECTIONS && FAILURE.test(line)) {
      failures.push(`L${number} ${line}\n${failureDetails(text, start)}`)
    } else if (line.startsWith('diff --git ')) {
      currentDiff++
      if (currentDiff < MAX_SECTIONS) diffs.push(`L${number} ${line}`)
    } else if (line.startsWith('@@ ') && diffs[currentDiff]?.length < MAX_CHARS) {
      diffs[currentDiff] += `\nL${number} ${line}`
    } else if (line.includes(' TS')) {
      const match = DIAGNOSTIC.exec(line)
      if (!match) continue
      const [, file, row, column, prettyRow, prettyColumn, message] = match
      const group = diagnostics.get(file!)
      if (!group && diagnostics.size >= MAX_SECTIONS) continue
      if (group && group.length >= MAX_CHARS) continue
      diagnostics.set(file!, `${group ?? file}\n  L${number} ${row ?? prettyRow}:${column ?? prettyColumn} ${message}`)
    } else if (builds.length < MAX_SECTIONS && BUILD.test(line)) {
      const context = text.slice(start, start + MAX_CHARS).split(/\r?\n/, 2).join('\n')
      builds.push(`L${number} ${line}\n${context}`)
    }
  }

  if (counts.size === 3 && (failures.length || counts.get('fail') === 0)) {
    return excerpts(`Tests: pass ${counts.get('pass')}, fail ${counts.get('fail')}, skipped ${counts.get('skipped')}`, failures)
  }
  if (diagnostics.size) return excerpts('TypeScript diagnostics', [...diagnostics.values()])
  if (diffs.length) return excerpts('Git diff files and hunks', diffs)
  if (builds.length) return excerpts('Build / error excerpts', builds)
  return undefined
}
