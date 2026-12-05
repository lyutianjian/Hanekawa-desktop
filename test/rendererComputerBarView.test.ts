import assert from 'node:assert/strict'
import test from 'node:test'
import { installDomStub } from './helpers/domStub.js'
import { createComputerBarView } from '../src/desktop/renderer/dom/computerBarView.js'
import { computerBarView } from '../src/desktop/renderer/model/computerBar.js'

test('controlled-app pills follow the active lane, takeover and pending release', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const container = stub.createContainer('computer-bar')
  const releases: string[] = []
  const render = createComputerBarView(container, id => releases.push(id))
  const binding = { lane: 'lane', appId: 'a', bundleId: 'fixture', appName: '测试应用', active: true }
  render(computerBarView('other', [binding], new Set()))
  assert.equal(stub.inspect(container).hidden, true)
  render(computerBarView('lane', [binding], new Set()))
  const row = () => stub.inspect(container).children[0]!
  assert.match(row().children[0]!.text, /正在控制/)
  stub.click(row().children[1]!.node)
  render(computerBarView('lane', [{ ...binding, takenOver: true }], new Set(['a'])))
  assert.match(row().children[0]!.text, /用户接管/)
  stub.click(row().children[1]!.node)
  assert.deepEqual(releases, ['a'])
})
