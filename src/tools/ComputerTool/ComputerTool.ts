import type { Tool, ToolContext, ToolResult } from '../../harness/types.js'
import { validateComputerInput } from './validate.js'
import type { ComputerAppCandidate, ComputerAppTarget, ComputerHost, ComputerRequest, ComputerResponse, ComputerDiagnostics } from '../../runtime/protocol/computerHost.js'
import { computerActionLabel, computerObject } from '../../runtime/computerPresentation.js'
import { attachScreenshots, captureRevoked } from './screenshots.js'
import { COMPUTER_TOOL_NAME, DESCRIPTION } from './prompt.js'
import { computerApiInputSchema, computerInputSchema, isComputerRead, requiresComputerInputApproval, usesOnlyBackgroundWindowInput, type ComputerInput } from './schema.js'

const RESULT_BUDGET = 40_000

export function createComputerTool(host: ComputerHost): Tool {
  return {
    name: COMPUTER_TOOL_NAME, description: DESCRIPTION,
    searchHint: 'computer use native desktop apps accessibility keyboard mouse screenshot 电脑 桌面操作',
    inputSchema: computerInputSchema, apiInputSchema: computerApiInputSchema,
    validateInput: validateComputerInput,
    riskLevel: 'confirm', shouldDefer: true, maxResultSizeChars: RESULT_BUDGET, isConcurrencySafe: false,
    isReadOnlyInput: raw => { const p = computerInputSchema.safeParse(raw); return p.success && isComputerRead(p.data) },
    classifyRisk: raw => {
      const p = computerInputSchema.safeParse(raw)
      if (!p.success) return 'normal'
      // The host asks for app approval before a bind can read, launch, or reopen it.
      if (p.data.operation === 'bind' || isComputerRead(p.data)) return 'readonly'
      return requiresComputerInputApproval(p.data) ? 'risky' : 'normal'
    },
    hasDefaultApproval(raw, sessionId) {
      const parsed = computerInputSchema.safeParse(raw)
      return parsed.success && 'appId' in parsed.data && usesOnlyBackgroundWindowInput(parsed.data) &&
        host.hasApprovedBinding?.(sessionId, parsed.data.appId) === true
    },
    userFacingName: () => 'Computer',
    getToolUseSummary: raw => {
      const parsed = computerInputSchema.safeParse(raw)
      if (!parsed.success) return null
      return computerSummary(parsed.data)
    },
    getActivityDescription: () => '正在操作电脑', shouldDisplayResult: () => true,
    async execute(raw, context) {
      const parsed = computerInputSchema.safeParse(raw)
      if (!parsed.success) return { ok: false, content: parsed.error.message, errorCode: 'invalid_input' }
      const { timeoutMs, ...input } = parsed.data
      if (context.abortSignal?.aborted) return failed('ABORTED', 'Computer operation cancelled before dispatch.', 'not_delivered')
      const operations = input.operation === 'batch' ? input.steps : [input]
      const needsImage = operations.some(op => op.operation === 'screenshot' || (op.operation === 'get_state' && op.includeScreenshot))
      if (needsImage && !context.imageAttachments) {
        return { ok: false, content: 'Screenshots require an attachment store. Use get_state without a screenshot.', errorCode: 'precondition_failed' }
      }
      const approveApp = appApproverFor(context)
      let response: ComputerResponse
      let acknowledge: (() => void) | undefined
      const standaloneAction = 'appId' in input && input.operation !== 'batch' && input.operation !== 'release' && !isComputerRead(input)
      const afterResultRecorded: ComputerRequest['afterResultRecorded'] = needsImage || standaloneAction
        ? commit => { acknowledge = commit }
        : context.afterResultRecorded
      try {
        response = await host.run({ sessionId: context.sessionId, input, timeoutMs,
          ...(context.currentTurnId ? { turnId: context.currentTurnId } : {}),
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          ...(approveApp === undefined ? {} : { approveApp }),
          ...(afterResultRecorded ? { afterResultRecorded } : {}),
        })
      } catch (error) {
        const e = error as { code?: string; delivery?: string; diagnostics?: ComputerDiagnostics; candidates?: ComputerAppCandidate[] }
        const message = error instanceof Error ? error.message : String(error)
        const textRecovery = input.operation === 'read_text' && (e?.code === 'INVALID_INPUT' || e?.code === 'UNSUPPORTED')
          ? ' Refresh with get_state before another read_text; use only a readable marker and its new ref.' : ''
        return failed(e?.code ?? (context.abortSignal?.aborted ? 'ABORTED' : 'DRIVER_LOST'),
          message + textRecovery, e?.delivery ?? 'unknown', e?.diagnostics, e?.candidates)
      }
      const attachments = await attachScreenshots(response, context)
      if (captureRevoked(response, context)) return interruptedCapture(response, context)
      const result = renderResponse(response, parsed.data, attachments)
      // A late abort, takeover or superseding call may revoke even an AX-only
      // receipt. Retain dispatch, never the snapshot, state or verification.
      if (result.ok && standaloneAction &&
          (context.abortSignal?.aborted || response.captureCurrent?.() === false))
        return failed(context.abortSignal?.aborted ? 'ABORTED' : 'STALE_SNAPSHOT',
          'Action readback interrupted. No state or references published.', 'delivered_unverified')
      // A successful AX read can still fail delivery. Direct callers have no
      // record hook, so defer publication until all readback checks pass.
      if (acknowledge && result.ok && result.content.length <= RESULT_BUDGET && !context.abortSignal?.aborted) {
        if (context.afterResultRecorded) context.afterResultRecorded(acknowledge)
        else acknowledge()
      }
      return result
    },
  }
}

function appApproverFor(context: ToolContext): ComputerRequest['approveApp'] {
  if (context.planModeBridge && context.planModeBridge.parentSessionId !== context.sessionId) {
    return async () => false
  }
  const mode = context.getPermissionMode?.()
  if (mode === 'bypass') return undefined
  if (mode === 'readonly') return async () => false
  if (context.askUserQuestionBridge) return (target, signal) => confirmApp(target, context, signal)
  if (mode !== undefined) return async () => false
  return undefined
}

async function confirmApp(target: ComputerAppTarget, context: ToolContext, signal = context.abortSignal): Promise<boolean> {
  if (!context.askUserQuestionBridge || signal?.aborted || context.abortSignal?.aborted) return false
  const label = target.name && target.name !== target.bundleId
    ? `${target.name} (${target.bundleId})`
    : target.bundleId
  const question = `允许 Hanekawa 在当前会话中访问「${label}」吗？`
  const allow = '允许'
  const result = await context.askUserQuestionBridge.ask({
    questions: [{
      header: '应用访问',
      question,
      multiSelect: false,
      allowOther: false,
      options: [
        { label: allow, description: '允许当前会话读取该应用、在后台启动或打开窗口，并执行常规后台键鼠操作。前台输入按权限模式审批。' },
        { label: '拒绝', description: '拒绝此次应用访问请求并结束绑定。' },
      ],
    }],
  }, signal)
  return result.kind === 'answers' && result.answers[question] === allow && !signal?.aborted && !context.abortSignal?.aborted
}

function failed(code: string, message: string, delivery: string, diagnostics?: ComputerDiagnostics, candidates?: ComputerAppCandidate[]): ToolResult {
  if (code === 'USER_TAKEOVER') return {
    ok: false, errorCode: 'precondition_failed',
    content: `User intervened during desktop control (USER_TAKEOVER). ${message} All held keys/buttons have been released and remaining steps were cancelled.\nDelivery: ${delivery}. Stop calling Computer in this turn, tell the user what was completed before they took over, and ask how they want to proceed. Control returns on the user's next message.`,
    errorDetails: { code, reason: 'user_keyboard_or_pointer_input', detail: message, disposition: { delivery, retry: 'unsafe' }, ...(diagnostics ? { diagnostics } : {}) },
  }
  const codes: Record<string, ToolResult['errorCode']> = {
    ABORTED: 'aborted', ETIMEDOUT: 'timeout', INPUT_BUDGET: 'precondition_failed', OUTPUT_BUDGET: 'precondition_failed', INVALID_INPUT: 'invalid_input',
    PERMISSION_REQUIRED: 'permission_denied', APP_ACCESS_DENIED: 'permission_denied',
    STALE_SNAPSHOT: 'not_found', WINDOW_CHANGED: 'not_found', PROCESS_CHANGED: 'not_found', APP_NOT_FOUND: 'not_found',
    TARGET_AMBIGUOUS: 'precondition_failed', TARGET_NOT_FOUND: 'not_found', TARGET_UNVERIFIED: 'precondition_failed',
    AMBIGUOUS_APP: 'invalid_input', APP_NOT_RUNNING: 'precondition_failed',
    UNSUPPORTED: 'precondition_failed', TARGET_BUSY: 'precondition_failed', SESSION_CLOSED: 'precondition_failed',
    DESKTOP_UNAVAILABLE: 'precondition_failed', DESKTOP_LOCKED_PAUSED: 'precondition_failed',
  }
  const recovery: Record<string, string> = {
    ABORTED: 'Wait for the user before continuing.',
    ATTACHMENT_FAILED: 'Do not replay completed input. Refresh the window and request a separate screenshot if needed.',
    PERMISSION_REQUIRED: 'Use status to check OS permissions and System Settings links; the user must grant the missing permission, then bind again.',
    APP_ACCESS_DENIED: 'Do not retry binding this application unless the user explicitly asks to allow it.',
    STALE_SNAPSHOT: 'Call get_state with the same appId and use its new snapshot/ref.',
    TARGET_AMBIGUOUS: 'Do not replay the batch. Use get_state to distinguish matching buttons by row before choosing a fresh ref.',
    TARGET_NOT_FOUND: 'Do not replay the batch. Use get_state to check whether the intended button is present.',
    TARGET_UNVERIFIED: 'Do not replay the batch. Use get_state to verify the button and its context before deciding how to continue.',
    WINDOW_CHANGED: 'Call get_state with the same appId to refresh windows and refs.',
    PROCESS_CHANGED: 'Bind the live app again to obtain a new appId.',
    APP_NOT_FOUND: 'Pass the intended candidate’s bundleId, or use list_apps with includeLaunchable:true.',
    AMBIGUOUS_APP: 'Pass the intended candidate’s bundleId or its .app path if bundle IDs coincide.',
    APP_NOT_RUNNING: 'Allow background launch by omitting launchIfNeeded or setting it to true.',
    UNSUPPORTED: 'Inspect the exposed actions and writable attributes and use a supported operation. Physical input follows the current permission mode and requires a window snapshot.',
    OUTPUT_BUDGET: 'Choose AX-only get_state or screenshot alone on the same window. Do not replay completed input.',
    INPUT_BUDGET: 'Observe the current state before using a longer deadline or smaller input. Never automatically retry or switch to paste.',
    INVALID_INPUT: 'Correct the parameters. For ambiguous text, provide adjacent prefix/suffix or an explicit UTF-16 range.',
    SESSION_CLOSED: 'Create a fresh binding from the current chat.',
    DESKTOP_UNAVAILABLE: 'Wait for the user to wake and unlock the desktop, then create a fresh binding and observe. Old queued calls have been cancelled; do not automatically replay them.',
    DESKTOP_LOCKED_PAUSED: 'After the user unlocks the screen, read get_state on the same appId before deciding whether to continue. Do not automatically replay interrupted input.',
  }
  const next = recovery[code] ?? 'Bind again and observe the live UI before deciding whether to repeat an action.'
  const suggestions = candidates?.length ? '\nCandidates\n' + candidates.map(candidate =>
    `- ${candidate.name} (${candidate.bundleId}, ${candidate.isRunning ? 'running' : 'installed'})${candidate.appPath ? ` — ${candidate.appPath}` : ''}`).join('\n') : ''
  const retry = delivery === 'not_delivered' && ![
    'DESKTOP_LOCKED_PAUSED', 'INPUT_BUDGET', 'OUTPUT_BUDGET', 'ATTACHMENT_FAILED',
    'TARGET_AMBIGUOUS', 'TARGET_NOT_FOUND', 'TARGET_UNVERIFIED',
  ].includes(code) ? 'safe' : 'unsafe'
  return { ok: false, content: `${message}${suggestions}\nDelivery: ${delivery}. ${next}${delivery === 'not_delivered' ? '' : ' The action may already have happened; do not blindly repeat it.'}`,
    errorCode: codes[code] ?? 'execution_failed', errorDetails: { code, ...(candidates?.length ? { candidates } : {}), ...(diagnostics ? { diagnostics } : {}), disposition: { delivery, retry } } }
}
function computerSummary(input: ComputerInput): string {
  const { operation, ...fields } = input
  const { verb, target } = computerActionLabel({ operation, input: { ...fields, text: undefined, value: undefined, selection: undefined } })
  return target ? `${verb} ${target}` : verb
}

// Discard the entire capture projection, including importer errors (which
// can contain local paths), diagnostic snapshot IDs and partial image maps.
// Only native progress and delivery remain authoritative after revocation.
function interruptedCapture({ envelope }: ComputerResponse, context: ToolContext): ToolResult {
  const batch = computerObject(envelope.batch ?? computerObject(envelope.data)?.batch)
  const native = computerObject(envelope.error)
  const delivery = computerObject(native?.disposition)?.delivery ?? batch?.delivery ?? 'not_delivered'
  const code = typeof native?.code === 'string' ? native.code : context.abortSignal?.aborted ? 'ABORTED' : 'STALE_SNAPSHOT'
  const progress = batch && {
    completedSteps: batch.completedSteps, failedStepIndex: batch.failedStepIndex, skippedSteps: batch.skippedSteps,
    totalSteps: batch.totalSteps, delivery, verified: false,
    steps: Array.isArray(batch.steps) ? batch.steps.map(({ index, operation, ok, delivery }) => ({ index, operation, ok, delivery })) : [],
  }
  const result = failed(code, 'Screenshot delivery interrupted. No image or references published. Do not replay input.', String(delivery))
  result.errorDetails = { ...computerObject(result.errorDetails), ...progress, disposition: { delivery, retry: 'unsafe' } }
  if (progress) result.content += '\n' + JSON.stringify({ ok: false, batch: progress })
  return result
}

function renderResponse(response: ComputerResponse, input: ComputerInput, attachments: Awaited<ReturnType<typeof attachScreenshots>>): ToolResult {
  const { envelope, diagnostics } = response
  const { images, suffix, batch, error, attachedSizeInPixels } = attachments
  const data = computerObject(envelope.data)
  const budget = RESULT_BUDGET - suffix.length
  let result: ToolResult
  if (!envelope.ok) {
    const e = envelope.error as { code?: string; message?: string; disposition?: { delivery?: string } } | undefined
    result = failed(e?.code ?? 'DRIVER_LOST', e?.message ?? JSON.stringify(envelope), e?.disposition?.delivery ?? 'unknown', diagnostics)
    if (error) result.content += '\n' + error
  } else if (error) {
    result = failed('ATTACHMENT_FAILED', error, typeof batch?.delivery === 'string' ? batch.delivery : 'not_delivered', diagnostics)
  } else {
    result = { ok: true, content: '', metadata: { display: {
      summary: computerSummary(input), ...(diagnostics ? { computerDiagnostics: diagnostics } : {}),
    } } }
  }
  const observation = data ? { ...data, attachedSizeInPixels, batch: result.ok ? batch : undefined } : envelope.data
  if (!result.ok && observation && response.image) {
    const receipt = computerObject(observation)!
    delete receipt.snapshotId
    delete receipt.visual
    receipt.nextRead = 'Observation only. Read the same window again before acting.'
  }
  // An attachment fault can prevent an otherwise valid tree from being
  // acknowledged. Do not advertise a cursor that the host cannot accept.
  if (!result.ok && data?.nextCursor && observation) {
    const receipt = computerObject(observation)!
    delete receipt.nextCursor
    delete receipt.omittedRows
    receipt.nextRead = 'Refresh the same AX scope before using refs or reading omitted rows.'
  }
  if (result.ok) {
    result.content = serializeReceipt({ ...envelope, data: observation }, budget)
  } else if (batch || error) {
    result.errorDetails = { ...computerObject(result.errorDetails), ...batch, ...(error ? { attachmentError: error } : {}) }
    result.content += '\n' + serializeReceipt({ ok: false, batch, data: observation }, budget - result.content.length - 1)
  }
  if (images.length) { result.images = images; result.content += suffix }
  return result
}

/** Budget the serialized receipt (not just AX rows). Keep every window handle;
 * callers can request any omitted title/geometry with get_state(windowId).
 * The AX text is already bounded to 28k, but JSON escaping it a second time
 * can nearly double it. In that case keep a JSON header and the plain rows. */
function serializeReceipt(envelope: Record<string, unknown>, budget: number): string {
  const full = JSON.stringify(envelope)
  if (full.length <= budget) return full
  const data = computerObject(envelope.data)
  if (data?.mode === 'page' && typeof data.text === 'string') {
    // AX continuation carries no window catalogue. Preserve the cursor and
    // every row even if a second round of JSON escaping exceeds the budget.
    return JSON.stringify({ ...envelope, data: { ...data, text: undefined, axTextLines: data.text.split('\n').length } }) + '\n' + data.text
  }
  if (!data || !Array.isArray(data.windows)) return full
  const windows = data.windows.map(window => {
    const item = computerObject(window)
    return item?.id === data.windowId ? window : { id: item?.id, role: item?.role }
  })
  const compact = { ...data, windows, windowDetails: 'For omitted titles and bounds use get_state with the corresponding windowId.' }
  const reduced = JSON.stringify({ ...envelope, data: compact })
  if (reduced.length <= budget || typeof data.text !== 'string') return reduced

  const header = JSON.stringify({ ...envelope, data: { ...compact, text: undefined,
    axTextLines: data.text.split('\n').length, windows: windows.map(window => ({ id: window.id })) } })
  return header + '\n' + data.text
}
