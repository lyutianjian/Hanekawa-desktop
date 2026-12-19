import { z } from 'zod/v3'
import { mergeField } from '../mergeSchemaField.js'
import { snapshotIdPattern, elementRefPattern, pageCursorPattern, findRolePattern, maxFindQuery, validFindQuery, computerObservationScopes, isNarrowScope, computerTextFields, maxTextSource, maxTextPage, computerBatchSnapshotIssue, computerBatchTargetClick, computerObservationOperations, computerWindowInputOperations, type ComputerBatchStep, type ComputerOperation } from '../../runtime/protocol/computerHost.js'
import type { JsonSchema } from '../../harness/toolValidation.js'

const text = (max = 4096, min = 0) => z.string().min(min).max(max).refine(s => !s.includes('\0'), 'NUL is not allowed')
const appId = z.string().regex(/^app-[a-f0-9-]{36}$/).describe('Persistent app binding returned by bind; owned by this chat.')
const windowId = z.string().regex(/^w[1-9][0-9]*$/).describe('Window handle from bind/get_state. Required to select among multiple windows.')
const snapshotId = z.string().regex(snapshotIdPattern).describe('Latest AX or screenshot snapshotId, invalid after any attempted action.')
const ref = z.string().regex(elementRefPattern).describe('Element ref from the latest AX observation, including its snapshot prefix.')
const timeoutMs = z.number().int().min(100).max(120_000).default(30_000).describe('Total deadline including queueing, in milliseconds; default 30000.')
const scope = z.enum(computerObservationScopes).describe('AX scope: window (default), application (menus/popups), web (outer web areas), focused (focused control), selection (selected rows or exact text). Only window authorizes physical input.')
const common = { appId, timeoutMs }
export const BATCH_MAX_STEPS = 8
const coordinate = z.number().finite().min(0).max(100000)
const durationMs = z.number().int().min(0).max(30000).optional()
const holdKey = text(100, 1).optional()
const windowInput = { ...common, snapshotId,
  foreground: z.boolean().optional().describe('Request foreground physical input.'),
  backgroundOnly: z.boolean().optional().describe('Require background delivery. Fail before focusing or activating when unavailable.'),
}
const selection = z.union([
  z.object({ start: z.number().int().min(0).max(10_000_000), length: z.number().int().min(0).max(10_000_000) }).strict(),
  z.object({ text: text(4096, 1), selectionType: z.enum(['text', 'cursor_before', 'cursor_after']).optional(), prefix: text(4096, 1).optional(), suffix: text(4096, 1).optional() }).strict(),
]).describe('Set the AX text selection by UTF-16 start/length, or one exact text match with optional immediately adjacent prefix/suffix. Ambiguous matches fail; no keyboard fallback.')
const condition = z.union([
  z.object({ kind: z.literal('element'), state: z.enum(['present', 'absent']), role: text(100, 1).optional(), labelIncludes: text(500, 1).optional(), valueIncludes: text(500, 1).optional() }).strict()
    .refine(c => c.role !== undefined || c.labelIncludes !== undefined || c.valueIncludes !== undefined, 'Specify at least one element matcher'),
  z.object({ kind: z.literal('window'), state: z.enum(['present', 'absent']), windowId }).strict(),
  z.object({ kind: z.literal('window'), state: z.enum(['present', 'absent']), titleIncludes: text(500, 1) }).strict(),
]).describe('Wait for an element (all provided role/labelIncludes/valueIncludes match) or a window (windowId or titleIncludes). Substrings are case-sensitive and match only exposed AX text.')
const computerInputUnion = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('status'), timeoutMs }).strict(),
  z.object({ operation: z.literal('list_apps'), includeLaunchable: z.boolean().optional(), timeoutMs }).strict(),
  z.object({ operation: z.literal('bind'), app: text(1024, 1), windowId: windowId.optional(), timeoutMs,
    launchIfNeeded: z.boolean().optional().describe('Allow background launch of a stopped app after approval (default true).'),
  }).strict(),
  z.object({ operation: z.literal('launch'), app: text(1024, 1), activate: z.boolean().optional(),
    backgroundDrag: z.boolean().optional().describe('Launch a closed Electron app with a private background drag connection. Requires app approval.'),
    waitMs: z.number().int().min(500).max(30000).optional(), windowId: windowId.optional(), timeoutMs }).strict(),
  z.object({ operation: z.literal('get_state'), ...common, windowId: windowId.optional(), disableDiffing: z.boolean().optional().describe('Request a fresh tree instead of a diff; use when the prior revision or shifted indices are unclear.'), rootRef: ref.optional().describe('Read this subtree from the current AX scope; omit to return to its root.'), scope: scope.optional(), includeScreenshot: z.boolean().optional().describe('Attach a window screenshot together with AX state. Requires window scope without rootRef; samples are not atomic.') }).strict(),
  z.object({ operation: z.literal('read_content'), ...common,
    scope: scope.optional().describe('Defaults to the last AX scope. Uses the pinned window; never switches windows.'),
    rootRef: ref.optional().describe('Read only this published subtree as plain text; inherits its scope.'),
  }).strict(),
  z.object({ operation: z.literal('find'), ...common,
    query: z.string().min(1).max(maxFindQuery).refine(validFindQuery, 'Use visible literal text.').optional().describe('Literal keyword in one public AX field; case-insensitive, not a regex. Supply query, role, or both.'),
    role: z.string().regex(findRolePattern).optional().describe('Exact AX role such as AXButton, not a display alias.'),
    scope: scope.optional().describe('Defaults to the last AX scope. Uses the pinned window; never switches windows.'),
    rootRef: ref.optional().describe('Search this published subtree only; inherits its scope.'),
  }).strict(),
  z.object({ operation: z.literal('wait_for'), ...common, windowId: windowId.optional(), scope: scope.optional(), condition, waitMs: z.number().int().min(100).max(60_000).default(5000).describe('Local polling budget, default 5000ms. In-flight native reads remain subject to the total timeoutMs deadline.') }).strict(),
  z.object({ operation: z.literal('read_page'), ...common, snapshotId,
    cursor: z.string().regex(pageCursorPattern).describe('Latest nextCursor for output-budget omissions in this AX snapshot. Standalone only.'),
  }).strict(),
  z.object({ operation: z.literal('read_text'), ...common, ref,
    field: z.enum(computerTextFields).describe('Clipped field marked on this AX row; not the combined label. Standalone only.'),
    offset: z.number().int().min(0).max(maxTextSource - 1).describe('Zero-based UTF-16 start at a character boundary; use 0, shown count or nextOffset.'),
    length: z.number().int().min(1).max(maxTextPage).default(2048).describe('Maximum UTF-16 units, default 2048. Pages end on whole graphemes.'),
  }).strict(),
  z.object({ operation: z.literal('screenshot'), ...common, windowId: windowId.optional() }).strict(),
  z.object({ operation: z.literal('click'), ...common, ref }).strict(),
  z.object({ operation: z.literal('focus'), ...common, ref }).strict(),
  z.object({ operation: z.literal('select_text'), ...common, ref, selection }).strict(),
  z.object({ operation: z.literal('set_value'), ...common, ref, value: text(), confirm: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal('perform_action'), ...common, ref, action: text(100, 1).describe('An AX action exposed by this element in the latest tree.') }).strict(),
  z.object({ operation: z.literal('click_at'), ...windowInput, x: coordinate, y: coordinate, holdKey, durationMs, button: z.enum(['left', 'right', 'middle']).optional(), clickCount: z.number().int().min(1).max(3).optional() }).strict(),
  z.object({ operation: z.literal('press_key'), ...windowInput, ref: ref.optional(), durationMs, key: text(100, 1) }).strict(),
  z.object({ operation: z.literal('type_text'), ...windowInput, ref: ref.optional(), text: text(4096, 1) }).strict(),
  z.object({ operation: z.literal('drag'), ...windowInput, fromX: coordinate, fromY: coordinate, toX: coordinate, toY: coordinate, durationMs: z.number().int().min(100).max(10000).optional(), holdKey }).strict(),
  z.object({ operation: z.literal('move'), ...windowInput, x: coordinate.optional(), y: coordinate.optional(), ref: ref.optional() }).strict(),
  z.object({ operation: z.literal('paste'), ...windowInput, ref: ref.optional(), text: text(65536, 1), format: z.enum(['text', 'md', 'html']).optional() }).strict(),
  z.object({ operation: z.literal('scroll'), ...windowInput, pages: z.number().finite().min(0.1).max(20).optional(), x: coordinate.optional(), y: coordinate.optional(), ref: ref.optional(), direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(1).max(2000).optional().describe('Scroll distance in points; default 400.') }).strict(),
  z.object({ operation: z.literal('release'), ...common }).strict(),
])
const singleInput = computerInputUnion.superRefine((input, ctx) => {
  if (input.operation === 'find' && !input.query && !input.role)
    ctx.addIssue({ code: 'custom', message: 'Specify a query or exact AX role.' })
  if (input.operation === 'launch' && input.backgroundDrag && input.activate)
    ctx.addIssue({ code: 'custom', path: ['activate'], message: 'Use backgroundDrag without activate.' })
  if ('foreground' in input && input.foreground && input.backgroundOnly)
    ctx.addIssue({ code: 'custom', path: ['backgroundOnly'], message: 'Choose foreground or backgroundOnly.' })
  if (input.operation === 'move' && (input.ref === undefined ? input.x === undefined || input.y === undefined : input.x !== undefined || input.y !== undefined))
    ctx.addIssue({ code: 'custom', message: 'Provide either a ref or both x and y.' })
  if (input.operation === 'scroll') {
    if (input.pages !== undefined && input.amount !== undefined) ctx.addIssue({ code: 'custom', path: ['pages'], message: 'Choose pages or amount.' })
    if ((input.x === undefined) !== (input.y === undefined)) ctx.addIssue({ code: 'custom', path: ['x'], message: 'Provide both x and y.' })
  }
  if (input.operation === 'drag' && Math.hypot(input.toX - input.fromX, input.toY - input.fromY) < 2)
    ctx.addIssue({ code: 'custom', path: ['toX'], message: 'Drag distance must be at least two points.' })
  if ((input.operation === 'get_state' || input.operation === 'wait_for') && input.scope === 'application' && input.windowId !== undefined)
    ctx.addIssue({ code: 'custom', message: 'Application scope does not select a window', path: ['windowId'] })
  if (input.operation === 'wait_for' && input.condition.kind === 'window' && isNarrowScope(input.scope))
    ctx.addIssue({ code: 'custom', message: 'Narrow scopes support element conditions only', path: ['scope'] })
  if (input.operation === 'get_state' && input.includeScreenshot && ((input.scope ?? 'window') !== 'window' || input.rootRef !== undefined))
    ctx.addIssue({ code: 'custom', message: 'Combined screenshots require a complete window read', path: ['includeScreenshot'] })
})
const batch = z.object({ operation: z.literal('batch'), ...common, windowId: windowId.optional(), snapshotId: snapshotId.optional(),
  steps: z.array(z.record(z.unknown())).min(1).max(BATCH_MAX_STEPS) }).strict()
const reads = new Set(['status', 'list_apps', 'find', 'read_content', 'read_page', 'read_text', 'get_state', 'wait_for', 'screenshot', 'release'])

export const computerInputSchema = z.discriminatedUnion('operation', [...computerInputUnion.options, batch]).transform((input, ctx) => {
  if (input.operation !== 'batch') {
    const result = singleInput.safeParse(input)
    if (result.success) return result.data
    for (const issue of result.error.issues) ctx.addIssue(issue)
    return z.NEVER
  }
  const steps: ComputerBatchStep[] = []
  for (const [index, raw] of input.steps.entries()) {
    const path = ['steps', index]
    if (raw.appId !== undefined && raw.appId !== input.appId) {
      ctx.addIssue({ code: 'custom', path: [...path, 'appId'], message: 'Batch steps must address the same binding.' })
      continue
    }
    if ('timeoutMs' in raw) ctx.addIssue({ code: 'custom', path: [...path, 'timeoutMs'], message: 'Use the batch deadline.' })
    const op = String(raw.operation)
    const result = 'target' in raw
      ? computerBatchTargetClick.safeParse({ appId: input.appId, ...raw })
      : singleInput.safeParse({ appId: input.appId,
        ...(computerWindowInputOperations.has(op) && input.snapshotId ? { snapshotId: input.snapshotId } : {}),
        ...(computerObservationOperations.has(op) && input.windowId ? { windowId: input.windowId } : {}), ...raw })
    if (!result.success) {
      for (const issue of result.error.issues) ctx.addIssue({ ...issue, path: [...path, ...issue.path] })
      continue
    }
    if ('target' in result.data) {
      steps.push(result.data)
      continue
    }
    const { timeoutMs: _, ...step } = result.data
    switch (step.operation) {
      case 'find': case 'read_content': case 'read_page': case 'read_text':
        ctx.addIssue({ code: 'custom', path: [...path, 'operation'], message: 'Use ' + step.operation + ' in a separate call.' }); break
      case 'list_apps': case 'status': case 'bind': case 'launch': case 'release':
        ctx.addIssue({ code: 'custom', path: [...path, 'operation'], message: 'A batch accepts observations and actions on one binding.' }); break
      default: steps.push(step)
    }
  }
  if (steps.length === input.steps.length) {
    const issue = computerBatchSnapshotIssue(steps, input.snapshotId, input.windowId)
    if (issue) ctx.addIssue({ code: 'custom', path: ['steps', issue.index], message: issue.message })
  }
  return { ...input, steps }
})
export type ComputerInput = z.infer<typeof computerInputSchema>
export function isComputerRead(input: ComputerOperation | ComputerBatchStep): boolean {
  return input.operation === 'batch' ? input.steps.every(isComputerRead) : reads.has(input.operation)
}
export function requiresComputerInputApproval(input: ComputerOperation | ComputerBatchStep): boolean {
  if (input.operation === 'batch') return input.steps.some(requiresComputerInputApproval)
  return input.operation === 'launch' || ('foreground' in input && input.foreground === true) ||
    (input.operation === 'press_key' && isReservedShortcut(input.key))
}

// Keep these names in step with the native keyboard parser and route guard.
function isReservedShortcut(key: string): boolean {
  const parts = key.toLowerCase().split('+').map(part => part.trim())
  const code = parts.pop()!
  if (['f3', 'f4'].includes(code)) return true
  const control = parts.some(part => ['ctrl', 'control', 'control_l', 'control_r'].includes(part))
  if (control && ['up', 'down', 'left', 'right', 'f2', 'f5', 'f6', 'f7', 'f8'].includes(code)) return true
  if (!parts.some(part => ['cmd', 'command', 'super', 'meta', 'super_l', 'super_r'].includes(part))) return false
  if (['tab', 'space', 'q', 'h', 'm'].includes(code)) return true
  const option = parts.some(part => ['alt', 'option', 'alt_l', 'alt_r'].includes(part))
  const shift = parts.some(part => ['shift', 'shift_l', 'shift_r'].includes(part))
  return (option && ['esc', 'escape', 'd'].includes(code)) || (shift && ['3', '4', '5'].includes(code))
}

export function usesOnlyBackgroundWindowInput(input: ComputerOperation | ComputerBatchStep): boolean {
  if (input.operation === 'batch') {
    return input.steps.some(step => computerWindowInputOperations.has(step.operation)) &&
      input.steps.every(step => isComputerRead(step) || usesOnlyBackgroundWindowInput(step))
  }
  return computerWindowInputOperations.has(input.operation) && !requiresComputerInputApproval(input)
}

const options = [...computerInputUnion.options, batch]
const uses = new Map<string, { operation: string; field: z.ZodTypeAny }[]>()
for (const option of options) {
  for (const [name, field] of Object.entries(option.shape)) {
    if (name !== 'operation') uses.set(name, [...(uses.get(name) ?? []), { operation: option.shape.operation.value, field }])
  }
}
const properties = Object.fromEntries([...uses].map(([name, fields]) => [name, mergeField(name, fields)]))
properties.operation = { type: 'string', enum: options.map(o => o.shape.operation.value) }
export const computerApiInputSchema: JsonSchema = { type: 'object', properties, required: ['operation'], additionalProperties: false }
