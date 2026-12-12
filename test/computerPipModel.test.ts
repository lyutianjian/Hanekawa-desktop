import assert from 'node:assert/strict'
import test from 'node:test'
import type { WireComputerBinding } from '../src/desktop/shellProtocol.js'
import { clampPipSize, constrainPip, defaultPipPreference, pipSelection, placePip, snapPip,
  type PipCorner } from '../src/desktop/renderer/model/computerPip.js'

const area = { width: 720, height: 520, obstacleTop: 420 }

test('the preview snaps to all four corners and keeps the composer clearance', () => {
  const positions: Record<PipCorner, [number, number]> = {
    'top-left': [20, 16], 'top-right': [420, 16],
    'bottom-left': [20, 264], 'bottom-right': [420, 264],
  }
  for (const [corner, [x, y]] of Object.entries(positions)) {
    assert.deepEqual(placePip(area, { ...defaultPipPreference, corner: corner as PipCorner }, 2),
      { x, y, width: 280, height: 140 })
    assert.equal(snapPip(area, defaultPipPreference, 2, { x, y }, { x: 0, y: 0 }), corner)
  }
  assert.equal(snapPip(area, defaultPipPreference, 2, { x: 212, y: 200 }, { x: 0.5, y: 0 }), 'bottom-right')
  const moving = constrainPip(area, { x: 960, y: 680, width: 280, height: 140 })
  assert.deepEqual(moving, { x: 420, y: 264, width: 280, height: 140 })
})

test('an expanding composer moves or shrinks the preview while keeping its aspect ratio', () => {
  const preference = { ...defaultPipPreference, corner: 'bottom-right' as const }
  assert.equal(placePip({ ...area, obstacleTop: 370 }, preference, 2)?.y, 214)
  const small = placePip({ ...area, obstacleTop: 180, width: 180 }, preference, 2)!
  assert.deepEqual(small, { x: 20, y: 94, width: 140, height: 70 })
  assert.equal(placePip({ ...area, obstacleTop: 60 }, preference, 2), undefined)
  assert.deepEqual([clampPipSize(130), clampPipSize(500)], [180, 420])
  assert.deepEqual(placePip(area, defaultPipPreference, 0.5), { x: 560, y: 16, width: 140, height: 280 })
})

test('only the active lane exposes its selected preview and eligible app tabs', () => {
  const binding = (appId: string, lane: string, previewOpen: boolean, previewAvailable = true): WireComputerBinding =>
    ({ appId, lane, previewOpen, previewAvailable, bundleId: appId, appName: appId })
  const bindings = [binding('first', '1', false), binding('second', '1', true),
    binding('locked', '1', true, false), binding('third', '2', true)]
  assert.deepEqual(pipSelection('1', bindings).tabs.map(app => app.appId), ['first', 'second'])
  assert.equal(pipSelection('1', bindings).selected?.appId, 'second')
  assert.equal(pipSelection('2', bindings).selected?.appId, 'third')
  assert.deepEqual(pipSelection(null, bindings), { tabs: [], selected: undefined })
  assert.strictEqual(pipSelection('3', bindings).selected, undefined)
})
