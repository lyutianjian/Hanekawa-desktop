import type { ImageAttachmentRef } from '../../../media/types.js'
import type { ComputerDelivery } from '../../../runtime/protocol/computerHost.js'
import { computerActionLabel, computerObject, computerText, readComputerStep, type ComputerStep } from '../../../runtime/computerPresentation.js'

export const COMPUTER_TOOL = 'Computer'
export type { ComputerStep }

export interface ComputerResult {
  readonly appId?: string
  readonly app?: string
  readonly window?: string
  readonly delivery?: string
  readonly effect?: string
  readonly axText?: string
  readonly error?: string
  readonly wait?: string
  readonly truncated?: boolean
  readonly permissions: readonly ComputerParam[]
  readonly apps?: readonly string[]
  readonly batch?: Record<string, unknown>
}

export interface ComputerParam { readonly label: string; readonly value: string }

export function computerStepOf(input: unknown): { computer: ComputerStep } {
  return { computer: readComputerStep(input) ?? { operation: '', input: {} } }
}

export function computerRow(step: ComputerStep, result?: ComputerResult) {
  return computerActionLabel(step, result?.app)
}

const DELIVERY_LABELS: Readonly<Record<string, string>> = {
  ax_semantic: '后台辅助功能操作',
  bg_post_to_pid: '后台定向输入',
  bg_synthetic_focus: '后台模拟焦点输入',
  bg_chromium: '后台 Chromium 输入',
  fg_physical: '前台物理输入',
  delivered_unverified: '已投递，效果待确认',
  not_delivered: '未投递',
  unknown: '投递状态未知',
}
const EFFECT_LABELS = {
  matched: '已变为预期状态', already_matched: '此前已符合预期', unchanged: '未观察到变化',
  different: '变化与预期不同', unobservable: '无法核实控件变化',
}
const WAIT_LABELS: Readonly<Record<string, string>> = {
  settled: '界面已稳定', matched: '条件已满足', timed_out: '等待超时', unsupported: '此条件无法判断',
}
const PERMISSIONS = {
  accessibility: '辅助功能', screenRecording: '屏幕录制', listenEvent: '输入监控', postEvent: '发送输入事件',
}

function displayValue(labels: Readonly<Record<string, string>>, value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : undefined
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown }
  catch { return undefined }
}

/** Successful receipts start with a JSON line. Failed batches put it after the recovery text. */
export function computerResultOf(content: string, failed: boolean, errorDetails?: unknown, deliveryMethod?: ComputerDelivery): ComputerResult {
  const lines = content.split('\n')
  const receiptIndex = lines.findIndex(line => line.trimStart().startsWith('{'))
  const plainJson = receiptIndex === 0 && lines.length > 1 ? parseJson(content) : undefined
  const envelope = computerObject(plainJson ?? (receiptIndex >= 0 ? parseJson(lines[receiptIndex]!) : undefined))
  const data = computerObject(envelope?.data)
  const details = computerObject(errorDetails)
  const failure = computerObject(envelope?.error)
  const batch = computerObject(data?.batch ?? envelope?.batch) ?? (Array.isArray(details?.steps) ? details : undefined)
  // Older successes carried diagnostics in the JSON receipt.
  const route = deliveryMethod ?? computerObject(details?.diagnostics ?? envelope?.diagnostics)?.delivery
  const action = computerObject(data?.action)
  const effect = !failed && !batch && envelope?.ok === true ? computerObject(action?.effect) : undefined
  const field = displayValue({ value: '内容', selection: '选区', checked: '勾选状态' }, effect?.field)
  const status = displayValue(EFFECT_LABELS, effect?.status)
  const disposition = computerObject(failure?.disposition ?? details?.disposition)
  const window = Array.isArray(data?.windows) && data.windowId !== undefined
    ? data.windows.map(computerObject).find(candidate => candidate?.id === data.windowId)
    : undefined
  const permissions = Object.entries(PERMISSIONS).flatMap(([key, label]) =>
    typeof data?.[key] !== 'boolean' ? [] : [{ label, value: data[key] ? '已授权' : '未授权' }])
  const errorText = failed && receiptIndex !== 0 ? lines.slice(0, receiptIndex < 0 ? lines.length : receiptIndex).join('\n').trim() : ''
  const apps = Array.isArray(envelope?.data) ? envelope.data.flatMap((entry: unknown) => {
    const app = computerObject(entry)
    const name = computerText(app?.name) ?? computerText(app?.bundleId)
    if (!name) return []
    return [`${name}${app?.isRunning === true ? ' · 正在运行' : ''}`]
  }) : undefined
  return {
    appId: computerText(data?.appId),
    app: computerText(data?.app),
    window: computerText(data?.windowTitle) ?? computerText(window?.title),
    delivery: displayValue(DELIVERY_LABELS, route ?? action?.delivery ?? disposition?.delivery ?? batch?.delivery),
    effect: status && field && action?.verified === (effect?.status === 'matched') ? field + ' · ' + status
      : effect?.status === 'unobservable' ? status : undefined,
    axText: typeof data?.axTextLines === 'number'
      ? lines.slice(receiptIndex + 1, receiptIndex + 1 + data.axTextLines).join('\n')
      : computerText(data?.text),
    error: failed ? computerText(errorText.replace(/^\s*\[[\s\S]*\]\s*$/, '')) ?? computerText(failure?.message) : undefined,
    wait: displayValue(WAIT_LABELS, computerObject(data?.wait)?.status),
    truncated: lines.some(line => /^\[Tool result truncated:/.test(line)),
    permissions,
    apps,
    batch,
  }
}

export function computerParams(step: ComputerStep, result?: ComputerResult): ComputerParam[] {
  const params: ComputerParam[] = [...result?.permissions ?? []]
  const add = (label: string, value?: string) => {
    if (value) params.push({ label, value })
  }
  add('应用', result?.app ?? computerText(step.input.app))
  add('窗口', result?.window ?? computerText(step.input.windowId))
  add('范围', displayValue({ window: '窗口', application: '整个应用', web: '网页内容', focused: '焦点控件', selection: '选中内容' }, step.input.scope))
  add('投递方式', result?.delivery ?? (step.input.foreground === true ? '请求前台输入' : undefined))
  add('控件读回', result?.effect)
  add('等待结果', step.operation === 'wait_for' ? result?.wait : undefined)
  const condition = computerObject(step.input.condition)
  if (condition) {
    const target = [condition.titleIncludes, condition.windowId, condition.role, condition.labelIncludes, condition.valueIncludes]
      .map(computerText).filter(Boolean).join(' · ')
    add('等待条件', target && `${condition.state === 'absent' ? '消失' : '出现'} · ${target}`)
  }
  if (result?.apps) add('应用数量', String(result.apps.length))
  return params
}

export interface ComputerRun {
  readonly index: number
  readonly row: ReturnType<typeof computerRow>
  readonly status: 'done' | 'failed' | 'skipped' | 'pending' | 'unknown'
  readonly image?: ImageAttachmentRef
  readonly wait?: string
}

export function computerRuns(step: ComputerStep, result?: ComputerResult, images: readonly ImageAttachmentRef[] = []): ComputerRun[] {
  const inputs = step.input.steps
  if (step.operation !== 'batch' || !Array.isArray(inputs)) return []
  const batch = result?.batch
  const receipts = new Map<number, Record<string, unknown>>()
  if (Array.isArray(batch?.steps)) for (const entry of batch.steps) {
    const receipt = computerObject(entry)
    if (typeof receipt?.index === 'number') receipts.set(receipt.index, receipt)
  }
  const failedIndex = typeof batch?.failedStepIndex === 'number' ? batch.failedStepIndex : undefined
  const completed = typeof batch?.completedSteps === 'number' ? batch.completedSteps : 0
  return inputs.map((input, index) => {
    const receipt = receipts.get(index)
    const child = readComputerStep(input) ?? computerStepOf(receipt).computer
    const row = computerRow(child, result)
    let status: ComputerRun['status'] = result ? 'unknown' : 'pending'
    if (receipt?.ok === false || receipt?.attachmentError || index === failedIndex) status = 'failed'
    else if (receipt?.ok === true || index < completed) status = 'done'
    else if (failedIndex !== undefined && index > failedIndex) status = 'skipped'
    const image = typeof receipt?.imageIndex === 'number' ? images[receipt.imageIndex - 1] : undefined
    const wait = displayValue(WAIT_LABELS, computerObject(receipt?.wait)?.status)
    return { index: index + 1, row, status, image, wait }
  })
}
