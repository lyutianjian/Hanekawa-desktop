import {
  formatWorkedDuration,
  type ActivityRun,
  type DraftCall,
  type LiveActivity,
  type TranscriptEntry,
  type TranscriptState,
  type TurnPhase,
} from './transcript.js'
import { batchPhrase, callPhrase, type CallStep } from './toolPhrases.js'
import { EDIT_TOOLS, operationSummary, runHasTools, thoughtParts } from './thinking.js'
import { drawnSteps } from './memoryOps.js'
import { markSpecFor, peekField, type MarkSpec } from './workingMark.js'
import type { TaskCard } from './tasks.js'

export const WAITING_LABEL = '正在思考'
export const PROCESSING_LABEL = '处理中'
export const WAITING_CLOCK_AFTER_MS = 2_000
const TEXT_SILENCE_MS = 1_500
const LAST_CALL_MS = 650
const GAP_MS = 250

export interface WaitingInput {
  readonly isStreaming: boolean
  readonly startedAt: number | undefined
  readonly turnId: string | undefined
  readonly outputTokens?: number
  readonly outputTokenTurnId?: string
  readonly phase?: TurnPhase
  readonly activity?: LiveActivity
  readonly asking?: string
  readonly awaitingApproval?: boolean
  readonly backgroundTasks?: number
  readonly taskCard?: TaskCard
}

export interface WaitingRow {
  readonly label: string
  readonly startedAt: number | undefined
  readonly thinkingSince?: number
  readonly after?: { readonly at: number; readonly label: string }
  readonly gap?: boolean
}

export interface TurnActivity {
  readonly row: WaitingRow | undefined
  readonly mark: MarkSpec | undefined
  readonly carrier?: { readonly runId: string; readonly stepId: string }
}

const IDLE: TurnActivity = { row: undefined, mark: undefined }
const PLAIN: MarkSpec = { body: 'default', state: 'working' }

/** A tool group's header keeps the mark whether its steps are open or folded. */
export function activityCarrier(entries: readonly TranscriptEntry[], activity: TurnActivity): string | undefined {
  const run = entries.find((entry) => entry.kind === 'run' && entry.run.id === activity.carrier?.runId)
  if (run?.kind !== 'run') return undefined
  const steps = drawnSteps(run.run.steps)
  if (steps.length > 1 && runHasTools(run.run)) return run.run.id
  return (steps.find((step) => step.id === activity.carrier?.stepId) ?? steps.at(-1))?.id
}

export function waitingElapsedLabel(elapsedMs: number): string {
  return elapsedMs < WAITING_CLOCK_AFTER_MS ? '' : formatWorkedDuration(elapsedMs)
}

export function statusMeta(elapsedMs: number, tokens: number | undefined): string[] {
  const seconds = waitingElapsedLabel(elapsedMs)
  if (seconds === '') return []
  return tokens !== undefined && tokens > 0 ? [seconds, `${formatTokens(tokens)} token`] : [seconds]
}

function formatTokens(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`
}

const THINKING_PHASES: readonly (readonly [number, string])[] = [
  [45_000, '再想一会'],
  [30_000, '还在想'],
  [15_000, '仍在思考'],
]

export function thinkingPhaseLabel(elapsedMs: number): string {
  return THINKING_PHASES.find(([from]) => elapsedMs >= from)?.[1] ?? WAITING_LABEL
}

export function rowLabel(row: WaitingRow, now: number): string {
  if (row.after && now >= row.after.at) return row.after.label
  return row.thinkingSince === undefined ? row.label : thinkingPhaseLabel(now - row.thinkingSince)
}

/** Delay only the generic gap, never keep saying that the previous action is running. */
export function settleRow(row: WaitingRow, previous: WaitingRow | undefined, now: number): WaitingRow {
  if (!row.gap || !previous || previous.startedAt !== row.startedAt) return row
  if (previous.gap) return previous
  return { ...row, label: '', after: { at: now + GAP_MS, label: row.label } }
}

/** Replayed threads and child transcripts have records but no live request events. */
export function replayActivity(state: TranscriptState, running: boolean, startedAt?: number): WaitingInput {
  if (!running) return { isStreaming: false, startedAt: undefined, turnId: undefined }
  let turnId = state.turnId
  for (let i = state.items.length - 1; turnId === undefined && i >= 0; i--) turnId = state.items[i]?.turnId
  const start = state.items.find((item) => turnId !== undefined && item.turnId === turnId)?.createdAt
  return { isStreaming: true, startedAt: start === undefined ? startedAt : Date.parse(start), turnId }
}

function toolRow(run: ActivityRun, calls: CallStep[], input: WaitingInput): WaitingRow {
  const { startedAt, activity } = input
  const operation = operationSummary(run, true)
  if (operation) return { label: operation, startedAt }
  const label = callPhrase(calls.at(-1)!)
  if (activity?.kind !== 'batch') return { label, startedAt }
  const batch = run.steps.filter((step): step is CallStep =>
    (step.kind === 'tool' || step.kind === 'task') && activity.ids.includes(step.id))
  if (batch.length < 2 || batch.some(step => step.status === 'failed' || step.status === 'interrupted')) {
    return { label, startedAt }
  }
  const after = calls.length === 1 && activity.lastResultAt !== undefined
    ? { at: activity.lastResultAt + LAST_CALL_MS, label } : undefined
  return { label: batchPhrase(batch), startedAt, after }
}

export function turnActivity(entries: readonly TranscriptEntry[], input: WaitingInput): TurnActivity {
  if (!input.isStreaming) return IDLE
  const { startedAt, activity } = input
  const row = (label: string): WaitingRow => ({ label, startedAt })
  if (input.asking !== undefined) {
    return { row: row(`等待你回答 · ${input.asking}`), mark: { body: 'default', state: 'blocked' } }
  }
  let index = entries.length - 1
  let last = entries[index]
  while (last?.kind === 'item' && last.item.delivery) last = entries[--index]
  const run = last?.kind === 'run' && last.run.status !== 'aborted'
    && (last.run.turnId === undefined || last.run.turnId === input.turnId) ? last.run : undefined
  const calls = run?.steps.filter(isRunningCall) ?? []
  const waiting = calls.filter(step => step.tool.awaitingApproval).at(-1)
  if (waiting || input.awaitingApproval) {
    const label = waiting ? `等待你确认 · ${callPhrase(waiting, true)}` : '等待你确认'
    return { row: row(label), mark: { ...markSpecFor(run), state: 'blocked' } }
  }
  if (input.phase) return { row: row(phaseLabel(input.phase)), mark: PLAIN }
  const call = calls.at(-1)
  if (run && call) {
    return { row: toolRow(run, calls, input), mark: markSpecFor(run), carrier: { runId: run.id, stepId: call.id } }
  }
  if (activity?.kind === 'requesting') return { row: row('等待响应'), mark: PLAIN }
  if (activity?.kind === 'responding') {
    const after = activity.lastTextAt === undefined ? undefined : { at: activity.lastTextAt + TEXT_SILENCE_MS, label: PROCESSING_LABEL }
    return { row: { ...row(''), after }, mark: PLAIN }
  }
  if (activity?.kind === 'tool-input') {
    return { row: row(draftLabel(activity.call)), mark: markSpecFor(undefined, activity.call) }
  }
  const step = run?.steps.at(-1)
  const thought = step?.kind === 'thinking' && step.pending ? step : undefined
  if (activity?.kind === 'thinking' || thought) {
    const label = thought && thoughtParts(thought.text).label
    const since = activity?.kind === 'thinking' ? activity.startedAt : thought?.startedAt
    return {
      row: { ...row(label || WAITING_LABEL), thinkingSince: label ? undefined : since ?? startedAt },
      mark: { body: 'think', state: 'working' },
      carrier: run && thought ? { runId: run.id, stepId: thought.id } : undefined,
    }
  }
  const interrupted = last?.kind === 'item' && (last.item.interrupt || last.item.kind === 'turn-failure' || last.item.kind === 'error')
  const failed = (step?.kind === 'tool' || step?.kind === 'task') && (step.status === 'failed' || step.status === 'interrupted')
  return { row: { ...row(PROCESSING_LABEL), gap: !failed && !interrupted }, mark: PLAIN }
}

const PREPARING: Record<string, string> = {
  Bash: '正在准备命令', Read: '准备读取文件', Grep: '准备搜索', Glob: '准备查找文件',
  Agent: '正在准备子代理任务', WebSearch: '准备搜索网页', WebFetch: '准备读取网页',
}

function draftLabel(draft: DraftCall): string {
  if (!EDIT_TOOLS.has(draft.name)) return PREPARING[draft.name] ?? '正在准备工具'
  const path = peekField(draft.input, 'filePath') ?? peekField(draft.input, 'file_path') ?? peekField(draft.input, 'notebook_path')
  return path === undefined ? '正在编写文件' : `正在编写 ${path.split(/[\\/]/).pop()}`
}

const RETRY_REASONS: Record<Extract<TurnPhase, { kind: 'retrying' }>['reason'], string> = {
  rate_limit: '请求被限流',
  overload: '服务过载',
  server_error: '服务端出错',
  transient: '连接中断',
  auth: '认证失败',
  unknown: '请求失败',
}

export function phaseLabel(phase: TurnPhase): string {
  return phase.kind === 'compacting' ? '正在压缩上下文' : `${RETRY_REASONS[phase.reason]} · 第 ${phase.attempt} 次重试`
}

function isRunningCall(step: ActivityRun['steps'][number]): step is CallStep {
  return (step.kind === 'tool' || step.kind === 'task') && step.pending === true
}
