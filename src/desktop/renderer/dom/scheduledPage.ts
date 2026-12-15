import type { ScheduledTask, TaskAction, TaskCatalog } from '../../../runtime/protocol/scheduledTasks.js'
import type { ShellClient } from '../shellClient.js'
import { modes, nextRunText, runStatus, scheduleText, taskState, visibleTasks } from '../model/scheduledTasks.js'
import { button, confirmationButton, toggleField } from './controls.js'
import { el, replace } from './dom.js'
import { icon } from './icons.js'
import { localNotice, taskForm } from './scheduledForm.js'
import { createTaskMenus, type TaskSelect } from './taskSelect.js'

interface Handlers {
  activeRoot(): string | undefined
  open(root: string, sessionId: string): void
  waiting(sessionId: string): boolean
  error(error: unknown): void
}

function breadcrumbs(title: string, back: () => void) {
  return el('div', 'st-line st-crumb',
    button('st-button st-link', '定时任务', '返回定时任务', back), icon('chevron-right'), el('span', 'st-name', title))
}

function listPage(taskSelect: TaskSelect, getTasks: () => ScheduledTask[], create: () => void, select: (id: string) => void) {
  const title = el('h1', '', '定时任务')
  const add = button('st-button st-primary', '新建任务', '新建任务', create, { icon: 'plus' })
  const empty = el('div', 'st-empty', icon('timer'), el('h2', '', '还没有定时任务'),
    el('p', '', '设定时间，让 Hanekawa 定期处理重复工作。'))
  const query = el('input', 'st-input')
  query.type = 'search'
  query.placeholder = '搜索任务名称或描述'
  query.setAttribute('aria-label', '搜索任务')
  const filter = taskSelect('筛选状态', { '': '全部状态', 已启用: '已启用', 已暂停: '已暂停', 运行中: '运行中' })
  const sort = taskSelect('排序方式', { '': '最新创建', next: '下次运行时间', name: '任务名称' })
  const grid = el('div', 'st-grid')
  const draw = () => {
    const items = visibleTasks(getTasks(), query.value, filter.value, sort.value)
    const cards = items.map(task => {
      const card = el('button', 'st-card',
        el('strong', '', task.name), el('span', '', task.description),
        el('span', 'st-muted', taskState(task) + ' · ' + scheduleText(task.schedule)))
      card.addEventListener('click', () => select(task.id))
      return card
    })
    replace(grid, ...cards, !cards.length && el('p', '', '没有匹配的任务'))
  }
  const tools = el('div', 'st-line st-tools', title)
  const controls = el('div', 'st-line st-filters')
  const fields = [
    { node: query, reset: () => { query.value = '' }, focus: () => query.focus() },
    filter, sort,
  ]
  const icons = ['search', 'list-filter', 'arrow-down-up'] as const
  fields.forEach(({ node: field, reset, focus }, index) => {
    field.hidden = true
    const toggle = button('st-button st-link', '', ['搜索', '筛选', '排序'][index], () => {
      field.hidden = !field.hidden
      toggle.setAttribute('aria-expanded', String(!field.hidden))
      controls.hidden = fields.every(item => item.node.hidden)
      if (field.hidden) {
        reset()
        draw()
      } else focus()
    }, { icon: icons[index] })
    toggle.setAttribute('aria-expanded', 'false')
    field.addEventListener('input', draw)
    controls.append(field)
    tools.append(toggle)
  })
  controls.hidden = true
  const notice = el('p', 'st-muted', localNotice)
  const node = el('div', 'st-list', tools, empty, controls, grid, notice)
  const refresh = () => {
    const hasTasks = getTasks().length > 0
    empty.hidden = hasTasks
    tools.querySelectorAll<HTMLElement>('.st-link').forEach(toggle => { toggle.hidden = !hasTasks })
    controls.hidden = !hasTasks || fields.every(item => item.node.hidden)
    grid.hidden = notice.hidden = !hasTasks
    const parent = hasTasks ? tools : empty
    if (add.parentNode !== parent) parent.append(add)
    if (hasTasks) draw()
  }
  return { node, refresh }
}

export function createScheduledPage(root: HTMLElement, client: ShellClient, handlers: Handlers) {
  const menus = createTaskMenus()
  let tasks: ScheduledTask[] = []
  let catalog: TaskCatalog
  let selected: string | undefined
  let creating = false
  let modal: HTMLDialogElement | undefined
  let generation = 0
  let busy = false

  let overview: ReturnType<typeof listPage> | undefined
  function list() {
    creating = false
    selected = undefined
    overview ??= listPage(menus.select, () => tasks, () => editor(), id => {
      selected = id
      render()
      root.scrollTop = 0
      root.focus()
    })
    overview.refresh()
    if (root.firstChild === overview.node) return
    replace(root, overview.node)
    root.scrollTop = 0
    root.focus()
  }

  function dialog(title: string, content: HTMLElement) {
    const node = el('dialog', 'st-dialog',
      el('div', 'st-line st-head', el('h2', '', title),
        button('st-button st-link', '', '关闭', () => node.close(), { icon: 'close' })), content)
    node.setAttribute('aria-label', title)
    modal = node
    node.addEventListener('close', () => {
      node.remove()
      if (modal !== node) return
      menus.close()
      modal = undefined
      render()
    })
    root.append(node)
    node.showModal()
  }

  async function change(action: TaskAction) {
    if (busy) throw new Error('正在保存上一次修改，请稍后重试')
    const current = generation
    busy = true
    try {
      const updated = await client.scheduledTasks(action)
      if (current !== generation) return
      tasks = updated
      creating = false
      if (action.kind === 'remove') selected = undefined
      if (modal) modal.close()
      else render()
    } finally {
      if (generation === current) busy = false
    }
  }

  function editor(task?: ScheduledTask) {
    const form = taskForm(menus.select, catalog, handlers.activeRoot(), task, () => task ? modal?.close() : list(),
      input => change({ kind: 'save', taskId: task?.id, input }))
    if (task) dialog('编辑定时任务', form)
    else {
      creating = true
      replace(root, breadcrumbs('新建任务', list), form)
      root.scrollTop = 0
    }
    form.querySelector('input')?.focus()
  }

  function confirmRemoval(task: ScheduledTask) {
    const confirm = confirmationButton('st-button st-danger', '删除任务', '删除任务', () => {
      void change({ kind: 'remove', taskId: task.id }).catch(error => {
        modal?.close()
        handlers.error(error)
      })
    })
    dialog('删除定时任务', el('div', 'st-confirm',
      el('p', '', '删除「' + task.name + '」及运行记录？已生成的会话会保留。'),
      el('div', 'st-line st-actions', button('st-button', '取消', '取消', () => modal?.close()), confirm)))
  }

  function refreshWaiting() {
    const run = tasks.find(task => task.id === selected)?.history[0]
    const label = root.querySelector('.st-running .btn-label')
    if (label && run?.sessionId) label.textContent = handlers.waiting(run.sessionId) ? '等待你的回应' : '运行中'
  }

  function render() {
    if (creating || modal) return
    const task = tasks.find(item => item.id === selected)
    if (!task) return list()
    const running = task.history[0]?.status === 'running'
    const head = breadcrumbs(task.name, list)
    head.append(
      button('st-button st-link', '', '编辑任务', () => editor(task), { icon: 'pencil' }),
      button('st-button st-link', '', '删除任务', () => confirmRemoval(task), { icon: 'trash', enabled: !running }),
      button(running ? 'st-button st-primary st-running' : 'st-button st-primary', running ? '运行中' : '立即运行', '立即运行', () => {
        void change({ kind: 'run', taskId: task.id }).catch(handlers.error)
      }, { icon: 'play', enabled: !running }))
    const status = toggleField({
      value: task.enabled, ariaLabel: '启用定时任务',
      onChange: enabled => void change({ kind: 'toggle', taskId: task.id, enabled }).catch(handlers.error),
    })
    const path = catalog.projects.find(project => project.root === task.projectRoot)?.path
    const left = el('dl', '',
      el('dt', '', '任务描述'), el('dd', '', task.description),
      el('dt', '', '状态'), el('dd', 'st-line', status, task.enabled ? '已启用' : '已暂停',
        el('span', 'st-muted st-next', task.enabled ? nextRunText(task.schedule) : '')),
      el('dt', '', '执行目录'), el('dd', '', icon('folder'), ' ', path ?? '项目已移除，请编辑任务'),
      el('dt', '', '重复时间'), el('dd', '', scheduleText(task.schedule)),
      el('dt', '', '执行权限'), el('dd', '', modes[task.mode]),
      el('dt', '', '模型'), el('dd', '', task.model ?? '默认模型'))
    const history = el('dd', 'st-history', !task.history.length && '暂无运行记录')
    for (const run of task.history) {
      const label = new Date(run.startedAt).toLocaleString('zh-CN') + ' · ' +
        (run.source === 'timer' ? '定时' : '手动') + ' · ' + runStatus[run.status]
      const id = run.sessionId
      history.append(id
        ? button('st-button st-link', label, '打开运行会话', () => handlers.open(run.projectRoot, id), { trailingIcon: 'chevron-right' })
        : el('span', '', label))
      if (run.error) history.append(el('span', 'st-danger', run.error))
    }
    const right = el('dl', '', el('dt', '', '任务指令'), el('dd', '', task.instructions),
      el('dt', '', '运行历史'), history)
    replace(root, head, el('div', 'st-details', left, right))
    if (running) refreshWaiting()
  }

  async function reload() {
    const current = generation
    const updated = await client.scheduledTasks({ kind: 'list' })
    if (generation !== current) return
    tasks = updated
    render()
  }

  return {
    open() {
      const current = ++generation
      replace(root, el('p', 'st-list', '正在加载定时任务…'))
      root.focus()
      void client.taskCatalog().then(options => {
        if (current !== generation) return
        catalog = options
        client.onTasksChanged = () => void reload().catch(handlers.error)
        return reload()
      }).catch(error => {
        if (current !== generation) return
        handlers.error(error)
        replace(root, button('st-button', '重新加载', '重新加载', () => this.open()))
      })
    },
    close() {
      menus.close()
      generation++
      client.onTasksChanged = undefined
      modal?.close()
      modal = undefined
      overview = undefined
      busy = creating = false
      selected = undefined
      replace(root)
    },
    refreshWaiting,
    refreshTimes() {
      const task = tasks.find(item => item.id === selected)
      const next = root.querySelector('.st-next')
      if (next && task?.enabled) next.textContent = nextRunText(task.schedule)
    },
    handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && menus.close()) {
        event.preventDefault()
        return true
      }
      if (modal) return true
      if (event.key !== 'Escape' || (!creating && !selected)) return false
      event.preventDefault()
      list()
      return true
    },
  }
}
