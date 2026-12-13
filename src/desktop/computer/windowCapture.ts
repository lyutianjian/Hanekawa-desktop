import { z } from 'zod/v3'
import type { ComputerResponse } from '../../runtime/protocol/computerHost.js'
import { ComputerError } from './errors.js'
import { observationSchema, screenshotSchema, type ComputerObservation, type ComputerWindow } from './nativeSchema.js'
import { publicRows } from './publicRows.js'

export const combinedCaptureSchema = z.object({ screenshot: screenshotSchema, observation: observationSchema }).strict()
type Shot = z.infer<typeof screenshotSchema>
type Bounds = Shot['bounds']

function sameFrame(a: Bounds | undefined, b: Bounds) {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function captureFrame(windows: ComputerWindow[], id: string) {
  const matches = windows.filter(w => w.id === id)
  if (matches.length !== 1 || matches[0]!.role !== 'AXWindow')
    throw new ComputerError('WINDOW_CHANGED', 'An unambiguous AX window is required for a screenshot.')
  return matches[0]!.bounds
}

export function captureImage(shot: Shot, windowId: string, number: number, frame: Bounds, ax?: ComputerObservation): NonNullable<ComputerResponse['image']> {
  if (shot.windowId !== windowId || shot.windowNumber !== number || !sameFrame(frame, shot.bounds) ||
      (ax && (ax.scope !== 'window' || ax.windowId !== windowId || !sameFrame(ax.bounds, frame) ||
        !sameFrame(captureFrame(ax.windows, windowId), frame) || ax.nodes.some(n => n.windowId && n.windowId !== windowId))))
    throw new ComputerError('WINDOW_CHANGED', 'Window identity or geometry changed during capture.')
  if (ax && (ax.revision !== shot.revision + 1 || ax.sampledAt < shot.sampledAt))
    throw new ComputerError('DRIVER_LOST', 'Inconsistent screenshot and AX revisions. Bind again.')
  const bytes = Buffer.from(shot.png, 'base64')
  // A one-pixel difference per axis can result from integral raster sizes.
  const scale = Math.max(shot.width / frame.width, shot.height / frame.height)
  if (!Number.isFinite(scale) || scale <= 0 || scale * frame.width - shot.width > 1 || scale * frame.height - shot.height > 1 ||
      bytes.length < 45 || bytes.length >= 16_000_000 || bytes.toString('base64') !== shot.png ||
      !bytes.subarray(0, 16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')) ||
      bytes.readUInt32BE(16) !== shot.width || bytes.readUInt32BE(20) !== shot.height ||
      !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')))
    throw new ComputerError('DRIVER_LOST', 'Invalid native PNG or window scale.', 'unknown')
  return { bytes, name: 'computer-window.png', sample: {
    windowId, revision: shot.revision, sampledAt: shot.sampledAt,
    boundsInPoints: shot.bounds, imageSizeInPixels: { width: shot.width, height: shot.height },
  } }
}

/** Locators, not hit-test results. Only separately exposed, safe AX controls
 * entirely inside this frame may be correlated. Never reveal an omitted row,
 * a secure label, an attached sheet's geometry or a new semantic permission. */
export function visualContext(ax: ComputerObservation, visible: ReadonlySet<number>, complete: boolean) {
  const { rows, safe, pending } = publicRows(ax, false)
  const window = ax.bounds!
  const landmarks: Record<string, number[]> = {}
  const sheets = new Set<typeof rows[number]>()
  let controls = 0, placed = 0
  for (const row of rows) {
    const { node, parent } = row
    if (node.role === 'AXSheet' || (parent && sheets.has(parent))) { sheets.add(row); continue }
    if (!safe.has(row) || !visible.has(node.index) || !node.enabled || node.role === 'AXWindow' ||
        (!node.writableAttributes.length && !node.actions.some(a => a !== 'AXScrollToVisible' && a !== 'AXShowMenu'))) continue
    controls++
    const b = node.bounds
    if (placed >= 12 || !b || node.windowId !== ax.windowId) continue
    const x = b.x - window.x, y = b.y - window.y
    if (x < 0 || y < 0 || x + b.width > window.width || y + b.height > window.height) continue
    landmarks['e' + node.index] = [x, y, b.width, b.height]
    placed++
  }
  return { ax: !ax.nodes.length ? 'empty' : !complete || pending ? 'partial' : controls ? 'controls' : 'no_controls',
    ...(placed ? { landmarks } : {}), coordinateSpace: 'window-local-points' }
}
