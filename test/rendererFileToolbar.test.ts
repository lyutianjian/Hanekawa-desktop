import assert from 'node:assert/strict'
import test from 'node:test'
import { FileToolbar } from '../src/desktop/renderer/dom/fileToolbar.js'
import type { WorkspaceApplications } from '../src/runtime/protocol/workspaceFiles.js'
import { installDomStub } from './helpers/domStub.js'

test('a late application result cannot repaint a different tab, even across A → B → A', async t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const pending: ((list: WorkspaceApplications) => void)[] = []
  const toolbar = new FileToolbar({
    editors: { options: () => [], select: async () => assert.fail('must not change project editor') },
    applications: () => new Promise(resolve => pending.push(resolve)),
    run: async () => false, refresh: async () => {}, openFile() {}, tree() {}, report: assert.fail,
  })
  toolbar.render('a.html')
  toolbar.render('b.pdf')
  toolbar.render('a.html')
  const apps = (name: string) => ({ apps: [{ id: 'mac:' + name, name, icon: name }], recommendedId: 'mac:' + name })
  pending[2]!(apps('Current'))
  await Promise.resolve()
  pending[0]!(apps('Stale'))
  pending[1]!(apps('Other'))
  await Promise.resolve()
  assert.equal(toolbar.element.querySelector('.file-primary')?.getAttribute('aria-label'), '使用Current打开')
  assert.equal(toolbar.element.querySelector<HTMLImageElement>('.editor-app-icon')?.src, 'Current')
})
