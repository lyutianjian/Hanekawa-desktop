import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkspaceApplicationService } from '../src/desktop/workspaceApplications.js'

const file = '/work/My 表格 "a" & b.csv'
const numbers = { bundle: 'com.apple.Numbers', name: 'Numbers表格.app', path: '/Applications/Numbers Creator Studio.app', systemDefault: false }
const text = { bundle: 'com.apple.TextEdit', name: '文本编辑.app', path: '/System/Applications/TextEdit.app', systemDefault: true }

function fixture(platform: NodeJS.Platform = 'darwin') {
  const state = {
    installed: [text, numbers],
    chosen: undefined as string | undefined,
    opened: [] as string[][],
    icons: [] as string[],
    fail: false,
    queries: 0,
  }
  const service = new WorkspaceApplicationService({
    platform,
    handlers: async () => { state.queries++; return state.installed },
    choose: async () => state.chosen,
    icon: async path => {
      state.icons.push(path)
      if (path === text.path) throw new Error('missing icon')
      return 'data:image/png;base64,abc'
    },
    openDefault: async path => { state.opened.push(['system', path]) },
    openEditor: async path => { state.opened.push(['editor', path]) },
    checkApp: async () => {},
    launch: async (app, path) => {
      if (state.fail) throw new Error('launch failure')
      state.opened.push([app, path])
    },
  })
  return { state, service }
}

const ok = async () => {}

test('application list uses stable bundle IDs, not names, paths or project editor settings', async () => {
  const { state, service } = fixture()
  state.installed.push({ ...text, path: '/Applications/duplicate.app', systemDefault: false })
  assert.deepEqual(state.icons, [])
  const result = await service.list(file)
  assert.equal(result.recommendedId, 'mac:com.apple.Numbers')
  assert.deepEqual(result.apps.map(item => item.id), ['mac:com.apple.TextEdit', 'mac:com.apple.Numbers', 'system', 'other'])
  assert.equal(result.apps[0].systemDefault, true)
  assert.equal(result.apps[0].icon, undefined)
  assert.equal(result.apps[1].icon, 'data:image/png;base64,abc')
  assert.equal(result.apps[1].name, 'Numbers表格')
  for (const item of state.installed) assert.ok(!JSON.stringify(result).includes(item.path))
  await service.list(file)
  assert.equal(state.icons.filter(path => path === numbers.path).length, 1)
  await service.open(file, 'mac:com.apple.Numbers', ok)
  assert.deepEqual(state.opened, [[numbers.path, file]])
})

test('all external document recommendations include old iWork and Creator Studio bundles', async () => {
  const { state, service } = fixture()
  for (const [suffix, bundle] of [
    ['HTM', 'Safari'], ['html', 'Safari'], ['XLS', 'iWork.Numbers'], ['xlsx', 'Numbers'],
    ['docx', 'iWork.Pages'], ['docx', 'Pages'], ['pptx', 'Keynote'], ['pptx', 'iWork.Keynote'], ['pdf', 'Preview'],
  ]) {
    state.installed = [{ ...numbers, bundle: 'com.apple.' + bundle }]
    assert.equal((await service.list('/work/doc.' + suffix)).recommendedId, 'mac:com.apple.' + bundle)
  }
})

test('missing recommendation uses system; stale or injected IDs never launch an alternative', async () => {
  const { state, service } = fixture()
  const before = await service.list(file)
  state.installed = [text]
  for (const id of [before.recommendedId!, '/Applications/Test.app', 'mac:unknown', 'editor']) {
    await assert.rejects(service.open(file, id, ok), /重新选择/)
  }
  assert.deepEqual(state.opened, [])
  assert.equal((await service.list(file)).recommendedId, 'system')
  await service.open(file, 'system', ok)
  assert.deepEqual(state.opened, [['system', file]])
})

test('unknown and executable targets require explicit app choice, never system execution', async () => {
  const { service, state } = fixture()
  for (const name of ['foo.command', 'run.exe', 'opaque']) {
    const result = await service.list(name)
    assert.equal(result.recommendedId, undefined)
    assert.ok(!result.apps.some(app => app.id === 'system'))
    await assert.rejects(service.open(name, 'system', ok), /具体应用/)
  }
  assert.deepEqual(state.opened, [])
})

test('cancel is not failure; picker and named launches recheck the session, preserving errors', async () => {
  const { service, state } = fixture()
  const stale = async () => { throw new Error('session changed') }
  assert.equal(await service.open(file, 'other', stale), false)
  state.chosen = '/Applications/Other App.app'
  for (const id of ['other', 'system', 'mac:com.apple.Numbers']) {
    await assert.rejects(service.open(file, id, stale), /session changed/)
  }
  state.fail = true
  await assert.rejects(service.open(file, 'mac:com.apple.Numbers', ok), /无法使用Numbers/)
  assert.deepEqual(state.opened, [])
  state.fail = false
  assert.equal(await service.open(file, 'other', ok), true)
  assert.deepEqual(state.opened, [[state.chosen, file]])
})

test('non-Mac system/editor fallback never queries Launch Services or accepts a mac ID', async () => {
  for (const platform of ['linux', 'win32'] as const) {
    const { state, service } = fixture(platform)
    assert.deepEqual((await service.list(file)).apps.map(a => a.id), ['system'])
    assert.equal((await service.list(file)).recommendedId, 'system')
    assert.equal((await service.list('src/app.ts')).recommendedId, undefined)
    await service.open('src/app.ts', 'editor', ok)
    await service.open(file, 'system', ok)
    await assert.rejects(service.open(file, 'mac:com.apple.Numbers', ok))
    assert.equal(state.queries, 0)
    assert.deepEqual(state.opened, [['editor', 'src/app.ts'], ['system', file]])
  }
})
