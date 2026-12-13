/** The projects page: a card per coordination project, filling the canvas. */

import {
  PROJECTS_EMPTY_TEXT,
  PROJECTS_EMPTY_TITLE,
  PROJECTS_NEW_LABEL,
  PROJECTS_PAGE_TITLE,
  type ProjectCard,
} from '../model/projectsPage.js'
import { CREATE_BLOCKED_HINT } from '../model/sidebar.js'
import { button, nameButton } from './controls.js'
import { el, reconcile } from './dom.js'

export interface ProjectsPageDom {
  render(cards: readonly ProjectCard[], error: string | undefined, canCreate: boolean): void
}

export interface ProjectsPageHandlers {
  onOpen(projectRoot: string): void
  onNew(): void
}

export function createProjectsPageView(root: HTMLElement, handlers: ProjectsPageHandlers): ProjectsPageDom {
  let drawn: string | undefined
  const newButton = () => button('projects-new', PROJECTS_NEW_LABEL, PROJECTS_NEW_LABEL, () => handlers.onNew(), { icon: 'plus' })
  const create = newButton()
  const start = newButton()
  const head = el('div', 'projects-head', el('h2', 'projects-title', PROJECTS_PAGE_TITLE), create)
  const empty = el('div', 'projects-empty', el('p', 'projects-empty-title', PROJECTS_EMPTY_TITLE), el('p', 'projects-empty-text', PROJECTS_EMPTY_TEXT), start)
  const page = el('div', 'projects-page')
  const list = el('div', 'projects-list')

  // Even the spans stay mounted: an activity push may land between pressing
  // the name and releasing over it. A different root always gets a new target.
  function createCard(projectRoot: string) {
    const name = el('span', 'project-card-name')
    const path = el('span', 'project-card-path')
    const counts = el('span', 'project-card-counts')
    const time = el('span', 'project-card-time')
    const node = el('button', 'project-card', name, path, el('span', 'project-card-meta', counts, time))
    node.type = 'button'
    node.addEventListener('click', () => handlers.onOpen(projectRoot))
    return { node, name, path, counts, time }
  }

  const byRoot = new Map<string, ReturnType<typeof createCard>>()
  function card(item: ProjectCard): HTMLElement {
    const entry = byRoot.get(item.projectRoot) ?? createCard(item.projectRoot)
    byRoot.set(item.projectRoot, entry)
    entry.node.title = `打开 ${item.name} 的协调会话`
    entry.name.textContent = item.name
    entry.path.textContent = item.path
    entry.counts.textContent = item.counts
    entry.time.textContent = item.lastActivity
    return entry.node
  }

  return {
    render(cards, error, canCreate) {
      const signature = JSON.stringify([cards, error, canCreate])
      if (signature === drawn) return
      drawn = signature
      for (const action of [create, start]) {
        nameButton(action, PROJECTS_NEW_LABEL, canCreate ? '选择一个文件夹开始调度' : CREATE_BLOCKED_HINT)
        action.disabled = !canCreate
      }
      const roots = new Set(cards.map((item) => item.projectRoot))
      for (const key of byRoot.keys()) if (!roots.has(key)) byRoot.delete(key)
      reconcile(list, cards.map(card))
      reconcile(page, [head, error === undefined ? undefined : el('div', 'projects-error', error), cards.length ? list : empty])
      reconcile(root, [page])
    },
  }
}
