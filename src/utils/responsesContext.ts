import type { ContextChatMessage, ResponsesContextRecord, SessionRecord } from '../harness/types.js'
import type { PermissionMode } from '../harness/permissions.js'
import { wrapInSystemReminder } from '../harness/systemReminder.js'

const PLAN_MODE_SYSTEM_REMINDER = 'Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. The harness refuses every file write except the plan file, and asks the user before any other call that is not read-only. This supercedes any other instructions you have received. To take action you must first present the plan to the user via ExitPlanMode. Your turn must end only by using AskUserQuestion for unresolved requirements, or by calling ExitPlanMode when the plan is ready for approval. Do NOT ask about plan approval via text or AskUserQuestion — always use ExitPlanMode.'

const AUTO_MODE_REMINDER = 'Permission mode is "ask when needed": most tool calls run without asking. Calls the harness judges risky (irreversible or wide-reaching, such as force pushes, publishing, or writes outside the workspace) or plainly dangerous still ask the user first.'

const BYPASS_MODE_REMINDER = 'Permission mode is bypass: the user will not be asked about any tool call. Only deleting a root, home or workspace directory, or a recursive delete whose target is only known at runtime, is refused; the user\'s deny rules still apply. Everything else runs, flagged calls included, and you are responsible for the consequences: before anything irreversible or visible outside this machine (force pushes, publishing, deploys, deleting data), confirm with the user through AskUserQuestion first.'

// Wrap the reminder once, either with the Responses update or as a transient message.
export function permissionModeReminder(permissionMode: PermissionMode | undefined): string | undefined {
  if (permissionMode === 'plan') return PLAN_MODE_SYSTEM_REMINDER
  if (permissionMode === 'auto') return AUTO_MODE_REMINDER
  if (permissionMode === 'bypass') return BYPASS_MODE_REMINDER
  return undefined
}

interface ResponsesContext {
  date: string
  permissionMode: PermissionMode
  skills: string
  catalog: readonly string[]
}

type Changes = Omit<ResponsesContextRecord, 'type' | 'id' | 'createdAt' | 'turnId'>

/** Only committed records form the baseline. A compacted window starts afresh. */
export function responsesContextChanges(records: readonly SessionRecord[], boundary: number, current: ResponsesContext): Changes | undefined {
  const previous = { date: '', permission: '', skills: '' }
  let trustedPermission = false
  const catalog = new Set<string>()
  for (let i = boundary + 1; i < records.length; i++) {
    const record = records[i]!
    if (record.type !== 'responses_context') continue
    previous.date = record.date ?? previous.date
    if (record.permission !== undefined) {
      const policy = controlledPermission(record)
      trustedPermission = policy !== undefined
      previous.permission = policy ?? record.permission
    }
    previous.skills = record.skills ?? previous.skills
    for (const line of record.removedTools ?? []) catalog.delete(line)
    for (const line of record.addedTools ?? []) catalog.add(line)
  }

  const changes: Changes = {}
  if (current.date !== previous.date) changes.date = current.date
  const permission = permissionModeReminder(current.permissionMode) ?? ''
  // Upgrade a still-active legacy reminder once, even if its text happened to match.
  if (permission !== previous.permission || (permission && !trustedPermission)) {
    changes.permissionMode = current.permissionMode
    changes.permission = permission
  }
  if (current.skills !== previous.skills) changes.skills = current.skills
  const added: string[] = []
  for (const line of current.catalog) {
    if (!catalog.delete(line)) added.push(line)
  }
  if (added.length) changes.addedTools = added
  if (catalog.size) changes.removedTools = [...catalog]
  return Object.keys(changes).length ? changes : undefined
}

function controlledPermission(record: Changes): string | undefined {
  if (record.permission === undefined) return undefined
  if (record.permissionMode === 'default' || record.permissionMode === 'readonly') return ''
  return permissionModeReminder(record.permissionMode)
}

/** Use the same fragments for projection, token accounting and body-size estimates. */
export function responsesContextItems(record: ResponsesContextRecord): ContextChatMessage[] {
  const policy = controlledPermission(record)
  const items: ContextChatMessage[] = []
  const add = (content: string, developer: boolean) => {
    if (!content) return
    items.push({
      kind: 'message',
      pinned: true,
      ...(developer ? { responsesPolicy: true } : {}),
      message: {
        id: developer ? record.id + ':policy' : record.id,
        role: 'user',
        content: wrapInSystemReminder(content),
        createdAt: record.createdAt,
        turnId: record.turnId,
      },
    })
  }
  if (policy !== undefined) add(responsesContextText({ permission: policy }), true)
  add(responsesContextText(policy === undefined ? record : { ...record, permission: undefined }), false)
  return items
}

function responsesContextText(record: Changes): string {
  const parts: string[] = []
  if (record.date) parts.push(record.date)
  if (record.permission !== undefined) {
    parts.push('Replace previous permission mode reminders.\n' + (record.permission || 'No additional mode instructions apply.'))
  }
  if (record.skills !== undefined) {
    parts.push('Replace the previous file-matched skill list.\n' + (record.skills || 'No file-matched skills are active.'))
  }
  if (record.removedTools) parts.push('Remove these deferred tool entries:\n' + record.removedTools.join('\n'))
  if (record.addedTools) parts.push('Add these deferred tool entries:\n' + deferredAnnouncement(record.addedTools))
  return parts.join('\n\n')
}

export function deferredAnnouncement(lines: string[]): string | undefined {
  if (lines.length === 0) return undefined
  return `<available-deferred-tools>\n${lines.join('\n')}\n</available-deferred-tools>`
}
