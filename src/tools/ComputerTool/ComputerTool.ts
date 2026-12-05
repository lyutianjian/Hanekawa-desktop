import type { Tool, ToolContext, ToolResult } from '../../harness/types.js'
import { validateComputerInput } from './validate.js'
import type { ComputerAppTarget, ComputerHost, ComputerResponse, ComputerDiagnostics } from '../../runtime/protocol/computerHost.js'
import { formatImageCaption } from '../imageFile.js'
import { COMPUTER_TOOL_NAME, DESCRIPTION } from './prompt.js'
import { computerApiInputSchema, computerInputSchema, isComputerRead, isPhysicalInput, type ComputerInput } from './schema.js'

export function createComputerTool(host: ComputerHost): Tool {
  return {
    name: COMPUTER_TOOL_NAME, description: DESCRIPTION,
    searchHint: 'computer use native desktop apps accessibility keyboard mouse screenshot 电脑 桌面操作',
    inputSchema: computerInputSchema, apiInputSchema: computerApiInputSchema,
    validateInput: validateComputerInput,
    riskLevel: 'confirm', shouldDefer: true, maxResultSizeChars: 40_000, isConcurrencySafe: false,
    isReadOnlyInput: raw => { const p = computerInputSchema.safeParse(raw); return p.success && isComputerRead(p.data) },
    classifyRisk: raw => {
      const p = computerInputSchema.safeParse(raw)
      if (!p.success) return 'normal'
      if ((p.data.operation === 'bind' && !p.data.launchIfNeeded) || isComputerRead(p.data)) return 'readonly'
      return isPhysicalInput(p.data) ? 'risky' : 'normal'
    },
    userFacingName: () => 'Computer',
    getToolUseSummary: raw => { const p = computerInputSchema.safeParse(raw); return p.success ? (p.data.operation === 'batch' ? `${p.data.steps.length} steps` : p.data.operation) : null },
    getActivityDescription: () => '正在操作电脑', shouldDisplayResult: () => true,
    async execute(raw, context) {
      const parsed = computerInputSchema.safeParse(raw)
      if (!parsed.success) return { ok: false, content: parsed.error.message, errorCode: 'invalid_input' }
      const { timeoutMs, ...input } = parsed.data
      if (context.abortSignal?.aborted) return failed('ABORTED', 'Computer operation cancelled before dispatch.', 'not_delivered')
      const operations = input.operation === 'batch' ? input.steps : [input]
      if (operations.some(op => op.operation === 'screenshot' || (op.operation === 'get_state' && op.includeScreenshot)) && (context.getSupportsImageInput?.() !== true || !context.imageAttachments)) {
        return { ok: false, content: 'Screenshots require an image-capable model and an attachment store. Use get_state or switch models.', errorCode: 'precondition_failed' }
      }
      const approveApp = appApproverFor(context)
      try {
        return await renderResponse(await host.run({ sessionId: context.sessionId, input, timeoutMs,
          ...(context.currentTurnId ? { turnId: context.currentTurnId } : {}),
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          ...(approveApp === undefined ? {} : { approveApp }),
        }), parsed.data, context)
      } catch (error) {
        const e = error as { code?: string; delivery?: string; diagnostics?: ComputerDiagnostics }
        return failed(e?.code ?? (context.abortSignal?.aborted ? 'ABORTED' : 'DRIVER_LOST'),
          error instanceof Error ? error.message : String(error), e?.delivery ?? 'unknown', e?.diagnostics)
      }
    },
  }
}

function appApproverFor(context: ToolContext): ((target: ComputerAppTarget) => Promise<boolean>) | undefined {
  if (context.planModeBridge && context.planModeBridge.parentSessionId !== context.sessionId) {
    return async () => false
  }
  const mode = context.getPermissionMode?.()
  if (mode === 'bypass') return undefined
  if (mode === 'readonly') return async () => false
  if (context.askUserQuestionBridge) return target => confirmApp(target, context)
  if (mode !== undefined) return async () => false
  return undefined
}

async function confirmApp(target: ComputerAppTarget, context: ToolContext): Promise<boolean> {
  if (!context.askUserQuestionBridge || context.abortSignal?.aborted) return false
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
      options: [
        { label: allow, description: '允许当前会话绑定并读取该应用的窗口与无障碍界面；后续动作仍按权限模式受控。' },
        { label: '拒绝', description: '拒绝此次应用访问请求并结束绑定。' },
      ],
    }],
  })
  return result.kind === 'answers' && result.answers[question] === allow && !context.abortSignal?.aborted
}

function failed(code: string, message: string, delivery: string, diagnostics?: ComputerDiagnostics): ToolResult {
  if (code === 'USER_TAKEOVER') return {
    ok: false, errorCode: 'precondition_failed',
    content: `User intervened with keyboard, mouse, or window focus during desktop control (USER_TAKEOVER). All held keys/buttons have been released and remaining steps were cancelled.\nDelivery: ${delivery}. Stop calling Computer in this turn, tell the user what was completed before they took over, and ask how they want to proceed. Control returns on the user's next message.`,
    errorDetails: { code, reason: 'user_keyboard_or_pointer_input', detail: message, disposition: { delivery, retry: 'unsafe' }, ...(diagnostics ? { diagnostics } : {}) },
  }
  const codes: Record<string, ToolResult['errorCode']> = {
    ABORTED: 'aborted', ETIMEDOUT: 'timeout', INVALID_INPUT: 'invalid_input',
    PERMISSION_REQUIRED: 'permission_denied', APP_ACCESS_DENIED: 'permission_denied',
    STALE_SNAPSHOT: 'not_found', TARGET_CHANGED: 'not_found',
    UNSUPPORTED: 'precondition_failed', TARGET_BUSY: 'precondition_failed', SESSION_CLOSED: 'precondition_failed', DESKTOP_UNAVAILABLE: 'precondition_failed',
  }
  const recovery: Record<string, string> = {
    PERMISSION_REQUIRED: 'Use status to check OS permissions and System Settings links; the user must grant the missing permission, then bind again.',
    APP_ACCESS_DENIED: 'Do not retry binding this application unless the user explicitly asks to allow it.',
    STALE_SNAPSHOT: 'Read get_state again and use its new snapshot/ref.',
    TARGET_CHANGED: 'Bind the live app again and explicitly select the intended window.',
    UNSUPPORTED: 'Inspect the exposed actions/writableAttributes and use a supported operation. Physical input follows the current permission mode and requires a window snapshot.',
    INVALID_INPUT: 'Correct the parameters. For ambiguous text, provide adjacent prefix/suffix or an explicit UTF-16 range.',
    SESSION_CLOSED: 'Create a fresh binding from the current chat.',
    DESKTOP_UNAVAILABLE: 'Wait for the user to wake and unlock the desktop, then create a fresh binding and observe. Old queued calls have been cancelled; do not automatically replay them.',
  }
  const next = recovery[code] ?? 'Bind again and observe the live UI before deciding whether to repeat an action.'
  return { ok: false, content: `${message}\nDelivery: ${delivery}. ${next}${delivery === 'not_delivered' ? '' : ' The action may already have happened; do not blindly repeat it.'}`,
    errorCode: codes[code] ?? 'execution_failed', errorDetails: { code, ...(diagnostics ? { diagnostics } : {}), disposition: { delivery, retry: delivery === 'not_delivered' ? 'safe' : 'unsafe' } } }
}
async function renderResponse(response: ComputerResponse, input: ComputerInput, context: ToolContext): Promise<ToolResult> {
  const metadata = { display: { summary: input.operation } }
  let result: ToolResult
  if (!response.envelope.ok) {
    const e = response.envelope.error as { code?: string; message?: string; disposition?: { delivery?: string } } | undefined
    result = failed(e?.code ?? 'DRIVER_LOST', e?.message ?? JSON.stringify(response.envelope), e?.disposition?.delivery ?? 'unknown', response.diagnostics)
    const batch = response.envelope.batch as Record<string, unknown> | undefined
    if (batch) {
      result.errorDetails = { ...(result.errorDetails as Record<string, unknown>), ...batch }
      result.content += '\n' + JSON.stringify({ batch, data: response.envelope.data })
    }
  } else {
    result = { ok: true, content: '', metadata }
  }
  const screenshots = [...response.stepImages ?? [], ...(response.image ? [response.image] : [])]
  const captions: string[] = []
  const images: NonNullable<ToolResult['images']> = []
  const start = performance.now()
  for (const screenshot of screenshots) {
    const imported = await context.imageAttachments!.importImage(context.sessionId, screenshot.bytes, screenshot.name)
    if (!imported.ok) {
      const content = result.content || JSON.stringify(response.envelope)
      return { ...result, ok: false, content: `${content}\nCannot attach screenshot: ${imported.message}`, errorCode: result.errorCode ?? 'execution_failed' }
    }
    const { ref, metadata: image } = imported.value
    images.push(ref)
    const caption = formatImageCaption({ name: ref.name, animated: false, orientedOriginalWidth: image.originalWidth,
      orientedOriginalHeight: image.originalHeight, width: ref.width, height: ref.height,
      scaleX: image.originalWidth / ref.width, scaleY: image.originalHeight / ref.height,
    }, { index: images.length, localPath: image.localPath })
    captions.push(`${caption}\nAttached size: ${ref.width}×${ref.height}. click_at uses window-local points: multiply image x/y by boundsInPoints.width/${ref.width} and boundsInPoints.height/${ref.height}.`)
  }
  if (images.length && response.diagnostics) response.diagnostics.stages.attachment_import = { count: images.length, elapsedMs: Math.round(performance.now() - start) }
  if (result.ok) result.content = JSON.stringify({ ...response.envelope, ...(response.diagnostics ? { diagnostics: response.diagnostics } : {}) })
  if (images.length) { result.images = images; result.content += '\n' + captions.join('\n') }
  return result
}
