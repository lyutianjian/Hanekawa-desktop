import assert from 'node:assert/strict'
import type { SessionRecord } from '../../src/harness/types.js'
import type { StubView } from './domStub.js'

/** A nested agent and an accepted plan, both belonging to the replay's session. */
export function replayRecords(): SessionRecord[] {
  const turn = { turnId: 't1', createdAt: '2026-10-10T00:00:01.000Z' }
  return [
    { ...turn, type: 'message', id: 'u', role: 'user', content: '检查' },
    { ...turn, type: 'tool_use', id: 'a', tool: 'Agent', input: { description: '核对草稿', subagent_type: 'explore', task: '检查' }, riskLevel: 'safe' },
    { ...turn, type: 'tool_result', id: 'ar', toolUseId: 'a', tool: 'Agent', ok: true, content: 'ok' },
    { ...turn, type: 'tool_use', id: 'p', tool: 'ExitPlanMode', input: {}, riskLevel: 'safe' },
    { ...turn, type: 'tool_result', id: 'pr', toolUseId: 'p', tool: 'ExitPlanMode', ok: true, content: 'ok' },
    { ...turn, type: 'plan_mode_outcome', id: 'decision', kind: 'exit_approved', requestId: 'r1', toolUseId: 'p', detail: 'approve_restore_keep', planContent: '# P' },
  ]
}

export function checkStaticReplay(find: (className: string) => StubView | undefined, click: (node: unknown) => void): void {
  const receipt = find('receipt-head')!
  assert.equal(receipt.tagName, 'DIV')
  assert.match(receipt.text, /已接受计划/)
  assert.equal(receipt.children.length, 1, 'no chevron')
  if (!find('agent-description')) click(find('run-line')!.node)
  const agent = find('agent-description')!
  assert.equal(agent.tagName, 'SPAN')
  assert.equal(agent.text, '核对草稿')
  for (const node of [receipt, agent]) {
    assert.equal(node.attributes.has('tabindex'), false)
    assert.equal(node.attributes.has('role'), false)
    assert.equal(node.attributes.has('aria-label'), false)
  }
}
