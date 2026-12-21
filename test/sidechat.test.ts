import test from 'node:test'
import assert from 'node:assert/strict'
import { SidechatBranch } from '../src/harness/sidechat.js'
import { detachedSnapshot } from '../src/harness/sidechatSnapshot.js'
import type { ModelContextItem, ModelProvider, ModelRequest } from '../src/harness/types.js'

function fixture(contextItems: ModelContextItem[] = []) {
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'offline',
    async createMessage(req) {
      requests.push(req)
      return { content: 'answer', toolCalls: [] }
    },
  }
  const source = { runtimeId: 'local', providerName: provider.name, model: 'model' }
  const parent = {
    async sidechatSnapshot() {
      return detachedSnapshot({ sessionId: 'parent', generation: 1, source, state: 'confirmed',
        contextItems, tools: [], allDeferredToolNames: [], trimmed: false, stableInputCount: contextItems.length })
    },
    async resolveSidechatModel() { return { model: source.model, provider } },
    getContextBudget: () => ({ contextWindow: 10000, usableContextWindow: 5000 }),
    async readSidechatImage() { return undefined },
  }
  return { parent, provider, requests }
}

test('budget cut keeps summary, policy and explicit quotes; no orphan Read or half-turn survives', async () => {
  const { parent, requests } = fixture([
    { kind: 'message', pinned: true, message: { role: 'user', id: 'summary', content: 'current plan', createdAt: '' } },
    { kind: 'tool_use', tool: 'Read', id: 'anchor', input: {} },
    { kind: 'tool_result', tool: 'Read', toolUseId: 'anchor', ok: true, content: 'huge'.repeat(20000) },
    { kind: 'message', message: { role: 'assistant', id: 'a', content: 'dependent wave', createdAt: '' } },
    { kind: 'tool_use', tool: 'Read', id: 'duplicate', input: {} },
    { kind: 'tool_result', tool: 'Read', toolUseId: 'duplicate', readAnchorId: 'anchor', ok: true, content: 'unchanged' },
  ])
  const branch = await SidechatBranch.open(parent)
  const reply = await branch.ask(parent, { text: 'what?', quotes: [{ source: { kind: 'message', sessionId: 'parent', messageId: 'a' }, text: 'marked' }] })
  assert.equal(reply.trimmed, true)
  assert.equal(requests[0]!.sidechat?.previousInputCount, 0)
  assert.doesNotMatch(JSON.stringify(requests[0]!.contextItems), /huge|unchanged|dependent wave|tool_use/)
  await assert.rejects(branch.ask(parent, { text: 'overflow'.repeat(20000) }), /容量/)
  assert.equal(requests.length, 1)
  await branch.ask(parent, { text: 'follow-up' })
  assert.match(JSON.stringify(requests[1]!.messages), /current plan.*只读侧聊.*marked.*what.*answer.*follow-up/)
  branch.close()
})

test('images are loaded only after history selection and only within provider limits', async () => {
  const image = { ownerSessionId: 'parent', name: 'image', mimeType: 'image/png' as const, byteLength: 2, width: 1, height: 1 }
  const { parent, provider, requests } = fixture([
    { kind: 'message', message: { id: 'photos', role: 'user', content: 'photos', createdAt: '',
      images: [{ ...image, id: 'old' }, { ...image, id: 'new' }] } },
  ])
  provider.maxImagesPerRequest = () => 1
  const loaded: string[] = []
  const loop = { ...parent, async readSidechatImage(ref: { id: string }) {
    loaded.push(ref.id)
    return { ok: true as const, value: { mimeType: image.mimeType, bytes: new Uint8Array([1, 2]) } }
  } }
  const branch = await SidechatBranch.open(loop)
  assert.equal((await branch.ask(loop, { text: 'which?' })).trimmed, true)
  assert.deepEqual(loaded, ['new'])
  assert.deepEqual([...requests[0]!.imageBytes!.keys()], ['new'])
  assert.deepEqual(requests[0]!.messages[0]!.images?.map(ref => ref.id), ['new'])
  provider.maxImageBytes = () => 1
  await branch.ask(loop, { text: 'again' })
  assert.deepEqual(loaded, ['new'])
  assert.equal(requests[1]!.imageBytes!.size, 0)
  assert.equal(requests[1]!.messages[0]!.content, requests[0]!.messages[0]!.content)
  provider.maxImageBytes = () => 100
  const followUp = await branch.ask(loop, { text: 'what changed?' })
  assert.equal(followUp.trimmed, false)
  assert.deepEqual(loaded, ['new'])
  assert.deepEqual(requests[2]!.contextItems!.slice(0, -2), requests[1]!.contextItems)
  branch.close()
})

test('a failed attempt does not commit missing images, a successful omission fixes the next prefix', async () => {
  const ref = { ownerSessionId: 'parent', id: 'one', name: 'image', mimeType: 'image/png' as const,
    byteLength: 2, width: 1, height: 1 }
  const { parent, provider, requests } = fixture([
    { kind: 'message', message: { id: 'photo', role: 'user', content: 'photo', createdAt: '', images: [ref] } },
  ])
  let available = false
  const loop = { ...parent, async readSidechatImage() {
    return available ? { ok: true as const, value: { mimeType: ref.mimeType, bytes: new Uint8Array([1, 2]) } } : undefined
  } }
  const branch = await SidechatBranch.open(loop)
  const answer = provider.createMessage
  provider.createMessage = async () => { throw new Error('offline') }
  await assert.rejects(branch.ask(loop, { text: 'describe' }), /offline/)
  available = true
  provider.createMessage = answer
  await branch.ask(loop, { text: 'describe' })
  assert.ok(requests[0]!.imageBytes?.has('one'))
  available = false
  await branch.ask(loop, { text: 'again' })
  assert.match(requests[1]!.messages[0]!.content, /省略/)
  available = true
  await branch.ask(loop, { text: 'continue' })
  assert.deepEqual(requests[2]!.contextItems!.slice(0, -2), requests[1]!.contextItems)
  assert.equal(requests[2]!.imageBytes, undefined)
  branch.close()
})

test('errors leave the previous prefix intact, close during delivery drops late text but settles usage', async () => {
  const { parent, provider } = fixture()
  const branch = await SidechatBranch.open(parent)
  provider.createMessage = async req => {
    req.onTextDelta?.('broken')
    throw new Error('offline')
  }
  await assert.rejects(branch.ask(parent, { text: 'failed attempt' }), /offline/)
  let settled = 0
  provider.createMessage = async req => {
    assert.doesNotMatch(JSON.stringify(req.messages), /broken|failed attempt/)
    branch.close()
    req.onTextDelta?.('too late')
    return { content: 'late', toolCalls: [], usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }
  }
  await assert.rejects(branch.ask(parent, { text: 'retry' }, {
    onTextDelta: () => assert.fail('late text'), onUsage: () => { settled++ },
  }), { name: 'AbortError' })
  assert.equal(settled, 1)
  assert.equal(branch.closed, true)
})

test('long side history trims whole turns without growing the prefix back or replaying old deltas', async () => {
  const { parent, provider, requests } = fixture()
  provider.createMessage = async req => {
    requests.push(req)
    return { content: requests.length === 1 ? 'very old answer'.repeat(2000) : 'recent answer', toolCalls: [] }
  }
  const branch = await SidechatBranch.open(parent)
  await branch.ask(parent, { text: 'old question' }, { onTextDelta: () => assert.fail('late delta') })
  requests[0]!.onTextDelta?.('late')
  const reply = await branch.ask(parent, { text: 'recent question' })
  assert.equal(reply.trimmed, true)
  assert.equal(requests[1]!.sidechat!.previousInputCount, 0)
  await branch.ask(parent, { text: 'and now?' })
  assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /old question|old answer/)
  assert.match(JSON.stringify(requests[2]!.messages), /recent question.*recent answer.*and now/)
  branch.close()
})
