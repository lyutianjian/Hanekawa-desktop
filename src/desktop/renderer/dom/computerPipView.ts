import type { WireComputerBinding, WireComputerPreview } from '../../shellProtocol.js'
import { clampPipSize, constrainPip, defaultPipPreference, pipSelection, placePip, snapPip,
  type PipArea, type PipPoint, type PipPreference, type PipRect } from '../model/computerPip.js'
import { button } from './controls.js'
import { append, el, replace, show } from './dom.js'
import { icon } from './icons.js'

type CursorEvent = Extract<WireComputerPreview, { type: 'computer-preview-cursor' }>

interface PipActions {
  preview(id: string, enabled: boolean): void
  surface(lane: string | null): void
}

export function createComputerPipView(host: HTMLElement, canvas: HTMLElement, obstacle: HTMLElement, actions: PipActions) {
  const image = el('img', 'computer-pip-image')
  image.alt = ''
  image.draggable = false
  const notice = el('span', 'computer-pip-notice')
  notice.setAttribute('role', 'status')
  const retry = button('computer-pip-retry', '重试', '重试窗口预览', () => {
    if (selected?.previewError) actions.preview(selected.appId, true)
  })
  const placeholder = el('div', 'computer-pip-placeholder', notice, retry)
  const cursor = el('span', 'computer-pip-cursor')
  const ripple = el('span', 'computer-pip-ripple')
  const cue = el('span', 'computer-pip-cue')
  cursor.setAttribute('aria-hidden', 'true')
  append(cursor, [ripple, icon('mouse-pointer'), cue])
  const stage = el('div', 'computer-pip-stage', image, placeholder, cursor)
  const tabs = el('div', 'computer-pip-tabs')
  const close = button('computer-pip-close', '', '关闭预览，不中断桌面操作', () => {
    if (selected) actions.preview(selected.appId, false)
  }, { icon: 'close' })
  const toolbar = el('div', 'computer-pip-toolbar', tabs, close)
  const status = el('span', 'computer-pip-status')
  const badge = el('div', 'computer-pip-badge', el('span', 'computer-pip-dot'), status)
  const grip = el('span', 'computer-pip-grip')
  replace(host, stage, toolbar, badge, grip)
  host.setAttribute('role', 'region')
  host.setAttribute('aria-label', '桌面应用画中画')

  const preferences = new Map<string, PipPreference>()
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let lane: string | null = null
  let sessionId: string | undefined
  let preference = defaultPipPreference
  let selected: WireComputerBinding | undefined
  let tabSignature = ''
  let ratio = 16 / 10
  let minimized = false
  let surfaceLane: string | null = null
  let area: PipArea
  let rect: PipRect | undefined
  let drag: { pointer: number; origin: PipPoint; last: PipPoint; velocity: PipPoint; at: number; rect: PipRect;
    resize: boolean; size: number; moved: boolean } | undefined
  let cursorPoint: PipPoint | undefined
  let cursorFrame = 0
  let fade: ReturnType<typeof setTimeout> | undefined
  let feedback: Animation | undefined
  let snapAnimation: Animation | undefined

  function save(next: PipPreference) {
    preference = next
    if (sessionId) preferences.set(sessionId, next)
  }

  function clearCursor() {
    cancelAnimationFrame(cursorFrame)
    clearTimeout(fade)
    feedback?.cancel()
    cursorPoint = undefined
    cursor.classList.remove('visible', 'pressed')
  }

  function clearFrame() {
    image.removeAttribute('src')
    image.hidden = true
    clearCursor()
  }

  function moveCard(place: PipRect) {
    if (rect && (place.x !== rect.x || place.y !== rect.y || place.width !== rect.width || place.height !== rect.height)) {
      snapAnimation?.cancel()
    }
    rect = place
    host.style.setProperty('--pip-x', `${place.x}px`)
    host.style.setProperty('--pip-y', `${place.y}px`)
    host.style.setProperty('--pip-width', `${place.width}px`)
    host.style.setProperty('--pip-height', `${place.height}px`)
  }

  function measure() {
    const frame = canvas.getBoundingClientRect()
    const input = obstacle.getBoundingClientRect()
    area = { width: frame.width, height: frame.height, obstacleTop: input.height ? input.top - frame.top : frame.height }
    const place = placePip(area, preference, ratio)
    show(host, Boolean(selected && place))
    const nextLane = place ? lane : null
    if (surfaceLane !== nextLane) {
      surfaceLane = nextLane
      actions.surface(nextLane)
    }
    if (place && selected) {
      moveCard(drag?.moved && !drag.resize && rect ? constrainPip(area, { ...place, x: rect.x, y: rect.y }) : place)
    }
  }

  function paint() {
    host.dataset.corner = preference.corner
    if (selected) {
      host.dataset.state = selected.executing ? 'executing' : 'idle'
      status.textContent = selected.executing ? `正在操作 · ${selected.appName}` : selected.appName
      notice.textContent = selected.previewError ?? (minimized ? '窗口已最小化' : '等待窗口画面')
      show(retry, Boolean(selected.previewError))
      show(placeholder, image.hidden === true)
    }
    measure()
  }

  function setCursorPoint(point: PipPoint) {
    cursorPoint = point
    cursor.style.setProperty('--pip-cursor-x', `${point.x * 100}%`)
    cursor.style.setProperty('--pip-cursor-y', `${point.y * 100}%`)
  }

  function animateCursor(event: CursorEvent) {
    cancelAnimationFrame(cursorFrame)
    clearTimeout(fade)
    feedback?.cancel()
    const target = { x: event.x, y: event.y }
    const dragging = event.cue === 'drag'
    const start = dragging ? target : (cursorPoint ?? target)
    const end = dragging ? { x: event.toX, y: event.toY } : target
    const duration = reducedMotion.matches ? 0 : dragging ? event.durationMs : cursorPoint ? 210 : 0
    cursor.classList.add('visible')
    cursor.classList.toggle('pressed', dragging && duration > 0)
    setCursorPoint(start)
    const finish = () => {
      cursor.classList.remove('pressed')
      const symbol = { typing: '⌨', scroll_up: '↑', scroll_down: '↓', scroll_left: '←', scroll_right: '→' }
      const marker = event.cue in symbol ? symbol[event.cue as keyof typeof symbol] : ''
      cue.textContent = marker
      if (event.cue !== 'move') {
        feedback = (marker ? cue : ripple).animate(
          reducedMotion.matches ? [{ opacity: 1 }, { opacity: 0 }]
            : [{ opacity: 1, transform: 'scale(.75)' }, { opacity: 0, transform: 'scale(1.45)' }], 270)
      }
      fade = setTimeout(() => {
        cursor.classList.remove('visible')
        cursorPoint = undefined
      }, 1500)
    }
    if (!duration) { setCursorPoint(end); finish(); return }
    const began = performance.now()
    const step = (now: number) => {
      const t = Math.min(1, (now - began) / duration)
      const spring = 1 - (1 + 7 * t) * Math.exp(-7 * t)
      const progress = dragging || t === 1 ? t : spring / (1 - 8 * Math.exp(-7))
      const arc = dragging ? 0 : Math.min(0.04, Math.abs(end.x - start.x) * 0.16) * Math.sin(Math.PI * progress)
      setCursorPoint({ x: start.x + (end.x - start.x) * progress,
        y: Math.max(0, start.y + (end.y - start.y) * progress - arc) })
      if (t < 1) cursorFrame = requestAnimationFrame(step)
      else finish()
    }
    cursorFrame = requestAnimationFrame(step)
  }

  host.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest('button') || !rect) return
    snapAnimation?.cancel()
    const origin = { x: event.clientX, y: event.clientY }
    drag = { pointer: event.pointerId, origin, last: origin, velocity: { x: 0, y: 0 },
      at: event.timeStamp, rect, resize: event.target === grip, size: preference.size, moved: false }
    host.setPointerCapture(event.pointerId)
    event.preventDefault()
  })
  host.addEventListener('pointermove', event => {
    if (!drag || drag.pointer !== event.pointerId) return
    const dx = event.clientX - drag.origin.x
    const dy = event.clientY - drag.origin.y
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    host.classList.add('dragging')
    const interval = Math.max(1, event.timeStamp - drag.at)
    drag.velocity = { x: (event.clientX - drag.last.x) / interval, y: (event.clientY - drag.last.y) / interval }
    drag.last = { x: event.clientX, y: event.clientY }
    drag.at = event.timeStamp
    if (drag.resize) {
      const delta = ratio >= 1 ? dx * (preference.corner.endsWith('right') ? -1 : 1)
        : dy * (preference.corner.startsWith('bottom') ? -1 : 1)
      save({ ...preference, size: clampPipSize(drag.size + delta) })
      measure()
    } else if (rect) {
      moveCard(constrainPip(area, { ...rect, x: drag.rect.x + dx, y: drag.rect.y + dy }))
    }
  })
  const finishDrag = (event: PointerEvent) => {
    if (!drag || drag.pointer !== event.pointerId) return
    const velocity = event.type === 'pointerup' && event.timeStamp - drag.at < 80 ? drag.velocity : { x: 0, y: 0 }
    const start = event.type === 'pointerup' && drag.moved && !drag.resize ? rect : undefined
    if (start) {
      save({ ...preference, corner: snapPip(area, preference, ratio, start, velocity) })
    }
    drag = undefined
    host.classList.remove('dragging')
    paint()
    if (start && rect && !reducedMotion.matches) {
      snapAnimation = host.animate([
        { transform: `translate3d(${start.x}px, ${start.y}px, 0)` },
        { transform: `translate3d(${rect.x}px, ${rect.y}px, 0)` },
      ], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' })
    }
  }
  host.addEventListener('pointerup', finishDrag)
  host.addEventListener('pointercancel', finishDrag)
  host.addEventListener('lostpointercapture', finishDrag)
  const observer = new ResizeObserver(measure)
  observer.observe(canvas, { box: 'border-box' })
  observer.observe(obstacle, { box: 'border-box' })

  return {
    render(nextLane: string | null, nextSession: string | undefined, bindings: readonly WireComputerBinding[]) {
      const next = pipSelection(nextLane, bindings)
      if (nextSession !== sessionId || selected?.appId !== next.selected?.appId) {
        ratio = 16 / 10
        drag = undefined
        host.classList.remove('dragging')
      }
      if (selected?.appId !== next.selected?.appId || selected?.previewStreamId !== next.selected?.previewStreamId) {
        clearFrame()
        minimized = false
      }
      lane = nextLane
      sessionId = nextSession
      preference = (sessionId ? preferences.get(sessionId) : undefined) ?? defaultPipPreference
      selected = next.selected
      const signature = JSON.stringify(next.tabs.map(tab => [tab.appId, tab.appName, tab.previewOpen]))
      if (signature !== tabSignature) {
        tabSignature = signature
        replace(tabs, ...next.tabs.map(tab => {
          const node = button('computer-pip-tab', tab.appName, `预览 ${tab.appName}`,
            () => actions.preview(tab.appId, true))
          node.setAttribute('aria-pressed', String(tab.previewOpen))
          return node
        }))
        show(tabs, next.tabs.length > 1)
      }
      paint()
    },
    accept(event: WireComputerPreview) {
      if (host.hidden || !selected ||
          selected.appId !== event.appId || selected.previewStreamId !== event.streamId) return
      switch (event.type) {
        case 'computer-preview-status':
          minimized = event.minimized
          if (minimized) clearFrame()
          paint()
          break
        case 'computer-preview-frame': {
          if (minimized) return
          const aspect = event.width / event.height
          if (aspect !== ratio) { ratio = aspect; measure() }
          image.src = `data:image/jpeg;base64,${event.jpeg}`
          show(image, true)
          show(placeholder, false)
          break
        }
        case 'computer-preview-cursor':
          if (!minimized) animateCursor(event)
          break
      }
    },
    retain(sessions: ReadonlySet<string>) {
      for (const id of preferences.keys()) if (!sessions.has(id)) preferences.delete(id)
    },
  }
}
