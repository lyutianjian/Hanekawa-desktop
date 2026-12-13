import type { ScheduledTask, TaskCatalog, TaskInput } from '../../../runtime/protocol/scheduledTasks.js'
import type { Schedule } from '../../../runtime/schedule.js'
import { frequencies, modes, nextRunText, weekdays } from '../model/scheduledTasks.js'
import { button } from './controls.js'
import { el } from './dom.js'
import { icon, type IconName } from './icons.js'

export const localNotice = '本地任务需要 Hanekawa 保持运行、电脑唤醒并联网。错过的时间不会补跑。'

export function taskSelect(label: string, options: Record<string, string>, value?: string): HTMLSelectElement {
  const select = el('select', 'st-select')
  select.setAttribute('aria-label', label)
  for (const [key, name] of Object.entries(options)) select.add(new Option(name, key))
  if (value !== undefined) select.value = value
  return select
}

function toolbarField(symbol: IconName, select: HTMLSelectElement): HTMLElement {
  return el('label', 'st-picker', icon(symbol), select, icon('chevron-down'))
}

function scheduleFields(initial: Schedule) {
  const frequency = taskSelect('执行频率', frequencies, initial.kind)
  const day = taskSelect('星期', Object.fromEntries(weekdays.entries()), initial.kind === 'weekly' ? String(initial.day) : '1')
  const minutes = Array.from({ length: 60 }, (_, i) => [i, '第 ' + i + ' 分钟'])
  const minute = taskSelect('分钟', Object.fromEntries(minutes), initial.kind === 'hour' ? String(initial.minute) : '0')
  const time = el('input', 'st-input')
  time.type = 'time'
  time.setAttribute('aria-label', '执行时间')
  time.value = 'time' in initial ? initial.time : '09:00'
  const cron = el('input', 'st-input st-cron')
  cron.setAttribute('aria-label', 'Cron 表达式')
  cron.placeholder = '0 9 * * 1-5'
  cron.maxLength = 256
  cron.value = initial.kind === 'custom' ? initial.expression : ''
  const zone = el('span', 'st-muted', Intl.DateTimeFormat().resolvedOptions().timeZone)
  const hint = el('div', 'st-muted')
  const row = el('div', 'st-line st-schedule', frequency, day, minute, time, cron, zone)
  const read = (): Schedule => {
    const kind = frequency.value as Schedule['kind']
    switch (kind) {
      case 'manual': return { kind }
      case 'hour': return { kind, minute: Number(minute.value) }
      case 'custom': return { kind, expression: cron.value.trim() }
      case 'weekly': return { kind, day: Number(day.value), time: time.value }
      default: return { kind, time: time.value }
    }
  }
  function refresh(): void {
    const value = read()
    day.hidden = value.kind !== 'weekly'
    minute.hidden = value.kind !== 'hour'
    time.hidden = !('time' in value)
    time.disabled = time.hidden
    time.required = true
    cron.hidden = value.kind !== 'custom'
    cron.disabled = cron.hidden
    zone.hidden = value.kind === 'manual'
    cron.setCustomValidity('')
    try {
      hint.textContent = time.validity.valid ? nextRunText(value) : '请选择时间'
    } catch (error) {
      const message = (error as Error).message
      cron.setCustomValidity(message)
      hint.textContent = cron.value ? message : '五段数字表达式，依次填写分、时、日、月、星期'
    }
    hint.classList.toggle('st-danger', !!cron.value && !cron.validity.valid)
  }
  row.addEventListener('input', refresh)
  refresh()
  return { node: el('div', 'st-field', '执行时间', row, hint), read }
}

export function taskForm(
  catalog: TaskCatalog, activeRoot: string | undefined, task: ScheduledTask | undefined,
  cancel: () => void, save: (input: TaskInput) => Promise<void>,
): HTMLFormElement {
  const name = el('input', 'st-input')
  name.value = task?.name ?? ''
  name.placeholder = '例如，每日代码审查'
  name.maxLength = 128
  const description = el('input', 'st-input')
  description.value = task?.description ?? ''
  description.placeholder = '用一句话说明任务用途'
  description.maxLength = 512
  const instructions = el('textarea', 'st-input')
  instructions.value = task?.instructions ?? ''
  instructions.placeholder = '检查过去 24 小时的提交，按风险列出值得关注的改动。'
  instructions.maxLength = 64000
  const field = (label: string, control: HTMLInputElement | HTMLTextAreaElement) => {
    control.required = true
    return el('label', 'st-field', el('span', '', label, el('span', 'st-danger', ' *')), control)
  }
  const projects = Object.fromEntries(catalog.projects.map(p => [p.root, p.name]))
  const root = task?.projectRoot ?? activeRoot ?? catalog.projects[0]?.root
  const project = taskSelect('执行目录', projects, root)
  for (const option of Array.from(project.options)) {
    option.title = catalog.projects.find(p => p.root === option.value)!.path
  }
  const mode = taskSelect('执行权限', modes, task?.mode ?? 'readonly')
  const model = taskSelect('执行模型', {
    '': '默认模型', ...Object.fromEntries(catalog.models.map(item => [item.key, item.key])),
  }, task?.model ?? '')
  const environment = el('div', 'st-line st-env',
    toolbarField('folder', project), toolbarField('shield', mode), toolbarField('cpu', model))
  const schedule = scheduleFields(task?.schedule ?? { kind: 'daily', time: '09:00' })
  const submit = el('button', 'st-button st-primary', task ? '保存' : '创建任务')
  submit.type = 'submit'
  const error = el('div', 'st-danger')
  error.setAttribute('role', 'alert')
  const form = el('form', 'st-form',
    el('div', 'st-line st-notice', icon('info'), localNotice),
    field('任务名称', name), field('任务描述', description),
    el('div', '', field('任务指令', instructions), environment), schedule.node, error,
    el('div', 'st-line st-actions', button('st-button', '取消', '取消', cancel), submit))
  let saving = false
  function validate() {
    const selected = catalog.projects.find(item => item.root === project.value)
    project.title = selected?.path ?? ''
    error.textContent = !selected ? '原项目不可用，请选择执行目录' : model.selectedIndex < 0 ? '原模型不可用，请重新选择' : ''
    submit.disabled = saving || !!error.textContent || !form.checkValidity() ||
      ![name, description, instructions].every(control => control.value.trim())
  }
  form.addEventListener('input', validate)
  validate()
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (submit.disabled) return
    saving = true
    submit.disabled = true
    void save({
      name: name.value.trim(), description: description.value.trim(), instructions: instructions.value.trim(),
      projectRoot: project.value, mode: mode.value as TaskInput['mode'],
      ...(model.value ? { model: model.value } : {}), schedule: schedule.read(),
    }).catch(reason => {
      saving = false
      submit.disabled = false
      error.textContent = (reason as Error).message
    })
  })
  return form
}
