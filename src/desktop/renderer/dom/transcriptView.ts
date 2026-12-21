import { flashQuote } from './quoteHighlight.js'
import { fileButton, type OpenReference } from './fileLink.js'
import { openTranscriptFind } from './transcriptFind.js'
import { TranscriptWindow } from './transcriptWindow.js'
import { stripAnsi } from '../model/ansi.js'
import { parseUnifiedPatch, patchPath, type PatchRows } from '../model/diffRows.js'
import { parseSearchResults, searchStats, type SearchResults } from '../model/searchResults.js'
import {
  EDIT_TOOLS,
  failureLabel,
  isExpanded,
  runHasTools,
  summarizeRun,
  THINKING_DONE_FALLBACK,
  THINKING_LIVE_LABEL,
  thoughtParts,
  type DisclosureState,
  type RunSummary,
} from '../model/thinking.js'
import {
  TranscriptTurns,
  type TranscriptTurn,
  toolStatusLabel,
  type ActivityRun,
  type ActivityStep,
  type PendingSendImage,
  type Receipt,
  type SubagentRun,
  type TranscriptEntry,
  type TranscriptItem,
  type TranscriptState,
} from '../model/transcript.js'
import { absoluteTime, footerFacts, relativeTime, splitTurnFooters, type TurnFooter } from '../model/turnFooter.js'
import { collectTurnEdits, type TurnEdits } from '../model/turnEdits.js'
import { anchorPadding, anchorTopGap, readingCandidate, TRANSCRIPT_PAD_VARIABLE, viewportPolicy } from '../model/transcriptAnchor.js'
import { splitUserMessage, type UserMessageSegment } from '../model/userMessage.js'
import { quoteToken, splitMessage, type SelectionQuote } from '../../../media/selectionQuotes.js'
import { quoteNode } from './quoteView.js'
import { pathTileNode } from './pathTile.js'
import { AGENT_TOOL, agentDescription } from '../model/subagentPanel.js'
import type { ImageAttachmentRef } from '../../../media/types.js'
import type { ToolErrorCode } from '../../../harness/types.js'
import {
  activityCarrier,
  rowLabel as statusLabel,
  settleRow,
  statusMeta,
  turnActivity,
  WAITING_CLOCK_AFTER_MS,
  type WaitingInput,
  type WaitingRow,
} from '../model/waiting.js'
import { callParts } from '../model/toolPhrases.js'
import { browserParams, browserRuns, type BrowserRun } from '../model/browserSteps.js'
import { COMPUTER_TOOL, computerParams, computerRuns, computerStepOf, type ComputerParam, type ComputerRun } from '../model/computerSteps.js'
import { drawnSteps } from '../model/memoryOps.js'
import { THREAD_STATUS_LABEL, threadTone } from '../model/coordinationStatus.js'
import type { ThreadNoteCard } from '../model/threadNotes.js'
import { failureCopyText, failureDetailFolds, type TurnFailureCard } from '../model/turnFailure.js'
import type { WireCommandInfo } from '../../../runtime/protocol/wire.js'
import type { WireThreadStatus } from '../../shellProtocol.js'
import { pausedTaskCard, TASK_LOCATE_FALLBACK_MS, type TaskCard, type TaskRowStatus } from '../model/tasks.js'
import { button } from './controls.js'
import { copyButton } from './copyButton.js'
import { OUTPUT_FOLD_LINES, foldOutput } from '../model/outputFold.js'
import { diffNode, diffStatNode, fileBadgeNode } from './diffView.js'
import { append, el, reconcile, show, type Child } from './dom.js'
import { icon, type IconName } from './icons.js'
import { markdownChildren } from './markdownView.js'
import { shellNodes } from './syntaxView.js'
import { createPresence, finishPresenceWithin, type Presence } from './presence.js'
import { motionDelay, motionPolicy } from './motion.js'
import { createTextSwap, createWidthTween, type TextSwap, type WidthTween } from './textSwap.js'
import { createNumberTween, type NumberTween } from './numberTween.js'
import { createWorkingMark, type WorkingMark } from './workingMarkView.js'
import type { MarkSpec } from '../model/workingMark.js'
import { modelName } from '../model/modelNames.js'

/**
 * Paints the transcript: loose items interleaved with activity runs.
 *
 * A run is the work between two pieces of prose, folded to one summary line
 * (「已运行 2 个命令，读取 2 个文件」) that opens into a card with a row per step; a
 * row opens again into the tool's own output. While the turn runs, its active
 * thought or tool row owns the live status — unless the checklist card is drawn,
 * which takes it so the line always reads below the card. Every head is a `<button>` with
 * `aria-expanded`, and a folded body is **absent rather than `hidden`**: the
 * transcript is `aria-live="polite"`, so a hidden-but-present streaming block is
 * text a screen reader announces that nobody asked for.
 *
 * ## Nodes are reused by id
 *
 * Each entry and each step keeps its element across paints, keyed by id. An
 * unchanged item is left untouched (its markdown is not even re-parsed); a changed
 * one is refilled *in place*, so the node the browser's scroll anchor points at is
 * still there. Keeping the *element* is only half of it: it also has to stay
 * **attached** — a node that leaves the document has its CSS animations restarted
 * and stops being an anchor — so every insertion here goes through `reconcile`,
 * which touches only the children that moved.
 *
 * The jump-to-bottom button is built here rather than in `paneSession.ts` because
 * every piece of scroll knowledge in the renderer already lives in this file. It is
 * appended to a host *outside* the scroller: an absolutely positioned child of a
 * scroll container would anchor to the bottom of the content rather than to the
 * viewport.
 */
export interface TranscriptView {
  /**
   * `disclosure` is the pane's absolute answer for every run and step.
   * `activity` is what the pane knows about the turn in flight — whether one is
   * running, when it started and which turn it is — and `model/waiting.ts` turns
   * that into the words and working mark on the active row. `undefined`
   * is an idle session: no live status is drawn. After a running turn ends,
   * the live status ends with the turn. `header` is fixed above every entry,
   * `trailer` below the last.
   */
  render(state: TranscriptState, disclosure: DisclosureState, activity?: WaitingInput, selectedSubagent?: string, header?: HTMLElement, trailer?: HTMLElement): void
  /**
   * Stops the live status's clock.
   *
   * The live line's elapsed time and animated token count change without a
   * paint, so their timers must stop when a pane goes to the background or is
   * disposed, even though it keeps its DOM.
   * The next `render` starts it again from the same `startedAt`.
   */
  stopClock(): void
  revealMessage(id: string, text?: string, offset?: number): boolean
  /**
   * `true` while the pane or the window is out of sight: the live mark stops
   * where it is (and the clock with it). `false` resumes the mark from that
   * frame, re-reading reduced motion; the next `render` restarts the clock.
   */
  syncMotion(hidden: boolean): void
  dispose(): void
  /** Capture the reading position before the composer or another region resizes. */
  beginLayoutChange(): void
  openFind(): void
}

export interface TranscriptHandlers {
  /** Optional action beside the copy button on a settled answer. */
  assistantAction?(item: TranscriptItem): HTMLElement
  onVisibleTurns?(turns: readonly TranscriptTurn[]): void
  onHistoryChanged?(turns: readonly TranscriptTurn[]): void
  /** `expanded` is what the row shows now, so the first click always inverts it. */
  onToggle(id: string, expanded: boolean): void
  /**
   * A plan receipt was clicked. `planContent` is the plan it was decided on, when
   * the record kept it; the pane opens the plan tab on it.
   */
  onOpenPlan?(planContent: string | undefined): void
  /** An `Agent` row was clicked: its run opens in the side panel, not in place. */
  onOpenSubagent?(id: string): void
  /** The status line's 「N 个后台任务」 button: opens (or closes) the background-task list. */
  onOpenBackgroundTasks?(): void
  /** Bring the pending approval or question card back into keyboard focus. */
  onFocusRequest?(kind: 'permission' | 'ask-user-question'): void
  onResolveSessionReference?(ref: string): Promise<{ title: string; projectName: string } | undefined>
  onRevealQuote?(quote: SelectionQuote): void
  onOpenSessionReference?(ref: string): void
  /** Search rows keep their original callback for detached thread views. */
  onOpenPath(path: string, line: number | undefined): void
  /** Only views backed by the source workspace enable local file links. */
  onFileReference?: OpenReference
  /**
   * An image beside a user bubble was clicked (S12). The pane opens the
   * window's fullscreen viewer, which asks the host for a screen-sized copy —
   * no `file://` read is opened to the renderer either way.
   */
  onViewImage(image: ImageAttachmentRef): void
  /**
   * The thumbnail the pane already holds for one attachment id, or `undefined`
   * while its on-demand load is still out. A *lookup*, not a map: the pane owns
   * the LRU behind it, and this file stays free of the fetch.
   */
  imageThumbUrl(imageId: string): string | undefined
  /**
   * The screen-sized copy of one screenshot's pixels, while an open browser row
   * is showing it. Fetched by the pane the first time that row opens, and gone
   * again once the row closes and the cache turns over; until it is in hand the
   * row draws the thumbnail.
   */
  imageViewUrl(imageId: string): string | undefined
  /**
   * A message's 复制 button. The pane owns the clipboard call: `navigator` is a
   * host object, and this file is the one under test against a hand-written DOM
   * stub. Resolves `true` once the text is on the clipboard.
   */
  onCopy(text: string): Promise<boolean>
  /**
   * A user message's 回退 button: `/rewind`, opened on that message's
   * checkpoint. Absent (the sub-agent panel) draws no button.
   */
  onRewind?(messageId: string): void
  /** Withdraw a staged or queued bubble into its pane's composer. */
  onEditPending?(itemId: string): void
  /** A thread note card's 查看: open that thread's session. Absent draws the button inert. */
  onOpenThread?(threadId: string): void
  /** A failed turn's 「打开服务商设置」. Absent (the sub-agent panel) draws no button. */
  onOpenProviderSettings?(): void
  /** A failed turn's 「重试」: run the turn again on its own message. Absent draws no button. */
  onRetryTurn?(failureId: string): void
  /** A context-overflow failure's 「压缩对话」: `/compact`. Absent draws no button. */
  onCompactConversation?(): void
  /** An edited-files card's row or 查看全部: the turn's changes in the side panel, `path` scrolled to. Absent draws no card. */
  onViewEdits?(edits: TurnEdits, path: string | undefined): void
  /**
   * The slash-command registry this lane completes from, read live.
   *
   * A user bubble draws the `/name` it opens with the way the composer drew it
   * while it was being typed, and which token that is — and whether it is a
   * skill, whose slash gives way to the package mark — is that registry's
   * answer, not the text's. A getter rather than an array: the list arrives
   * after the first paint and is replaced on reload, so the view cannot hold a
   * copy. Absent (a sub-agent panel, a thread timeline) draws that token as
   * plain text, and the signature keeps `undefined` so those bubbles are not
   * rebuilt on every paint.
   */
  commands?(): readonly WireCommandInfo[]
  /**
   * This transcript's working directory, read at paint time. A tool row names a
   * file inside it from there (「读取 src/a.ts」) and one outside in full
   * (「读取 ~/.hanekawa/AGENTS.md」). Absent (a replay with no scope of its own)
   * keeps every path as the tool was given it.
   */
  cwd?(): string | undefined
}

export function createTranscriptView(
  container: HTMLElement,
  floatHost: HTMLElement,
  handlers: TranscriptHandlers,
  // Detail panels scroll the whole page around the transcript.
  scrollHost: HTMLElement = container,
): TranscriptView {
  const jump = button(
    'scroll-bottom',
    '',
    '回到最新',
    () => {
      stopViewportMotion()
      following = true
      if (viewportPolicy({ event: 'return-latest', atBottom: false, streaming: false, measurable: true }) === 'follow-tail') {
        container.scrollTo({ top: container.scrollHeight, behavior: motionPolicy().scrollBehavior })
      }
      syncJump()
      if (requestKind) handlers.onFocusRequest?.(requestKind)
    },
  )
  // Two glyphs on one centre, switched by opacity rather than by `display`: the
  // arrow is what the button *is*, and the mark is what it must not lose while
  // the pointer happens to cross it.
  const jumpArrow = el('span', 'jump-arrow', icon('arrow-down'))
  const jumpMark = el('span', 'jump-mark')
  jumpMark.setAttribute('aria-hidden', 'true')
  const jumpRequest = el('span', 'jump-request', el('span', 'jump-request-dot'), '需要你的确认')
  jumpRequest.setAttribute('aria-hidden', 'true')
  jumpRequest.hidden = true
  append(jump, [jumpRequest, jumpArrow, jumpMark])
  jump.hidden = true
  floatHost.appendChild(jump)

  // The scroller spans the panel so the scrollbar stays at its edge. Inside
  // it, a capped column gives the user bubble's auto margin a right edge.
  //
  // Built once and kept: it is the scroller's only child, and rebuilding it would
  // undo the node reuse below at the very first level.
  const column = el('div', 'transcript-column')
  container.appendChild(column)

  let history = new TranscriptTurns()
  const settledTurns = new WeakMap<TranscriptTurn, ReturnType<typeof projectTurn>>()
  let refreshFrame: number | undefined
  let repaint: (() => void) | undefined
  let destination: string | undefined
  let currentTurns: readonly TranscriptTurn[] = []
  let find: ReturnType<typeof openTranscriptFind> | undefined
  let match: string | undefined
  const entryNodes = new Map<string, HTMLElement>()
  const overflowChecks = new Map<Element, () => void>()
  const viewport = new TranscriptWindow(scrollHost, () => {
    if (refreshFrame !== undefined || !observing || !viewport.active || document.hidden) return
    refreshFrame = requestAnimationFrame(() => {
      refreshFrame = undefined
      repaint?.()
    })
  })
  const cache = new Map<string, CachedNode>()
  const textSwaps = new Map<HTMLElement, TextSwap>()
  function textSwap(host: HTMLElement): TextSwap {
    let swap = textSwaps.get(host)
    if (!swap) {
      swap = createTextSwap(host, 'line-label')
      textSwaps.set(host, swap)
    }
    return swap
  }
  const refs = new Map<string, DisclosureRef>()
  const disclosures = new Map<string, { node: HTMLElement; presence: Presence }>()
  const seenDisclosures = new Set<string>()
  let generation: number | undefined
  type ReadingPosition = { node: HTMLElement; offset: number; turn?: string; entry?: string; entryOffset?: number }
  let readingPosition: ReadingPosition | undefined
  let guardedPosition: ReadingPosition | undefined
  let viewportFrame: number | undefined
  let viewportTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Whether the reader is following the tail — an *intent*, not a measurement.
   *
   * It used to be re-measured on every paint (「is the scroller within 24px of
   * its end」), and that broke on the turns that needed it most: a paint pins the
   * scroller to the end, then a step's unfold animation — or a sibling folding
   * away — moves the content by more than 24px *after* the paint, and the next
   * paint read the reader as 「scrolled up, reading history」. From then on the
   * tail was never followed again, the turn-end fold was withheld as 「being
   * read」, and the final answer landed below the viewport.
   *
   * So it is cleared only by the reader: a wheel or key that scrolls up, or a
   * drag of the scrollbar that leaves the end. Reaching the end again by any
   * means sets it, as do 「回到最新」 and a new question.
   */
  let following = true
  let dragging = false
  let touchY: number | undefined

  function positionOf(node: HTMLElement | undefined): ReadingPosition | undefined {
    const viewport = box(container)
    const rect = node && box(node)
    if (!node || !viewport || !rect) return undefined
    const position: ReadingPosition = { node, offset: rect.top - viewport.top }
    const turn = node.closest<HTMLElement>('.transcript-turn')
    if (turn) {
      position.turn = turn.dataset.turn
      for (const [id, root] of entryNodes) {
        if (!root.contains(node)) continue
        position.entry = id
        position.entryOffset = root.getBoundingClientRect().top - viewport.top
        break
      }
    }
    return position
  }

  function readingReference(): ReadingPosition | undefined {
    const viewport = box(container)
    if (!viewport) return undefined
    const candidates = [...column.querySelectorAll<HTMLElement>('.step-head, .run-line, p, .md-code, .item')]
    const boxes = new Map<number, ReturnType<typeof box>>()
    const boxAt = (index: number): ReturnType<typeof box> => {
      if (!boxes.has(index)) boxes.set(index, box(candidates[index]!))
      return boxes.get(index)
    }
    const index = readingCandidate(candidates.length, boxAt, viewport)
    return positionOf(index === undefined ? undefined : candidates[index])
  }

  function keepReadingPosition(position: ReadingPosition | undefined): void {
    if (!position) return
    const attached = column.contains(position.node)
    const node = attached ? position.node : position.entry && entryNodes.get(position.entry)
    const offset = attached ? position.offset : position.entryOffset
    if (!node || offset === undefined) return
    const shift = node.getBoundingClientRect().top - container.getBoundingClientRect().top - offset
    if (Math.abs(shift) > 0.5) container.scrollTop += shift
  }

  function stopViewportMotion(): void {
    if (viewportFrame !== undefined) cancelAnimationFrame(viewportFrame)
    viewportFrame = undefined
    clearTimeout(viewportTimer)
    viewportTimer = undefined
    guardedPosition = undefined
  }

  function beginLayoutChange(node?: HTMLElement): void {
    stopViewportMotion()
    if (document.hidden) return
    const policy = viewportPolicy({ event: node ? 'disclosure' : 'layout', atBottom: isScrolledToBottom(container), streaming: !anchorSettled, measurable: box(container) !== undefined })
    if (policy !== 'preserve-anchor') return
    guardedPosition = positionOf(node) ?? readingReference()
    if (!guardedPosition) return
    const frame = (): void => {
      keepReadingPosition(guardedPosition)
      viewportFrame = requestAnimationFrame(frame)
    }
    if (motionPolicy().animate && typeof requestAnimationFrame === 'function') viewportFrame = requestAnimationFrame(frame)
    viewportTimer = setTimeout(() => {
      keepReadingPosition(guardedPosition)
      stopViewportMotion()
    }, motionDelay(200))
    ;(viewportTimer as unknown as { unref?: () => void }).unref?.()
  }

  // A wheel, touch drag, scrollbar press or keyboard navigation owns the view.
  container.addEventListener('wheel', (event) => {
    stopViewportMotion()
    if (event.deltaY < 0) following = false
  }, { passive: true })
  container.addEventListener('touchstart', (event) => {
    stopViewportMotion()
    touchY = event.touches[0]?.clientY
  }, { passive: true })
  container.addEventListener('touchmove', (event) => {
    stopViewportMotion()
    const y = event.touches[0]?.clientY
    if (y !== undefined && touchY !== undefined && y > touchY) following = false
    touchY = y
  }, { passive: true })
  const endTouch = (): void => { touchY = undefined }
  container.addEventListener('touchend', endTouch)
  container.addEventListener('touchcancel', endTouch)
  container.addEventListener('pointerdown', (event) => {
    stopViewportMotion()
    // The scrollbar is the container's own box; a press on content is a click
    // or a selection, not a scroll.
    viewport.press(event.target)
    if (event.target === container) dragging = true
  })
  const endDrag = (): void => {
    dragging = false
    viewport.press(null)
  }
  const selectionChanged = (): void => {
    if (!viewport.active || !observing) return
    const selection = window.getSelection()
    if (selection?.isCollapsed || column.contains(selection?.anchorNode ?? null)) viewport.refresh()
  }
  if (scrollHost !== container) scrollHost.addEventListener('scroll', viewport.refresh)
  document.addEventListener('selectionchange', selectionChanged)
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
  container.addEventListener('keydown', (event) => {
    if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) stopViewportMotion()
    if (['PageUp', 'Home', 'ArrowUp'].includes(event.key)) following = false
  })

  // Re-arming takes the true end, not `isScrolledToBottom`'s 24px slack: a slow
  // wheel moves a few px per tick, and the slack would re-arm the follow after
  // each one, so the next paint snapped the reader straight back down.
  function atTail(): boolean {
    if (container.scrollHeight - container.scrollTop - container.clientHeight < 1) following = true
    return following
  }

  function followTail(): void {
    container.scrollTop = container.scrollHeight
  }

  // The status's pieces at the transcript's end.
  // Kept rather than looked up: every paint hands over the ones it placed, and the
  // clock writes the seconds; the number tween writes the tokens.
  let clockNode: HTMLElement | undefined
  let metaHost: HTMLElement | undefined
  let metaWidth: WidthTween | undefined
  let labelNode: HTMLElement | undefined
  let labelFromWidth: number | undefined
  let groupSuffix: string | undefined
  let status: { readonly row: WaitingRow; readonly tokens: number | undefined } | undefined
  let secondsNode: HTMLElement | undefined
  let tokenNode: HTMLElement | undefined
  let secondsShown = ''
  let tokensShown: number | undefined
  let tokenTween: NumberTween | undefined
  let clock: ReturnType<typeof setInterval> | undefined
  let clockFrom: number | undefined
  // The mark's carrier, kept the way `clockNode` is. One controller, created at
  // the first status line; `syncJump` decides whether it sits here or in the jump
  // button, from the two values below, because the scroll and resize paths have
  // no paint to tell them what the turn is doing.
  let markHost: HTMLElement | undefined
  let mark: WorkingMark | undefined
  /** A turn is in flight (`activity.isStreaming`), as of the last paint. */
  let running = false
  /** What the status line said the mark should be, as of the last paint. */
  let liveMark: MarkSpec | undefined
  let requestKind: 'permission' | 'ask-user-question' | undefined
  let statusAction: { readonly label: string; run(): void } | undefined
  const activateStatus = (): void => { statusAction?.run() }
  let statusEpoch: string | undefined
  let liveTurnId: string | undefined

  function resetStatusMeta(): void {
    metaWidth?.finish()
    metaWidth = undefined
    tokenTween?.finish()
    tokenTween = undefined
    secondsNode = tokenNode = undefined
    secondsShown = ''
    tokensShown = undefined
    clockNode?.replaceChildren()
  }

  function stopClock(): void {
    tokenTween?.finish()
    metaWidth?.finish()
    if (clock === undefined) return
    clearInterval(clock)
    clock = undefined
    clockFrom = undefined
  }

  function resizeStatusMeta(change: () => void): void {
    if (metaHost && clockNode) (metaWidth ??= createWidthTween(metaHost, clockNode)).update(change)
    else change()
  }

  function paintStatus(): void {
    if (!status || !labelNode || !clockNode) return
    const { row, tokens } = status
    const now = Date.now()
    const label = statusLabel(row, now)
    textSwap(labelNode).set(label, labelFromWidth)
    const head = labelNode.parentElement
    if (groupSuffix !== undefined && head && head.title !== label + groupSuffix) {
      head.title = label + groupSuffix
      head.setAttribute('aria-label', head.title)
    }
    labelFromWidth = undefined
    // Empty under the model's threshold: a short wait is not worth a number.
    const meta = row.startedAt === undefined ? [] : statusMeta(now - row.startedAt, tokens)
    const seconds = meta[0]
    if (seconds === undefined) {
      if (secondsNode) resetStatusMeta()
      return
    }
    if (seconds !== secondsShown) {
      secondsShown = seconds
      resizeStatusMeta(() => {
        if (!secondsNode) {
          secondsNode = el('span')
          clockNode!.replaceChildren(secondsNode)
        }
        secondsNode.textContent = seconds
      })
    }
    if (!motionPolicy().animate) tokenTween?.finish()
    const nextTokens = meta[1] === undefined ? undefined : tokens
    if (nextTokens === tokensShown) return
    tokensShown = nextTokens
    if (nextTokens === undefined) {
      tokenTween?.finish()
      tokenTween = undefined
      tokenNode = undefined
      resizeStatusMeta(() => clockNode!.replaceChildren(secondsNode!))
      return
    }
    if (!tokenNode) {
      const node = tokenNode = el('span')
      resizeStatusMeta(() => append(clockNode!, [el('span', 'line-sep', '·'), node]))
      tokenTween = createNumberTween((value) => {
        const text = statusMeta(WAITING_CLOCK_AFTER_MS, value)[1] ?? ''
        if (node.textContent !== text) resizeStatusMeta(() => { node.textContent = text })
      })
    }
    tokenTween!.set(nextTokens)
  }

  /**
   * 100ms, so the sub-second tenth `formatWorkedDuration` prints actually moves;
   * above a second the string only changes once a second, and a write is skipped
   * while what is shown is what it would say. The same tick handles idle text
   * and the last running tool without scheduling a timer per delta.
   *
   * Restarted only when the turn it counts changed, or a still-running clock
   * would be torn down and rebuilt once per repaint. `unref` is Node's, not the
   * browser's: it keeps a test process from being held open by a clock the view
   * legitimately still has running (`setInterval` returns a number in the
   * browser, where the call simply is not there).
   */
  function runClock(startedAt: number | undefined): void {
    if (clock !== undefined && clockFrom !== startedAt) stopClock()
    paintStatus()
    if (!status || document.hidden) {
      stopClock()
      return
    }
    if (clock !== undefined) return
    clockFrom = startedAt
    clock = setInterval(paintStatus, 100)
    ;(clock as unknown as { unref?: () => void }).unref?.()
  }

  /**
   * Whether the seat that owns the working mark is inside the viewport. The mark
   * belongs to the line that says what the turn is doing; the button is only its
   * fallback for when that line has scrolled out of sight.
   */
  function markOnScreen(): boolean {
    if (markHost === undefined) return false
    const seat = box(markHost)
    const view = box(container)
    return seat !== undefined && view !== undefined && seat.top < view.bottom && seat.bottom > view.top
  }

  /** Scroll, resize and paint share the jump thresholds and the single mark carrier. */
  function syncJump(): void {
    const detached = !atTail()
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight
    const visible = detached && distance > 200
    container.classList.toggle('has-bottom-fade', detached && distance > 8)
    // The button takes the mark only while the line that owns it is off screen:
    // a status line the reader can see already says what the turn is doing, and
    // pulling its mark into the button would leave that sentence unfinished.
    const inButton = visible && running && requestKind === undefined && !markOnScreen()
    show(jump, visible)
    show(jumpRequest, requestKind !== undefined)
    jump.classList.toggle('needs-input', requestKind !== undefined)
    jump.classList.toggle('is-working', inButton)
    const label = requestKind === undefined ? '回到最新' : '需要你的确认，滚动到底部并聚焦请求卡'
    jump.title = label
    jump.setAttribute('aria-label', label)
    const carrier = inButton ? jumpMark : markHost
    if (!running) mark?.end()
    else if (liveMark !== undefined && carrier !== undefined) (mark ??= createWorkingMark()).attach(carrier, liveMark)
    else mark?.hide()
  }

  /**
   * The user message the last paint anchored on. `undefined` until the first one
   * arrives, and again after a `transcript-reset` clears the pane — a session
   * switch back into a conversation therefore anchors once, which is the same
   * thing the scroll-to-bottom below it used to do on its own.
   */
  let anchorId: string | undefined
  /**
   * The pad written last paint. Kept because the measurement it feeds is taken
   * against `scrollHeight`, which *includes* the pad: without subtracting it
   * every paint would count the blank it wrote last time as content, and the pad
   * would collapse to its floor on the second frame of every turn. Remembering
   * the number is exact and costs nothing; zeroing the pad to measure without it
   * would cost a second layout and let the browser clamp `scrollTop` against the
   * shorter scroller in between.
   */
  let pad = 0
  /** The anchor's node and its gap, for a re-measurement between paints. */
  let anchorNode: HTMLElement | undefined
  let anchorFirst = false
  /**
   * Whether the last paint found no turn in flight. Kept for the same reason
   * `anchorFirst` is: the resize path re-runs the pad without a paint to tell
   * it what the session is doing, and a resize that recomputed a settled
   * transcript as a streaming one would put the screenful of blank back.
   */
  let anchorSettled = true
  let anchorHoldPadding = false

  // Both halves are needed, and they share the one predicate so they cannot
  // disagree at its 24px boundary. `scroll` is the obvious trigger; the paint
  // below is the other one, because the *content* can move the verdict with no
  // scroll event at all — a `turn-end` dropping a draft or a `transcript-reset`
  // shortens the scroller under a reader who is then already at the tail.
  container.addEventListener('scroll', () => {
    container.classList.toggle('scrolled', container.scrollTop > 0)
    if (dragging && !isScrolledToBottom(container)) following = false
    viewport.refresh()
    syncJump()
    if (!guardedPosition) readingPosition = atTail() ? undefined : readingReference()
  })

  /**
   * The pad again, without the scroll: the length it should be depends on the
   * viewport, and the viewport moves without the transcript repainting.
   *
   * Twice, at least. The canvas header is `hidden` until the lane has an
   * identity, so the first paint of a restored session measures a scroller some
   * 36px taller than the one it ends up in — and nothing repaints the transcript
   * when the header arrives. The composer is the other: it grows a line at a
   * time as the user types, and every line of it comes off the transcript.
   * Either way a stale pad is a scroller with travel left in it, which the tail
   * follow then spends by sliding the question off its gap.
   *
   * `moved: false` — a resize is not a new question, and hauling the reader back
   * to the anchor because they opened a panel is exactly the yank this file
   * avoids everywhere else.
   */
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (document.hidden) return
      viewport.refresh()
      const policy = viewportPolicy({ event: 'resize', atBottom: atTail(), streaming: !anchorSettled, measurable: true })
      if (anchorNode !== undefined) {
        pad = liftAnchor(container, column, anchorNode, {
          first: anchorFirst,
          moved: false,
          settled: anchorSettled,
          pad,
          holdPadding: anchorHoldPadding,
        }).pad
      }
      // The content is observed too: a step unfolding or folding runs for a few
      // frames after the paint that started it, and a reader following the tail
      // stays on it for every one of them.
      if (following && !guardedPosition) {
        if (!isScrolledToBottom(container)) followTail()
      } else if (policy === 'preserve-anchor') keepReadingPosition(guardedPosition ?? readingPosition)
      syncJump()
    }) : undefined
  // Both clamped bubbles and thought labels depend on the width after layout.
  const overflowObserver = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    for (const { target } of entries) overflowChecks.get(target)?.()
  }) : undefined
  let observing = false
  let taskFlash: ReturnType<typeof setTimeout> | undefined

  function finishTaskFlash(): void {
    clearTimeout(taskFlash)
    taskFlash = undefined
    cache.get(TASK_CARD_KEY)?.node.classList.remove('flash')
  }

  /** Brings the card into view and pulses its outline; nothing when no card is drawn. */
  function locateTaskCard(): void {
    const card = cache.get(TASK_CARD_KEY)?.node
    if (!card) return
    finishTaskFlash()
    card.scrollIntoView({ block: 'nearest', behavior: motionPolicy().scrollBehavior })
    // A layout read between removing and re-adding the class restarts the pulse.
    card.getBoundingClientRect()
    card.classList.add('flash')
    taskFlash = setTimeout(finishTaskFlash, motionDelay(TASK_LOCATE_FALLBACK_MS))
    ;(taskFlash as unknown as { unref?: () => void }).unref?.()
  }

  function stopMotion(): void {
    stopClock()
    find?.close()
    stopViewportMotion()
    finishPresenceWithin(container)
    for (const swap of textSwaps.values()) swap.finish()
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    refreshFrame = undefined
    resizeObserver?.disconnect()
    observing = false
  }

  // Find and quote navigation must both materialize off-screen virtualized turns.
  function revealEntry(turn: string, id: string): HTMLElement | undefined {
    stopViewportMotion()
    destination = turn
    try { repaint?.() } finally { destination = undefined }
    following = false
    const node = entryNodes.get(id)
    node?.scrollIntoView({ block: 'center', behavior: 'instant' })
    readingPosition = readingReference()
    syncJump()
    return node
  }

  const view: TranscriptView = {
    revealMessage(id, text, offset) {
      for (const turn of currentTurns) {
        const item = turn.items.find(item => (item.kind === 'user' || item.kind === 'assistant') && (item.messageId ?? item.id) === id)
        if (!item) continue
        const entry = revealEntry(turn.id, item.id)
        if (!entry || !text) return !!entry
        const clamped = entry.querySelector<HTMLElement>('.user-bubble.clamped .user-text')
        if (clamped && clamped.scrollHeight > clamped.clientHeight + 1) handlers.onToggle(item.id, false)
        const node = entryNodes.get(item.id)!
        const root = node.querySelector<HTMLElement>('.user-text') ?? node
        // A whole-answer quote carries Markdown source, while a selection carries rendered text.
        const whole = item.kind === 'assistant' && text === item.text && offset === undefined
        const meta = whole ? root.querySelector('.item-meta') : null
        const excerpt = whole ? root.textContent!.slice(0, root.textContent!.length - (meta?.textContent?.length ?? 0)) : text
        flashQuote(root, scrollHost, excerpt, offset)
        readingPosition = readingReference()
        syncJump()
        return true
      }
      return false
    },
    beginLayoutChange: () => beginLayoutChange(),
    openFind() {
      if (find) return find.select()
      find = openTranscriptFind(floatHost, () => currentTurns, result => {
        if (match) entryNodes.get(match)?.classList.remove('find-match')
        match = result?.id
        if (!result) return
        revealEntry(result.turn, result.id)
      }, () => { find = undefined })
    },
    stopClock: stopMotion,
    syncMotion(hidden) {
      if (hidden) stopMotion()
      else if (!motionPolicy().animate) tokenTween?.finish()
      mark?.syncMotion(hidden)
    },
    dispose() {
      stopMotion()
      viewport.reset()
      overflowChecks.clear()
      entryNodes.clear()
      currentTurns = []
      repaint = undefined
      statusAction = undefined
      overflowObserver?.disconnect()
      clearTimeout(taskFlash)
      mark?.dispose()
      if (scrollHost !== container) scrollHost.removeEventListener('scroll', viewport.refresh)
      document.removeEventListener('selectionchange', selectionChanged)
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
      for (const entry of disclosures.values()) entry.presence.dispose()
      disclosures.clear()
      textSwaps.clear()
      cache.clear()
      refs.clear()
      seenDisclosures.clear()
    },
    render(state, disclosure, activity, selectedSubagent, header, trailer) {
      repaint = () => view.render(state, disclosure, activity, selectedSubagent, header, trailer)
      if (!document.hidden && !observing) {
        resizeObserver?.observe(container)
        resizeObserver?.observe(column)
        observing = true
      }
      if (generation !== state.generation) {
        stopViewportMotion()
        readingPosition = undefined
        for (const entry of disclosures.values()) entry.presence.dispose()
        disclosures.clear()
        seenDisclosures.clear()
        for (const swap of textSwaps.values()) swap.finish()
        textSwaps.clear()
        cache.clear()
        refs.clear()
        clockNode = labelNode = markHost = metaHost = undefined
        statusEpoch = undefined
        status = undefined
        resetStatusMeta()
        anchorId = undefined
        find?.close()
        viewport.reset()
        overflowChecks.clear()
        if (generation !== undefined) {
          overflowObserver?.disconnect()
          following = true
        }
        history = new TranscriptTurns()
        generation = state.generation
      }
      const atBottom = atTail()
      const before = guardedPosition ?? (!atBottom ? readingReference() : undefined)
      const wasSettled = anchorSettled
      const revision = history.revision
      const turns = history.update(state.items)
      currentTurns = turns
      if (revision !== history.revision) handlers.onHistoryChanged?.(turns)
      const shown = viewport.select(turns, history.revision, {
        following: scrollHost === container && atBottom,
        target: destination,
        reader: before?.turn,
      })
      const streaming = activity?.isStreaming === true
      const entries: TranscriptEntry[] = []
      const footers = new Map<number, TurnFooter>()
      const edits = new Map<number, TurnEdits>()
      const lengths: number[] = []
      for (const turn of shown) {
        const dynamic = turn === turns.at(-1) || (activity?.outputTokenTurnId !== undefined &&
          turn.items.some(item => item.turnId === activity.outputTokenTurnId))
        let projection = dynamic ? undefined : settledTurns.get(turn)
        if (!projection) {
          projection = projectTurn(turn, dynamic ? activity : undefined, !!handlers.onViewEdits)
          if (!dynamic) settledTurns.set(turn, projection)
        }
        if (activity) {
          for (const [index, footer] of projection.footers) footers.set(entries.length + index, footer)
          for (const [index, edit] of projection.edits) edits.set(entries.length + index, edit)
        }
        lengths.push(projection.entries.length)
        for (const entry of projection.entries) entries.push(entry)
      }
      const live = turnActivity(entries, activity ?? IDLE)
      if (streaming && (liveTurnId !== activity.turnId || clockFrom !== activity.startedAt)) resetStatusMeta()
      liveTurnId = streaming ? activity.turnId : undefined
      requestKind = live.mark?.state === 'blocked'
        ? activity?.asking === undefined ? 'permission' : 'ask-user-question'
        : undefined
      const focused = new Set<string>()
      const selected = new Set<string>()
      const selection = window.getSelection?.()
      for (const entry of entries) {
        const id = entry.kind === 'run' ? entry.run.id : entry.item.id
        const key = entry.kind === 'run' ? id : itemKey(entry.item)
        const node = cache.get(key)?.node
        if (!node) continue
        if (node.contains(document.activeElement)) focused.add(id)
        if (selection && !selection.isCollapsed
          && (node.contains(selection.anchorNode) || node.contains(selection.focusNode))) selected.add(id)
      }
      const card = activity?.taskCard && (live.mark?.state === 'blocked' ? pausedTaskCard(activity.taskCard) : activity.taskCard)
      // The card owns the tail while it is drawn: it takes the status off any row
      // that would carry it, or the line would sit above the card for a tool and
      // below it for the gap between steps.
      const carrierId = card ? undefined : activityCarrier(entries, live)
      const epoch = carrierId ?? (live.mark?.state === 'blocked' ? 'blocked' : 'waiting')
      const shownLabelWidth = statusEpoch !== epoch ? labelNode?.getBoundingClientRect().width : undefined
      statusEpoch = epoch
      const afterPaint: Array<() => void> = []
      // A paint that draws no status hands nothing over, and nothing stale stays live.
      const shownClock = clockNode
      const shownLabel = labelNode
      clockNode = labelNode = markHost = metaHost = undefined
      const painter = createPainter(cache, refs, disclosures, seenDisclosures, disclosure, {
        ...handlers,
        onToggle(id, expanded) {
          const head = cache.get(`run-head:${id}`)?.node ?? cache.get(`thinking-head:${id}`)?.node
            ?? cache.get(`tool-head:${id}`)?.node ?? cache.get(`item:${id}`)?.node
          beginLayoutChange(head)
          handlers.onToggle(id, expanded)
        },
      }, {
        selectedSubagent,
        carrierId,
        activityLabel: live.row?.label,
        keepClock: (span, host) => { clockNode = span; metaHost = host },
        keepLabel: (span, suffix) => { labelNode = span; groupSuffix = suffix },
        swapText: (host, text) => afterPaint.push(() => textSwap(host).set(text)),
        keepMark: (host) => { markHost = host },
        locateTaskCard,
        afterPaint: (run) => afterPaint.push(run),
        observeOverflow(node, check) {
          // A new label can overflow without changing the size of its flex box.
          if (overflowChecks.has(node)) overflowObserver?.unobserve(node)
          if (!check) {
            overflowChecks.delete(node)
            return
          }
          overflowChecks.set(node, check)
          overflowObserver?.observe(node)
        },
      })
      // 回退 rewinds to the turn's opening message, so only the newest settled turn offers it.
      const lastTurn = activity?.isStreaming === true ? undefined : Math.max(-1, ...footers.keys())
      const cards = new Map([...edits].map(([index, turn]) => [index, editsCardNode(painter, turn, index === lastTurn)]))
      const tasks = activity?.backgroundTasks ?? 0
      const nodes = entries.map((entry, index) => entryNode(painter, entry, footers.get(index), activity !== undefined, cards.get(index)))
      const row = live.row
      status = row ? {
        row: settleRow(row, status?.row, Date.now()),
        tokens: activity?.outputTokens,
      } : undefined
      if (card) nodes.push(taskCardNode(painter, card))
      statusAction = undefined
      if (requestKind && handlers.onFocusRequest) {
        const kind = requestKind
        statusAction = {
          label: kind === 'permission' ? '查看待确认请求' : '查看提问',
          run: () => handlers.onFocusRequest?.(kind),
        }
      }
      if (row && carrierId === undefined) {
        const waiting = waitingNode(painter, tasks, statusAction?.label, activateStatus)
        waiting.dataset.state = live.mark?.state
        nodes.push(waiting)
      }
      else if (tasks > 0 && painter.onOpenBackgroundTasks) nodes.push(idleStatusNode(painter, tasks))
      labelFromWidth = labelNode !== shownLabel ? shownLabelWidth : undefined
      if (clockNode !== shownClock) resetStatusMeta()
      let index = 0
      const groups = lengths.map(length => {
        const group: HTMLElement[] = []
        const end = index + length
        for (; index < end; index++) {
          group.push(nodes[index]!)
          const footer = footers.get(index)
          const entry = entries[index]!
          if (!footer || (entry.kind === 'item' && entry.item.kind === 'assistant')) continue
          const card = cards.get(index)
          if (card) group.push(card)
          group.push(footerNode(painter, footer))
        }
        return group
      })
      painter.prune()
      reconcile(column, [header, ...viewport.place(groups), ...nodes.slice(index), trailer])
      for (const node of overflowChecks.keys()) {
        if (column.contains(node)) continue
        overflowObserver?.unobserve(node)
        overflowChecks.delete(node)
      }
      entryNodes.clear()
      entries.forEach((entry, i) => entryNodes.set(entry.kind === 'item' ? entry.item.id : entry.run.id, nodes[i]!))
      if (match) entryNodes.get(match)?.classList.add('find-match')
      handlers.onVisibleTurns?.(shown)
      for (const run of afterPaint) run()
      for (const [host, swap] of textSwaps) {
        if (!column.contains(host)) {
          swap.finish()
          textSwaps.delete(host)
        }
      }
      runClock(row?.startedAt)
      // Read by the `syncJump` at the end of this paint, after the reconcile has
      // put both carriers in the document.
      running = activity?.isStreaming === true
      liveMark = live.mark

      // The turn the reader is looking at: the newest user message. Read off the
      // *entries* rather than off `state.items`, because what the lift needs is
      // the node, and only this list is in node order.
      const at = lastUserEntry(entries)
      const anchor = at === undefined ? undefined : entries[at]
      const next = anchor?.kind === 'item' ? anchor.item.id : undefined
      const moved = next !== undefined && next !== anchorId
      if (moved) {
        stopViewportMotion()
        following = true
      }
      // The pane's own flag rather than anything `turnActivity` decided: the
      // session's `isStreaming` is the one honest source for 「the turn is over」.
      const settled = activity?.isStreaming !== true
      anchorSettled = settled
      anchorHoldPadding = settled && !moved && (!atBottom || focused.size > 0 || selected.size > 0)
      // The transition is attached only while the pad is resting. During a turn
      // it shortens on every token, and an animated `padding-bottom` would lag
      // the tail follow by a frame each time — a transcript that shivers for as
      // long as the answer runs.
      column.classList.toggle('settling', settled && !anchorHoldPadding)
      // A transcript with no user message — a reset pane, or one showing only
      // startup notices — drops the pad rather than keeping the last one it was
      // given; nothing in it is anchored, so there is nothing to hold up.
      let lifted = false
      if (at === undefined) {
        pad = 0
        anchorId = undefined
        anchorNode = undefined
        column.style.setProperty(TRANSCRIPT_PAD_VARIABLE, '0px')
      } else {
        anchorNode = nodes[at]!
        anchorFirst = at === 0 && !header
        const lift = liftAnchor(container, column, nodes[at]!, { first: at === 0 && !header, moved, settled, pad, holdPadding: anchorHoldPadding })
        pad = lift.pad
        lifted = lift.lifted
        // The anchor is only *spent* once it could actually be measured. A pane
        // painted before it has any layout — still hidden, or built in the
        // background — would otherwise use up the one paint that was allowed to
        // lift the question and leave it wherever the flow had put it.
        if (lift.measured) anchorId = next
      }

      // Follow the tail only if the user was already there, so reading back
      // through a long turn is not yanked away on every token. Skipped when the
      // lift already placed the scroller — it put the anchor at the top, which
      // *is* the end of the padded content, and running both would be one
      // assignment fighting the other.
      const policy = viewportPolicy({
        event: guardedPosition ? 'disclosure' : settled && !wasSettled ? 'turn-end' : 'stream',
        atBottom, streaming: !settled, measurable: box(container) !== undefined,
      })
      if (!lifted && policy === 'follow-tail') followTail()
      else if (!lifted && policy === 'preserve-anchor') keepReadingPosition(before)
      readingPosition = policy === 'preserve-anchor' ? readingReference() : undefined
      syncJump()
    },
  }
  return view
}

function projectTurn(turn: TranscriptTurn, activity: WaitingInput | undefined, showEdits: boolean) {
  const tail = turn.entries.at(-1)
  const streaming = activity?.isStreaming === true
  const hideDuration = streaming && tail?.kind === 'item' && tail.item.kind === 'duration' &&
    tail.item.turnId !== undefined && tail.item.turnId === activity.turnId
  const split = splitTurnFooters(
    hideDuration ? turn.entries.slice(0, -1) : turn.entries,
    streaming ? undefined : activity?.outputTokens,
    activity?.outputTokenTurnId,
    streaming ? activity.turnId : undefined,
  )
  const edits = showEdits ? collectTurnEdits(split.entries, new Set(split.footers.keys())) : new Map<number, TurnEdits>()
  return { ...split, edits }
}

/** An idle session: no turn, no clock, no live line. */
const IDLE: WaitingInput = { isStreaming: false, startedAt: undefined, turnId: undefined }

/** The status line at the transcript's end: no thought or tool row carries the work. */
function waitingNode(
  painter: Painter,
  tasks: number,
  actionLabel: string | undefined,
  activate: () => void,
): HTMLElement {
  const pieces = [markNode(painter, 'activity'), labelNode(painter, 'waiting'), elapsedNode(painter, 'activity')]
  const main = painter.node('waiting:main', 'waiting-main', [actionLabel, ...pieces], (node) => {
    ;(node as HTMLButtonElement).disabled = actionLabel === undefined
    if (actionLabel) node.setAttribute('aria-label', actionLabel)
    else node.removeAttribute('aria-label')
    return pieces
  }, () => button('waiting-main', '', '', activate))
  return painter.node('waiting', 'waiting', [tasks, main], () => [main, tasksButton(painter, tasks)])
}

/** One live seat, shared by collapsed groups, opened steps and thinking rows. */
function activityPieces(painter: Painter, id: string, key: string, suffix?: string): HTMLElement[] | undefined {
  if (painter.carrierId !== id) return undefined
  return [markNode(painter, 'activity'), labelNode(painter, key, suffix), elapsedNode(painter, 'activity')]
}

/** The status line between turns: no mark, no clock, only the button for tasks that outlived the turn. */
function idleStatusNode(painter: Painter, tasks: number): HTMLElement {
  return painter.node('waiting', 'waiting idle', [tasks], () => [tasksButton(painter, tasks)])
}

/** 「N 个后台任务」, the status line's last element; absent with no tasks or no one to open them. */
function tasksButton(painter: Painter, tasks: number): HTMLElement | undefined {
  const open = painter.onOpenBackgroundTasks
  if (tasks === 0 || !open) return undefined
  const text = `${tasks} 个后台任务`
  return painter.node('waiting:tasks', 'line-tasks', [tasks], (node) => {
    node.setAttribute('aria-label', `${text}，查看`)
    return [text]
  }, () => {
    const node = el('button', 'line-tasks')
    node.type = 'button'
    node.title = '查看后台任务'
    node.addEventListener('click', open)
    return node
  })
}

/**
 * The working mark's carrier, empty as painted: the view moves its one live mark
 * in after the paint (`dom/workingMarkView.ts`). Decoration, so hidden from readers.
 */
function markNode(painter: Painter, key: string): HTMLElement {
  const node = painter.node(`${key}:mark`, 'line-mark', [], (span) => {
    span.setAttribute('aria-hidden', 'true')
    return []
  }, () => el('span'))
  painter.keepMark(node)
  return node
}

/** The elapsed span, empty until the wait is worth a number; hidden, or a reader would hear it ten times a second. */
function elapsedNode(painter: Painter, key: string): HTMLElement {
  const content = painter.node(`${key}:meta`, 'line-meta-values', [], () => [], () => el('span'))
  const seat = painter.node(`${key}:meta-seat`, 'line-meta-seat', [content], () => [content], () => el('span'))
  const node = painter.node(`${key}:elapsed`, 'line-meta line-elapsed', [seat], (span) => {
    span.setAttribute('aria-hidden', 'true')
    return [el('span', 'line-sep', '·'), seat]
  }, () => el('span'))
  painter.keepClock(content, seat)
  return node
}

/** The status words' span, empty as painted: the clock writes them (`paintStatus`). */
function labelNode(painter: Painter, key: string, suffix?: string): HTMLElement {
  const node = painter.node(`${key}:text`, 'line-text text-swap', [], () => [], () => el('span'))
  painter.keepLabel(node, suffix)
  return node
}

/** A line's words. `hidden` where the line is a button whose accessible name says them already. */
function lineText(painter: Painter, key: string, text: string, hidden: boolean, morph = false): HTMLElement {
  const node = painter.node(`${key}:text`, morph ? 'line-text text-swap' : 'line-text', morph ? [] : [text], (node) => {
    if (hidden) node.setAttribute('aria-hidden', 'true')
    return morph ? [] : [text]
  }, () => el('span'))
  if (morph) painter.swapText(node, text)
  return node
}

// --- node reuse --------------------------------------------------------------

interface CachedNode {
  readonly node: HTMLElement
  readonly className: string
  /** What the node was last painted from; compared by identity, member by member. */
  signature: readonly unknown[]
  /** Keys registered inside this fill; a cache hit keeps the entire subtree alive. */
  readonly children: readonly string[]
}

/**
 * What a kept head shows *now*, read at click time.
 *
 * A head built once outlives every disclosure it is painted under, so it cannot
 * close over `expanded`: the answer it reported would be the one from the paint
 * that happened to build it. `onToggle` takes 「what the row showed」 so the first
 * click always inverts what the user sees, and this is where that value lives
 * between paints.
 */
interface DisclosureRef {
  expanded: boolean
}

/** What this paint knows about the turn in flight, for the line that shows it. */
interface LivePaint {
  /** The `Agent` row whose run the side panel is showing. */
  readonly selectedSubagent: string | undefined
  readonly carrierId: string | undefined
  readonly activityLabel: string | undefined
  /** Handed the elapsed span whichever carrier built it, so the clock can fill it. */
  keepClock(span: HTMLElement, host: HTMLElement): void
  /** Likewise the span for the status words. */
  keepLabel(span: HTMLElement, suffix?: string): void
  /** Morph text after reconciliation, when its host can be measured. */
  swapText(host: HTMLElement, text: string): void
  /** Likewise the mark's carrier, so the view can move its mark in. */
  keepMark(host: HTMLElement): void
  /** A task row was clicked: point at the task card, if one is drawn. */
  locateTaskCard(): void
  afterPaint(run: () => void): void
  observeOverflow(node: HTMLElement, check: (() => void) | undefined): void
}

interface Painter extends TranscriptHandlers, LivePaint {
  readonly disclosure: DisclosureState
  /**
   * The node for `key`, refilled only when `signature` changed.
   *
   * Every member of a signature is compared with `===`, which is why it is made of
   * the model's own values: an unchanged item hands back the same `text` *string
   * reference*, so an untouched entry costs one identity check rather than a
   * re-parse of its markdown. A signature member may equally be another kept
   * *node*, which is how a container says 「my children are the same objects」.
   *
   * `fill` is handed the node so it can write the attributes that are not
   * children — a head's accessible name, its `aria-expanded` — on a node it may
   * not have built itself. `create` builds the element on the first paint only;
   * without it the node is a `div`.
   */
  node(
    key: string,
    className: string,
    signature: readonly unknown[],
    fill: (node: HTMLElement) => Child[],
    create?: () => HTMLElement,
  ): HTMLElement
  /** The mutable disclosure a kept head reads at click time. */
  ref(key: string, expanded: boolean): DisclosureRef
  disclose(key: string, expanded: boolean, head: HTMLElement, body: () => HTMLElement | undefined): HTMLElement | undefined
  prune(): void
}

function createPainter(
  cache: Map<string, CachedNode>,
  refs: Map<string, DisclosureRef>,
  disclosures: Map<string, { node: HTMLElement; presence: Presence }>,
  seenDisclosures: Set<string>,
  disclosure: DisclosureState,
  handlers: TranscriptHandlers,
  paint: LivePaint,
): Painter {
  const live = new Set<string>()
  const filling: string[][] = []
  function keep(key: string): void {
    if (live.has(key)) return
    live.add(key)
    for (const child of cache.get(key)?.children ?? []) keep(child)
  }
  return {
    disclosure,
    selectedSubagent: paint.selectedSubagent,
    carrierId: paint.carrierId,
    activityLabel: paint.activityLabel,
    keepClock: paint.keepClock,
    keepLabel: paint.keepLabel,
    swapText: paint.swapText,
    keepMark: paint.keepMark,
    locateTaskCard: paint.locateTaskCard,
    afterPaint: paint.afterPaint,
    observeOverflow: paint.observeOverflow,
    onToggle: handlers.onToggle,
    onOpenPlan: handlers.onOpenPlan,
    onOpenSubagent: handlers.onOpenSubagent,
    onOpenBackgroundTasks: handlers.onOpenBackgroundTasks,
    onFocusRequest: handlers.onFocusRequest,
    onResolveSessionReference: handlers.onResolveSessionReference,
    onRevealQuote: handlers.onRevealQuote,
    onOpenSessionReference: handlers.onOpenSessionReference,
    onOpenPath: handlers.onOpenPath,
    onFileReference: handlers.onFileReference,
    onViewImage: handlers.onViewImage,
    imageThumbUrl: handlers.imageThumbUrl,
    imageViewUrl: handlers.imageViewUrl,
    commands: handlers.commands,
    cwd: handlers.cwd,
    onCopy: handlers.onCopy,
    assistantAction: handlers.assistantAction,
    onRewind: handlers.onRewind,
    onEditPending: handlers.onEditPending,
    onOpenThread: handlers.onOpenThread,
    onOpenProviderSettings: handlers.onOpenProviderSettings,
    onRetryTurn: handlers.onRetryTurn,
    onCompactConversation: handlers.onCompactConversation,
    onViewEdits: handlers.onViewEdits,
    node(key, className, signature, fill, create) {
      filling.at(-1)?.push(key)
      const cached = cache.get(key)
      if (cached && cached.className === className && sameSignature(cached.signature, signature)) {
        keep(key)
        return cached.node
      }
      live.add(key)
      // Reused even when the content changed: it is the node the scroll anchor
      // points at, so it is refilled rather than replaced — and refilled through
      // `reconcile`, so the children it hands back keep *their* place too.
      const node = cached?.node ?? create?.() ?? el('div', className)
      // Transient presentation classes belong to their lifecycle, not the data
      // signature. A content-only refill must not cancel completion feedback.
      if (cached?.className !== className) node.className = className
      const children: string[] = []
      filling.push(children)
      try {
        reconcile(node, fill(node))
      } finally {
        filling.pop()
      }
      cache.set(key, { node, className, signature, children })
      return node
    },
    ref(key, expanded) {
      const existing = refs.get(key)
      if (existing) {
        existing.expanded = expanded
        return existing
      }
      const created = { expanded }
      refs.set(key, created)
      return created
    },
    disclose(key, expanded, head, build) {
      const seen = seenDisclosures.has(key)
      seenDisclosures.add(key)
      filling.at(-1)?.push(key)
      keep(key)
      let entry = disclosures.get(key)
      if (expanded) {
        const node = build()
        if (!node) return undefined
        if (!entry) {
          const presence = createPresence(node, {
            kind: 'disclosure', direction: 'none', property: 'height',
            onClosed() {
              finishPresenceWithin(node)
              node.remove()
              cache.delete(key)
              disclosures.delete(key)
            },
          })
          entry = { node, presence }
          disclosures.set(key, entry)
          // History appears in its final state. A user opening a previously
          // closed body starts only after reconciliation has attached it.
          if (seen) paint.afterPaint(() => presence.set(true))
          else presence.set(true, true)
        } else entry.presence.set(true)
      } else if (entry) {
        // Keep the exiting subtree in the same cache graph until settlement.
        const returnFocus = entry.node.contains(document.activeElement)
        entry.presence.set(false)
        if (returnFocus) head.focus()
      }
      return entry?.node
    },
    prune() {
      for (const key of [...cache.keys()]) {
        if (!live.has(key)) cache.delete(key)
      }
      for (const key of [...refs.keys()]) {
        if (!live.has(key)) refs.delete(key)
      }
      for (const [key, entry] of disclosures) {
        if (live.has(key)) continue
        entry.presence.dispose()
        disclosures.delete(key)
      }
      for (const key of seenDisclosures) if (!live.has(key)) seenDisclosures.delete(key)
    },
  }
}

function sameSignature(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

// --- entries -----------------------------------------------------------------

function entryNode(painter: Painter, entry: TranscriptEntry, footer: TurnFooter | undefined, inTurn: boolean, card: HTMLElement | undefined): HTMLElement {
  return entry.kind === 'run' ? runNode(painter, entry.run) : itemNode(painter, entry.item, footer, inTurn, card)
}

/**
 * A run of work: one summary line, which opens into a card of rows.
 *
 * Two kept nodes under one: the line and the card. The run's signature is the
 * *identity* of its own children, so a paint that changed nothing inside touches
 * nothing here, and a paint that rebuilt the line re-inserts the line alone — the
 * card, and every animation and scroll anchor under it, is left where it stands.
 * A run with no tool in it is just its thoughts, each a line of its own.
 *
 * A run of one step is that step's row alone.
 */
function runNode(painter: Painter, run: ActivityRun): HTMLElement {
  if (!runHasTools(run)) {
    const lines = run.steps.map((step) => thinkingLine(painter, step as Extract<ActivityStep, { kind: 'thinking' }>))
    return painter.node(run.id, 'run thinking-run', lines, () => lines)
  }
  const steps = drawnSteps(run.steps)
  if (steps.length === 1) {
    const row = stepNode(painter, steps[0]!)
    return painter.node(run.id, 'run single', [row], () => [row])
  }
  const expanded = isExpanded(painter.disclosure, run.id)
  const classes = ['run']
  if (expanded) classes.push('open')
  const line = runLine(painter, run, summarizeRun(run), expanded)
  const card = painter.disclose(`card:${run.id}`, expanded, line, () => cardNode(painter, run))
  return painter.node(run.id, classes.join(' '), [line, card], () => [line, card])
}

/** The card's rows, kept so they are not re-inserted with their run. */
function cardNode(painter: Painter, run: ActivityRun): HTMLElement {
  const rows = drawnSteps(run.steps).map((step) => stepNode(painter, step))
  return painter.node(`card:${run.id}`, 'run-card', rows, () => rows)
}

/**
 * The run's line: its summary, which a screen reader gets as the button's name —
 * the visible text is hidden from it, because this subtree sits in an `aria-live`
 * region and a summary that grows with every tool would be read out once per step.
 */
function runLine(
  painter: Painter,
  run: ActivityRun,
  summary: RunSummary,
  expanded: boolean,
): HTMLElement {
  const headKey = `run-head:${run.id}`
  const ref = painter.ref(headKey, expanded)
  const failed = summary.failed > 0 ? failureLabel(summary.failed) : undefined
  const suffix = (failed ? ` · ${failed}` : '') + (summary.aborted ? ' · 已中断' : '')
  const active = activityPieces(painter, run.id, headKey, suffix)
  const text = active ? painter.activityLabel! : summary.text
  const name = text + suffix
  const { diff } = summary
  return painter.node(
    headKey,
    active ? 'run-line activity-line' : 'run-line',
    [active !== undefined, text, diff?.added, diff?.deleted, summary.failed, summary.aborted, expanded],
    (node) => {
      // `button()` writes these at build time only, and this node outlives the text
      // it was built with.
      node.title = name
      node.setAttribute('aria-label', name)
      node.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      return [
        ...(active ?? [lineText(painter, headKey, text, true)]),
        diff === undefined ? undefined : el('span', 'line-meta', ...diffStat(diff.added, diff.deleted)),
        failed === undefined ? undefined : quiet('line-fail', `· ${failed}`),
        summary.aborted ? quiet('line-meta', '· 已中断') : undefined,
        icon('chevron-right'),
      ]
    },
    () => button('run-line', '', name, () => painter.onToggle(run.id, ref.expanded)),
  )
}

/** `+12 −3`, each count in its own colour. */
function diffStat(added: number, deleted: number): Child[] {
  return [el('span', 'stat-add', `+${added}`), ' ', el('span', 'stat-del', `−${deleted}`)]
}

/**
 * The live thinking status doubles as the disclosure label.
 * Its body starts folded and continues below that same head without repeating
 * the sentence. Streaming text stays plain; sealing typesets it as markdown.
 */
function thinkingLine(
  painter: Painter,
  step: Extract<ActivityStep, { kind: 'thinking' }>,
): HTMLElement {
  const expanded = isExpanded(painter.disclosure, step.id)
  const classes = ['thinking']
  if (expanded) classes.push('open')
  if (step.pending === true) classes.push('live')
  const headKey = `thinking-head:${step.id}`
  const ref = painter.ref(headKey, expanded)
  const active = activityPieces(painter, step.id, headKey, '')
  const { label: summary, rest } = thoughtParts(step.text)
  const label = active ? painter.activityLabel! : summary || (step.pending ? THINKING_LIVE_LABEL : THINKING_DONE_FALLBACK)
  const head = painter.node(
    headKey,
    active ? 'run-line activity-line' : 'run-line',
    [active !== undefined, label, expanded, rest !== ''],
    (node) => {
      node.title = label
      node.setAttribute('aria-label', label)
      const text = active ? active[1]! : lineText(painter, headKey, label, true, true)
      const head = node as HTMLButtonElement
      if (rest) {
        painter.observeOverflow(text, undefined)
        setThoughtDisclosure(head, expanded, true)
      } else {
        painter.observeOverflow(text, () => {
          // The outgoing span can still be fading beside the current one.
          const current = text.firstElementChild
          if (!current) return
          const clipped = expanded
            ? current.clientHeight > parseFloat(getComputedStyle(current).lineHeight) + 1
            : current.scrollWidth > current.clientWidth
          setThoughtDisclosure(head, expanded, clipped)
        })
      }
      return [...(active ?? [text]), rest ? icon('chevron-right') : undefined]
    },
    () => button('run-line', '', label, () => painter.onToggle(step.id, ref.expanded)),
  )
  const body = thinkingBody(painter, step, expanded, head, rest)
  return painter.node(`step:${step.id}`, classes.join(' '), [head, body], () => [head, body])
}

function setThoughtDisclosure(head: HTMLButtonElement, expanded: boolean, enabled: boolean): void {
  head.disabled = !enabled
  if (enabled) head.setAttribute('aria-expanded', String(expanded))
  else head.removeAttribute('aria-expanded')
}

function thinkingBody(
  painter: Painter,
  step: Extract<ActivityStep, { kind: 'thinking' }>,
  expanded: boolean,
  head: HTMLElement,
  rest: string,
): HTMLElement | undefined {
  return painter.disclose(`thinking-body:${step.id}`, expanded && rest !== '', head, () => (
    painter.node(`thinking-body:${step.id}`, 'thinking-body', [rest, step.pending], (node) => {
      const follow = node.classList.contains('live')
        && node.scrollHeight - node.scrollTop - node.clientHeight < 1
      if (follow) painter.afterPaint(() => { node.scrollTop = node.scrollHeight })
      node.classList.toggle('live', step.pending === true)
      node.classList.toggle('md', step.pending !== true)
      if (step.pending !== true) return markdownChildren(rest, node)
      node.textContent = rest
      return [...node.childNodes]
    })
  ))
}

// --- steps -------------------------------------------------------------------

function stepNode(painter: Painter, step: ActivityStep): HTMLElement {
  switch (step.kind) {
    case 'thinking':
      return thinkingLine(painter, step)
    case 'tool':
    case 'subagent':
      return toolRow(painter, step)
    case 'task':
      return taskRow(painter, step)
  }
}

/**
 * A `TodoWrite` row: one line, no body, ever. The checklist is drawn once, as the
 * task card at the transcript's tail, so clicking the row points at that card
 * rather than repeating the list here.
 *
 * A `<button>` with no `aria-expanded`, because nothing here opens: the row is a
 * pointer, not a disclosure.
 */
function taskRow(painter: Painter, step: Extract<ActivityStep, { kind: 'task' }>): HTMLElement {
  const active = activityPieces(painter, step.id, `task-head:${step.id}`)
  return painter.node(`step:${step.id}`, `step task ${step.status}`, [step.text, step.status, active !== undefined], () => {
    const head = button('step-head', '', `${step.text} · ${toolStatusLabel(step.status)}`, () => painter.locateTaskCard())
    if (active) head.classList.add('activity-line')
    append(head, active ?? [el('span', 'step-label', step.text)])
    return [head]
  })
}

const TASK_CARD_KEY = 'task-card'

const TASK_STATUS_LABEL: Record<TaskRowStatus, string> = {
  pending: '未开始',
  in_progress: '进行中',
  paused: '已搁置',
  completed: '已完成',
}

/**
 * The checklist card above the status line, drawn while a turn runs. Read-only:
 * the list belongs to the model, so no row is a control. The card node is kept
 * across paints, so its entrance plays when the list appears, not per token.
 */
function taskCardNode(painter: Painter, card: TaskCard): HTMLElement {
  const rows = card.rows.map((task) => painter.node(
    `${TASK_CARD_KEY}:row:${task.id}`,
    `task-row ${task.status}`,
    [task.label, task.status],
    () => [taskMark(task.status), el('span', 'task-label', task.label)],
    () => el('li'),
  ))
  const list = painter.node(`${TASK_CARD_KEY}:list`, 'task-list', rows, () => rows, () => el('ul'))
  return painter.node(TASK_CARD_KEY, 'task-card', [list, card.hiddenBefore, card.openAfter], () => [
    card.hiddenBefore > 0 ? el('p', 'task-more', `更早的 ${card.hiddenBefore} 项`) : undefined,
    list,
    card.openAfter > 0 ? el('p', 'task-more', `还有 ${card.openAfter} 项`) : undefined,
  ])
}

const TASK_MARK_ICON: Record<TaskRowStatus, IconName> = {
  pending: 'circle',
  in_progress: 'progress-ring',
  paused: 'circle-ellipsis',
  completed: 'check-circle',
}

function taskMark(status: TaskRowStatus): HTMLElement {
  const mark = el('span', `task-mark ${status}`)
  mark.setAttribute('role', 'img')
  mark.setAttribute('aria-label', TASK_STATUS_LABEL[status])
  mark.appendChild(icon(TASK_MARK_ICON[status]))
  return mark
}

type ToolLike = Extract<ActivityStep, { kind: 'tool' | 'subagent' }>

/**
 * The edit family (§6.2): tools whose result ships a unified patch in
 * `display.detail`. The family is the design's own assignment — a `Bash` output
 * that happens to parse as a diff stays a terminal block, not a diff — and a
 * member whose `detail` does not parse (an old record, a foreign tool with the
 * same name) simply falls back to the plain body.
 */
/**
 * The family's own body data, or `undefined` when this step is not one of its
 * patches. Parsed once per fill — the painter's signature already holds the tool
 * detail, so a repaint that changes nothing costs nothing.
 */
function editPatch(step: ToolLike): PatchRows | undefined {
  if (step.kind !== 'tool' || step.toolName === undefined || !EDIT_TOOLS.has(step.toolName)) return undefined
  return step.tool.detail === undefined ? undefined : parseUnifiedPatch(step.tool.detail)
}

/** `+12 −3` — the patch's own two counts, the head's suffix (§6.2). */
function patchStats(patch: PatchRows): string {
  return `+${patch.added} −${patch.deleted}`
}

/**
 * The shell family (§6.2): `Bash`, whose body is a terminal block — the
 * command's own output, monospaced on the card surface, scrolling inside
 * itself. The family is an assignment by tool name, exactly as the edit family
 * is: a foreign tool named `Bash` degrades to a terminal block, never to a diff.
 *
 * The text is **`content` first**, unlike the fallback's `detail ?? content`: a
 * terminal shows what the command printed, and a shell result's `detail` is a
 * one-line extract for the collapsed row (a backgrounded shell's `PID`) — the
 * full start message in `content` is the richer and truer transcript.
 *
 * The escapes are stripped here (§6.4): they would print as `[32m` garbage, and
 * colour rendering waits for a DOM-side ANSI→span pure function. Stripping at
 * paint time leaves the raw output on the item, so a future coloured body reads
 * the same field this one does.
 */
function shellOutput(step: Extract<ToolLike, { kind: 'tool' }>): string | undefined {
  if (step.toolName !== 'Bash') return undefined
  const raw = step.tool.content ?? step.tool.detail
  if (raw === undefined || raw.length === 0) return undefined
  return stripAnsi(raw)
}

/** What `BashTool` prints when a command wrote nothing to either stream. */
const SHELL_NO_OUTPUT = '(no output)'

/** A failed call's `errorCode`, in the interface's own language (§6.2 共通). */
const TOOL_ERROR_LABELS: Record<ToolErrorCode, string> = {
  invalid_input: '参数无效',
  permission_denied: '权限被拒绝',
  precondition_failed: '前置条件不满足',
  stale_file: '文件已被外部修改',
  not_found: '未找到',
  timeout: '超时',
  command_failed: '命令失败',
  execution_failed: '执行出错',
  aborted: '已中断',
}

/** The search family (§6.2): the two tools whose result is a list of files. */
const SEARCH_TOOLS = new Set(['Grep', 'Glob'])

/** The read family (§6.2 读取): `Read`, whose body is the file it read. */
const READ_TOOL = 'Read'

/** The web family (§6.2 Web): the two tools whose result is fetched prose. */
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch'])

/** One numbered line of the read family's code block. */
interface CodeRow {
  /** 1-based, the line's own place in the file. */
  readonly line: number
  readonly text: string
}

/** What the families of this step parsed its records into, computed once per fill. */
interface FamilyData {
  readonly patch: PatchRows | undefined
  readonly found: SearchResults | undefined
  readonly rows: readonly CodeRow[] | undefined
  readonly agent: SubagentRun | undefined
}

/**
 * The search family's own body data, or `undefined` when this step is not one
 * of its lists. Parsed once per fill — the painter's signature already holds
 * the tool detail, so a repaint that changes nothing costs nothing.
 *
 * A failed call is excluded before parsing: a Grep's error string fails the row
 * pattern on its own, but any short text is a plausible `Glob` path, so the
 * gate has to live where the status is known (§6.2 共通 draws the failure
 * instead, through the fallback body).
 */
function searchResults(step: ToolLike): SearchResults | undefined {
  if (step.kind !== 'tool' || step.failed === true) return undefined
  if (step.toolName === undefined || !SEARCH_TOOLS.has(step.toolName)) return undefined
  return parseSearchResults(step.toolName, step.tool.content)
}

/**
 * The read family's own body data (§6.2 读取): the file the tool read, as
 * numbered rows. A failed read is excluded before parsing, exactly as the
 * search family is — the failure's own text is the fallback body's to draw,
 * under the step's `failed` class.
 *
 * The trailing newline's empty row is dropped, mirroring the tool's own line
 * count, so the block does not end in a phantom blank line. A trailing `\r`
 * goes with it: it is half of a CRLF the split already broke on, not a
 * character of the line.
 */
function readRows(step: ToolLike): readonly CodeRow[] | undefined {
  if (step.kind !== 'tool' || step.failed === true) return undefined
  if (step.toolName !== READ_TOOL) return undefined
  const content = step.tool.content
  if (content === undefined || content.length === 0) return undefined
  const lines = (content.endsWith('\n') ? content.slice(0, -1) : content).split('\n')
    .map((text) => (text.endsWith('\r') ? text.slice(0, -1) : text))
  // The tool numbers its own lines (`     20\tline`), from the offset it read at.
  // Those numbers are the file's, so they are the gutter; the prefix goes. What
  // carries none — the `[Showing lines …]` notice and the blank line before it —
  // is the tool talking, not the file. An image read has no numbering at all and
  // keeps counting from 1.
  const numbered = lines.flatMap((text) => {
    const match = READ_LINE_PREFIX.exec(text)
    return match ? [{ line: Number(match[1]), text: text.slice(match[0].length) }] : []
  })
  if (numbered.length > 0) return numbered
  return lines.map((text, index) => ({ line: index + 1, text }))
}

/** `FileReadTool`'s line prefix: the number right-aligned in six columns, then a tab. */
const READ_LINE_PREFIX = /^ *(\d+)\t/

/** The Agent family's run facts, when this step is one of its calls. */
function agentRun(step: ToolLike): SubagentRun | undefined {
  if (step.kind !== 'tool' || step.toolName !== AGENT_TOOL) return undefined
  return step.tool.subagent
}

/**
 * The Agent family's own note (§6.2): `opus · 12 工具` — the model the run used
 * and the calls it made, composed from the run's own record. The model is the
 * same string the result's `headerSuffix` carries, so while this unit stands
 * the generic suffix stands down (see `headParts`) rather than saying it twice.
 */
function agentStats(run: SubagentRun | undefined): string | undefined {
  if (run === undefined) return undefined
  const parts = [run.model === undefined ? undefined : modelName(run.model), run.toolUseCount === undefined ? undefined : `${run.toolUseCount} 工具`]
    .filter((part) => part !== undefined && part.length > 0)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/** Every family's parsed data for one step, in the order the bodies draw them. */
function familyData(step: ToolLike): FamilyData {
  return {
    patch: editPatch(step),
    found: searchResults(step),
    rows: readRows(step),
    agent: agentRun(step),
  }
}

/**
 * Result facts between the name and the chevron. Read reports its actual
 * window, which can be smaller than the requested range.
 */
function familyStats(step: ToolLike, family: FamilyData): string | undefined {
  if (step.kind === 'tool' && step.toolName === READ_TOOL) return step.tool.headerSuffix
  if (step.kind === 'tool' && step.toolName === 'Bash') return step.tool.resultSummary
  // An old capped patch's counts are partial — `+0 −17` on a whole-file rewrite
  // whose adds were cut — so the suffix stays off rather than lying. A search
  // list is never capped by the parser (only by the tool itself, which says so
  // in the notice), so its counts are the list's own and always honest.
  if (family.patch !== undefined && !family.patch.partial) return patchStats(family.patch)
  if (family.found !== undefined) return searchStats(family.found)
  return agentStats(family.agent)
}

/**
 * The pictures from a browser or desktop call. A collapsed row shows the first;
 * each picture in a batch can finish loading independently when it is opened.
 */
function stepShots(step: ToolLike): readonly ImageAttachmentRef[] {
  if (step.kind !== 'tool' || (step.tool.browser === undefined && step.toolName !== COMPUTER_TOOL)) return []
  return step.tool.images ?? []
}

/**
 * The row's own sliver of the picture, pinned to its right end so the label and
 * the chevron keep the words. It is not a control — the whole row opens it — so
 * it takes no role and no focus; its title is the size it was captured at.
 */
function shotThumb(image: ImageAttachmentRef | undefined, url: string | undefined): HTMLElement | undefined {
  if (image === undefined) return undefined
  const thumb = el('img', 'step-thumb')
  if (url !== undefined) thumb.setAttribute('src', url)
  thumb.setAttribute('alt', '')
  thumb.setAttribute('title', `截图 ${image.width}×${image.height}`)
  return el('span', 'step-right step-shot-thumb', thumb)
}

/**
 * A tool's row in an opened run: 「读取 **pricing.js**」, with what the result adds
 * (the patch's counts, the files found, or the time it took) between the name and
 * the chevron — the same place the folded run's line puts its own diff counts. It
 * opens into the tool's own output when there is any; a row with nothing to show
 * is a plain line, and a sub-agent's row opens its run in the side panel.
 */
function toolRow(painter: Painter, step: ToolLike): HTMLElement {
  const status = step.kind === 'tool' ? step.status : step.pending === true ? 'running' : 'done'
  const agent = step.kind === 'tool' && step.toolName === AGENT_TOOL
  const selected = agent && painter.selectedSubagent === step.id
  const expanded = isExpanded(painter.disclosure, step.id) && !agent
  const classes = ['step', step.kind, status]
  if (!expanded) classes.push('collapsed')
  if (selected) classes.push('selected')
  // `step.tool` is the item's own detail object, so it changes reference exactly
  // when the result merges in; `toStep` mints the step itself anew every paint.
  const detail = step.kind === 'tool' ? step.tool : undefined
  const active = activityPieces(painter, step.id, 'tool-live')
  const live = active !== undefined
  const cwd = painter.cwd?.()
  // A screenshot's pixels are wanted twice — the row's sliver and the body's
  // picture — and both are the pane's to fetch. `undefined` while a load is out,
  // so the signature repaints the node the moment one lands.
  const shots = stepShots(step)
  const shot = shots[0]
  const thumbUrl = shot === undefined ? undefined : painter.imageThumbUrl(shot.id)
  const imageUrls = expanded ? shots.flatMap(image => [painter.imageThumbUrl(image.id), painter.imageViewUrl(image.id)]) : []
  return painter.node(`step:${step.id}`, classes.join(' '), [step.text, detail, status, expanded, selected, live, cwd, thumbUrl, ...imageUrls], () => {
    const family = familyData(step)
    // A running sub-agent has no run record yet, so it has no counts to state: the
    // row says it is running and its description opens the run's own page.
    const stats = familyStats(step, family)
    const body = agent ? undefined : stepBody(step, family, painter)
    const label = rowLabel(step, cwd)
    const name = live ? painter.activityLabel! : stepAccessibleName(step, label, status, stats)
    const toggles = body !== undefined
    const headKey = `${toggles ? 'tool-head' : 'tool-static'}:${step.id}`
    const ref = painter.ref(headKey, expanded)
    const right = agent ? undefined : rowRight(family, stats)
    const headClass = (agent ? 'step-head agent-ran' : toggles ? 'step-head' : 'step-head static') + (active ? ' activity-line' : '')
    const head = painter.node(headKey, headClass, [name, detail, step.text, expanded, selected, thumbUrl], (node) => {
      if (agent) {
        if (!active) return [el('span', 'step-label', ...agentRow(painter, step, status, name))]
        const open = painter.onOpenSubagent
        return open ? [...active, button('agent-description', '查看子代理', name, () => open(step.id))] : active
      }
      node.title = name
      node.setAttribute('aria-label', name)
      if (toggles) node.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      return [
        ...(active ?? [el('span', 'step-label', ...label.parts)]),
        right,
        toggles ? icon('chevron-right') : undefined,
        agent ? undefined : shotThumb(shot, thumbUrl),
      ]
    }, () => {
      // The agent's row is prose; only its description is the link to the run.
      if (agent) return el('div')
      if (!toggles) return el('div', 'step-head static')
      return button('step-head', '', name, () => painter.onToggle(step.id, ref.expanded))
    })
    const bodyKey = `tool-body:${step.id}`
    const shown = body === undefined ? undefined : painter.disclose(bodyKey, expanded, head, () => {
      const content = body()
      return painter.node(bodyKey, 'step-body', [step.text, detail, ...imageUrls], () => [...content.childNodes])
    })
    return [head, shown]
  })
}

/**
 * A row's words: verb and object, the object in the stronger ink. The shell has no
 * verb — its description, or the command, already says it — and a failure says so
 * in words too, because the red is not the only carrier.
 */
function rowLabel(step: ToolLike, cwd: string | undefined): { readonly text: string; readonly parts: Child[] } {
  if (step.kind === 'subagent') return { text: step.text, parts: [step.text] }
  const failure = step.tool.errorCode === 'permission_denied' ? ' 已拒绝' : ' 失败'
  const failed = step.status === 'failed' ? failure : step.status === 'interrupted' ? ' 已中断' : ''
  const mark = step.status === 'failed' ? el('span', 'step-fail', failed) : failed
  // The Agent row draws its own words; this is the part its accessible name needs.
  if (step.toolName === AGENT_TOOL) {
    const type = step.tool.subagent?.subagentType ?? step.tool.agentType
    const target = [type, agentName(step)].filter(Boolean).join(' · ')
    return { text: `${target}${failed}`, parts: [] }
  }
  const { verb, target, bare } = callParts(step, step.toolName === undefined || !EDIT_TOOLS.has(step.toolName), cwd)
  if (target.length === 0) return { text: `${verb}${failed}`, parts: step.status === 'failed' ? [verb, mark] : [`${verb}${failed}`] }
  if (bare) return { text: `${target}${failed}`, parts: [target, mark] }
  const note = step.tool.memoryNote
  return {
    text: `${verb} ${target}${failed}${note ? ` · ${note}` : ''}`,
    parts: [`${verb} `, el('strong', '', target), mark, note ? el('span', 'step-note', note) : undefined],
  }
}

/** What the Agent call is called to the reader: the task it was given, else its type. */
function agentName(step: ToolLike): string {
  if (step.kind !== 'tool') return step.text
  return agentDescription(step.tool)
}

/**
 * The Agent row's words: a quiet verb and state, then the short description as
 * the link into the run. The row itself is prose — pressing the verb opens
 * nothing.
 */
function agentRow(painter: Painter, step: ToolLike, status: string, name: string): Child[] {
  const open = painter.onOpenSubagent
  const live = status === 'running' || status === 'awaiting-approval'
  const suffix = status === 'failed' ? ' 失败' : status === 'interrupted' ? ' 已中断' : undefined
  return [
    el('span', 'agent-verb', live ? '正在运行子 agent ' : '已运行子 agent '),
    open
      ? button('agent-description', agentName(step), name, () => open(step.id))
      : el('span', 'agent-description', agentName(step)),
    suffix ? el('span', 'step-fail', suffix) : undefined,
  ]
}

/** A row's trailing counts, if its family has any. */
function rowRight(family: FamilyData, stats: string | undefined): HTMLElement | undefined {
  if (stats === undefined) return undefined
  const patch = family.patch !== undefined && !family.patch.partial ? family.patch : undefined
  return el('span', 'step-right', ...(patch ? diffStat(patch.added, patch.deleted) : [stats]))
}

/** The state in words, because colour is not a name. */
function stepAccessibleName(step: ToolLike, label: { readonly text: string }, status: string, stats: string | undefined): string {
  return [label.text, stats, toolStatusLabel(status as Parameters<typeof toolStatusLabel>[0])]
    .filter((part) => part && part.length > 0)
    .join(' · ')
}

/**
 * A step's expanded body, by family (§6.2).
 *
 * The edit family is a real diff: the unified patch the tools ship in
 * `display.detail` (T12), parsed back into the same rows the permission dialog
 * paints — line gutters included. Its result summary is not repeated above the
 * rows; the head already says what file and how much.
 *
 * The shell family is a terminal block (T14): the command's own output with its
 * ANSI escapes stripped, on the card surface, under the command coloured by
 * shell syntax. Its head already says what ran and
 * how long, so the body is the output alone — except a failure's error code,
 * which §6.2 gives a line of its own above the block. The whole block reddens
 * with the step's `failed` class, the stylesheet's half of that rule.
 *
 * The search family (T15) is the grouped list: a `Grep`'s hits under their own
 * file, a `Glob`'s paths one row each, every path a jump into the editor
 * (via the pane). The rows are controls, like every step
 * head — hover is the whole affordance, and the accessible name says what a
 * click opens.
 *
 * The read family (T16) is the file itself, as a code block with its own line
 * numbers — no syntax highlighting (§6.4 暂不做); the structure a code body
 * owes is lines and numbers, and colour would have to be a highlighter's.
 *
 * The Agent family (T16) is the conversation the call stands for: the task the
 * parent handed the sub-agent and the sub-agent's answer — prose, so markdown,
 * not a terminal — with the run's own model and tool count already in the head.
 *
 * The web family (T16) is the fetched page, which arrives *as* markdown — the
 * tool converts before it returns — rendered as the article it is rather than
 * the marker soup a plain body would print.
 *
 * Everything else is still the fallback family (§6.2 兜底): the result's own
 * summary over `detail ?? content` — which is also what an edit step without a
 * parseable patch gets, an old record's `Edited x` among them (§10), without
 * erroring.
 *
 * Nothing to show yields no body at all rather than an empty box: a call with no
 * result yet is the common case, and an empty disclosure is noise.
 */
function stepBody(step: ToolLike, family: FamilyData, painter: Painter): (() => HTMLElement) | undefined {
  if (step.kind === 'subagent') return () => el('div', 'step-body', step.text)
  if (family.patch !== undefined) {
    // The row names the file; the body gives its full path above the change.
    const path = step.kind === 'tool' && step.tool.detail !== undefined ? patchPath(step.tool.detail) : undefined
    const open = painter.onFileReference
    return () => el('div', 'step-body', path === undefined ? undefined : open
      ? fileButton('step-path', path, '打开 ' + path, { path }, open)
      : el('div', 'step-path', path), diffNode(family.patch!.rows))
  }
  if (family.found !== undefined) return () => el('div', 'step-body', searchBody(family.found!, painter))
  const terminal = shellOutput(step)
  const command = step.toolName === 'Bash' || step.toolName === 'Monitor' ? step.tool.command : undefined
  if (terminal !== undefined || command !== undefined) {
    const { errorCode } = step.tool
    const error = errorCode === undefined ? undefined : TOOL_ERROR_LABELS[errorCode]
    // The row says what the command is for, or only its first word; the whole command gets its own bubble.
    const bubble = (): HTMLElement | undefined => command === undefined
      ? undefined
      : el(
        'div',
        'step-command',
        el('pre', 'step-command-text', el('span', 'step-command-prompt', '$ '), ...shellNodes(command)),
        copyButton('step-command-copy', '复制命令', () => painter.onCopy(command)),
      )
    // Still running: the command alone, so the abbreviated row can always be opened.
    if (terminal === undefined) return () => el('div', 'step-body', bubble())
    // The shell's `(no output)` placeholder is not output: one line, no empty box.
    if (terminal.trim() === SHELL_NO_OUTPUT) {
      return () => el('div', 'step-body', bubble(), el('div', error === undefined ? 'step-body-head' : 'step-error',
        error === undefined ? '无输出' : `${error}，无输出`))
    }
    return () => el(
      'div',
      'step-body',
      bubble(),
      error === undefined ? undefined : el('div', 'step-error', error),
      outputBlock(painter, 'step-terminal', terminal),
    )
  }
  if (family.rows !== undefined) {
    const rows = family.rows
    const path = step.tool.filePath
    const open = painter.onFileReference
    const rowNode = (row: (typeof rows)[number]): HTMLElement => el(
      'div',
      'step-code-row',
      open && path
        ? fileButton('step-code-line', String(row.line), path + ':' + row.line, { path, line: row.line }, open)
        : el('span', 'step-code-line', String(row.line)),
      el('span', 'step-code-text', row.text),
    )
    return () => {
      const code = el('div', 'step-code', ...rows.slice(0, OUTPUT_FOLD_LINES).map(rowNode))
      const more = rows.length > OUTPUT_FOLD_LINES
        ? showAll(rows.length, () => append(code, rows.slice(OUTPUT_FOLD_LINES).map(rowNode)))
        : undefined
      const text = rows.map((row) => row.text).join('\n')
      return el('div', 'step-body', el('div', 'step-output', code, outputCopy(painter, text), more))
    }
  }
  if (isWebProse(step)) return () => webBody(step)
  if (step.kind === 'tool' && step.tool.browser !== undefined) return browserBody(step, painter)
  if (step.kind === 'tool' && step.toolName === COMPUTER_TOOL) return computerBody(step, painter)
  const { resultSummary, detail, content } = step.tool
  const text = detail ?? content
  if (resultSummary === undefined && (text === undefined || text.length === 0)) return undefined
  return () => el(
    'div',
    'step-body',
    resultSummary === undefined ? undefined : el('div', 'step-body-head', resultSummary),
    // Clipping is the stylesheet's: `max-height` plus scrolling *inside* the
    // block, so a long output never turns the run card into a scroll window.
    text === undefined || text.length === 0 ? undefined : outputBlock(painter, 'step-body-text', text),
  )
}

/**
 * A tool's output: the `<pre>`, a copy button over its corner, and past
 * `OUTPUT_FOLD_LINES` lines a 「显示全部 N 行」 under it. The copy always takes
 * the whole text, folded or not.
 */
function outputBlock(painter: Painter, className: string, text: string): HTMLElement {
  const fold = foldOutput(text)
  const pre = el('pre', className, fold?.head ?? text)
  const more = fold === undefined ? undefined : showAll(fold.total, () => { pre.textContent = text })
  return el('div', 'step-output', pre, outputCopy(painter, text), more)
}

function outputCopy(painter: Painter, text: string): HTMLButtonElement {
  return copyButton('step-output-copy', '复制输出', () => painter.onCopy(text))
}

/** The fold's button; it removes itself once the rest is drawn. */
function showAll(total: number, reveal: () => void): HTMLButtonElement {
  const node = button('step-output-more', `显示全部 ${total} 行`, `显示全部 ${total} 行`, () => {
    reveal()
    node.remove()
  })
  return node
}

/**
 * Whether the web family claims this step: a successful fetch or search whose
 * result is prose. A failed fetch is the fallback body's to draw, under the step's
 * `failed` class.
 */
function isWebProse(step: Extract<ToolLike, { kind: 'tool' }>): boolean {
  if (step.failed === true || step.toolName === undefined || !WEB_TOOLS.has(step.toolName)) return false
  const { content } = step.tool
  return content !== undefined && content.length > 0
}

/** The web family's body: the fetched page as the markdown the tool already made of it. */
function webBody(step: Extract<ToolLike, { kind: 'tool' }>): HTMLElement {
  const { resultSummary, content } = step.tool
  return el(
    'div',
    'step-body',
    resultSummary === undefined ? undefined : el('div', 'step-body-head', resultSummary),
    el('div', 'step-web md', ...markdownChildren(content!)),
  )
}

/**
 * The browser family's body: what the call asked for, then what came back, step
 * by step.
 *
 * A batch's answer is one numbered line per step, written for the model — tab
 * ids, viewport maths, English. `browserRuns` splits it back into its steps, so
 * three operations read as three actions instead of one block, and each step
 * keeps only the part a person is reading it for. A call with nothing to show
 * has no body, so its row does not offer one.
 */
function browserBody(step: Extract<ToolLike, { kind: 'tool' }>, painter: Painter): (() => HTMLElement) | undefined {
  const browser = step.tool.browser!
  const { errorCode, detail, content, images } = step.tool
  const params = browserParams(browser)
  const runs = browserRuns(browser, images, detail ?? content, step.failed === true)
  const error = errorCode === undefined ? undefined : TOOL_ERROR_LABELS[errorCode]
  // A batch's rows are the body even when every step came back empty; a single
  // call's row is already its operation, so it has to bring something of its own.
  const named = browser.operation === 'batch'
  if (!named && params.length === 0 && error === undefined && runs.every((run) => run.image === undefined && run.text === undefined)) {
    return undefined
  }
  return () => el(
    'div',
    'step-body',
    stepParams(params),
    ...runs.flatMap((run) => browserRunNode(painter, run, named)),
    error === undefined ? undefined : el('div', 'step-error', error),
  )
}

function stepParams(params: readonly ComputerParam[]): HTMLElement | undefined {
  if (!params.length) return undefined
  return el('div', 'step-params', ...params.map(param => el('div', 'step-param',
    el('span', 'step-param-label', param.label),
    el('span', 'step-param-value', param.value),
  )))
}

const COMPUTER_RUN_LABELS: Record<ComputerRun['status'], string> = {
  done: '已完成', failed: '失败', skipped: '未执行', pending: '待执行', unknown: '结果未记录',
}

function computerBody(step: Extract<ToolLike, { kind: 'tool' }>, painter: Painter): (() => HTMLElement) | undefined {
  const { computer = computerStepOf(undefined).computer, computerResult: result, images = [], errorCode } = step.tool
  const params = computerParams(computer, result)
  const runs = computerRuns(computer, result, images)
  const error = errorCode === undefined ? undefined : TOOL_ERROR_LABELS[errorCode]
  const unplacedImages = images.filter(image => !runs.some(run => run.image === image))
  if (!params.length && !runs.length && !images.length && !error && !result?.error && !result?.axText
    && !result?.truncated && !step.failed) return undefined
  return () => el('div', 'step-body',
    stepParams(params),
    ...runs.flatMap(run => [
      el('div', `step-run ${run.status}`,
        el('span', 'step-run-index', String(run.index)),
        el('span', 'step-run-label', run.row.verb, run.row.target && ' ', run.row.target && el('strong', '', run.row.target)),
        el('span', 'step-note', run.wait ?? COMPUTER_RUN_LABELS[run.status]),
      ),
      run.image && shotNode(painter, run.image),
    ]),
    ...unplacedImages.map(image => shotNode(painter, image)),
    step.failed && el('div', 'step-error', error ?? '操作失败'),
    result?.error && el('div', 'step-computer-error', result.error),
    result?.truncated && el('div', 'step-note', '记录已截断，部分详情不可用'),
    result?.axText && painter.node(`computer-ax:${step.id}`, 'step-computer-details', [result.axText],
      () => [el('summary', '', '辅助功能快照'), outputBlock(painter, 'step-body-text', result.axText!)],
      () => el('details')),
    result?.apps && result.apps.length > 0 && el('details', 'step-computer-details', el('summary', '', '应用列表'),
      outputBlock(painter, 'step-body-text', result.apps.join('\n'))),
  )
}

/** One run: a batch's own row for it, then the picture or the text that came back. */
function browserRunNode(painter: Painter, run: BrowserRun, named: boolean): Child[] {
  const answer: Child[] = [
    run.image === undefined ? undefined : shotNode(painter, run.image),
    run.text === undefined ? undefined : outputBlock(painter, 'step-body-text', run.text),
  ]
  if (!named) return answer
  const runClass = `step-run${run.failed === true ? ' failed' : ''}${run.skipped === true ? ' skipped' : ''}`
  return [
    el(
      'div',
      runClass,
      el('span', 'step-run-index', String(run.index)),
      el(
        'span',
        'step-run-label',
        ...(run.row.target.length === 0 ? [run.row.verb] : [`${run.row.verb} `, el('strong', '', run.row.target)]),
      ),
      // The red is not the only carrier of a stop: the steps it never reached say so.
      run.skipped === true ? el('span', 'step-note', '未执行') : undefined,
    ),
    ...answer,
  ]
}

/**
 * The screenshot itself, framed like the card it sits in, and opened into the
 * window's fullscreen viewer on a press. The pane's screen-sized copy is what it
 * draws when that has arrived; the thumbnail it was fetched from stands in until
 * then, and stays if the bigger one never comes.
 */
function shotNode(painter: Painter, image: ImageAttachmentRef): HTMLElement {
  const facts = `截图 ${image.name}，${image.width}×${image.height}`
  const url = painter.imageViewUrl(image.id) ?? painter.imageThumbUrl(image.id)
  const picture = el('img', 'step-shot-image')
  if (url !== undefined) picture.setAttribute('src', url)
  picture.setAttribute('alt', facts)
  const frame = button('step-shot', '', `查看 ${facts}`, () => painter.onViewImage(image))
  append(frame, [picture])
  return frame
}

/**
 * The search family's list: one group per file, its hits under it — a `Glob`
 * row is the group with no hits, which is why the two members share one shape.
 *
 * Both rows are `<button>`s: the file header opens the file, a hit opens it at
 * the hit's own line, and the accessible name is the `file:line` a click means
 * (the goto argument itself, the one string that cannot be misread).
 */
function searchBody(results: SearchResults, painter: Painter): HTMLElement {
  return el(
    'div',
    'step-search',
    ...results.files.map((file) => el(
      'div',
      'search-file',
      fileButton(
        'search-file-head',
        file.path,
        `打开 ${file.path}`,
        { path: file.path }, painter.onFileReference,
        () => painter.onOpenPath(file.path, undefined),
      ),
      ...file.matches.map((match) => {
        const hit = fileButton(
          'search-hit',
          '',
          `${file.path}:${match.line}`,
          { path: file.path, line: match.line }, painter.onFileReference,
          () => painter.onOpenPath(file.path, match.line),
        )
        append(hit, [
          el('span', 'search-hit-line', String(match.line)),
          el('span', 'search-hit-text', match.text),
        ])
        return hit
      }),
    )),
    results.truncatedNote === undefined
      ? undefined
      : el('div', 'step-search-note', results.truncatedNote),
  )
}

// --- loose items -------------------------------------------------------------

/** Text can become a staged step after a tool call; its carrier stays the same. */
function itemKey(item: TranscriptItem): string {
  return `${item.kind === 'assistant' ? 'text' : 'item'}:${item.id}`
}

/**
 * What a settled question or plan leaves behind: a thin-bordered card. A question
 * lists what was asked in quiet type and the answer under it; a plan is one line
 * that opens the plan tab.
 */
function receiptNode(painter: Painter, receipt: Receipt, classes: string[], key: string): HTMLElement {
  if (receipt.kind === 'plan') {
    const { text, planContent } = receipt
    return painter.node(key, `${classes.join(' ')} plan ${receipt.accepted ? 'accepted' : 'rejected'}`, [text, planContent], () => {
      const open = painter.onOpenPlan
      const label = el('span', 'receipt-text', text)
      if (!open) return [el('div', 'receipt-head', label)]
      const head = button('receipt-head', '', `${text} · 打开计划`, () => open(planContent))
      append(head, [label, icon('chevron-right')])
      return [head]
    })
  }
  const { rows } = receipt
  return painter.node(key, `${classes.join(' ')} question`, [rows.map((row) => `${row.question}\n${row.answer ?? ''}`).join('\n\n')], () => (
    rows.length === 0
      ? [el('div', 'receipt-row', el('span', 'receipt-answer none', '未回答'))]
      : rows.map((row) => el(
        'div',
        'receipt-row',
        el('span', 'receipt-question', row.question),
        el('span', row.answer === undefined ? 'receipt-answer none' : 'receipt-answer', row.answer ?? '未回答'),
      ))
  ))
}

/**
 * `inTurn`: the main transcript, where an assistant message only carries its
 * meta row as the settled turn's answer — prose between tool calls is not one.
 */
function itemNode(painter: Painter, item: TranscriptItem, footer: TurnFooter | undefined, inTurn: boolean, card?: HTMLElement): HTMLElement {
  const classes = ['item', item.kind]
  if (item.pending) classes.push('pending')
  if (item.failed) classes.push('failed')
  const key = itemKey(item)
  // Only the assistant writes markdown. A tool line, a user message and a notice
  // are commands, paths and diagnostics — they have to read back character for
  // character, so `*` stays a `*` there.
  //
  // The draft is rendered the same way while it streams: a half-written fence is
  // just a code block whose end has not arrived, and the parse cache means the
  // cost is one parse of the draft rather than one of every settled message.
  if (item.kind === 'assistant') {
    const message = painter.node(key, `${classes.join(' ')} md`, [item.text, item.createdAt, footer?.durationMs, footer?.tokens, footer && relativeTime(item.createdAt, Date.now()), card], (node) => [
      ...markdownChildren(item.text, node, painter.onFileReference),
      card,
      inTurn && !footer && !painter.assistantAction ? undefined : metaRow(painter, item, footer),
    ])
    message.dataset.quoteMessage = item.messageId ?? item.id
    return message
  }
  if (item.kind === 'thread-notes' && item.threadNotes) return threadNotesNode(painter, item, classes, key)
  if (item.kind === 'receipt' && item.receipt) return receiptNode(painter, item.receipt, classes, key)
  if (item.kind === 'turn-failure' && item.failure) return turnFailureNode(painter, item.failure, classes, key)
  if (item.kind === 'compaction') {
    return painter.node(key, classes.join(' '), [item.text], () => [icon('fold-vertical'), el('span', 'line-text', item.text)])
  }
  if (item.kind === 'model-switch' && item.modelSwitch) {
    const text = `由 ${modelName(item.modelSwitch.from)} 切换到 ${modelName(item.modelSwitch.to)}`
    return painter.node(key, classes.join(' '), [text], () => [icon('model'), el('span', 'notice-text', text)])
  }
  if (item.kind === 'user') {
    // The item is the *column* here, not the bubble: the bubble is its own node,
    // so the meta row sits under it rather than inside it — a control tucked in
    // with the user's own words reads as part of the message.
    //
    // The images a user message was submitted with (S12) draw as thumbnails
    // *above* the bubble, right-aligned with it: what was sent was a picture,
    // and a line of text naming it is a description of the message rather than
    // the message.
    //
    // This used to be a facts-only line, on the grounds that the transcript is
    // `aria-live` and repaints at the stream rate — the one place an on-demand
    // data URL would keep being re-requested. That worry belongs to the pane,
    // and `beginPreviewLoad` answers it: one request per id, whatever the
    // repaint rate. The URLs join the signature so the arrival repaints the
    // node once, and a repaint that changes nothing still rebuilds nothing.
    //
    // Joined into one string, not left as an array: signatures are compared
    // element by element with `===`, and a fresh array per paint would never
    // match itself — every streamed chunk would refill this node.
    // A staged send (the composer's optimistic bubble) draws its pictures the
    // same way, except one still being read has only a local preview to paint.
    const stagedImages = item.pendingImages
    const thumbs = stagedImages === undefined
      ? (item.images ?? []).map((image) => painter.imageThumbUrl(image.id) ?? '').join('\x00')
      : stagedImages.map((image) => image.kind === 'ready'
        ? painter.imageThumbUrl(image.ref.id) ?? ''
        : image.previewUrl ?? '').join('\x00')
    const expanded = isExpanded(painter.disclosure, item.id)
    // The registry the composer completed from. Read here, not inside the fill,
    // because it belongs in the signature too: it arrives after a resumed
    // session's first paint, and the bubble drawn before it has no way to know
    // its `/review` was a skill. The array is the pane's own, replaced only when
    // the list is reloaded — so `===` holds between streamed paints and fails
    // exactly once, on the paint that brings the answer.
    const commands = painter.commands?.()
    return painter.node(
      key,
      classes.join(' '),
      [item.text, item.createdAt, item.delivery, item.images, stagedImages, thumbs, expanded, commands],
      () => {
        const { text, paths } = splitMessage(item.text, quoteToken)
        const images = stagedImages === undefined
          ? item.images?.map((image, index) => imageTileNode(painter, image, index))
          : stagedImages.map((image, index) => image.kind === 'ready'
            ? imageTileNode(painter, image.ref, index)
            : pendingImageTile(image, index))
        return [
          paths.length > 0 ? el('div', 'user-paths', ...paths.map(pathTileNode)) : undefined,
          images !== undefined && images.length > 0 ? el('div', 'user-images', ...images) : undefined,
          text.trim().length > 0 || paths.length === 0 ? userBubble(painter, item.id, text, expanded, commands) : undefined,
          metaRow(painter, item),
        ]
      },
    )
  }
  // The interruption is said once, in the turn's own words: 「已中断」, the way a
  // finished turn says 「已处理 …」.
  const text = item.interrupt === true ? '已中断' : item.text
  if (item.kind === 'notice' || item.kind === 'error') {
    return painter.node(key, item.interrupt === true ? `${classes.join(' ')} interrupt` : classes.join(' '), [text], () => [
      icon(item.kind === 'error' ? 'alert-circle' : item.interrupt === true ? 'square' : 'info'),
      el('span', 'notice-text', text),
    ])
  }
  return painter.node(key, item.interrupt === true ? `${classes.join(' ')} interrupt` : classes.join(' '), [text], () => [text])
}

/**
 * A turn that ended on a provider error: what went wrong in plain words, which
 * model and endpoint were involved, what to try, and the provider's own message
 * underneath (clamped; the card is not the place for a stack trace).
 *
 * The buttons are the newest failure's alone (`retryable`): an older one's
 * message has long since been answered or re-sent.
 */
function turnFailureNode(painter: Painter, failure: TurnFailureCard, classes: string[], key: string): HTMLElement {
  const { onRetryTurn, onOpenProviderSettings, onCompactConversation } = painter
  const retry = failure.retryable && onRetryTurn !== undefined
  // Compacting is the fix for this one failure, and only the newest failure's
  // conversation is still the one it would compact.
  const compact = failure.retryable && failure.kind === 'context' && onCompactConversation !== undefined
  return painter.node(
    key,
    classes.join(' '),
    [failure.reason, failure.hint, failure.target, failure.detail, retry, compact, onOpenProviderSettings !== undefined],
    () => {
      const detail = failure.detail === '' ? undefined : el('div', 'failure-detail', failure.detail)
      // Folded state lives on the node: the signature above keeps the card
      // across repaints, so an opened detail stays open while the turn streams on.
      const fold = detail !== undefined && failureDetailFolds(failure.detail)
        ? button('failure-fold', '展开详情', '展开详情', () => {
          const open = !detail.classList.contains('open')
          detail.classList.toggle('open', open)
          fold!.setAttribute('aria-expanded', String(open))
          fold!.querySelector('.btn-label')!.textContent = open ? '收起' : '展开详情'
        })
        : undefined
      fold?.setAttribute('aria-expanded', 'false')
      return [
        el('div', 'failure-head',
          el('div', 'failure-reason', failure.reason),
          detail === undefined ? undefined : copyButton('failure-copy', '复制错误', () => painter.onCopy(failureCopyText(failure))),
        ),
        failure.target === undefined ? undefined : el('div', 'failure-target', failure.target),
        el('div', 'failure-hint', failure.hint),
        detail,
        fold,
        retry || compact || onOpenProviderSettings !== undefined
          ? el(
            'div',
            'failure-actions',
            onOpenProviderSettings === undefined || failure.kind === 'context'
              ? undefined
              : button('failure-action', '打开服务商设置', '打开服务商设置', () => onOpenProviderSettings()),
            compact ? button('failure-action', '压缩对话', '运行 /compact，把较早的对话压缩成摘要', () => onCompactConversation()) : undefined,
            retry ? button('failure-action primary', '重试', '重新发送这次请求', () => onRetryTurn(failure.id)) : undefined,
          )
          : undefined,
      ]
    },
  )
}

/**
 * An automatic wake or coordination update: a muted 「自动唤醒 · n/limit」 line,
 * then one compact card per thread note. 查看 is inert without a thread id.
 */
function threadNotesNode(painter: Painter, item: TranscriptItem, classes: string[], key: string): HTMLElement {
  const data = item.threadNotes!
  return painter.node(key, classes.join(' '), [item.text], () => [
    data.wake === undefined
      ? undefined
      : el('div', 'thread-notes-head', `自动唤醒 · ${data.wake.count}/${data.wake.limit}`),
    ...data.cards.map((card) => threadNoteCard(painter, card)),
  ])
}

function threadNoteCard(painter: Painter, card: ThreadNoteCard): HTMLElement {
  const known = Object.hasOwn(THREAD_STATUS_LABEL, card.status)
  const status = card.status as WireThreadStatus
  const open = card.threadId
  return el(
    'div',
    'thread-note-card',
    el('span', 'thread-note-title', card.title),
    el('span', known ? `thread-note-status tone-${threadTone(status)}` : 'thread-note-status',
      known ? THREAD_STATUS_LABEL[status] : card.status),
    card.report === undefined ? undefined : el('span', 'thread-note-report', card.report),
    button('thread-note-open', '查看', '查看该线程', () => {
      if (open !== undefined) painter.onOpenThread?.(open)
    }, { enabled: open !== undefined }),
  )
}

/**
 * A message's copy button. A user message copies the words they typed: the
 * `<attached-paths>` block after them is drawn as tiles, not text, and pasting
 * it elsewhere would paste markup the user never saw.
 */
function itemCopyButton(painter: Painter, item: TranscriptItem): HTMLButtonElement {
  const text = item.kind === 'user' ? splitMessage(item.text, quote => '“' + quote.text + '”').text : item.text
  return copyButton('item-copy', '复制', () => painter.onCopy(text))
}

/**
 * A message's meta row: 复制 · when it settled · turn duration / tokens.
 *
 * Absent, not empty, when there is nothing to say — a streaming draft has no
 * record yet, so it has no stamp, and an empty row would still reserve its
 * height under a message that is still growing.
 *
 * The labels are `aria-hidden` (like the group head's visible label): the
 * transcript is `aria-live="polite"`, and they are not what a reader asked to
 * have read out alongside the answer. The button is not hidden — it is the
 * row's only real control, and it names itself.
 */
function metaRow(painter: Painter, item: TranscriptItem, footer?: TurnFooter): HTMLElement | undefined {
  const time = relativeTime(item.createdAt, Date.now())
  // A draft has no stamp of its own; copying half a sentence is not the offer.
  if (time === undefined && footer === undefined) return undefined
  const staged = item.delivery === 'staged'
  const copy = staged ? undefined : itemCopyButton(painter, item)
  const onRewind = painter.onRewind
  const timeLabel = time === undefined ? undefined : timeNode(time, item.createdAt)
  // The user's row hangs off the bubble's right edge, read right to left: the controls end it.
  if (item.kind === 'user') {
    if (item.delivery !== undefined) {
      const edit = painter.onEditPending
      return el('div', 'item-meta', timeLabel, copy,
        edit ? button('item-retract', '', '撤回并编辑', () => edit(item.id), { icon: 'close' }) : undefined)
    }
    const read = el('span', 'item-read', icon('check-check'))
    read.setAttribute('role', 'img')
    read.setAttribute('aria-label', '已读')
    read.setAttribute('title', '已读')
    const rewind = onRewind !== undefined
      ? button('item-rewind', '', '回退到此消息之前', () => onRewind(item.id), { icon: 'rewind' })
      : undefined
    return el('div', 'item-meta', timeLabel, read, copy, rewind)
  }
  return el(
    'div',
    'item-meta',
    copy,
    painter.assistantAction?.(item),
    timeLabel,
    ...(footer ? footerFacts(footer).map((fact) => quiet('item-fact', fact)) : []),
  )
}

function timeNode(text: string, createdAt: string | undefined): HTMLElement {
  const node = quiet('item-time', text)
  if (createdAt !== undefined) node.setAttribute('title', absoluteTime(createdAt))
  return node
}

/** Rows the card lists before 查看全部 takes over the rest. */
const EDITS_CARD_ROWS = 5

/**
 * 已编辑 N 个文件: one row per file with its counts, 查看全部 with the turn's
 * totals, and 回退 on the newest turn. Every row opens the side panel's 改动 page.
 */
function editsCardNode(painter: Painter, turn: TurnEdits, undoable: boolean): HTMLElement {
  return painter.node(
    `edits:${turn.key}`,
    'edits-card',
    [undoable, turn.userMessageId, turn.files.length, ...turn.files.flatMap((file) => [file.path, file.added, file.deleted])],
    () => {
      const view = (path: string | undefined): void => painter.onViewEdits?.(turn, path)
      const shown = turn.files.slice(0, EDITS_CARD_ROWS)
      const hidden = turn.files.length - shown.length
      const rewind = painter.onRewind
      const messageId = turn.userMessageId
      const undo = undoable && messageId !== undefined && rewind
        ? button('edits-undo', '回退', '回退本回合的文件改动', () => rewind(messageId))
        : undefined
      const rows = shown.map((file) => {
        const row = button('edits-row', '', `查看 ${file.name} 的改动`, () => view(file.path))
        append(row, [fileBadgeNode(file.name), el('span', 'edits-name', file.name), diffStatNode(file.added, file.deleted)])
        return row
      })
      const all = button('edits-row edits-all', '', '在侧栏查看全部改动', () => view(undefined))
      append(all, [
        el('span', 'edits-name', '查看全部'),
        hidden > 0 ? el('span', 'edits-more', `另有 ${hidden} 个文件`) : undefined,
        diffStatNode(turn.added, turn.deleted),
      ])
      return [
        el('div', 'edits-head', el('span', 'edits-title', `已编辑 ${turn.files.length} 个文件`), undo),
        el('div', 'edits-rows', ...rows, all),
      ]
    },
  )
}

/** The tail of a turn that ends in something other than an answer: its time and facts, under the last entry. */
function footerNode(painter: Painter, footer: TurnFooter): HTMLElement {
  const time = relativeTime(footer.createdAt, Date.now())
  return painter.node(
    `foot:${footer.createdAt ?? ''}:${footer.durationMs}`,
    'item-meta turn-foot',
    [footer.tokens, time],
    () => [
      time === undefined ? undefined : timeNode(time, footer.createdAt),
      ...footerFacts(footer).map((fact) => quiet('item-fact', fact)),
    ],
  )
}

/** A meta label: visible, and out of the live region's announcements. */
function quiet(className: string, text: string): HTMLElement {
  const node = el('span', className, text)
  node.setAttribute('aria-hidden', 'true')
  return node
}

/** The bubble around the user's words: a long one is clamped, with 显示更多 under it once it overflows. */
function userBubble(
  painter: Painter,
  id: string,
  source: string,
  expanded: boolean,
  commands: readonly WireCommandInfo[] | undefined,
): HTMLElement {
  const text = el('div', 'user-text', ...userParts(source, commands, painter))
  const label = expanded ? '收起' : '显示更多'
  text.dataset.quoteMessage = id
  const more = button('user-more', label, label, () => painter.onToggle(id, expanded))
  const bubble = el('div', expanded ? 'user-bubble' : 'user-bubble clamped', text, more)
  if (!expanded) painter.observeOverflow(text, () => {
    bubble.classList.toggle('overflow', text.scrollHeight > text.clientHeight + 1)
  })
  return bubble
}

/**
 * The user's words, with every `@` mention drawn as a pill in place and the
 * command the message opened with drawn as the composer drew it.
 *
 * Still character-for-character: a pill's label is the mention's own substring and
 * nothing around it is touched, which is what `splitUserMessage` guarantees. A
 * `<span>`, not a `<button>`: clicking it does nothing, and a control that does
 * nothing is a worse lie than plain text (the same call 5c made for the context
 * pills).
 */
function userParts(text: string, commands: readonly WireCommandInfo[] | undefined, handlers: TranscriptHandlers): Child[] {
  const { onOpenSessionReference: onOpen, onResolveSessionReference: resolve, onRevealQuote } = handlers
  return splitUserMessage(text, commands ?? []).map((segment) => {
    switch (segment.kind) {
      case 'quote':
        return quoteNode(segment.quote, onRevealQuote)
      case 'text':
        return segment.text
      case 'session-reference': {
        const node = button('session-reference', segment.label, `打开会话 ${segment.label}`, () => onOpen?.(segment.uri), { icon: 'message-circle' })
        node.title = `${segment.label}\n${segment.uri}`
        if (resolve) {
          let pending = false
          const loadTitle = () => {
            if (pending) return
            pending = true
            void resolve(segment.uri).then((reference) => {
              if (reference) node.title = `${reference.title} · ${reference.projectName}`
              else node.title = `无法找到此会话：${segment.uri}`
            }).catch((error: unknown) => {
              node.title = `无法解析会话：${error instanceof Error ? error.message : segment.uri}`
            }).finally(() => { pending = false })
          }
          node.addEventListener('mouseenter', loadTitle)
          node.addEventListener('focus', loadTitle)
        }
        return node
      }
      case 'file':
        return el('span', 'file-chip', icon('file'), el('span', 'file-chip-label', segment.label))
      case 'command':
        return commandToken(segment)
    }
  })
}

/**
 * The command a message opened with, drawn the way the composer drew it while it
 * was being typed: accent-coloured, and a skill by its name behind the package
 * mark that takes the slash's place. Not a control, like the file pill: the
 * command has already run, and nothing here re-runs it.
 */
function commandToken(segment: Extract<UserMessageSegment, { kind: 'command' }>): HTMLElement {
  return el(
    'span',
    segment.isSkill ? 'user-command skill' : 'user-command',
    segment.isSkill ? el('span', 'user-command-mark', icon('package')) : undefined,
    segment.label,
  )
}

/**
 * One image thumbnail above a user bubble (S12).
 *
 * The pixels are the pane's on-demand data URL; until it settles the box is
 * empty and the `alt` carries the same facts the line here used to spell out —
 * `图片 1：name，W×H`, the TUI's own wording — so what the live region reads is
 * unchanged by the picture arriving. Clicking opens the window's fullscreen
 * viewer, which asks the host for a screen-sized copy of its own.
 */
function imageTileNode(painter: Painter, image: ImageAttachmentRef, index: number): HTMLElement {
  const facts = `图片 ${index + 1}：${image.name}，${image.width}×${image.height}`
  const thumb = el('img', 'user-image-thumb')
  const url = painter.imageThumbUrl(image.id)
  if (url !== undefined) thumb.setAttribute('src', url)
  thumb.setAttribute('alt', facts)
  thumb.title = facts
  thumb.setAttribute('role', 'button')
  thumb.setAttribute('tabindex', '0')
  const open = () => painter.onViewImage(image)
  thumb.addEventListener('click', open)
  thumb.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key
    if (key !== 'Enter' && key !== ' ') return
    // A `role="button"` answers Space as well as Enter. Either one's default
    // must go: the viewer moves focus onto its close button, and the same
    // Enter's keypress would press it and shut the viewer at once.
    event.preventDefault()
    open()
  })
  return thumb
}

/**
 * One picture on a message that is still being sent: the local preview the
 * renderer can paint before the image has a stored id, or an empty box when
 * even that is not there yet (a path the host is reading). Not a control — there
 * is nothing to open until the picture is an attachment.
 */
function pendingImageTile(image: PendingSendImage & { readonly kind: 'loading' }, index: number): HTMLElement {
  const facts = `图片 ${index + 1}：${image.name}，导入中`
  const thumb = el('img', 'user-image-thumb pending')
  if (image.previewUrl !== undefined) thumb.setAttribute('src', image.previewUrl)
  thumb.setAttribute('alt', facts)
  thumb.title = facts
  return thumb
}

export function isScrolledToBottom(container: HTMLElement): boolean {
  // A few pixels of slack: fractional scroll heights never land exactly.
  return container.scrollHeight - container.scrollTop - container.clientHeight < 24
}

/** The newest user message's index in `entries`, which is also its node's. */
function lastUserEntry(entries: readonly TranscriptEntry[]): number | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.kind === 'item' && entry.item.kind === 'user') return index
  }
  return undefined
}

/**
 * Pads the column so the anchor *can* reach the top of the viewport, and scrolls
 * it there when the anchor is new.
 *
 * The pad is written on every paint and the scroll only on the paint that
 * introduced the message: while a turn streams the scroller is already at its
 * end, so the tail-follow in `render` holds the bubble at its gap for free as
 * this shrinks underneath it. See `model/transcriptAnchor.ts` for the
 * arithmetic — everything here is measurement.
 *
 * A **settled** transcript is not lifted at all: it rests on the floor, and a
 * new anchor under it goes to the tail instead of to the top. That second half
 * is what a restored session is — `/resume`, a session switch, a pane painted
 * for the first time all arrive with `moved` true and no turn running — and
 * lifting there would open the conversation on its last question with a
 * screenful of nothing beneath it, which is the very blank this rest removes.
 */
function liftAnchor(
  container: HTMLElement,
  column: HTMLElement,
  anchor: HTMLElement,
  state: {
    readonly first: boolean
    readonly moved: boolean
    readonly settled: boolean
    readonly pad: number
    readonly holdPadding?: boolean
  },
): { readonly pad: number; readonly lifted: boolean; readonly measured: boolean } {
  const viewport = container.clientHeight
  const view = box(container)
  const content = box(column)
  const top = box(anchor)
  // A pane in the background has no layout at all and every reading is zero.
  // Writing a pad from that would leave a stale one behind for the paint that
  // brings it back, so nothing is written until there is a viewport to reason
  // about — which is also what keeps this working under a DOM stub that was
  // given no layout rule.
  if (!(viewport > 0) || view === undefined || content === undefined || top === undefined) {
    return { pad: state.pad, lifted: false, measured: false }
  }
  const topGap = anchorTopGap(state.first)
  // The scroller's leading padding, counted as its trailing one too. The leading
  // inset is larger by `--transcript-tuck` (the scroller starts that far up under
  // the title bar), and counting it at the bottom lowers the lift by the same
  // amount — so `topGap` lands measured from the canvas's top, not the
  // scroller's. Measured rather than named, so a retuned inset needs no edit
  // here — and measurable at any scroll position because the column no longer
  // has an auto margin to sit anywhere but the top.
  const inset = container.scrollTop + (content.top - view.top)
  // Everything under the anchor's top edge, to the end of the scrollable area.
  // Not `scrollHeight`: a conversation that does not fill its scroller reports a
  // `scrollHeight` clamped up to `clientHeight`, which is exactly the case a
  // short session is. The column's box has no such floor — but it *does* carry
  // the pad already written, which is what comes off it here.
  const below = content.bottom - state.pad - top.top + inset
  const pad = state.holdPadding ? state.pad : anchorPadding({ viewport, below, topGap, settled: state.settled })
  column.style.setProperty(TRANSCRIPT_PAD_VARIABLE, `${pad}px`)
  const policy = viewportPolicy({ event: state.moved ? 'new-question' : 'resize', atBottom: false, streaming: !state.settled, measurable: true })
  if (policy === 'preserve-anchor' || policy === 'none') return { pad, lifted: false, measured: true }
  // A new anchor with nothing running is a conversation being opened, not a
  // question being asked: the tail is where the reader left off.
  if (policy === 'follow-tail') {
    container.scrollTop = container.scrollHeight
    return { pad, lifted: true, measured: true }
  }
  // Relative, not absolute: `top` is viewport-relative, and the difference is
  // exactly how far this scroller has to travel to put the anchor at its gap.
  container.scrollTop += top.top - view.top - topGap
  return { pad, lifted: true, measured: true }
}

interface Box {
  readonly top: number
  readonly bottom: number
}

/**
 * A node's box, or `undefined` when it has none to give. Both coordinates are
 * checked rather than assumed: they are `NaN` inside a `display: none` subtree,
 * and `test/helpers/domStub.ts` answers the same way for a test that installed
 * no layout rule.
 */
function box(node: HTMLElement): Box | undefined {
  const read: unknown = node.getBoundingClientRect
  if (typeof read !== 'function') return undefined
  const rect = node.getBoundingClientRect()
  if (!Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) return undefined
  return { top: rect.top, bottom: rect.bottom }
}
