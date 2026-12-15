import { stripVTControlCharacters } from 'node:util'

const MAX_CHARS = 4_000
const MAX_LINES = 40
const MAX_SECTIONS = 12

/** UTF-16 budgets match JS string length, but a boundary must not split a surrogate pair. */
export function prefix(text: string, end: number): string {
  if (end <= 0) return ''
  return text.slice(0, /[\uDC00-\uDFFF]/.test(text.charAt(end)) ? end - 1 : end)
}

function suffix(text: string, length: number): string {
  const start = text.length - length
  return text.slice(/[\uDC00-\uDFFF]/.test(text.charAt(start)) ? start + 1 : start)
}

export function applyToolResultBudget(content: string, limit?: number): string {
  if (limit === undefined || content.length <= limit) return content
  if (limit <= 0) return ''
  const notice = `\n\n[Tool result truncated: exceeded ${limit} chars; original ${content.length} chars]\n\n`
  const marker = notice.length + 2 <= limit ? notice : '…'
  const available = limit - marker.length
  const head = Math.floor(available / 2)
  return prefix(content, head) + marker + suffix(content, available - head)
}

/** Keep exact source coordinates even when an unstructured log is one long line. */
export function outputPreview(content: string, command: boolean): string {
  if (command) {
    const summary = commandSummary(stripVTControlCharacters(content))
    if (summary) return summary
  }
  const marker = (first: number, last: number) => `\n[omitted characters ${first}–${last}]\n`
  const available = MAX_CHARS - marker(content.length, content.length).length
  const split = Math.floor(available * (command ? 0.4 : 0.5))
  const head = prefix(content, split).split('\n').slice(0, MAX_LINES / 2).join('\n')
  const tail = suffix(content, Math.min(content.length, available - split)).split('\n').slice(-MAX_LINES / 2).join('\n')
  if (head.length + tail.length >= content.length) return content
  return head + marker(head.length + 1, content.length - tail.length) + tail
}

function excerpts(title: string, sections: string[]): string {
  const notice = '[Selected excerpts, other output omitted]'
  const available = MAX_CHARS - title.length - notice.length - sections.length - 1
  const width = Math.floor(available / Math.max(1, sections.length))
  const body = sections.map(section => section.length > width ? prefix(section, width - 1) + '…' : section)
  return [title, ...body, notice].join('\n')
}

const TEST_COUNT = /^(?:ℹ|#)\s+(pass|fail|skipped)\s+(\d+)\s*$/
const TEST_FAILURE = /^(?:not ok \d+\b|✖ (?!failing tests:)|\s*FAIL\s+\S|FAILED \S+::|--- FAIL: | ❯ .+ \(\d+ tests? \| \d+ failed\))/
const RUST_FAILURE = /^(?:error(?:\[E\d+\])?: |thread .+ panicked at )/
const DIAGNOSTIC = /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*[-:]\s*((?:error|warning) TS\d+: .+)/
const BUILD = /^(?:✓ built in |webpack .+ compiled |Build (?:failed|succeeded)\b|error during build:|✘ \[ERROR\]|ERROR in |(?:npm error|Error):? )/i

function failureDetails(text: string, start: number): string {
  const details = []
  for (const line of prefix(text.slice(start, start + MAX_CHARS + 1), MAX_CHARS).split(/\r?\n/, 32)) {
    if (/^(?:ok |not ok |✔|✖|ℹ|# Subtest:|FAIL |PASS )/.test(line)) break
    if (/^\s+\S|Error\b|:\d+:\d+|^E\s+|^assertion /.test(line)) details.push(prefix(line.trim(), 300))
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
    const line = prefix(text.slice(start, end), MAX_CHARS).trimEnd()
    start = end + 1
    number++
    if (!line) continue

    const count = TEST_COUNT.exec(line)
    if (count) {
      counts.set(count[1]!, Number(count[2]))
    } else if (failures.length < MAX_SECTIONS && (TEST_FAILURE.test(line) || RUST_FAILURE.test(line))) {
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
      const context = prefix(text.slice(start, start + MAX_CHARS + 1), MAX_CHARS).split(/\r?\n/, 2).join('\n')
      builds.push(`L${number} ${line}\n${context}`)
    }
  }

  if (counts.size === 3 && (failures.length || counts.get('fail') === 0)) {
    return excerpts(`Tests: pass ${counts.get('pass')}, fail ${counts.get('fail')}, skipped ${counts.get('skipped')}`, failures)
  }
  if (failures.length) return excerpts('Failure excerpts', failures)
  if (diagnostics.size) return excerpts('TypeScript diagnostics', [...diagnostics.values()])
  if (diffs.length) return excerpts('Git diff files and hunks', diffs)
  if (builds.length) return excerpts('Build / error excerpts', builds)
  return undefined
}
