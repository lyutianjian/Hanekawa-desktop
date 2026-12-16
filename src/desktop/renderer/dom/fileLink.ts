import type { FileReference } from '../model/fileReference.js'
import { button } from './controls.js'

export type OpenReference = (reference: FileReference, menu?: boolean) => void

export function fileButton(className: string, label: string, title: string, reference: FileReference,
  open?: OpenReference, click?: () => void): HTMLButtonElement {
  const node = button(className, label, title, click ?? (() => open?.(reference)))
  if (open) node.addEventListener('contextmenu', event => {
    const selection = window.getSelection()
    if (selection?.toString().trim() && selection.containsNode(node, true)) return
    event.preventDefault()
    event.stopPropagation()
    open(reference, true)
  })
  return node
}
