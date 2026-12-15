/** Offsets are into the original LF-normalized, redacted view, never a search key. */
export interface EditLocation {
  start: number
  end: number
  method: 'exact' | 'quotes' | 'trailing-spaces'
}

export interface StringEdit {
  oldString: string
  newString: string
  replaceAll?: boolean
}

function literalLocations(text: string, search: string, method: EditLocation['method']): EditLocation[] {
  const found: EditLocation[] = []
  for (let start = text.indexOf(search); start !== -1; start = text.indexOf(search, start + search.length)) {
    found.push({ start, end: start + search.length, method })
  }
  return found
}

export function locateEdit(filePath: string, text: string, edit: StringEdit): EditLocation[] {
  const search = edit.oldString
  if (!search) return []
  const exact = literalLocations(text, search, 'exact')
  if (exact.length) return exact

  // These four quote substitutions preserve UTF-16 offsets. Never combine
  // this fallback with whitespace changes.
  const normalized = normalizeQuotes(text)
  const key = normalizeQuotes(search)
  if (normalized !== text || key !== search) {
    const quotes = literalLocations(normalized, key, 'quotes')
    if (quotes.length) return quotes
  }
  if (edit.replaceAll || !/\.txt$/i.test(filePath)) return []
  return wholeLinesIgnoringTrailingSpaces(text, search)
}

function wholeLinesIgnoringTrailingSpaces(text: string, search: string): EditLocation[] {
  // Plain prose only. Never infer indentation, numbered columns, blank lines,
  // tabular fields, line continuations or non-ASCII whitespace.
  if (/[^\S \n]/u.test(text) || /[^\S \n]/u.test(search)) return []
  const terminated = search.endsWith('\n')
  const wanted = (terminated ? search.slice(0, -1) : search).split('\n')
  const keys = wanted.map(line => line.trimEnd())
  if (keys.some(line => !line || /^ *\d/.test(line) || line.endsWith('\\'))) return []
  const lines = text.split('\n')
  const matches: EditLocation[] = []
  let start = 0
  // Bound work for repeated prefixes. Exhaustion is NOT proof of uniqueness.
  let budget = 4 * (text.length + search.length)
  for (let i = 0; i + keys.length <= lines.length; i++) {
    let end = start
    for (let k = 0; k < keys.length; k++) {
      const line = lines[i + k]!
      budget -= line.length + 1
      if (budget < 0) return []
      if (line.trimEnd() !== keys[k]) break
      end += line.length + 1
      if (k === keys.length - 1 && (!terminated || end <= text.length)) {
        matches.push({ start, end: terminated ? end : end - 1, method: 'trailing-spaces' })
      }
    }
    start += lines[i]!.length + 1
  }
  return matches
}

export function replacement(text: string, location: EditLocation, edit: StringEdit): string {
  return location.method === 'quotes'
    ? preserveQuoteStyle(edit.oldString, text.slice(location.start, location.end), edit.newString)
    : edit.newString
}

export function spliceEdit(text: string, location: EditLocation, value: string): string {
  return text.slice(0, location.start) + value + text.slice(location.end)
}

const LEFT_SINGLE = '‘'   // '
const RIGHT_SINGLE = '’'  // '
const LEFT_DOUBLE = '“'   // "
const RIGHT_DOUBLE = '”'  // "

function normalizeQuotes(s: string): string {
  return s
    .replaceAll(LEFT_SINGLE, "'")
    .replaceAll(RIGHT_SINGLE, "'")
    .replaceAll(LEFT_DOUBLE, '"')
    .replaceAll(RIGHT_DOUBLE, '"')
}

function isOpeningContext(chars: string[], index: number): boolean {
  if (index === 0) return true
  const prev = chars[index - 1]
  return prev === ' ' || prev === '\t' || prev === '\n' || prev === '\r' ||
    prev === '(' || prev === '[' || prev === '{' || prev === '—' || prev === '–'
}

function applyCurlyDoubleQuotes(s: string): string {
  const chars = [...s]
  let open = true
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '"') {
      chars[i] = open ? LEFT_DOUBLE : RIGHT_DOUBLE
      open = !open
    }
  }
  return chars.join('')
}

function applyCurlySingleQuotes(s: string): string {
  const chars = [...s]
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "'") {
      // Apostrophe between two letters → right single (contraction like don't)
      const prev = i > 0 ? chars[i - 1] : ''
      const next = i < chars.length - 1 ? chars[i + 1] : ''
      const isContraction = /\p{L}/u.test(prev) && /\p{L}/u.test(next)
      chars[i] = isContraction ? RIGHT_SINGLE : (isOpeningContext(chars, i) ? LEFT_SINGLE : RIGHT_SINGLE)
    }
  }
  return chars.join('')
}

/**
 * When oldString was matched via quote normalization, convert straight quotes
 * in newString back to the curly style found in the file.
 */
function preserveQuoteStyle(oldString: string, actualOldString: string, newString: string): string {
  if (oldString === actualOldString) return newString
  const hasDouble = actualOldString.includes(LEFT_DOUBLE) || actualOldString.includes(RIGHT_DOUBLE)
  const hasSingle = actualOldString.includes(LEFT_SINGLE) || actualOldString.includes(RIGHT_SINGLE)
  if (!hasDouble && !hasSingle) return newString
  let result = newString
  if (hasDouble) result = applyCurlyDoubleQuotes(result)
  if (hasSingle) result = applyCurlySingleQuotes(result)
  return result
}
