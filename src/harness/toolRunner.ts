import { randomUUID } from 'node:crypto'
import { isDeferredTool, TOOL_SEARCH_TOOL_NAME, toolSearchMatches } from '../utils/toolSearch.js'
import { getToolResultSpillDir } from '../utils/paths.js'
import { applyToolResultBudget } from './outputPreview.js'
import { buildOversizeReplacement } from './toolResultTrimState.js'
import { PermissionGate } from './permissions.js'
import { mergeHooks, runLifecycleHooks, runPreToolUseHooks } from './hooks.js'
import { validateToolInput, type ToolValidationError } from './toolValidation.js'
import { normalizeToolInput } from '../tools/inputAliases.js'
import { describeToolError } from '../tools/fsErrors.js'
import { countTextTokens } from '../prompts/budget.js'
import { wrapInSystemReminder } from '../utils/systemReminder.js'
import { redactApiKeyFields, redactOutput } from '../config/apiKeys.js'
import type { ImageAttachmentRef } from '../media/types.js'
import type { ToolHooks } from './hooks.js'
import type { SessionRecord, TaskDisplayCounts, TaskDisplayItem, TaskDisplaySnapshot, TaskItem, Tool, ToolCall, ToolContext, ToolErrorCode, ToolProgressEvent, ToolResult, ToolResultDisplay, ToolResultMetadata, ToolResultRecord, ToolUseRecord } from './types.js'

export interface ToolRunEvents {
  onRecord(record: SessionRecord): Promise<void>
  onProgress?(event: ToolProgressEvent): Promise<void> | void
}

type ToolRunRecordListener = (record: SessionRecord) => void

export interface ToolRunOptions {
  modelOrder?: ToolUseRecord['modelOrder']
  checkBatchTarget?: () => Promise<boolean>
  onTextRead?: (record: ToolResultRecord, result: ToolResult) => void
  hooks?: ToolHooks
}

export class ToolRunner {
  private readonly recordListeners = new Set<ToolRunRecordListener>()

  constructor(
    private readonly tools: Tool[],
    private readonly permissionGate: PermissionGate,
    private readonly events: ToolRunEvents,
    private readonly hooks: ToolHooks = {},
    private readonly redact: (text: string) => string = redactApiKeyFields,
  ) {}

  addRecordListener(listener: ToolRunRecordListener): () => void {
    this.recordListeners.add(listener)
    return () => {
      this.recordListeners.delete(listener)
    }
  }

  /**
   * Create a sibling ToolRunner that shares tools, permission gate, and hooks
   * but routes records and progress events to a different sink. The returned
   * runner has its own (empty) record-listener set, so any in-process listeners
   * registered on the original (e.g. AgentLoop's records cache invalidator) are
   * not invoked for forked runs. Use this when running a tool in isolation,
   * such as a diagnostic call that must not pollute the main session's record
   * stream or in-memory caches.
   */
  fork(events: ToolRunEvents): ToolRunner {
    return new ToolRunner(this.tools, this.permissionGate, events, this.hooks, this.redact)
  }

  hasToolHooks(extra?: ToolHooks): boolean {
    return [this.hooks, extra].some(hooks => !!(hooks?.preToolUse?.length || hooks?.postToolUse?.length ||
      hooks?.subagentStart?.length || hooks?.subagentStop?.length))
  }

  canBatchFileAccess(tool: Tool, call: ToolCall): boolean {
    return this.permissionGate.canBatchFileAccess(tool, call.input)
  }

  isReadonlyCall(tool: Tool, call: ToolCall): boolean {
    return this.permissionGate.riskLevel(tool, call.input) === 'readonly'
  }

  // Resolve against the loop's restricted view before classifying. The closure
  // keeps scheduling and execution on one input without a public "skip validation" flag.
  prepareModelCall(raw: ToolCall, available: readonly Tool[]) {
    const tool = available.find(candidate => candidate.name === raw.name)
    const call = tool ? canonicalCall(tool, raw) : raw
    return {
      call,
      tool: call.inputError ? undefined : tool,
      run: async (context: ToolContext, signal?: AbortSignal, turnId?: string, options?: ToolRunOptions) => {
        if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
        // MCP registrations can change while earlier calls run. Never dispatch
        // a different implementation under an old classification.
        const registered = this.tools.find(candidate => candidate.name === call.name)
        if (!tool || registered !== tool || !available.includes(tool)) {
          return this.rejectUnavailable(call, available, registered, turnId, options?.modelOrder)
        }
        return this.runCanonical(tool, call, context, signal, turnId, options)
      },
    }
  }

  private async rejectUnavailable(
    call: ToolCall,
    available: readonly Tool[],
    registered?: Tool,
    turnId?: string,
    modelOrder?: ToolUseRecord['modelOrder'],
  ): Promise<ToolResultRecord> {
    // No authorized implementation: record the pair without invoking any tool hooks.
    await this.emitRecord({
      type: 'tool_use', id: call.id, tool: call.name, input: call.inputError ? {} : call.input,
      riskLevel: registered?.riskLevel ?? 'confirm', ...(turnId ? { turnId } : {}),
      ...(modelOrder ? { modelOrder } : {}),
      createdAt: new Date().toISOString(),
    })
    const reason = registered ? 'Tool not allowed for this run.' : 'Unknown tool.'
    const suggestions = available.filter(tool => tool.name !== call.name && this.tools.includes(tool))
      .slice(0, 5).map(tool => {
        const keys = tool.apiInputSchema?.properties
          ? Object.keys(tool.apiInputSchema.properties).slice(0, 8)
          : acceptedParameterNames(tool).slice(0, 8)
        return keys.length ? `${tool.name}(${keys.join(', ')})` : tool.name
      })
    const hint = suggestions.length ? ` Available tools include: ${suggestions.join('; ')}.` : ''
    const result = this.result(call, call.name, false, reason + hint,
      registered ? 'permission_denied' : 'invalid_input', undefined, turnId)
    await this.emitRecord(result)
    return result
  }

  async run(call: ToolCall, context: ToolContext, signal?: AbortSignal, turnId?: string, options?: ToolRunOptions): Promise<ToolResultRecord> {
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }

    const tool = this.tools.find((candidate) => candidate.name === call.name)
    if (!tool) throw new Error(`Unknown tool: ${call.name}`)
    return this.runCanonical(tool, canonicalCall(tool, call), context, signal, turnId, options)
  }

  private async runCanonical(tool: Tool, call: ToolCall, context: ToolContext, signal?: AbortSignal, turnId?: string, options?: ToolRunOptions): Promise<ToolResultRecord> {
    const activeHooks = mergeHooks(this.hooks, options?.hooks)
    const toolUse: ToolUseRecord = {
      id: call.id,
      type: 'tool_use',
      ...(options?.modelOrder ? { modelOrder: options.modelOrder } : {}),
      tool: tool.name,
      input: call.input,
      riskLevel: tool.riskLevel,
      ...(turnId ? { turnId } : {}),
      createdAt: new Date().toISOString(),
    }
    await this.emitRecord(toolUse)
    let progressStarted = false
    let recordFailed = false
    let resultStarted = false
    let approvalRecorded = false
    const recordForRun = async (record: SessionRecord): Promise<void> => {
      try { await this.emitRecord(record) }
      catch (error) { recordFailed = true; throw error }
    }
    const recordApproval = (approved: boolean) => recordForRun({
      ...this.permissionGate.createApprovalRecord(tool, call.input, approved, turnId),
      toolUseId: call.id,
    })
    const stillRegistered = () => this.tools.find(candidate => candidate.name === call.name) === tool
    const settleResult = async (record: ToolResultRecord): Promise<void> => {
      // Only resolved calls reach this point. rejectUnavailable can also emit
      // invalid_input but must never teach the model a future registration.
      if (!executionContext.abortSignal?.aborted && isDeferredTool(tool) && stillRegistered()
          && (record.ok || record.errorCode === 'invalid_input')) {
        record.discoveredTools = [tool.name]
      }
      resultStarted = true
      await this.emitToolResultAndPostHooks(record, tool, call.input, executionContext, signal, activeHooks)
    }

    let acknowledgeResult: (() => void) | undefined
    const executionContext: ToolContext = {
      ...context,
      redactToolOutput: this.redact,
      abortSignal: signal ?? context.abortSignal,
      appendRecord: recordForRun,
      afterResultRecorded: acknowledge => { acknowledgeResult = acknowledge },
      appendMetric: context.appendMetric,
      currentToolUseId: call.id,
      currentTurnId: turnId,
      getPermissionMode: () => this.permissionGate.getMode(),
      setPermissionMode: (mode) => this.permissionGate.setMode(mode),
      exitPlanMode: () => this.permissionGate.exitPlanMode(),
    }

    try {
      await this.emitProgress({ call, phase: 'started' })
      progressStarted = true

      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }

      if (call.inputError) {
        const record = this.result(call, tool.name, false, 'Invalid JSON in tool arguments. Send a complete JSON object.', 'invalid_input', undefined, turnId)
        await settleResult(record)
        return record
      }

      const validation = validateToolInput(tool, call.input)
      if (!validation.ok) {
        const record = this.result(
          call,
          tool.name,
          false,
          formatValidationFailure(tool, validation.errors),
          'invalid_input',
          validation.errors,
          turnId,
          tool.maxResultSizeChars,
        )
        await settleResult(record)
        return record
      }

      const decision = await this.permissionGate.approveDetailed(tool, call.input, call.id, signal)
      const approved = decision.approved
      // Bind the call to the target resolved at classification time, so neither
      // the approval await nor a pre-tool hook can re-point it.
      if (decision.bashDirectory) executionContext.approvedBashDirectory = decision.bashDirectory
      if (decision.writeTarget !== undefined) {
        executionContext.approvedWriteTarget = decision.writeTarget
      }
      await recordApproval(approved)
      approvalRecorded = true
      if (!approved && !signal?.aborted) {
        // A denial the user never saw must not claim they made it, or the model
        // retries the same call believing a human rejected it.
        const reason = decision.denialReason ?? `User denied permission for ${tool.name}.`
        const denied = this.result(call, tool.name, false, reason, 'permission_denied', undefined, turnId, tool.maxResultSizeChars)
        await settleResult(denied)
        return denied
      }

      // Check abort signal after permission approval — user may have cancelled
      // while the permission dialog was open.
      if (signal?.aborted) {
        const aborted = this.result(call, tool.name, false, abortedToolResultContent(signal), 'aborted', undefined, turnId, tool.maxResultSizeChars)
        await settleResult(aborted)
        return aborted
      }

      const preToolHooks = await runPreToolUseHooks(activeHooks?.preToolUse, tool, call.input, executionContext, signal)
      syncMutableToolContext(context, executionContext)
      if (!preToolHooks.ok) {
        const blocked = this.result(
          call,
          tool.name,
          false,
          preToolHooks.content ?? `Pre-tool hook blocked ${tool.name}.`,
          'precondition_failed',
          preToolHooks.details,
          turnId,
          tool.maxResultSizeChars,
        )
        await settleResult(blocked)
        return blocked
      }

      // A path may have changed while we were recording or waiting for approval.
      // A stale plan is not permission to race a sibling. Keep the tool's own
      // freshness, backup and authorized-target checks as the last line of defence.
      const targetChanged = options?.checkBatchTarget && !await options.checkBatchTarget()
      if (targetChanged && !signal?.aborted) {
        const stale = this.result(call, tool.name, false, 'File changed during scheduling. Read it again before retrying.',
          'precondition_failed', undefined, turnId, tool.maxResultSizeChars)
        await settleResult(stale)
        return stale
      }

      // Check abort signal again after pre-tool hooks.
      if (signal?.aborted) {
        const aborted = this.result(call, tool.name, false, abortedToolResultContent(signal), 'aborted', undefined, turnId, tool.maxResultSizeChars)
        await settleResult(aborted)
        return aborted
      }

      // Approval, hooks and batch guards all yield to catalog refreshes.
      // The original approval cannot authorize a replaced or removed wrapper.
      if (!stillRegistered()) {
        const stale = this.result(call, tool.name, false, 'Tool registration changed. Check available tools before retrying.',
          'precondition_failed', undefined, turnId, tool.maxResultSizeChars)
        await settleResult(stale)
        return stale
      }

      try {
        // A Skill's filtered array is a snapshot. An earlier call or approval
        // wait may have let MCP remove or replace an entry before this search.
        if (tool.name === TOOL_SEARCH_TOOL_NAME && executionContext._allTools) {
          const registered = new Set(this.tools)
          executionContext._allTools = executionContext._allTools.filter(candidate => registered.has(candidate))
        }
        const raw = await tool.execute(call.input, executionContext)
        const result = redactOutput(raw, this.redact)
        syncMutableToolContext(context, executionContext)
        // Keep only the preview in the transcript. Spill the redacted output
        // before the tool's character cap, without mixing in gate reminders.
        const preview = shouldSpill(tool, result.content)
        const output = preview
          ? buildOversizeReplacement(
              { ...result, tool: tool.name },
              getToolResultSpillDir(context.projectDir ?? context.cwd, context.sessionId),
              { partial: result.metadata?.outputTruncated, isMcp: tool.isMcp },
            )
          : result.content
        const content = decision.reminder ? `${output}\n\n${wrapInSystemReminder(decision.reminder)}` : output
        // MCP adapters may mirror the entire payload in display or protocol metadata.
        const omitCopies = preview && tool.isMcp
        const record = this.result(call, tool.name, result.ok, content, result.errorCode,
          omitCopies ? undefined : result.errorDetails, turnId, tool.maxResultSizeChars,
          omitCopies ? undefined : result.metadata?.display, result.images)
        if (preview) record.outputPreview = true
        if (tool.name === TOOL_SEARCH_TOOL_NAME && result.ok) {
          // Explicitly empty on late cancellation: do not recover matches from
          // replay text as if this were an older record without metadata.
          record.discoveredTools = executionContext.abortSignal?.aborted ? [] : toolSearchMatches(result.content)
        }
        // Map tool result to API format (e.g. tool_reference blocks for ToolSearch)
        if (!preview && tool.mapToolResultToToolResultBlockParam) {
          try {
            const block = tool.mapToolResultToToolResultBlockParam(result, call.id, executionContext)
            record.apiResultBlock = {
              ...block,
              content: typeof block.content === 'string' ? this.redact(block.content) : block.content?.map((item) =>
                item.type === 'text' ? { ...item, text: this.redact(item.text) } : item),
            }
          } catch {
            // Mapping is best-effort; fall back to plain-text content
          }
        }
        await settleResult(record)
        if (tool.name === 'Read' && record.ok && !preview && !record.apiResultBlock &&
            !record.images && record.content === raw.content && !executionContext.abortSignal?.aborted) {
          options?.onTextRead?.(record, raw)
        }
        if (record.ok && !preview && record.content === content && !executionContext.abortSignal?.aborted) acknowledgeResult?.()
        if (!omitCopies) await this.emitAssistantMessageFromMetadata(result.metadata, turnId, options?.modelOrder)
        return record
      } catch (error) {
        if (resultStarted || recordFailed) throw error
        syncMutableToolContext(context, executionContext)
        const errorCode = error instanceof Error && error.name === 'AbortError' ? 'aborted' : 'execution_failed'
        const content = errorCode === 'aborted'
          ? abortedToolResultContent(signal, error)
          : describeToolError(tool.name, error, executionContext.cwd)
        const record = this.result(call, tool.name, false, content, errorCode, undefined, turnId, tool.maxResultSizeChars)
        await settleResult(record)
        return record
      }
    } catch (error) {
      if (resultStarted || recordFailed) throw error
      syncMutableToolContext(context, executionContext)
      if (!approvalRecorded) {
        await recordApproval(false)
      }
      const aborted = signal?.aborted || isAbortError(error)
      const record = this.result(call, tool.name, false,
        aborted ? abortedToolResultContent(signal, error) : describeToolError(tool.name, error, executionContext.cwd),
        aborted ? 'aborted' : 'execution_failed', undefined, turnId, tool.maxResultSizeChars)
      await settleResult(record)
      return record
    } finally {
      if (progressStarted) {
        await this.emitProgress({ call, phase: 'finished' })
      }
    }
  }

  private async emitRecord(record: SessionRecord): Promise<void> {
    // IDs, tool names and opaque provider replay blocks are protocol data.
    // Only redact the output fields, never rewrite the record's identity.
    if ('content' in record) record.content = redactOutput(record.content, this.redact)
    if ('summary' in record && typeof record.summary === 'string') record.summary = this.redact(record.summary)
    await this.events.onRecord(record)
    for (const listener of this.recordListeners) {
      listener(record)
    }
  }

  private async emitProgress(event: ToolProgressEvent): Promise<void> {
    try {
      await this.events.onProgress?.(event)
    } catch (error) {
      // Progress updates are UI-only; tool execution and persistence own truth.
      if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
        console.error('[hanekawa][toolRunner] emitProgress error:', error)
      }
    }
  }

  private async emitToolResultAndPostHooks(
    record: ToolResultRecord,
    tool: Tool,
    input: unknown,
    context: ToolContext,
    signal?: AbortSignal,
    hooks?: ToolHooks,
  ): Promise<void> {
    await this.emitRecord(record)
    const result = await runLifecycleHooks(
      hooks?.postToolUse,
      'postToolUse',
      {
        tool: tool.name,
        riskLevel: tool.riskLevel,
        input,
        result: {
          ok: record.ok,
          content: record.content,
          errorCode: record.errorCode,
          errorDetails: record.errorDetails,
          // Attachment metadata only (design §13): refs' facts, never bytes.
          ...(record.images && record.images.length > 0
            ? {
                images: record.images.map(({ id, name, mimeType, width, height, byteLength }) => ({
                  id, name, mimeType, width, height, byteLength,
                })),
              }
            : {}),
        },
        toolUseId: record.toolUseId,
      },
      context,
      signal,
      tool.name,
    )
    await this.emitPostToolUseHookMessage(tool.name, result, record.turnId)
  }

  private async emitPostToolUseHookMessage(
    toolName: string,
    result: Awaited<ReturnType<typeof runLifecycleHooks>>,
    turnId?: string,
  ): Promise<void> {
    const blocks: string[] = []
    if (result.stdout.trim()) blocks.push(result.stdout.trim())
    if (result.failures.length > 0) blocks.push(`Hook failures:\n${result.failures.join('\n')}`)
    if (result.blockingErrors.length > 0) blocks.push(`Hook blocking errors:\n${result.blockingErrors.join('\n')}`)
    if (blocks.length === 0) return

    await this.emitRecord({
      id: randomUUID(),
      type: 'message',
      role: 'user',
      content: wrapInSystemReminder(`postToolUse hook output for ${toolName}:\n${blocks.join('\n\n')}`),
      ...(turnId ? { turnId } : {}),
      createdAt: new Date().toISOString(),
    })
  }

  private result(
    call: ToolCall,
    tool: string,
    ok: boolean,
    content: string,
    errorCode?: ToolErrorCode,
    errorDetails?: unknown,
    turnId?: string,
    maxResultSizeChars?: number,
    display?: ToolResultDisplay,
    images?: ImageAttachmentRef[],
  ): ToolResultRecord {
    const boundedContent = applyToolResultBudget(this.redact(content), maxResultSizeChars)
    const boundedDisplay = normalizeToolResultDisplay(redactOutput(display, this.redact))
    return {
      id: randomUUID(),
      type: 'tool_result',
      toolUseId: call.id,
      tool,
      ok,
      content: boundedContent,
      ...(boundedDisplay ? { display: boundedDisplay } : {}),
      _tokens: countTextTokens(`${tool}\n${boundedContent}`),
      ...(errorCode ? { errorCode } : {}),
      ...(errorDetails !== undefined ? { errorDetails: redactOutput(errorDetails, this.redact) } : {}),
      ...(turnId ? { turnId } : {}),
      ...(images !== undefined && images.length > 0 ? { images } : {}),
      createdAt: new Date().toISOString(),
    }
  }

  private async emitAssistantMessageFromMetadata(
    metadata: ToolResultMetadata | undefined,
    turnId?: string,
    modelOrder?: ToolUseRecord['modelOrder'],
  ): Promise<void> {
    const content = metadata?.assistantMessageContent
    if (typeof content === 'string' && content.trim().length > 0) {
      await this.emitRecord({
        id: randomUUID(),
        type: 'message',
        role: 'assistant',
        ...(modelOrder ? { modelOrder } : {}),
        content,
        ...(turnId ? { turnId } : {}),
        createdAt: new Date().toISOString(),
      })
    }

    const subagentSummary = formatSubagentSummary(metadata?.subagent)
    if (!subagentSummary) return
    await this.emitRecord({
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      ...(modelOrder ? { modelOrder } : {}),
      content: subagentSummary,
      ...(turnId ? { turnId } : {}),
      createdAt: new Date().toISOString(),
    })
  }
}

function abortedToolResultContent(signal: AbortSignal | undefined, error?: unknown): string {
  if (signal?.reason === 'user-cancel') return 'Interrupted by user'
  return error instanceof Error ? error.message : 'The operation was aborted.'
}

function normalizeToolResultDisplay(display: ToolResultDisplay | undefined): ToolResultDisplay | undefined {
  if (!display) return undefined
  const summary = display.summary.trim()
  if (!summary) return undefined
  const headerSuffix = display.headerSuffix?.trim()
  const detail = display.detail?.trim()
  const taskSnapshot = normalizeTaskDisplaySnapshot(display.taskSnapshot)
  const { answers, computerDiagnostics } = display
  return {
    summary,
    ...(headerSuffix ? { headerSuffix } : {}),
    ...(detail ? { detail } : {}),
    ...(taskSnapshot ? { taskSnapshot } : {}),
    ...(computerDiagnostics ? { computerDiagnostics } : {}),
    ...(answers ? { answers } : {}),
  }
}

const MAX_TASK_DISPLAY_ITEMS = 50
const MAX_TASK_DISPLAY_TEXT_CHARS = 500

function normalizeTaskDisplaySnapshot(snapshot: TaskDisplaySnapshot | undefined): TaskDisplaySnapshot | undefined {
  if (!snapshot || !Array.isArray(snapshot.tasks)) return undefined
  const tasks = snapshot.tasks
    .slice(0, MAX_TASK_DISPLAY_ITEMS)
    .map(normalizeTaskDisplayItem)
    .filter((task): task is TaskDisplayItem => Boolean(task))
  if (tasks.length === 0) return undefined
  const activeTaskId = typeof snapshot.activeTaskId === 'string' && tasks.some((task) => task.id === snapshot.activeTaskId)
    ? snapshot.activeTaskId
    : undefined
  return {
    tasks,
    counts: normalizeTaskDisplayCounts(snapshot.counts, tasks),
    ...(activeTaskId ? { activeTaskId } : {}),
  }
}

function normalizeTaskDisplayItem(item: TaskDisplayItem): TaskDisplayItem | undefined {
  if (!isRecord(item)) return undefined
  const id = trimDisplayString(item.id)
  const subject = trimDisplayString(item.subject)
  const description = trimDisplayString(item.description)
  if (!id || !subject) return undefined
  const status = normalizeTaskStatus(item.status)
  if (!status) return undefined
  const activeForm = trimDisplayString(item.activeForm)
  const owner = trimDisplayString(item.owner)
  return {
    id,
    status,
    subject,
    description: description ?? subject,
    ...(activeForm ? { activeForm } : {}),
    ...(owner ? { owner } : {}),
    blocks: normalizeIdList(item.blocks),
    blockedBy: normalizeIdList(item.blockedBy),
  }
}

function normalizeTaskDisplayCounts(counts: TaskDisplayCounts | undefined, tasks: readonly TaskDisplayItem[]): TaskDisplayCounts {
  if (counts && isRecord(counts)) {
    return {
      total: normalizeCount(counts.total, tasks.length),
      remaining: normalizeCount(counts.remaining, tasks.filter((task) => task.status === 'pending' || task.status === 'in_progress').length),
      pending: normalizeCount(counts.pending, tasks.filter((task) => task.status === 'pending').length),
      inProgress: normalizeCount(counts.inProgress, tasks.filter((task) => task.status === 'in_progress').length),
      completed: normalizeCount(counts.completed, tasks.filter((task) => task.status === 'completed').length),
    }
  }
  return {
    total: tasks.length,
    remaining: tasks.filter((task) => task.status === 'pending' || task.status === 'in_progress').length,
    pending: tasks.filter((task) => task.status === 'pending').length,
    inProgress: tasks.filter((task) => task.status === 'in_progress').length,
    completed: tasks.filter((task) => task.status === 'completed').length,
  }
}

function normalizeTaskStatus(value: unknown): TaskItem['status'] | undefined {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'deleted'
    ? value
    : undefined
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => trimDisplayString(item))
    .filter((item): item is string => Boolean(item))
    .slice(0, MAX_TASK_DISPLAY_ITEMS)
}

function trimDisplayString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, MAX_TASK_DISPLAY_TEXT_CHARS)
}

/**
 * Reporting only the first issue meant a call with two wrong keys took two
 * turns to fix. Listing every issue plus the accepted parameter names lets the
 * model correct the whole call at once.
 */
function formatValidationFailure(tool: Tool, errors: ToolValidationError[]): string {
  const lines = errors.length > 0
    ? errors.map((error) => `- ${error.message}`)
    : ['- invalid input']
  const accepted = acceptedParameterNames(tool)
  const footer = accepted.length > 0 ? `\nAccepted parameters: ${accepted.join(', ')}.` : ''
  return `Tool input validation failed for ${tool.name}:\n${lines.join('\n')}${footer}`
}

function canonicalCall(tool: Tool, call: ToolCall): ToolCall {
  return { ...call, input: call.inputError ? {} : normalizeToolInput(tool.name, call.input) }
}

function acceptedParameterNames(tool: Tool): string[] {
  const shape = (tool.inputSchema as { _def?: { shape?: unknown } })._def?.shape
  const resolved = typeof shape === 'function' ? (shape as () => unknown)() : shape
  return isRecord(resolved) ? Object.keys(resolved) : []
}

function normalizeCount(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

function formatSubagentSummary(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (value.suppressContextSummary === true) return undefined
  const type = typeof value.type === 'string' ? value.type : undefined
  if (!type) return undefined

  const attributes: string[] = [`type="${escapeAttribute(type)}"`]
  const agentId = typeof value.agentId === 'string' ? value.agentId : undefined
  if (agentId) attributes.push(`agent_id="${escapeAttribute(agentId)}"`)

  const verdict = typeof value.verdict === 'string' ? value.verdict : undefined
  if (verdict) attributes.push(`verdict="${escapeAttribute(verdict)}"`)

  const stopReason = typeof value.stopReason === 'string' ? value.stopReason : undefined
  if (stopReason) attributes.push(`stop_reason="${escapeAttribute(stopReason)}"`)

  if (value.truncated === true) attributes.push('truncated="true"')

  const usage = isRecord(value.usage) ? value.usage : undefined
  const tokens = usage ? totalTokens(usage) : undefined
  if (tokens !== undefined) attributes.push(`tokens="${tokens}"`)

  const criticalFiles = Array.isArray(value.criticalFiles)
    ? value.criticalFiles.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  if (criticalFiles.length === 0) {
    return `<subagent-summary ${attributes.join(' ')} />`
  }

  const files = criticalFiles
    .map((file) => `  <critical-file>${escapeElementText(file)}</critical-file>`)
    .join('\n')
  return `<subagent-summary ${attributes.join(' ')}>\n${files}\n</subagent-summary>`
}

function totalTokens(usage: Record<string, unknown>): number | undefined {
  const fields = [
    numericUsageField(usage.inputTokens),
    numericUsageField(usage.cacheCreationInputTokens),
    numericUsageField(usage.cacheReadInputTokens),
    numericUsageField(usage.outputTokens),
  ]
  if (fields.every((field) => field === undefined)) return undefined
  return fields.reduce<number>((sum, field) => sum + (field ?? 0), 0)
}

function numericUsageField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeElementText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function syncMutableToolContext(target: ToolContext, source: ToolContext): void {
  target.readFileState = source.readFileState
  target.invokedSkills = source.invokedSkills
  target.taskState = source.taskState
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function shouldSpill(tool: Tool, content: string): boolean {
  if (tool.isMcp || tool.name === 'ReadSession') return content.length > 16_000
  return content.length > 12_000 && ['Bash', 'Grep', 'Glob'].includes(tool.name)
}
