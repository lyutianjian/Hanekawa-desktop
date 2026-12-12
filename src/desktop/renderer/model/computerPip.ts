import type { WireComputerBinding } from '../../shellProtocol.js'

export type PipCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
export interface PipPoint { x: number; y: number }
export interface PipArea { width: number; height: number; obstacleTop: number }
export interface PipRect extends PipPoint { width: number; height: number }
export interface PipPreference { corner: PipCorner; size: number }

export const defaultPipPreference: PipPreference = { corner: 'top-right', size: 280 }
const horizontalInset = 20
const verticalInset = 16

export function pipSelection(lane: string | null, bindings: readonly WireComputerBinding[]) {
  const tabs = lane === null ? [] : bindings.filter(binding => binding.lane === lane && binding.previewAvailable)
  return { tabs, selected: tabs.find(binding => binding.previewOpen) }
}

export function clampPipSize(size: number): number {
  return Math.min(420, Math.max(180, size))
}

function pipBounds(area: PipArea) {
  const bottom = Math.min(area.obstacleTop, area.height) - verticalInset
  return { width: area.width - horizontalInset * 2, height: bottom - verticalInset, bottom }
}

export function placePip(area: PipArea, preference: PipPreference, aspect: number): PipRect | undefined {
  const available = pipBounds(area)
  if (available.width < 32 || available.height < 32) return
  const longEdge = clampPipSize(preference.size)
  const naturalWidth = longEdge * Math.min(1, aspect)
  const naturalHeight = longEdge / Math.max(1, aspect)
  const scale = Math.min(1, available.width / naturalWidth, available.height / naturalHeight)
  const width = naturalWidth * scale
  const height = naturalHeight * scale
  return {
    x: preference.corner.endsWith('right') ? area.width - horizontalInset - width : horizontalInset,
    y: preference.corner.startsWith('bottom') ? available.bottom - height : verticalInset,
    width,
    height,
  }
}

export function constrainPip(area: PipArea, rect: PipRect): PipRect {
  return {
    ...rect,
    x: Math.min(area.width - horizontalInset - rect.width, Math.max(horizontalInset, rect.x)),
    y: Math.min(pipBounds(area).bottom - rect.height, Math.max(verticalInset, rect.y)),
  }
}

const corners: PipCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

export function snapPip(area: PipArea, preference: PipPreference, aspect: number, point: PipPoint, velocity: PipPoint): PipCorner {
  const x = point.x + velocity.x * 100
  const y = point.y + velocity.y * 100
  let best = preference.corner
  let distance = Infinity
  for (const corner of corners) {
    const place = placePip(area, { ...preference, corner }, aspect)
    if (!place) return best
    const candidate = Math.hypot(place.x - x, place.y - y)
    if (candidate < distance) { distance = candidate; best = corner }
  }
  return best
}
