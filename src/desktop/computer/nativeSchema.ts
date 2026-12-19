import { z } from 'zod/v3'
export const boundsSchema = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite().positive(), height: z.number().finite().positive() }).strict()
export const windowSchema = z.object({ id: z.string().regex(/^w[1-9][0-9]*$/), title: z.string().max(500), role: z.string().max(100), current: z.literal(true).optional(), bounds: boundsSchema }).strict()
export const appSchema = z.object({ bundleId: z.string().min(1).max(1024), name: z.string().max(500), processId: z.number().int().positive() }).strict()
export const listedAppSchema = appSchema.extend({ processId: z.number().int().positive().optional(), isRunning: z.boolean(),
  bundleName: z.string().min(1).max(1024).optional(), appPath: z.string().min(1).optional() }).strict()
const protocolSchema = z.literal('hanekawa-computer/28', { errorMap: () => ({ message: 'Incompatible Computer helper. Run npm run build:desktop and restart Hanekawa.' }) })
export const launchTargetSchema = appSchema.omit({ processId: true }).extend({ protocol: protocolSchema, appPath: z.string().min(1) }).strict()
export const targetProbeSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(false) }).strict(),
  z.object({ available: z.literal(true), revision: z.number().int().positive(), index: z.number().int().min(0).max(2099),
    processId: appSchema.shape.processId, windowId: windowSchema.shape.id, windows: z.array(windowSchema).max(100) }).strict(),
])
export const actionSchema = z.object({ performed: z.literal(true), observeRequired: z.literal(true),
  delivery: z.enum(['ax_semantic', 'bg_post_to_pid', 'bg_synthetic_focus', 'fg_physical']),
}).strict()
const processIdentitySchema = appSchema.omit({ name: true }).extend({ launchTimeMs: z.number().finite().nonnegative() })
export const helloSchema = processIdentitySchema.extend({ name: appSchema.shape.name, protocol: protocolSchema, windows: z.array(windowSchema).max(100) })
export const deliverySchema = z.enum(['not_delivered', 'unknown', 'delivered_unverified'])
export const reopenWindowsSchema = helloSchema.pick({ windows: true }).extend({ delivery: deliverySchema })
export const bindTargetSchema = z.union([helloSchema, launchTargetSchema])
export const resumeBindingSchema = processIdentitySchema.extend({
  protocol: protocolSchema, windows: helloSchema.shape.windows, windowId: windowSchema.shape.id.optional(),
})
export const acknowledgementSchema = z.object({ ok: z.literal(true) }).strict()
export const targetWindowSchema = acknowledgementSchema.extend({ windowNumber: z.number().int().positive().optional(), background: z.boolean().optional() }).strict()
export const previewSchema = z.object({ open: z.boolean() }).strict()
const streamId = z.number().int().positive()
const previewDimension = z.number().int().min(2).max(560)
const normalized = z.number().min(0).max(1)
const cursor = z.object({ event: z.literal('preview_cursor'), windowId: windowSchema.shape.id, x: normalized, y: normalized })
export const nativeEventSchema = z.union([
  z.object({ event: z.enum(['electron_drag_takeover', 'synthetic_focus_takeover']) }).strict(),
  z.object({ event: z.literal('preview_closed'), streamId, message: z.string().min(1).max(500) }).strict(),
  z.object({ event: z.literal('preview_status'), streamId, minimized: z.boolean() }).strict(),
  z.object({ event: z.literal('preview_frame'), streamId, width: previewDimension, height: previewDimension,
    jpeg: z.string().min(4).max(512 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict(),
  cursor.extend({ cue: z.enum(['move', 'click', 'typing', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right']) }).strict(),
  cursor.extend({ cue: z.literal('drag'), toX: normalized, toY: normalized, durationMs: z.number().int().min(1).max(10000) }).strict(),
])
export type ComputerNativeEvent = z.infer<typeof nativeEventSchema>
// The native helper sends a destination hint, never a navigable raw URL.
// Validate the narrow wire grammar again before storing a snapshot.
const publicDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?\.){1,3}(?!(?:localhost|local|internal|lan|onion|home|arpa)$)[a-z]{2,16}$/
const publicPath = /^(?:…|about|blog|contact|docs|faq|help|home|login|news|pricing|privacy|search|settings|support|terms|termsofservice|providers|friends|award|ruling|sitemap[.]xml|categor(?:y|ies)\/(?:daily|general|help|news|tech|market|feedback|discussion|info|review|trade|carpool|promotion|life|dev|photo-share|expose|inside|sandbox)|space\/[1-9][0-9]{0,8}|page\/[1-9][0-9]{0,4}|(?:post-[1-9][0-9]{0,8}(?:-[1-9][0-9]{0,4})?|(?:posts|topics|articles)\/[1-9][0-9]{0,8})(?:#(?:0|[1-9][0-9]{0,4}))?)$/
const destinationHint = z.string().max(108).refine(value => {
  const slash = value.indexOf('/')
  const domain = slash < 0 ? value : value.slice(0, slash)
  return domain.length <= 80 && publicDomain.test(domain) && (slash < 0 || publicPath.test(value.slice(slash + 1)))
})
const unsafeHint = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff/\\:@%=?#]|bearer|password|secret|token|api[-_]?key|[A-Za-z0-9_-]{32}/iu
const hintText = (limit: number) => z.string().min(1).max(limit).refine(text => !unsafeHint.test(text) && !!text.trim())
const hintsSchema = z.object({
  url: destinationHint.optional(), kind: hintText(40).optional(), help: hintText(96).optional(),
  placeholder: hintText(80).optional(),
  identifier: hintText(32).refine(id => /^[A-Za-z]{2,22}[._-]?(?:Button|Field|Menu|Item|Toggle|Control|Slider|Tab|Picker|Search|Action)$/i.test(id)).optional(),
  selected: z.literal(true).optional(), busy: z.literal(true).optional(), expanded: z.boolean().optional(),
  checked: z.union([z.boolean(), z.literal('mixed')]).optional(),
}).strict().refine(hints => Object.keys(hints).length > 0)

const wellFormed = (text: string) => !/\p{Cs}/u.test(text)
const bodyRoles = new Set(['AXStaticText', 'AXTextArea', 'AXTextField', 'AXDocument', 'AXParagraph'])
const textLength = z.number().int().safe().positive()
const clippedField = (ordinary: number, limit: number) => z.object({
  shown: z.number().int().min(0).max(limit), total: textLength, readable: z.boolean(),
}).strict().refine(({ shown, total, readable }) => shown < total && total > ordinary && (!readable || total <= 1_048_576))
const clippedSchema = z.object({
  title: clippedField(100, 240).optional(), description: clippedField(100, 240).optional(), value: clippedField(200, 480).optional(),
}).strict().refine(c => !!(c.title || c.description || c.value))
// Only a receipt for the original snapshot's lease. No fresh rows or titles.
export const pageLeaseSchema = z.object({
  revision: z.number().int().positive(), processId: z.number().int().positive(),
  scope: z.enum(['window', 'application', 'web', 'focused', 'selection']),
  windowId: windowSchema.shape.id.optional(),
  windows: z.array(windowSchema.pick({ id: true, bounds: true })).max(100),
}).strict()
export const textPageSchema = z.object({
  revision: z.number().int().positive(), processId: z.number().int().positive(), index: z.number().int().min(0).max(2099),
  field: z.enum(['title', 'description', 'value']), offset: z.number().int().nonnegative(), total: textLength.max(1_048_576),
  text: z.string().min(1).max(4096).refine(wellFormed),
}).strict().refine(page => page.offset + page.text.length <= page.total)

// Native labels join non-empty title and description with one ASCII
// space. The clipped lengths also locate the preview for page validation.
function validPreview(role: string, label: string, value: string, clipped?: z.infer<typeof clippedSchema>) {
  const body = bodyRoles.has(role)
  const { title, description, value: clip } = clipped ?? {}
  const valueLimit = body && clip?.readable !== false ? 480 : 200
  if (value.length > valueLimit || (clip && (clip.shown !== value.length || clip.total <= valueLimit))) return false
  const limit = body ? 240 : 100
  for (const marker of [title, description]) {
    if (!marker) continue
    const cap = marker.readable ? limit : 100
    if (marker.shown > cap || marker.total <= cap) return false
  }
  if (title && description) {
    const separator = !!title.shown && !!description.shown
    return label.length === title.shown + description.shown + Number(separator) &&
      (!separator || label[title.shown] === ' ')
  }
  const shown = (title ?? description)?.shown
  if (shown !== undefined) {
    if (!shown) return label.length <= limit
    if (label.length === shown) return true
    const remaining = label.length - shown - 1
    return remaining > 0 && remaining <= limit && label[title ? shown : remaining] === ' '
  }
  if (label.length <= limit) return true
  const separator = label.indexOf(' ', Math.max(1, label.length - limit - 1))
  return separator > 0 && separator <= limit && separator < label.length - 1
}

export const nodeSchema = z.object({
  index: z.number().int().min(0).max(2099), hostedBy: z.literal('open_save_panel').optional(),
  identity: z.string().regex(/^n[1-9][0-9]*$/), depth: z.number().int().min(0).max(48),
  role: z.string().max(100), label: z.string().max(481).refine(wellFormed), value: z.string().max(480).refine(wellFormed),
  actions: z.array(z.string().max(100)).max(32), settable: z.boolean(),
  writableAttributes: z.array(z.enum(['AXValue', 'AXFocused', 'AXSelectedTextRange'])).max(3),
  selectedTextRange: z.object({ start: z.number().int().nonnegative(), length: z.number().int().nonnegative() }).strict().optional(),
  windowId: z.string().regex(/^w[1-9][0-9]*$/).optional(), enabled: z.boolean(), bounds: boundsSchema.optional(),
  clipped: clippedSchema.optional(), rowCount: z.number().int().min(81).safe().optional(),
  virtualRows: z.object({ exposed: z.number().int().min(1).max(80), total: z.number().int().positive().safe() }).strict().optional(),
  exactState: z.literal(true).optional(),
  secure: z.literal(true).optional(), preserve: z.literal(true).optional(), hints: hintsSchema.optional(),
}).strict().refine(node => {
  if (node.exactState) {
    if (node.secure || node.clipped || node.hostedBy || !node.enabled) return false
    if (['AXCheckBox', 'AXSwitch', 'AXRadioButton'].includes(node.role)) {
      const checked = node.hints?.checked
      if (typeof checked !== 'boolean' || (node.hints?.selected && !checked) ||
          (node.value && node.value !== (checked ? '1' : '0'))) return false
    } else if (node.hints?.checked !== undefined || !['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'].includes(node.role)) return false
  }
  if (node.virtualRows && (node.rowCount || node.secure || node.hostedBy || node.hints?.busy ||
      !['AXTable', 'AXList', 'AXGrid'].includes(node.role) || node.virtualRows.exposed >= node.virtualRows.total)) return false
  if (node.role === 'AXSecureTextField' || node.secure)
    return node.label === '[secure field]' && node.value === '[redacted]' && !node.actions.length &&
      !node.settable && !node.writableAttributes.length && !node.selectedTextRange && !node.preserve && !node.hints && !node.clipped && !node.rowCount
  if (node.rowCount && !['AXTable', 'AXList', 'AXGrid', 'AXOutline', 'AXBrowser'].includes(node.role)) return false
  if (!validPreview(node.role, node.label, node.value, node.clipped)) return false
  return !node.hints?.url || ['AXLink', 'AXWebArea', 'AXDocument'].includes(node.role)
}, 'Invalid secure AX field, clipped text or destination hint')
export type ComputerNode = z.infer<typeof nodeSchema>
// Keep the hard bounds and private stdio cost estimate aligned with
// CollectionBudget in Observation.swift. A subtree is known from the request,
// not inferred from a short response, its title or a model-supplied option.
export function expandedCapture(nodes: ComputerNode[]) {
  return nodes.length > 1500 || nodes.some(node => node.depth > 36)
}

export function validCaptureBudget(data: ComputerObservation, adaptive: boolean, subtree = false) {
  if (!adaptive) return !expandedCapture(data.nodes)
  const targeted = subtree || (data.scope !== 'window' && data.scope !== 'application')
  const ceiling = targeted ? 2100 : 1800
  return data.nodes.length <= ceiling &&
    (!data.nativeReasons?.includes('node_limit') || data.nodes.length === 1500 || data.nodes.length === ceiling)
}

const durationMs = z.number().finite().nonnegative()
const nativeReason = z.enum(['node_limit', 'depth_limit', 'time_limit', 'payload_limit', 'native_unknown', 'unsafe_read', 'row_limit', 'virtualized'])
export const observationSchema = z.object({ revision: z.number().int().positive(), processId: z.number().int().positive(), scope: z.enum(['window', 'application', 'web', 'focused', 'selection']), sampledAt: z.number().finite().nonnegative(), windowId: z.string().regex(/^w[1-9][0-9]*$/).optional(), windows: z.array(windowSchema).max(100), bounds: boundsSchema.optional(), nodes: z.array(nodeSchema).max(2100), truncated: z.boolean(),
  metrics: z.object({
    elapsedMs: durationMs, initialWindowsMs: durationMs, finalWindowsMs: durationMs,
    traversalMs: durationMs, visitedNodes: z.number().int().nonnegative(), screenshotMs: durationMs.optional(),
  }).strict().optional(),
  nativeReasons: nativeReason.array().min(1).max(nativeReason.options.length).optional(),
  localGuard: z.literal(true).optional(),
  probeReady: z.literal(true).optional(),
  webShell: z.enum(['ax_wake', 'web_shell']).optional(),
  scopeIssue: z.enum(['unavailable', 'no_web_area', 'no_selection']).optional(),
  scopeSubtree: z.literal(true).optional(),
  selectedText: z.object({
    start: z.number().int().min(0).max(1_048_575), length: z.number().int().min(1).max(4096),
    text: z.string().min(1).max(4096).refine(wellFormed),
  }).strict().refine(s => s.text.length === s.length && s.start + s.length <= 1_048_576).optional(),
}).strict().superRefine((o, ctx) => {
  if (o.webShell && (o.scope !== 'window' || o.truncated || o.nodes[0]?.role !== 'AXWindow' || o.nodes[0]?.secure ||
      o.nodes.some(n => n.role === 'AXWebArea' && !n.secure && !n.hostedBy)))
    ctx.addIssue({ code: 'custom', message: 'Invalid web shell evidence' })
  const narrow = o.scope !== 'window' && o.scope !== 'application'
  // A scalar selection carries no element refs, neighbouring text or
  // implicit read_text grant. Unavailable scopes never prove absence.
  if (o.scopeIssue || o.selectedText) {
    if (!narrow || o.nodes.length || (o.scopeSubtree && o.scopeIssue !== 'unavailable') ||
        (o.selectedText && (o.scopeIssue || o.truncated || o.scopeSubtree || o.scope !== 'selection')) ||
        (o.scopeIssue === 'no_web_area' && o.scope !== 'web') || (o.scopeIssue === 'no_selection' && o.scope !== 'selection'))
      ctx.addIssue({ code: 'custom', message: 'Invalid empty or scalar scope' })
  } else if (narrow) {
    const roots = o.nodes.filter(n => n.depth === 0)
    if (!roots.length || o.nodes.some(n => !n.role || n.windowId !== o.windowId || n.hostedBy || n.secure ||
        ['AXWindow', 'AXApplication', 'AXSystemWide', 'AXMenuBar', 'AXSecureTextField'].includes(n.role)) ||
        ((o.scopeSubtree || o.scope === 'focused') && roots.length !== 1) ||
        (!o.scopeSubtree && o.scope === 'web' && roots.some(n => n.role !== 'AXWebArea')) ||
        (o.scope === 'selection' && o.nodes.some(n => {
          const row = n.role === 'AXRow' || n.role === 'AXListItem'
          return !!n.selectedTextRange || (n.depth > 0 ? row : !o.scopeSubtree && !row)
        })))
      ctx.addIssue({ code: 'custom', message: 'Invalid scoped tree' })
  }
  if (!narrow && o.scopeSubtree) ctx.addIssue({ code: 'custom', message: 'Unexpected scoped subtree' })
  const reasons = new Set(o.nativeReasons)
  if ((!o.truncated && !o.nodes.length && !o.scopeIssue && !o.selectedText) || o.truncated !== (reasons.size > 0) || reasons.size !== (o.nativeReasons?.length ?? 0) ||
      (reasons.has('node_limit') && ![1500, 1800, 2100].includes(o.nodes.length)) ||
      (reasons.has('depth_limit') && ![36, 48].includes(o.nodes.reduce((max, n) => Math.max(n.depth, max), 0))) ||
      reasons.has('row_limit') !== o.nodes.some(n => n.rowCount !== undefined) ||
      reasons.has('virtualized') !== o.nodes.some(n => n.virtualRows !== undefined))
    ctx.addIssue({ code: 'custom', message: 'Inconsistent native truncation evidence' })
  // Check preorder and corroborate the provider's nonempty subset in
  // one pass. An omitted, empty or collapsed branch is not evidence.
  const parents: ComputerNode[] = []
  const exposed = new Map<ComputerNode, number>()
  let reservedBytes = 0
  const payload = 21 * 1024 * 1024
  for (const [index, node] of o.nodes.entries()) {
    if (reservedBytes >= payload || node.index !== index) {
      ctx.addIssue({ code: 'custom', message: 'Invalid AX payload or address' })
      break
    }
    const units = node.actions.reduce((sum, action) => sum + action.length, node.label.length + node.value.length)
    reservedBytes += 4096 + 6 * units
    if (!Number.isInteger(node.depth) || node.depth < 0 || node.depth > parents.length) {
      ctx.addIssue({ code: 'custom', message: 'Invalid AX preorder depth' })
      break
    }
    parents.length = node.depth
    const parent = parents.at(-1)
    // The native walk stops at a secure placeholder. Reject the entire
    // frame at its first impossible edge, before any consumer (including
    // wait, find and continuation pages) can see or grant a descendant.
    if (parent?.secure || parent?.role === 'AXSecureTextField') {
      ctx.addIssue({ code: 'custom', message: 'Secure AX fields must be leaves' })
      break
    }
    if (parent?.virtualRows) {
      if (node.secure || node.hostedBy || (node.role !== 'AXRow' && node.role !== 'AXListItem'))
        ctx.addIssue({ code: 'custom', message: 'Invalid exposed AX row' })
      exposed.set(parent, (exposed.get(parent) ?? 0) + 1)
    }
    parents.push(node)
  }
  if (reasons.has('payload_limit') && reservedBytes < payload)
    ctx.addIssue({ code: 'custom', message: 'Invalid AX payload limit' })
  if (o.nodes.some(node => node.virtualRows && node.virtualRows.exposed !== exposed.get(node)))
    ctx.addIssue({ code: 'custom', message: 'Unverified virtual row count' })
  if (new Set(o.nodes.map(n => n.identity)).size !== o.nodes.length) ctx.addIssue({ code: 'custom', message: 'Duplicate AX identity' })
  if (o.scope !== 'application' && (!o.bounds || !o.windowId || !o.windows.some(w => w.id === o.windowId))) ctx.addIssue({ code: 'custom', message: 'Missing selected window' })
  if (o.scope === 'application' && (o.windowId !== undefined || o.bounds !== undefined)) ctx.addIssue({ code: 'custom', message: 'Application observation cannot supply window coordinates' })
  if (o.nodes.some(n => n.windowId !== undefined && !o.windows.some(w => w.id === n.windowId))) ctx.addIssue({ code: 'custom', message: 'Unknown node window' })
})
export const screenshotSchema = z.object({ revision: z.number().int().positive(), processId: z.number().int().positive(), windowId: z.string().regex(/^w[1-9][0-9]*$/), bounds: boundsSchema, sampledAt: z.number().finite().nonnegative(), windowNumber: z.number().int().positive(), width: z.number().int().positive().max(2048), height: z.number().int().positive().max(2048), png: z.string().max(23_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict()
export type ComputerObservation = z.infer<typeof observationSchema>
export type ComputerWindow = z.infer<typeof windowSchema>
export const statusSchema = z.object({ protocol: protocolSchema, accessibility: z.boolean(), screenRecording: z.boolean(), postEvent: z.boolean(), listenEvent: z.boolean(), screenshotSupported: z.boolean() }).strict()
