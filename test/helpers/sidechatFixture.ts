import { z } from 'zod/v3'
import type { ContextChatMessage, ModelRequest, Tool } from '../../src/harness/types.js'

function message(id: string, role: 'user' | 'assistant', content: string): ContextChatMessage {
  return { kind: 'message', message: { id, role, content, createdAt: '2026-12-16T00:00:00Z' } }
}

function tool(name: string): Tool {
  return {
    name, description: 'Synthetic ' + name, riskLevel: 'safe',
    inputSchema: z.object({ path: z.string() }).strict(),
    execute: async () => { throw new Error('Declaration only') },
  }
}

// Hand-authored inputs for comparing adapters, not a fork implementation.
// The parent request is identical in both cases: its output is not yet input.
export function sidechatFixture(state: 'streaming' | 'completed') {
  const history = [
    message('u1', 'user', 'Compare A and B.'),
    message('a1', 'assistant', 'A is smaller.'),
    message('u2', 'user', 'Which is faster?'),
  ]
  const answer = message('a2', 'assistant', 'B is faster.')
  const rule = { ...message('rule', 'user', 'Answer from existing material only.'), responsesPolicy: true }
  const first = [
    ...history, ...(state === 'completed' ? [answer] : []),
    rule, message('boundary', 'user', 'End of inherited history.'),
    message('q1', 'user', 'What does this mean?\nSelection: B is faster'),
  ]
  const next = [...first, message('reply', 'assistant', 'Lower latency.'), message('q2', 'user', 'And A?')]
  const request = (contextItems: ContextChatMessage[], promptCacheKey: string): ModelRequest => ({
    model: 'fixture-model', system: 'Synthetic system', cacheSource: 'agent:test',
    tools: [tool('Read'), tool('List')], promptCacheKey, contextItems,
    messages: contextItems.map(item => item.message),
    cacheRuntime: { env: { HANEKAWA_PROMPT_CACHE_1H: '0' } },
  })
  return {
    parent: request(history, 'parent'), fork: request(first, 'branch'), followUp: request(next, 'branch'),
    answer: answer.message.content, rule: rule.message.content,
  }
}
