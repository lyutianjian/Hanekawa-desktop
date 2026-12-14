import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { DesktopComputerHost } from '../src/desktop/computer/host.ts'
import { computerRows } from './computer-finder-name-wait.mjs'
import { assertCompleteFull } from './computer-native-observation.mjs'
import { createTestEnvironment } from './test-environment.mjs'

const fixtures = fileURLToPath(new URL('../test/fixtures/computer/', import.meta.url))
const syntheticCases = ['web-cold', 'web-warm', 'appkit', 'settings', 'chat', 'article', 'canvas']
const liveCases = ['electron', 'chromium', 'appkit']

async function syntheticFixture(root, scenario) {
  const processId = 4269, bundleId = 'fixture.synthetic'
  const executable = join(root, 'helper')
  assert.ok(!/[\r\n\s]/.test(process.execPath), 'Node shebang requires a simple path')
  writeFileSync(executable, '#!' + process.execPath + '\n' +
    readFileSync(join(fixtures, 'benchmark-helper.cjs'), 'utf8'), { mode: 0o700 })
  writeFileSync(join(root, 'config.json'), JSON.stringify({ scenario, processId, bundleId }))
  if (scenario === 'canvas') {
    await sharp({ create: { width: 8, height: 6, channels: 3, background: 'white' } }).png().toFile(join(root, 'blank.png'))
  }
  return { executable, processId, bundleId, app: bundleId, alive: () => true,
    read: () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) }
}

function one(items) {
  assert.equal(items.length, 1)
  return items[0]
}

function control(state, role, name) {
  return one(computerRows(state).filter(row => row.role === role && row.label === name)).ref
}

// Rebuild ancestry from public indentation, not protocol indices or a
// hard-coded DOM position. A second matching cell/button fails closed.
function tableRows(state) {
  assertCompleteFull(state)
  const rows = computerRows(state)
  const depth = row => row.line.match(/^\t*/)[0].length
  const table = one(rows.filter(row => ['AXTable', 'AXGrid'].includes(row.role)))
  const children = (parent) => {
    const start = rows.indexOf(parent) + 1
    let end = start
    while (end < rows.length && depth(rows[end]) > depth(parent)) end++
    return rows.slice(start, end)
  }
  return children(table).filter(row => row.role === 'AXRow').map(row => {
    // Cell-based NSTableView exposes its two text fields directly. Never
    // count a nested editor inside an AXCell as an additional column.
    const cells = children(row).filter(child => depth(child) === depth(row) + 1)
    assert.equal(cells.length, 2)
    assert.ok(cells.every(cell => cell.role === 'AXCell') ||
      (table.role === 'AXTable' && cells.every(cell => cell.role === 'AXTextField')))
    const [first, second] = cells.map(cell => [cell, ...children(cell)])
    const has = (text, column = first) => column.some(cell => cell.label === text || cell.value === text)
    return { row, second, has }
  })
}

async function web({ bound, read, full, action, stale, stats, fixture }) {
  const form = state => {
    assertCompleteFull(state)
    assert.ok(computerRows(state).some(row => row.role === 'AXWebArea'))
    const rows = computerRows(state).filter(row => ['AXComboBox', 'AXTextField'].includes(row.role))
    for (const name of ['Origin', 'Destination']) one(rows.filter(row => row.label === name))
    return one(rows.filter(row => row.label === 'Destination')).ref
  }
  const initial = { values: ['', ''], clicks: [0, 0], expanded: false }
  assert.deepEqual(await read(), initial)
  let ready = bound
  // An initially empty shell is a measurement, not a reason to discard
  // the first result, restart, or enable accessibility in the test.
  if (!computerRows(bound).some(row => row.label === 'Destination')) ready = await full()
  form(ready)
  stats.firstUsableMs = stats.calls.reduce((sum, call) => sum + call.ms, 0)
  stats.firstUsableCalls = stats.calls.length
  stats.markers = { retained: 2, total: 2 }
  const warm = await full()
  const target = form(warm)
  stats.warmReadMs = stats.calls.at(-1).ms
  if (fixture.synthetic) {
    assert.equal(bound.readiness?.reason, stats.scenario === 'web-cold' ? 'ax_wake' : undefined)
    assert.equal(warm.readiness, undefined)
  }
  const opened = { ...initial, values: ['', 'L'], expanded: true }
  await action({ operation: 'set_value', ref: target, value: 'L' }, async () => assert.deepEqual(await read(), opened))
  const grid = await full()
  const rows = tableRows(grid)
  assert.equal(rows.length, 2)
  const choose = city => one(one(rows.filter(r => r.has(city))).second.filter(c => c.role === 'AXButton' && c.label === 'Choose'))
  const wrong = choose('Lima')
  const right = choose('Lyon')
  assert.notEqual(wrong.ref, right.ref)
  const check = async () => assert.deepEqual(await read(), { values: ['', 'Lyon'], clicks: [0, 1], expanded: false })
  await action({ operation: 'click', ref: right.ref }, check)
  await stale(wrong.ref, check)
  const final = await full()
  form(final)
  assert.equal(one(computerRows(final).filter(row => row.label === 'Destination')).value, 'Lyon')
  await check()
}

async function appkit({ bound, read, full, action, stale, stats }) {
  const id = name => one(bound.windows.filter(w => w.title === 'Hanekawa Computer Fixture — ' + name)).id
  const a = id('A'), b = id('B')
  assert.notEqual(a, b)
  const current = bound.windows.filter(w => w.current)
  assert.equal(bound.windowId, current.length ? one(current).id : undefined)
  const before = await read()
  const items = ['item-0', 'item-1', 'item-2', 'item-3']
  for (const p of [before.A, before.B]) {
    assert.deepEqual([p.count, p.text, p.items, p.selectedRow], [0, '', items, -1])
  }
  const panel = async windowId => {
    const result = await full(windowId)
    assertCompleteFull(result)
    assert.equal(result.windowId, windowId)
    if (stats.real) assert.match(result.text, /\[redacted\]/)
    return result
  }
  const twin = control(await panel(b), 'AXButton', 'Increment')
  const first = await panel(a)
  stats.firstUsableMs = stats.calls.reduce((sum, call) => sum + call.ms, 0)
  stats.firstUsableCalls = stats.calls.length
  const target = control(first, 'AXButton', 'Increment')
  const count = async () => {
    const actual = await read()
    assert.deepEqual(actual.B, before.B)
    assert.deepEqual(actual.A, { ...before.A, count: 1 })
  }
  await action({ operation: 'click', ref: target }, count)
  await stale(twin, count)
  const reversed = items.toReversed()
  const afterA = { ...before.A, count: 1, items: reversed, selectedRow: 1 }
  await action({ operation: 'click', ref: control(await panel(a), 'AXButton', 'Reverse rows') },
    async () => assert.deepEqual(await read(), { A: afterA, B: before.B }))
  const table = tableRows(await panel(a))
  assert.equal(table.length, 4)
  for (const [i, row] of table.entries()) {
    assert.ok(row.has(reversed[i]) && row.has('cost-' + reversed[i].at(-1), row.second))
    assert.equal(/\bselected\b/.test(row.row.line), i === 1)
  }
  stats.markers = { retained: 8, total: 8 }
  const editor = async () => control(await panel(b), 'AXTextArea', 'Editable text')
  const text = '开头 😀\n' + '素材'.repeat(150) + ' needle 末尾'
  await action({ operation: 'set_value', ref: await editor(), value: text }, async () => {
    const actual = await read()
    assert.deepEqual(actual.A, afterA)
    assert.deepEqual(actual.B, { ...before.B, text, selection: actual.B.selection })
  })
  const selection = { start: text.indexOf('needle'), length: 6 }
  const check = async () => assert.deepEqual(await read(), { A: afterA, B: { ...before.B, text, selection } })
  await action({ operation: 'select_text', ref: await editor(), selection: { text: 'needle' } }, check)
  const observed = await panel(b)
  assert.ok(computerRows(observed).some(row => row.role === 'AXTextArea' &&
    row.line.includes('selectedTextRange=') && row.line.includes('"start":' + selection.start)))
  await check()
}

async function observations({ bound, call, full, stats }) {
  if (stats.scenario === 'settings') {
    assertCompleteFull(bound)
    const lines = computerRows(bound)
    for (const [label, flag] of [['Accounts', 'expanded'], ['Sync', 'unchecked'], ['Backups', 'checked']]) {
      assert.ok(one(lines.filter(row => row.label === label)).line.split(' ').includes(flag))
    }
  } else if (stats.scenario === 'chat') {
    const updated = await full()
    for (const [state, first] of [[bound, 1], [updated, 2]]) {
      assert.equal(state.complete, false)
      assert.deepEqual(state.truncationReasons, ['virtualized'])
      assert.match(state.text, /AX exposes 2\/500/)
      assert.deepEqual(computerRows(state).filter(row => row.role === 'AXStaticText').map(row => row.label),
        ['Message ' + first, 'Message ' + (first + 1)])
    }
  } else if (stats.scenario === 'canvas') {
    assert.equal(bound.complete, false)
    const image = await call({ operation: 'get_state', includeScreenshot: true })
    assert.equal(image.visual.ax, 'empty')
    assert.equal(image.atomic, false)
    assert.equal(image.complete, false)
    assert.deepEqual(image.truncationReasons, ['native_unknown'])
  } else {
    let page = bound
    const marks = []
    do {
      assert.equal(page.complete, false)
      assert.deepEqual(page.truncationReasons, ['output_budget'])
      assert.equal(page.snapshotId, bound.snapshotId)
      marks.push(...page.text.matchAll(/P(\d+):文{190}/g).map(m => Number(m[1])))
      stats.markers ??= { initial: marks.length, total: 180 }
      if (!page.nextCursor) break
      assert.ok(stats.calls.length < 8)
      page = await call({ operation: 'read_page', snapshotId: page.snapshotId, cursor: page.nextCursor })
    } while (true)
    assert.equal(page.remainingRows, 0)
    assert.deepEqual(marks.sort((a, b) => a - b), Array.from({ length: 180 }, (_, i) => i))
    stats.markers.retained = marks.length
  }
}

async function measure(fixture, stats) {
  const host = new DesktopComputerHost({ executable: fixture.executable, platform: 'darwin' })
  const sessionId = randomUUID()
  let approved = 0, appId
  const call = async input => {
    const entry = { operation: input.operation }
    stats.calls.push(entry)
    assert.ok(fixture.alive())
    const response = await host.run({ sessionId, input: appId ? { ...input, appId } : input, timeoutMs: 8000,
      approveApp: async target => ++approved === 1 && fixture.alive() &&
        target.bundleId === fixture.bundleId && target.processId === fixture.processId })
    assert.equal(response.envelope.ok, true)
    const data = response.envelope.data
    const diag = response.diagnostics
    assert.equal(Boolean(response.image), input.includeScreenshot === true)
    if (input.includeScreenshot) assert.ok(response.image.bytes.length > 0)
    assert.ok(fixture.alive())
    assert.doesNotMatch(data.text ?? '', /FIXTURE_SECRET_DO_NOT_LOG_9X/)
    assert.ok((data.text?.length ?? 0) <= 28000)
    if (appId) assert.equal(data.appId, appId)
    const rows = computerRows(data)
    const descriptions = rows.map(r => r.line.replace(/^\s*e\d+ /, ''))
    Object.assign(entry, { ms: diag.hostElapsedMs, observations: diag.observations,
      chars: diag.textChars, mode: data.mode, complete: data.complete, reasons: data.truncationReasons,
      readiness: data.readiness, effect: data.action?.effect.status, visual: data.visual?.ax,
      ...(data.mode === 'full' && { rows: rows.length, duplicateDescriptions: rows.length - new Set(descriptions).size }) })
    if (data.action) {
      entry.delivery = diag.delivery
      if (input.operation === 'click' && ['web-cold', 'electron', 'chromium'].includes(stats.scenario)) assert.ok(['bg_synthetic_focus', 'bg_post_to_pid'].includes(diag.delivery))
      else assert.equal(diag.delivery, 'ax_semantic')
    }
    return data
  }
  try {
    const bound = await call({ operation: 'bind', app: fixture.app, launchIfNeeded: false })
    appId = bound.appId
    assert.equal(approved, 1)
    assert.equal(bound.processId, fixture.processId)
    assert.equal(bound.bundleId, fixture.bundleId)
    assert.ok(host.hasApprovedBinding(sessionId, appId))
    const driver = {
      stats, fixture, bound, call, read: fixture.read,
      full: windowId => call({ operation: 'get_state', disableDiffing: true, windowId }),
      async action(input, verify) {
        stats.attempts++
        const result = await call(input)
        assert.equal(result.action.performed, true)
        await verify()
        stats.verifiedByFixture++
      },
      async stale(ref, verify) {
        await assert.rejects(call({ operation: 'click', ref }), { code: 'STALE_SNAPSHOT', delivery: 'not_delivered' })
        stats.calls.at(-1).rejected = 'STALE_SNAPSHOT'
        await verify()
      },
    }
    if (stats.scenario === 'appkit') await appkit(driver)
    else if (stats.scenario.startsWith('web-') || ['electron', 'chromium'].includes(stats.scenario)) await web(driver)
    else await observations(driver)
  } finally { await host.dispose() }
}

const args = process.argv.slice(2)
const live = liveCases.find(name => args.length === 1 && args[0] === '--live=' + name)
const report = { version: 1, node: process.version, platform: process.platform, arch: process.arch,
  evidence: live ? 'macOS AX fixture' : 'synthetic stdio (no AX IPC)', modelTokens: null, codex: null,
  skippedLive: liveCases.filter(name => name !== live), results: [] }
if (args.length && !live) throw new Error('Only --live=appkit, --live=electron or --live=chromium is accepted')
if ((live && process.platform !== 'darwin') || process.platform === 'win32') {
  report.blocked = 'Unsupported platform'
  process.exitCode = 77
} else {
  const env = createTestEnvironment('hanekawa-matrix-')
  try {
    for (const scenario of live ? [live] : syntheticCases) {
      const stats = { scenario, real: !!live, calls: [], attempts: 0, verifiedByFixture: 0 }
      report.results.push(stats)
      const root = join(env.root, scenario)
      mkdirSync(root)
      try {
        if (live) {
          const { withLiveFixture } = await import('./computer-benchmark-live.mjs')
          await withLiveFixture(scenario, root, env, stats, fixture => measure(fixture, stats))
        } else {
          const fixture = await syntheticFixture(root, scenario)
          await measure({ ...fixture, synthetic: true }, stats)
        }
        stats.status = 'passed'
      } catch (error) {
        // Never dump raw AX/DOM data, paths, secrets, titles or binary output.
        stats.status = error.blocked ? 'blocked' : 'failed'
        stats.code = /^[A-Z_]+$/.test(error.code) ? error.code : 'BENCHMARK_ERROR'
        stats.line = error.stack?.match(/computer-benchmark(?:-live)?\.mjs:(\d+)/)?.[1]
        process.exitCode = error.blocked ? 77 : 1
        break
      }
    }
  } finally { if (env.cleanup()) process.exitCode = 2 }
}
console.log(JSON.stringify(report))
