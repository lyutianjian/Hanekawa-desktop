import { visibleTurns } from '../model/transcriptAnchor.js'
import type { TranscriptTurn } from '../model/transcript.js'
import { el, reconcile } from './dom.js'

const WINDOW_THRESHOLD = 40

/** One height per question and answer. Gaps may be disjoint when a control
 * retains focus elsewhere or the reader is selecting across the viewport. */
export class TranscriptWindow {
  private readonly heights = new Map<string, number>()
  private offsets: number[] = []
  private lastQuestion = -1
  private readonly indices = new Map<string, number>()
  private gaps: HTMLElement[] = []
  private mounted = new Map<string, HTMLElement>()
  private revision = -1
  private visible: number[] = []
  private turns: readonly TranscriptTurn[] = []
  private readonly observer: ResizeObserver | undefined
  private width = 0
  private dirty = false
  private pressed?: EventTarget | null

  constructor(private readonly container: HTMLElement, readonly refresh: () => void) {
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(entries => {
        for (const { target, contentRect } of entries) {
          const id = (target as HTMLElement).dataset.turn
          if (!id || this.mounted.get(id) !== target || !contentRect.height) continue
          if (this.heights.get(id) === contentRect.height) continue
          this.heights.set(id, contentRect.height)
          if (id !== this.turns.at(-1)?.id) this.dirty = true
        }
        if (this.dirty) refresh()
      })
    }
  }

  press(target: EventTarget | null): void {
    this.pressed = target
  }

  reset(): void {
    if (this.active) this.observer?.disconnect()
    this.mounted.clear()
    this.gaps = []
    this.indices.clear()
    this.heights.clear()
    this.turns = []
    this.visible = []
    this.offsets = []
    this.revision = -1
    this.pressed = undefined
  }

  get active(): boolean {
    return this.turns.length > WINDOW_THRESHOLD
  }

  private rebuild(): void {
    this.offsets = [0]
    this.indices.clear()
    this.lastQuestion = -1
    let offset = 0
    this.turns.forEach((turn, i) => {
      this.indices.set(turn.id, i)
      if (turn.items.some(item => item.kind === 'user')) this.lastQuestion = i
      offset += this.heights.get(turn.id) ?? Math.max(72, turn.entries.length * 68)
      this.offsets.push(offset)
    })
    for (const id of this.heights.keys()) if (!this.indices.has(id)) this.heights.delete(id)
    this.dirty = false
  }

  select(
    turns: readonly TranscriptTurn[],
    revision: number,
    position: { following: boolean; target?: string; reader?: string },
  ): readonly TranscriptTurn[] {
    const { following, target, reader } = position
    if (turns.length <= WINDOW_THRESHOLD) {
      if (this.active) this.reset()
      return turns
    }
    this.turns = turns
    const width = this.container.clientWidth
    if (this.width !== width) {
      this.width = width
      this.heights.clear()
      this.dirty = true
    }
    if (this.revision !== revision || this.dirty) this.rebuild()
    this.revision = revision
    const height = this.container.clientHeight || 640
    const destination = target === undefined ? undefined : this.indices.get(target)
    const top = destination !== undefined ? this.offsets[destination]!
      : following ? this.offsets.at(-1)! - height : this.container.scrollTop
    const pins: number[] = []
    if (this.lastQuestion >= 0) pins.push(this.lastQuestion)
    const pinned = reader === undefined ? undefined : this.indices.get(reader)
    if (pinned !== undefined) pins.push(pinned)
    const selection = window.getSelection?.()
    let anchor: number | undefined
    let focus: number | undefined
    for (const [id, node] of this.mounted) {
      const index = this.indices.get(id)
      if (index === undefined) continue
      if (node.contains(document.activeElement) || (this.pressed && node.contains(this.pressed as Node))) pins.push(index)
      if (!selection || selection.isCollapsed) continue
      if (node.contains(selection.anchorNode)) anchor = index
      if (node.contains(selection.focusNode)) focus = index
    }
    if (anchor !== undefined) pins.push(anchor)
    if (focus !== undefined) pins.push(focus)
    if (anchor !== undefined && focus !== undefined) {
      for (let i = Math.min(anchor, focus); i <= Math.max(anchor, focus); i++) pins.push(i)
    }
    this.visible = visibleTurns(this.offsets, top, height, pins)
    return this.visible.map(i => turns[i]!)
  }

  place(groups: readonly HTMLElement[][]): HTMLElement[] {
    if (!this.active) return groups.flat()
    const nodes: HTMLElement[] = []
    const next = new Map<string, HTMLElement>()
    let gapCount = 0
    let start = 0
    this.visible.forEach((index, i) => {
      const id = this.turns[index]!.id
      if (index > start) {
        let gap = this.gaps[gapCount++]
        if (!gap) {
          gap = el('div', 'transcript-gap')
          gap.setAttribute('aria-hidden', 'true')
          this.gaps.push(gap)
        }
        const height = (this.offsets[index]! - this.offsets[start]!) + 'px'
        if (gap.style.height !== height) gap.style.height = height
        nodes.push(gap)
      }
      let node = this.mounted.get(id)
      if (!node) {
        node = el('div', 'transcript-turn')
        node.dataset.turn = id
        this.observer?.observe(node)
      }
      reconcile(node, groups[i]!)
      next.set(id, node)
      nodes.push(node)
      start = index + 1
    })
    for (const [id, node] of this.mounted) if (!next.has(id)) this.observer?.unobserve(node)
    this.gaps.length = gapCount
    this.mounted = next
    return nodes
  }
}
