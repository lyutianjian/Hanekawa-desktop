import type { ActivityStep } from './transcript.js'
import { EDIT_TOOLS } from './thinking.js'
import { BROWSER_TOOL, browserRow } from './browserSteps.js'
import { COMPUTER_TOOL, computerRow } from './computerSteps.js'
import { isMemoryIndex, memoryOp, memorySlug, type MemoryOp } from './memoryOps.js'

/**
 * How a tool call reads as an action, shared by the live status line (「读取
 * waiting.ts」) and the rows of an opened run card (「读取 **waiting.ts**」).
 */

export type CallStep = Extract<ActivityStep, { kind: 'tool' | 'task' }>

/** How each built-in reads as an activity: the verb, and which target it names. */
const PHRASES: Record<string, { readonly verb: string; readonly target?: 'file' | 'text' }> = {
  Read: { verb: '读取', target: 'file' },
  ReadSession: { verb: '读取会话', target: 'text' },
  Edit: { verb: '编辑', target: 'file' },
  MultiEdit: { verb: '编辑', target: 'file' },
  NotebookEdit: { verb: '编辑', target: 'text' },
  Write: { verb: '写入', target: 'file' },
  Delete: { verb: '删除', target: 'file' },
  Grep: { verb: '搜索', target: 'text' },
  Glob: { verb: '查找文件', target: 'text' },
  Bash: { verb: '运行', target: 'text' },
  BashOutput: { verb: '读取输出' },
  KillShell: { verb: '结束进程' },
  Monitor: { verb: '监控', target: 'text' },
  WebFetch: { verb: '抓取', target: 'text' },
  WebSearch: { verb: '联网搜索', target: 'text' },
  Browser: { verb: '浏览器', target: 'text' },
  [COMPUTER_TOOL]: { verb: '操作电脑' },
  Skill: { verb: '使用技能', target: 'text' },
  Agent: { verb: '子代理', target: 'text' },
  SendMessage: { verb: '发送消息', target: 'text' },
  AskUserQuestion: { verb: '等待你回答' },
  TodoWrite: { verb: '更新任务' },
  EnterPlanMode: { verb: '进入计划模式' },
  ExitPlanMode: { verb: '提出计划' },
  Config: { verb: '修改设置' },
}

export function batchPhrase(calls: readonly CallStep[]): string {
  const names = new Set(calls.map(call => call.toolName))
  const count = calls.length
  if (names.size === 1) {
    switch (calls[0]?.toolName) {
      case 'Agent': return `运行了 ${count} 个子代理`
      case 'Bash': return `运行 ${count} 个命令`
      case 'Grep': return `执行 ${count} 项搜索`
      case 'Glob': return '查找文件'
    }
  }
  const reading = names.size === 1 && names.has('Read')
  if (reading || calls.every(call => EDIT_TOOLS.has(call.toolName ?? ''))) {
    const verb = reading ? '读取' : '修改'
    const files = new Set(calls.map(call => call.tool.useSummary.split(' · ')[0].trim()))
    if (files.has('')) return `${verb}文件`
    return files.size === 1 ? callPhrase(calls[0]!) : `${verb} ${files.size} 个文件`
  }
  if (calls.every(call => ['Read', 'Grep', 'Glob'].includes(call.toolName ?? ''))) return '探索代码'
  if (calls.every(call => call.toolName === 'WebSearch' || call.toolName === 'WebFetch')) return '查阅网页'
  return `执行 ${count} 项操作`
}

const TARGET_MAX = 40

/**
 * A call as a verb and what it acts on. `bare` marks a shell command the model
 * described: 「检查工作目录」 already says everything, and 「运行 检查工作目录」 would
 * only add a word. Without a description the command's first word is the target,
 * and keeps its verb.
 *
 * `cwd` is the scope's working directory, for a file target read at `fullPath`:
 * a file inside it is named from there, one outside keeps the path it was given.
 */
export function callParts(step: CallStep, fullPath = false, cwd?: string): { readonly verb: string; readonly target: string; readonly bare: boolean } {
  const memory = memoryOp(step)
  if (memory !== undefined) return memoryParts(step, memory)
  if (step.toolName === 'ReadSession') {
    const search = step.tool.displayName === '查找会话'
    let target = step.tool.useSummary
    if (!search && step.tool.content) {
      try {
        const result = JSON.parse(step.tool.content) as { session?: { title?: unknown } }
        if (typeof result.session?.title === 'string') target = result.session.title
      } catch { /* A failed result keeps its original target. */ }
    }
    return { verb: search ? '查找会话' : '读取会话', target, bare: false }
  }
  // The browser names its own action per operation — 「截取页面」, 「点击 e12」 — so
  // the generic verb would only say 「浏览器 page.screenshot」 over it.
  if (step.toolName === BROWSER_TOOL && step.tool.browser !== undefined) {
    const row = browserRow(step.tool.browser)
    return { verb: row.verb, target: row.target, bare: false }
  }
  if (step.toolName === COMPUTER_TOOL && step.tool.computer !== undefined) {
    return { ...computerRow(step.tool.computer, step.tool.computerResult), bare: false }
  }
  const phrase = step.toolName === undefined ? undefined : PHRASES[step.toolName]
  if (phrase === undefined) {
    const name = step.tool.displayName || step.toolName || '工具'
    return { verb: `调用 ${name}`, target: '', bare: false }
  }
  if (phrase.target === undefined) return { verb: phrase.verb, target: '', bare: false }
  // Grep and Glob caption as `pattern · glob · path`; the pattern is the target.
  const raw = step.tool.description ?? step.tool.useSummary.split(' · ')[0] ?? ''
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const target = phrase.target === 'file' ? fileTarget(oneLine, fullPath, cwd) : bashWord(step, oneLine)
  return { verb: phrase.verb, target, bare: step.toolName === 'Bash' && !!step.tool.description?.trim() }
}

/**
 * A file call's target. The live line names the file itself (「读取 waiting.ts」);
 * an opened run gives the path the tool was handed, minus the workspace prefix
 * when the file lies inside it — every file the project owns shares that prefix.
 */
function fileTarget(path: string, fullPath: boolean, cwd: string | undefined): string {
  const one = path.replace(/\\/g, '/')
  if (!fullPath) return one.slice(one.lastIndexOf('/') + 1)
  const root = cwd === undefined ? '' : cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return root.length > 0 && one.startsWith(`${root}/`) ? one.slice(root.length + 1) : path
}

const MEMORY_VERBS: Readonly<Record<MemoryOp, string>> = {
  recall: '调取记忆', search: '查找记忆', save: '保存记忆', update: '更新记忆', delete: '删除记忆',
}

/** 「保存记忆 user-role」; the index is named for what touching it does, 「整理记忆索引」. */
function memoryParts(step: CallStep, op: MemoryOp): { readonly verb: string; readonly target: string; readonly bare: boolean } {
  if (isMemoryIndex(step)) return { verb: op === 'recall' ? '调取记忆索引' : '整理记忆索引', target: '', bare: false }
  const target = op === 'search' ? (step.tool.useSummary.split(' · ')[0] ?? '') : memorySlug(step)
  return { verb: MEMORY_VERBS[op], target, bare: false }
}

/** An undescribed command reads as its first word, 「运行 sed…」; the whole command is in the body. */
function bashWord(step: CallStep, target: string): string {
  if (step.toolName !== 'Bash' || step.tool.description?.trim()) return target
  const [word = '', ...rest] = target.split(' ')
  return rest.length > 0 ? `${word}…` : word
}

/**
 * 「读取 waiting.ts」, for the live line: the target is clipped to one short phrase.
 * A command the model did not describe, and a tool with no phrase of its own, say
 * only what kind of thing runs — 「运行命令」 when it waits on the user's approval.
 */
export function callPhrase(step: CallStep, approving = false): string {
  const generic = step.toolName === 'Bash' && !step.tool.description?.trim() ? '命令'
    : step.toolName === undefined || PHRASES[step.toolName] === undefined ? '工具'
    : undefined
  if (generic !== undefined) return `${approving ? '' : '正在'}运行${generic}`
  const { verb, target, bare } = callParts(step)
  if (target.length === 0) return verb
  const clipped = target.length > TARGET_MAX ? `${target.slice(0, TARGET_MAX - 1)}…` : target
  return bare ? clipped : `${verb}${step.toolName === 'Agent' ? ' · ' : ' '}${clipped}`
}
