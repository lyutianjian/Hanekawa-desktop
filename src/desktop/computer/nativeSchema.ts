import { z } from 'zod/v3'
export const boundsSchema = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite().positive(), height: z.number().finite().positive() }).strict()
export const windowSchema = z.object({ id: z.string().regex(/^w[1-9][0-9]*$/), title: z.string().max(500), role: z.string().max(100), current: z.literal(true).optional(), bounds: boundsSchema }).strict()
export const appSchema = z.object({ bundleId: z.string().min(1).max(1024), name: z.string().max(500), processId: z.number().int().positive() }).strict()
export const listedAppSchema = appSchema.extend({ processId: z.number().int().positive().optional(), isRunning: z.boolean(),
  bundleName: z.string().min(1).max(1024).optional(), appPath: z.string().min(1).optional() }).strict()
export const launchTargetSchema = appSchema.omit({ processId: true }).extend({ appPath: z.string().min(1) }).strict()
const protocolSchema = z.literal('hanekawa-computer/13', { errorMap: () => ({ message: 'Incompatible Computer helper. Run npm run build:desktop and restart Hanekawa.' }) })
export const actionSchema = z.object({ performed: z.literal(true), observeRequired: z.literal(true),
  delivery: z.enum(['ax_semantic', 'bg_post_to_pid', 'bg_synthetic_focus', 'fg_physical']),
}).strict()
const processIdentitySchema = appSchema.omit({ name: true }).extend({ launchTimeMs: z.number().finite().nonnegative() })
export const helloSchema = processIdentitySchema.extend({ name: appSchema.shape.name, protocol: protocolSchema, windows: z.array(windowSchema).max(100) })
export const deliverySchema = z.enum(['not_delivered', 'unknown', 'delivered_unverified'])
export const reopenWindowsSchema = helloSchema.pick({ windows: true }).extend({ delivery: deliverySchema })
export const bindTargetSchema = z.union([helloSchema, launchTargetSchema])
export const resumeBindingSchema = processIdentitySchema.extend({
  windows: helloSchema.shape.windows, windowId: windowSchema.shape.id.optional(),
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
export const nodeSchema = z.object({ index: z.number().int().min(0).max(1499), hostedBy: z.literal('open_save_panel').optional(), identity: z.string().regex(/^n[1-9][0-9]*$/), depth: z.number().int().min(0).max(36), role: z.string().max(100), label: z.string().max(500), value: z.string().max(500), actions: z.array(z.string().max(100)).max(32), settable: z.boolean(), writableAttributes: z.array(z.enum(['AXValue', 'AXFocused', 'AXSelectedTextRange'])).max(3), selectedTextRange: z.object({ start: z.number().int().nonnegative(), length: z.number().int().nonnegative() }).strict().optional(), windowId: z.string().regex(/^w[1-9][0-9]*$/).optional(), enabled: z.boolean(), bounds: boundsSchema.optional() }).strict()
export type ComputerNode = z.infer<typeof nodeSchema>
export const observationSchema = z.object({ revision: z.number().int().positive(), processId: z.number().int().positive(), scope: z.enum(['window', 'application']), sampledAt: z.number().finite().nonnegative(), windowId: z.string().regex(/^w[1-9][0-9]*$/).optional(), windows: z.array(windowSchema).max(100), bounds: boundsSchema.optional(), nodes: z.array(nodeSchema).max(1500), truncated: z.boolean() }).strict().superRefine((o, ctx) => {
  if (new Set(o.nodes.map(n => n.index)).size !== o.nodes.length) ctx.addIssue({ code: 'custom', message: 'Duplicate AX index' })
  if (new Set(o.nodes.map(n => n.identity)).size !== o.nodes.length) ctx.addIssue({ code: 'custom', message: 'Duplicate AX identity' })
  if (o.scope === 'window' && (!o.bounds || !o.windowId || !o.windows.some(w => w.id === o.windowId))) ctx.addIssue({ code: 'custom', message: 'Missing selected window' })
  if (o.scope === 'application' && (o.windowId !== undefined || o.bounds !== undefined)) ctx.addIssue({ code: 'custom', message: 'Application observation cannot supply window coordinates' })
  if (o.nodes.some(n => n.windowId !== undefined && !o.windows.some(w => w.id === n.windowId))) ctx.addIssue({ code: 'custom', message: 'Unknown node window' })
})
export const screenshotSchema = z.object({ revision: z.number().int().positive(), processId: z.number().int().positive(), windowId: z.string().regex(/^w[1-9][0-9]*$/), bounds: boundsSchema, sampledAt: z.number().finite().nonnegative(), windowNumber: z.number().int().positive(), width: z.number().int().positive().max(4096), height: z.number().int().positive().max(4096), png: z.string().max(23_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict()
export type ComputerObservation = z.infer<typeof observationSchema>
export type ComputerWindow = z.infer<typeof windowSchema>
export const statusSchema = z.object({ protocol: protocolSchema, accessibility: z.boolean(), screenRecording: z.boolean(), postEvent: z.boolean(), listenEvent: z.boolean(), screenshotSupported: z.boolean() }).strict()
