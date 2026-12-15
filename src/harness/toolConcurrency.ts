import type { ToolRunner } from './toolRunner.js'

export const MAX_CONCURRENT_TOOL_CALLS = 10
export type PreparedCall = ReturnType<ToolRunner['prepareModelCall']>

/** Follow the registered implementation's contract, not the model's tool name. */
export function isConcurrentRead({ call, tool }: PreparedCall, runner: ToolRunner): boolean {
  if (!tool) return false
  try {
    if (tool.concurrentWhenReadonly) return runner.isReadonlyCall(tool, call)
    if (tool.isDestructive) return false
    if (tool.isConcurrencySafeInput) return tool.isConcurrencySafeInput(call.input) === true
    return tool.isConcurrencySafe === true && tool.isReadOnly === true
  } catch {
    // A classifier failure must not fail the turn or grant parallel access.
    return false
  }
}
