import type { ComputerNode } from '../../src/desktop/computer/nativeSchema.js'

export function forumNodes(): ComputerNode[] {
  const nodes: ComputerNode[] = []
  function add(depth: number, role: string, label = '', value = '') {
    const index = nodes.length
    nodes.push({ index, identity: 'n' + (index + 1), depth, role, label, value,
      enabled: true, settable: false, writableAttributes: [], windowId: 'w1',
      actions: role === 'AXLink' ? ['AXPress'] : ['AXShowMenu', 'AXScrollToVisible'],
      bounds: { x: 0, y: 20 * index, width: 600, height: 20 } })
  }
  add(0, 'AXWindow', 'Forum')
  add(1, 'AXWebArea', 'Thread')
  for (let i = 0; i <= 10; i++) {
    add(2, 'AXGroup', '#' + i)
    for (let j = 0; j < 12; j++) add(3, 'AXLink', 'control-' + j)
    add(3, 'AXGroup')
    add(4, 'AXStaticText', '', 'BODY-' + i + '-END')
  }
  add(2, 'AXGroup', 'pagination')
  add(3, 'AXLink', 'page2')
  return nodes
}
