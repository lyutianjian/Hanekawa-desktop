import type { ToolCall } from '../../harness/types.js'

// Only parse the final wire value. Never pass SyntaxError.message through:
// engines include fragments of (potentially sensitive) arguments in it.
export function parseToolArguments(raw: string): Pick<ToolCall, 'input' | 'inputError'> {
  try {
    return { input: JSON.parse(raw) }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { input: {}, inputError: 'invalid_json' }
  }
}
