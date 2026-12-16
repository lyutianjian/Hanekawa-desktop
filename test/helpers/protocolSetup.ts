import type { TestContext } from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bootstrap } from '../../src/runtime/bootstrap.js'
import { SessionWorkspace } from '../../src/runtime/sessionWorkspace.js'
import { SessionStore } from '../../src/sessions/service.js'
import { MessageQueue } from '../../src/runtime/messageQueue.js'
import { SessionHost } from '../../src/runtime/protocol/host.js'
import { SessionClient } from '../../src/runtime/protocol/client.js'
import { createMemoryChannelPair } from '../../src/runtime/protocol/memoryChannel.js'

export function delayGate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

export async function protocolSetup(t: TestContext, queued = false, oauthTokenProvider?: import('../../src/config/oauth/types.js').ChatGptOAuthTokenProvider) {
  const testHome = await mkdtemp(path.join(tmpdir(), 'hanekawa-setup-home-'))
  const cwd = await mkdtemp(path.join(tmpdir(), 'hanekawa-setup-project-'))
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = testHome
  process.env.USERPROFILE = testHome
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const store = new SessionStore(cwd)
  await store.init()
  const session = store.createDraft()
  if (queued) {
    const queue = new MessageQueue(session.id, [], (id, record) => store.appendRecord(id, record))
    await queue.enqueue({ text: 'saved before setup' })
  }
  const project = await bootstrap({ oauthTokenProvider, cwd, store, session, confirmMcpTrust: async () => false })
  const workspace = new SessionWorkspace(project)
  const pane = workspace.adopt(project)
  const [server, remote] = createMemoryChannelPair()
  const host = new SessionHost({
    channel: server,
    project,
    scope: project,
    workspace,
    controller: pane.controller,
    runtimeSlot: pane.runtimeSlot,
    onPaneOpened: () => {},
    onPaneClosed: () => {},
  })
  const client = new SessionClient(remote)
  t.after(async () => {
    host.dispose()
    client.dispose()
    pane.close()
    await project.shutdown('test over')
  })
  await client.hello()
  const save = async () => {
    await project.config.save()
    await project.reloadSettings()
    return host.refreshAfterConfigChange({ rebuild: true, scope: 'models' })
  }
  const configure = async () => {
    project.config.setModelConfig('first', { provider: 'anthropic', model: 'first-model', apiKey: 'test-key' })
    await save()
  }
  return { project, pane, host, client, store, save, configure }
}
