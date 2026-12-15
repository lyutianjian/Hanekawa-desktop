import { el, reconcile, replace, show } from './dom.js'
import { button, confirmationButton, multiSelectField, nameButton, pillSelect, selectField, textField, toggleField, updateToggleField, type ToggleOptions } from './controls.js'
import { icon, type IconName } from './icons.js'
import { copyButton } from './copyButton.js'
import { copyText } from './clipboard.js'
import { onPressOutside } from './dismiss.js'
import { trapTab } from './focus.js'
import { createModalPresence, finishPresenceWithin } from './presence.js'
import { markdownChildren } from './markdownView.js'
import { SETTINGS_SAVED_TEXT } from '../model/settings.js'
import type {
  SettingsAnchor,
  SettingsButton,
  SettingsCard,
  SettingsChord,
  SettingsEditor,
  SettingsForm,
  SettingsFormField,
  SettingsFormStatus,
  SettingsIntent,
  SettingsModelPicker,
  SettingsModelRowView,
  ModelRowTextField,
  SettingsNavItem,
  SettingsOAuthView,
  SettingsProbeView,
  SettingsRow,
  SettingsSkillDetail,
  SettingsTab,
  SettingsViewModel,
} from '../model/settings.js'

/**
 * The settings screen's nodes. Every decision — which rows exist, what they
 * say, what a keystroke means — already happened in `model/settings.ts`; this
 * file only builds elements and forwards intents.
 *
 * A window-level modal: `#settings` is the scrim, `.settings-panel` the card
 * on it. It never parks an agent loop — the conversation behind keeps running,
 * dimmed — and a press on the scrim closes it like Esc does.
 *
 * **Nodes are kept by id and reconciled**, the rule `dom/transcriptView.ts`
 * already follows. A `replace()` of the whole column pulls every card out of
 * the page and puts it back, which cost this screen two things: the scroll
 * anchor (so a row disappearing scrolled the page under the reader) and, worse,
 * the node under the pointer. A form field commits on blur, so `mousedown` on
 * 保存 rebuilt that very button before `mouseup` reached it — the click was
 * never delivered, and the user had to press it twice. Kept nodes plus
 * `textField`'s `live` commit are what make one click enough.
 *
 * **And a kept leaf is only half of it: its wrappers have to be kept too.**
 * `appendChild` moves a node by detaching it first, so a focused `<input>` put
 * into a newly built `.settings-row-control` leaves the document for that instant
 * — which is all it takes for the browser to blur it. Every field commits `live`,
 * so that happened once per character: the 模型/服务商 form could not be typed in
 * at all without clicking back into the box between letters.
 *
 * No colours and no `.style.*` here; `styles.css` owns all of it.
 */

export interface SettingsViewHandle {
  render(view: SettingsViewModel): void
}

export function createSettingsView(
  container: HTMLElement,
  onIntent: (intent: SettingsIntent) => void,
  onKey: (chord: SettingsChord) => boolean,
  usageDashboardElement?: HTMLElement,
): SettingsViewHandle {
  // Built once, outside `render()`: it lives in the nav column, which is replaced
  // on every render, and an `<input>` rebuilt under the user would drop the caret.
  const search = textField({
    className: 'settings-search',
    value: '',
    ariaLabel: '搜索设置',
    placeholder: '搜索设置…',
    onCommit: (query) => onIntent({ kind: 'search', query }),
  })
  // `textField` commits on blur/Enter, which is right for a setting and wrong for
  // a filter: the list has to move while typing.
  search.addEventListener('input', () => onIntent({ kind: 'search', query: search.value }))

  container.addEventListener('keydown', (event) => {
    // Backspace and the arrows belong to the search box. Escape does not: it is
    // this screen's documented way out, and `settingsKeyToIntent` is what decides
    // whether it clears the query or closes the screen.
    if (event.target === search && event.key !== 'Escape') return
    // Mid-IME composition Escape cancels the pinyin, not the form.
    if (event.isComposing || event.keyCode === 229) return
    const consumed = onKey({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    })
    if (!consumed) return
    // Both, because the global handler is on `document`: without the second an
    // Escape aimed at a form would also close the whole screen.
    event.preventDefault()
    event.stopPropagation()
  })

  // A press outside the open pill closes it — the hole `focusout` alone leaves
  // here as everywhere else: this screen is mostly cards and labels, none of
  // which take focus, so pressing one moved no focus and fired no `focusout`,
  // and the dropdown stayed up over the row the user was reading.
  //
  // Gated on `lastOpenMenu` rather than sent unconditionally: `runSettingsIntent`
  // repaints the whole screen for every intent it is handed, and this listener
  // sees every press in the window, including the ones while settings is shut.
  onPressOutside(['.settings-menu-shell'], (event) => {
    if (lastOpenMenu === undefined) return false
    const control = event.target instanceof Element ? event.target.closest('button, input, select, textarea') : null
    onIntent({ kind: 'close-menu' })
    // Keep the normal dismissal shield for the scrim, other windows and
    // replaced targets. A retained settings control owns its native click.
    return !control || !container.contains(control)
  })

  // Pressing the trigger moves focus back from the list before click toggles
  // it. Only leaving the whole shell should close the menu during focusout.
  container.addEventListener('focusout', (event) => {
    // A spurious close repaints the control receiving focus before its click.
    if (lastOpenMenu === undefined) return
    const next = event.relatedTarget
    if (next === null) return
    const openPill = Array.from(container.querySelectorAll('.settings-pill')).find((pill) => pill.classList.contains('open'))
    const shell = openPill?.closest('.settings-menu-shell')
    if (next instanceof Node && shell?.contains(next)) return
    onIntent({ kind: 'close-menu' })
  })

  const nav = el('div', 'settings-nav')
  nav.id = 'settings-nav'
  const navList = el('div', 'settings-nav-list')
  /**
   * The nav as last painted. Every keystroke in a field renders the screen, and
   * the nav used to be rebuilt each time; now it is rebuilt only when its
   * groups or labels change, and a category switch moves `.selected` and
   * `aria-current` on the kept buttons — which also keeps focus on the one
   * just pressed.
   */
  let navPainted: { signature: string; items: Array<{ node: HTMLElement; category: SettingsNavItem['category'] }> } | undefined
  const close = button('settings-close', '', '关闭设置（Esc）', () => onIntent({ kind: 'close' }), { icon: 'close' })
  nav.appendChild(search)
  nav.appendChild(navList)
  const body = el('div', 'settings-body')
  body.id = 'settings-body'
  // Keep the scroller separate from the content reconciled on each render.
  const column = el('div', 'settings-column')
  body.appendChild(column)
  const titlebar = el('div', 'settings-titlebar', el('span', 'settings-titlebar-title', '设置'), close)
  const panel = el('div', 'settings-panel', titlebar, nav, body)
  container.appendChild(panel)
  // The scrim, and only the scrim: a press inside the panel bubbles here too.
  container.addEventListener('pointerdown', (event) => {
    if (event.target === container) onIntent({ kind: 'close' })
  })
  // On the panel, not the container: the form dialog is outside it and traps its own Tab.
  panel.addEventListener('keydown', (event) => trapTab(panel, event))

  // The form dialog, over the whole screen. While it is up the nav and the page
  // behind it are `inert`, so neither the pointer nor Tab can leave the form.
  const dialogLayer = el('div', 'settings-dialog-layer')
  const dialog = el('div', 'settings-dialog')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  // Named by its own title and described by its error, so a screen reader
  // entering it hears which form this is, and hears why a save was refused.
  dialog.setAttribute('aria-labelledby', DIALOG_TITLE_ID)
  // Where focus goes when a paint disables or removes the focused control: still
  // inside the dialog, so Tab stays trapped and Esc still reaches the form.
  dialog.tabIndex = -1
  dialogLayer.appendChild(dialog)
  container.appendChild(dialogLayer)
  const dialogPresence = createModalPresence(dialogLayer, dialog, () => replace(dialog))
  // The backdrop, and only the backdrop: a press that starts inside the dialog
  // and bubbles here is not a dismissal.
  dialogLayer.addEventListener('pointerdown', (event) => {
    if (event.target === dialogLayer) onIntent({ kind: lastSkillName !== undefined ? 'close-skill-detail' : 'cancel-draft' })
  })
  dialog.addEventListener('keydown', (event) => trapTab(dialog, event))

  // Programmatically focusable but not a tab stop, exactly like the sidebar's
  // list. Without focus *inside* the screen the `keydown` above never fires, and
  // this screen is reached by `Ctrl+,` from the composer behind the scrim —
  // focus left there would make the close button's own promise, 关闭设置（Esc）,
  // false until the user happened to click something.
  container.tabIndex = -1
  const presence = createModalPresence(container, panel, () => {})
  let wasOpen = false

  // The kept nodes, and what a kept node's handler reads *now*. Both are pruned
  // to the keys this paint claimed, which is the rule that keeps a stale ref from
  // outliving the node it belonged to.
  const kept = new Map<string, HTMLElement>()
  const commits = new Map<string, (value: string) => SettingsIntent>()
  const toggles = new Map<string, ToggleOptions>()
  const buttonIntents = new Map<string, SettingsIntent>()
  let claimed = new Set<string>()
  // Which pill is open, as of the *previous* paint, so a menu that just opened can
  // be told from one that has been open all along and may hold the user's arrow key.
  let lastOpenMenu: string | undefined
  let lastError: string | undefined
  let lastTitle: string | undefined
  // The open form's identity and discard prompt as of the previous paint, and
  // the name of the control that opened it — the node itself may be rebuilt
  // while the dialog is up, so focus goes back to whatever answers to that name.
  let lastFormKey: string | undefined
  let lastSkillName: string | undefined
  const markdownSources = new WeakMap<HTMLElement, string>()
  let lastRowIds = new Set<string>()
  let lastConfirmDiscard = false
  let removal: RemovalPrompt | undefined
  let opener: string | undefined
  // The node to focus once this paint is in the page. A list rather than a
  // variable: it is written from a callback the paint hands down, and narrowing
  // cannot see that — a `let` reset to `undefined` reads back as `never`.
  const pendingFocus: HTMLElement[] = []

  /** A kept element, created once per key and reused thereafter. */
  function node<K extends keyof HTMLElementTagNameMap>(
    key: string,
    tag: K,
    className: string,
    create?: (element: HTMLElementTagNameMap[K]) => void,
  ): HTMLElementTagNameMap[K] {
    claimed.add(key)
    const existing = kept.get(key)
    if (existing) {
      existing.className = className
      return existing as HTMLElementTagNameMap[K]
    }
    const made = el(tag, className)
    create?.(made)
    kept.set(key, made)
    return made
  }

  /** The form's fields keep their nodes, so typing never rebuilds the caret away. */
  function keptInput(
    key: string,
    options: {
      value: string
      ariaLabel: string
      placeholder?: string
      mono?: boolean
      secret?: boolean
      live?: boolean
      onEnter?: () => void
      intentOnCommit: (value: string) => SettingsIntent
    },
  ): HTMLInputElement {
    commits.set(key, options.intentOnCommit)
    claimed.add(key)
    const existing = kept.get(key) as HTMLInputElement | undefined
    if (existing) {
      // The one write-back rule the search box already follows: never type over
      // the user. A focused field is theirs until they leave it.
      if (document.activeElement !== existing && existing.value !== options.value) {
        existing.value = options.value
      }
      return existing
    }
    const made = textField({
      value: options.value,
      ariaLabel: options.ariaLabel,
      ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
      ...(options.mono ? { mono: true } : {}),
      ...(options.live ? { live: true } : {}),
      ...(options.onEnter ? { onEnter: options.onEnter } : {}),
      // Through the map, not the closure: the node outlives this paint, and a
      // captured `intentOnCommit` would keep answering with the old row's value.
      onCommit: (value) => {
        const commit = commits.get(key)
        if (commit) onIntent(commit(value))
      },
    })
    if (options.secret) made.type = 'password'
    kept.set(key, made)
    return made
  }

  /**
   * A kept native select. Keyed by its choices too, so a list that changes gets
   * a new node, and one that does not keeps its focus across the paint its own
   * `change` causes.
   */
  function keptSelect(
    key: string,
    options: {
      value: string
      ariaLabel: string
      choices: ReadonlyArray<{ value: string; label: string }>
      field: string
      /** Overrides the default `draft-field` intent. */
      intentFor?: (value: string) => SettingsIntent
    },
  ): HTMLSelectElement {
    const id = `${key}:${JSON.stringify(options.choices)}`
    claimed.add(id)
    const existing = kept.get(id) as HTMLSelectElement | undefined
    if (existing) {
      if (existing.value !== options.value) existing.value = options.value
      return existing
    }
    const made = selectField({
      value: options.value,
      ariaLabel: options.ariaLabel,
      choices: options.choices,
      onChange: (value) => onIntent(options.intentFor?.(value) ?? { kind: 'draft-field', field: options.field, value }),
    })
    kept.set(id, made)
    return made
  }

  /** A retained button must read this paint's intent, not the first closure. */
  function keptButton(
    key: string,
    className: string,
    label: string,
    intent: SettingsIntent,
    options: { title?: string; enabled?: boolean; icon?: IconName } = {},
  ): HTMLButtonElement {
    claimed.add(key)
    buttonIntents.set(key, intent)
    let made = kept.get(key) as HTMLButtonElement | undefined
    if (!made) {
      made = button(className, label, options.title ?? label, () => {
        const current = buttonIntents.get(key)
        if (current && kept.get(key) === made && !made?.disabled) onIntent(current)
      }, { icon: options.icon })
      kept.set(key, made)
    }
    made.className = className
    const text = made.querySelector('.btn-label')
    if (text && text.textContent !== label) text.textContent = label
    else if (!text && label) made.appendChild(el('span', 'btn-label', label))
    nameButton(made, label, options.title ?? label)
    made.disabled = options.enabled === false
    return made
  }

  // Keep a gesture on the same action. Two imports can coexist; a destructive
  // action on an index-keyed permission row must not migrate to a new rule.
  const actionButton: ActionFactory = (scope, spec) => {
    const intent = spec.intent
    const target = intent.kind === 'import-skill' || intent.kind === 'remove-permission-rule' || intent.kind === 'request-remove'
      ? intent : intent.kind
    const key = 'action:' + JSON.stringify([scope, target, spec.icon])
    const control = keptButton(key, spec.danger ? 'settings-btn danger' : 'settings-btn', spec.label, intent,
      { title: spec.title, icon: spec.icon, enabled: !spec.pending })
    if (intent.kind === 'request-remove') control.setAttribute('data-remove-trigger', '')
    return control
  }

  /** The dialog's three parts around whichever field list the form has. */
  function dialogNodes(
    form: SettingsForm & SettingsFormStatus,
    error: string | undefined,
    menus: FormMenuContext,
  ): Array<Node | null> {
    const key = formKeyOf(form)
    const submit = (): void => onIntent({ kind: 'submit-draft' })
    const head = node(`${key}:head`, 'div', 'settings-dialog-head')
    const header = form.kind === 'provider' ? form.header : undefined
    reconcile(head, [
      header
        ? el(
            'div',
            'settings-provider-identity',
            el('span', 'settings-provider-avatar', header.initial),
            titled(el('div', 'settings-dialog-title', header.name)),
            header.protocol ? el('span', 'settings-provider-badge', header.protocol) : null,
          )
        : titled(el('div', 'settings-dialog-title', form.title)),
      form.kind === 'mcp-server' ? docLinkNode(node(`${key}:doc`, 'a', 'mcp-form-doc-link')) : null,
      keptButton(`${key}:close`, 'settings-dialog-close', '', { kind: 'cancel-draft' }, { title: '关闭（Esc）', icon: 'close' }),
    ])
    const fieldContext = { node, keptInput, keptToggle, keptSelect, onIntent, submit, menus }
    const content = node(`${key}:body`, 'div', 'settings-dialog-body')
    reconcile(
      content,
      form.kind === 'mcp-server'
        ? mcpFieldNodes(form, node, keptInput, onIntent, submit)
        : form.kind === 'provider'
          ? providerNodes(form, key, () => fieldNodes(form, key, fieldContext))
          : fieldNodes(form, key, fieldContext),
    )
    const foot = node(`${key}:foot`, 'div', 'settings-dialog-foot')
    const cancel = keptButton(`${key}:cancel`, 'settings-btn', '取消', { kind: 'cancel-draft' }, { title: '取消（Esc）' })
    reconcile(
      foot,
      form.confirmDiscard
        ? [
            el('span', 'settings-dialog-prompt', '放弃未保存的修改？'),
            keptButton(`${key}:keep`, 'settings-btn', '继续编辑', { kind: 'keep-editing' }, { title: '继续编辑（Esc）' }),
            keptButton(`${key}:discard`, 'settings-btn danger', '放弃修改', { kind: 'discard-draft' }),
          ]
        : [
            cancel,
            keptButton(
              `${key}:submit`,
              'settings-btn primary',
              form.submitting ? '保存中…' : form.submitLabel,
              { kind: 'submit-draft' },
              { title: `${form.submitLabel}（Enter）`, enabled: !form.submitting && !(form.kind === 'provider' && form.oauth?.busy) },
            ),
          ],
    )
    if (error) dialog.setAttribute('aria-describedby', DIALOG_ERROR_ID)
    else dialog.removeAttribute('aria-describedby')
    return [head, content, error ? alerting(el('div', 'settings-error', error), DIALOG_ERROR_ID) : null, foot]
  }

  /** 获取模型列表's outcome, kept so a screen reader hears each change once. */
  function probeNode(probe: SettingsProbeView, key: string): HTMLElement | null {
    if (probe.status === 'idle') return null
    const line = node(`${key}:probe`, 'div', `settings-probe ${probe.status}`, (made) => made.setAttribute('role', 'status'))
    reconcile(line, [
      icon(probe.status === 'running' ? 'spinner' : probe.status === 'ok' ? 'check' : 'close'),
      el('span', 'settings-probe-text', probe.message ?? ''),
    ])
    return line
  }

  /** ChatGPT OAuth status & login controls inside the provider dialog. */
  function oauthNode(oauth: SettingsOAuthView, key: string): HTMLElement {
    const box = node(`${key}:oauth`, 'div', `settings-oauth-card${oauth.connected && !oauth.needsLogin ? ' connected' : ''}`)
    const statusLine = el(
      'div',
      'settings-oauth-summary',
      oauth.busy ? icon('spinner') : icon(oauth.connected && !oauth.needsLogin ? 'check' : 'plug'),
      el('span', undefined, oauth.summary),
    )
    const detailLine = oauth.detail ? el('div', 'settings-oauth-detail', oauth.detail) : null
    const errorLine = oauth.error ? el('div', 'settings-oauth-error', oauth.error) : null
    const actions = node(`${key}:oauth-actions`, 'div', 'settings-oauth-actions')
    const buttons: HTMLButtonElement[] = []
    if (oauth.busy === 'login') {
      buttons.push(keptButton(`${key}:oauth-cancel`, 'settings-btn', '取消登录', { kind: 'chatgpt-oauth-cancel' }))
    } else {
      if (oauth.addingProvider || !oauth.connected) {
        buttons.push(keptButton(`${key}:oauth-login`, oauth.connected ? 'settings-btn' : 'settings-btn primary',
          oauth.loginLabel, { kind: 'chatgpt-oauth-login' }))
      }
      if (oauth.connected && (!oauth.addingProvider || oauth.needsLogin)) {
        buttons.push(keptButton(`${key}:oauth-relogin`, 'settings-btn', '重新登录',
          { kind: 'chatgpt-oauth-login', reconnect: true }, { enabled: !oauth.busy }))
      }
      if (oauth.connected && !oauth.addingProvider) {
        buttons.push(keptButton(`${key}:oauth-disconnect`, 'settings-btn danger',
          oauth.busy === 'disconnect' ? '断开中…' : '断开连接', { kind: 'chatgpt-oauth-disconnect' }, { enabled: !oauth.busy }))
      }
    }
    reconcile(actions, buttons)
    const children = [el('div', 'settings-oauth-info', statusLine, detailLine, errorLine), actions]
    if (oauth.quota && !oauth.busy) {
      const quota = oauth.quota
      const rows = quota.windows.map(window => {
        const bar = el('progress', 'settings-quota-progress')
        bar.max = 100
        bar.value = window.remaining
        bar.setAttribute('aria-label', window.label)
        return el('div', 'settings-quota-row',
          el('span', undefined, window.label), bar, el('span', 'settings-quota-meta', window.reset))
      })
      const refresh = keptButton(`${key}:quota-refresh`, 'settings-btn', quota.loading ? '刷新中…' : '刷新额度',
        { kind: 'refresh-codex-quota', accountId: quota.accountId }, { enabled: !quota.loading })
      children.push(el('div', 'settings-quota', ...rows,
        el('div', 'settings-quota-footer', el('span', 'settings-quota-meta', quota.caption), refresh)))
    }
    reconcile(box, children)
    return box
  }

  /** The provider dialog: the connection fields and the model table. */
  function providerNodes(
    form: Extract<SettingsForm, { kind: 'provider' }>,
    key: string,
    fields: () => Node[],
  ): Array<Node | null> {
    const connection = form.fields.length > 0 ? node(`${key}:fields`, 'div', 'settings-provider-fields') : null
    if (connection) reconcile(connection, fields())

    const running = form.probe?.status === 'running'
    const head = node(`${key}:models-head`, 'div', 'settings-models-head')
    reconcile(head, [
      el('div', 'settings-models-title', '模型'),
      el('span', 'settings-models-count', form.modelCount),
      form.probe
        ? keptButton(`${key}:fetch`, 'settings-btn', running ? '获取中…' : '获取模型列表', { kind: 'test-endpoint' }, { enabled: !running && !form.oauth?.busy })
        : null,
    ])
    const table = node(`${key}:table`, 'div', 'settings-model-table')
    reconcile(table, [
      form.models.length > 0
        ? el(
            'div',
            'settings-model-head',
            el('span'),
            el('span', undefined, '模型 ID'),
            el('span', undefined, '上下文'),
            el('span', undefined, '显示名'),
            el('span'),
          )
        : el('div', 'settings-model-empty', '还没有模型'),
      ...form.models.map((row, index) => modelRowNode(row, key, index + 1)),
    ])
    return [
      connection,
      form.oauth ? oauthNode(form.oauth, key) : null,
      head,
      form.probe ? probeNode(form.probe, key) : null,
      form.picker ? pickerNode(form.picker, key) : null,
      table,
      form.canAddModel
        ? keptButton(`${key}:add-model`, 'mcp-form-add-btn', '添加模型', { kind: 'add-model-row' }, { icon: 'plus' })
        : null,
    ]
  }

  /** What 获取模型列表 found; a click adds the model to the table or takes it out. */
  function pickerNode(picker: SettingsModelPicker, key: string): HTMLElement {
    const box = node(`${key}:picker`, 'div', 'settings-model-picker')
    const list = node(`${key}:picker-list`, 'div', 'settings-model-list')
    reconcile(
      list,
      picker.empty
        ? [el('div', 'settings-model-empty', picker.empty)]
        : picker.rows.map((row) => {
            const item = node(`${key}:pick:${row.id}`, 'button', row.picked ? 'settings-model-row picked' : 'settings-model-row', (made) => {
              made.type = 'button'
              made.setAttribute('role', 'checkbox')
              made.addEventListener('click', () => onIntent({ kind: 'toggle-picked-model', id: row.id }))
            })
            item.setAttribute('aria-checked', String(row.picked))
            reconcile(item, [
              el('span', 'settings-model-check', row.picked ? icon('check') : null),
              el('span', 'settings-model-id', row.id),
              row.meta ? el('span', 'settings-model-meta', row.meta) : null,
            ])
            return item
          }),
    )
    const bar = node(`${key}:picker-bar`, 'div', 'settings-model-summary')
    reconcile(bar, [
      el('span', undefined, picker.summary),
      keptButton(`${key}:picker-close`, 'settings-probe-skip', '收起', { kind: 'close-model-picker' }, { title: '收起模型列表' }),
    ])
    reconcile(box, [
      bar,
      picker.filter !== undefined
        ? keptInput(`${key}:filter`, {
            value: picker.filter,
            ariaLabel: '筛选模型',
            placeholder: '筛选模型',
            live: true,
            intentOnCommit: (value) => ({ kind: 'draft-field', field: 'modelFilter', value }),
          })
        : null,
      list,
    ])
    return box
  }

  /** One model: its table line and, opened, its switches, limits and levels. */
  function modelRowNode(row: SettingsModelRowView, formKey: string, position: number): HTMLElement {
    const key = `${formKey}:row:${row.rowId}`
    const field = (
      name: ModelRowTextField,
      value: string,
      ariaLabel: string,
      placeholder: string,
      mono = false,
    ): HTMLInputElement => {
      const input = keptInput(`${key}:${name}`, {
        value,
        ariaLabel,
        placeholder,
        ...(mono ? { mono: true } : {}),
        live: true,
        intentOnCommit: (next) => ({ kind: 'model-row-field', rowId: row.rowId, field: name, value: next }),
      })
      input.placeholder = placeholder
      // Rows retain their controls across deletes, but their position can change.
      input.setAttribute('aria-label', `第 ${position} 行 · ${ariaLabel}`)
      return input
    }
    const labelled = (slot: string, label: string, input: HTMLInputElement): HTMLElement => {
      const box = node(`${key}:${slot}-box`, 'label', 'settings-model-number')
      reconcile(box, [el('span', undefined, label), input])
      return box
    }

    const item = node(key, 'div', row.expanded ? 'settings-model-item open' : 'settings-model-item')
    const line = node(`${key}:line`, 'div', 'settings-model-line')
    const expand = keptButton(
      `${key}:expand`,
      row.expanded ? 'settings-model-expand open' : 'settings-model-expand',
      '',
      { kind: 'toggle-model-row', rowId: row.rowId },
      { title: row.expanded ? `收起 ${row.model || '模型'}` : `展开 ${row.model || '模型'}`, icon: 'chevron-right' },
    )
    expand.setAttribute('aria-expanded', String(row.expanded))
    reconcile(line, [
      expand,
      field('model', row.model, '模型 ID', '模型 ID', true),
      el('span', 'settings-model-context', row.context),
      field('displayName', row.displayName, '显示名', row.displayPlaceholder),
      keptButton(`${key}:remove`, 'mcp-btn-trash', '', { kind: 'remove-model-row', rowId: row.rowId }, { title: `删除 ${row.model || '模型'}`, icon: 'trash' }),
    ])
    let detail: HTMLElement | null = null
    if (row.expanded) {
      detail = node(`${key}:detail`, 'div', 'settings-model-detail')
      const numbers = node(`${key}:numbers`, 'div', 'settings-model-numbers')
      reconcile(numbers, [
        labelled('context', '上下文长度', field('contextWindow', row.contextWindow, '上下文长度', row.contextPlaceholder)),
        labelled('output', '最大输出 Token', field('maxOutputTokens', row.maxOutputTokens, '最大输出 Token', '默认 128K')),
      ])
      let levels: HTMLElement | null = null
      if (row.thinking) {
        levels = node(`${key}:levels`, 'div', 'settings-model-levels')
        const trigger = node(`${key}:levels-trigger`, 'button', row.effortsOpen ? 'settings-levels-trigger open' : 'settings-levels-trigger', (made) => {
          made.type = 'button'
          made.addEventListener('click', () => onIntent({ kind: 'toggle-row-efforts', rowId: row.rowId }))
        })
        trigger.setAttribute('aria-expanded', String(row.effortsOpen))
        reconcile(trigger, [icon('chevron-right'), el('span', undefined, '思考档位'), el('span', 'settings-levels-summary', row.effortSummary)])
        reconcile(levels, [
          trigger,
          ...(row.effortsOpen
            ? row.efforts.map((level) => {
                const levelLine = node(`${key}:level:${level.level}`, 'div', 'settings-model-switch level')
                reconcile(levelLine, [
                  el('span', undefined, level.label),
                  keptToggle(`${key}:level-toggle:${level.level}`, {
                    value: level.on,
                    ariaLabel: `思考档位 ${level.label}`,
                    ...(level.locked ? { enabled: false } : {}),
                    onChange: () => onIntent({ kind: 'model-row-effort', rowId: row.rowId, level: level.level }),
                  }),
                ])
                return levelLine
              })
            : []),
        ])
      }
      const prices = node(`${key}:prices`, 'div', 'settings-model-prices')
      const pricesTrigger = node(`${key}:prices-trigger`, 'button', row.pricesOpen ? 'settings-levels-trigger open' : 'settings-levels-trigger', (made) => {
        made.type = 'button'
        made.addEventListener('click', () => onIntent({ kind: 'toggle-row-prices', rowId: row.rowId }))
      })
      pricesTrigger.setAttribute('aria-expanded', String(row.pricesOpen))
      reconcile(pricesTrigger, [icon('chevron-right'), el('span', undefined, '价格'), el('span', 'settings-levels-summary', row.priceSummary)])
      if (row.pricesOpen) {
        const priceGrid = node(`${key}:price-grid`, 'div', 'settings-model-numbers prices')
        const price = (name: 'inputPrice' | 'outputPrice' | 'cacheWritePrice' | 'cacheReadPrice', label: string, value: string, placeholder: string) =>
          labelled(name, label, field(name, value, `${label}（每百万 Token）`, placeholder))
        reconcile(priceGrid, [
          price('inputPrice', '输入', row.inputPrice, '未设置'),
          price('outputPrice', '输出', row.outputPrice, '未设置'),
          price('cacheWritePrice', '缓存写入', row.cacheWritePrice, '同输入'),
          price('cacheReadPrice', '缓存命中', row.cacheReadPrice, '同输入'),
        ])
        const currency = node(`${key}:currency-line`, 'div', 'settings-model-switch level')
        reconcile(currency, [
          el('span', undefined, '币种 · 单价按每百万 Token'),
          keptSelect(`${key}:currency`, {
            value: row.currency,
            ariaLabel: '币种',
            choices: row.currencyChoices,
            field: 'currency',
            intentFor: (value) => ({ kind: 'model-row-field', rowId: row.rowId, field: 'currency', value }),
          }),
        ])
        reconcile(prices, [pricesTrigger, priceGrid, currency])
      } else {
        reconcile(prices, [pricesTrigger])
      }
      let identity: HTMLElement | null = null
      if (row.model.trim()) {
        const fullId = node(`${key}:full-id`, 'code', 'settings-model-full-id')
        if (fullId.textContent !== row.model) fullId.textContent = row.model
        // The retained copy button must read the current draft, not its first paint.
        identity = node(`${key}:identity`, 'div', 'settings-model-identity', (box) => {
          box.appendChild(fullId)
          box.appendChild(copyButton('settings-model-copy', '复制模型 ID', () => copyText(fullId.textContent ?? '')))
        })
      }
      const thinking = node(`${key}:thinking-line`, 'div', 'settings-model-switch')
      reconcile(thinking, [
        el('span', undefined, '支持扩展思考'),
        keptToggle(`${key}:thinking`, {
          value: row.thinking,
          ariaLabel: '支持扩展思考',
          onChange: (value) => onIntent({ kind: 'model-row-thinking', rowId: row.rowId, value }),
        }),
      ])
      reconcile(detail, [
        identity,
        thinking,
        numbers,
        levels,
        prices,
      ])
    }
    reconcile(item, [line, row.warning ? el('div', 'settings-row-warning', row.warning) : null, detail])
    return item
  }

  /**
   * The 技能 / MCP tab strip. Kept buttons: the one just pressed is still the
   * focused node after the paint its own click causes, so arrow-less keyboard
   * use (Tab, Enter) does not lose its place on every switch.
   */
  const tabIntents = new Map<string, SettingsIntent>()
  function tabsNode(tabs: readonly SettingsTab[]): HTMLElement {
    const strip = node('tabs:strip', 'div', 'settings-tabs')
    strip.setAttribute('role', 'tablist')
    strip.setAttribute('aria-label', '技能和 MCP')
    reconcile(
      strip,
      tabs.map((tab) => {
        const key = `tab:${tab.id}`
        tabIntents.set(key, tab.intent)
        const made = node(key, 'button', tab.selected ? 'settings-tab selected' : 'settings-tab', (created) => {
          created.type = 'button'
          created.setAttribute('role', 'tab')
          created.addEventListener('click', () => {
            const intent = tabIntents.get(key)
            if (intent) onIntent(intent)
          })
        })
        made.setAttribute('aria-selected', String(tab.selected))
        const label = `${tab.label}（${tab.count}）`
        made.setAttribute('aria-label', label)
        reconcile(made, [el('span', 'settings-tab-label', tab.label), el('span', 'settings-tab-count', tab.count)])
        return made
      }),
    )
    return strip
  }

  function keptToggle(key: string, options: ToggleOptions): HTMLButtonElement {
    claimed.add(key)
    toggles.set(key, options)
    let control = kept.get(key) as HTMLButtonElement | undefined
    if (!control) {
      control = toggleField({ ...options, onChange: (value) => toggles.get(key)?.onChange(value) })
      kept.set(key, control)
    } else updateToggleField(control, options)
    return control
  }

  /**
   * The 自定义指令 page. The page, the textarea and the button row are kept
   * nodes: a rebuilt ancestor would take the focused textarea out of the
   * document and drop the caret on every keystroke.
   */
  function headerNode(view: SettingsViewModel, skillProjectPicker?: HTMLElement): HTMLElement {
    const header = node('settings-header', 'div', 'settings-header')
    const parts: Node[] = [el('div', 'settings-title', view.title)]
    if (view.editor) {
      const { editor } = view
      const enabled = editor.dirty && !editor.saving
      const actions = node('editor-actions', 'div', 'settings-editor-actions')
      reconcile(actions, [
        keptButton('editor-cancel', 'settings-btn', '取消', editor.intentOnCancel, { title: '放弃未保存的修改', enabled }),
        keptButton('editor-save', 'settings-btn primary', '保存', editor.intentOnSave, { title: '保存自定义指令', enabled }),
      ])
      parts.push(actions)
    }
    // Keep the picker and its ancestors in place even on a project change.
    const picker = view.permissionProjectPicker
    if (skillProjectPicker) parts.push(skillProjectPicker)
    else if (picker || view.projectChoices.length) {
      const select = keptSelect(picker ? 'permission-project' : 'settings-project', {
        field: 'project',
        value: picker?.value ?? view.projectValue,
        ariaLabel: picker ? '选择权限范围' : '选择项目',
        choices: picker?.choices ?? view.projectChoices,
        intentFor: picker
          ? (projectRoot) => ({ kind: 'select-permission-project', ...(projectRoot ? { projectRoot } : {}) })
          : (projectRoot) => ({ kind: 'select-project', projectRoot }),
      })
      select.className = 'settings-select settings-project'
      parts.push(select)
    }
    if (view.subtitle) parts.push(hinted(el('div', 'settings-subtitle', view.subtitle), view.subtitleHint))
    reconcile(header, parts)
    return header
  }

  function editorNode(editor: SettingsEditor): HTMLElement {
    commits.set('editor', editor.intentOnInput)
    const page = node('editor:page', 'div', 'settings-editor-page')
    const area = node('editor:area', 'textarea', 'settings-textarea', (made) => {
      made.setAttribute('aria-label', '自定义指令')
      made.spellcheck = false
      made.addEventListener('input', () => {
        const commit = commits.get('editor')
        if (commit) onIntent(commit(made.value))
      })
    })
    area.placeholder = editor.placeholder
    area.maxLength = editor.maxLength
    // Never type over the user: a focused box is theirs.
    if (document.activeElement !== area && area.value !== editor.value) area.value = editor.value
    reconcile(page, [area])
    return page
  }

  function skillDialogNodes(detail: SettingsSkillDetail, view: SettingsViewModel): Array<Node | null> {
    const { card } = detail
    const key = `skill-dialog:${card.title}`
    const head = node(`${key}:head`, 'div', 'settings-skill-head')
    const top = node(`${key}:top`, 'div', 'settings-skill-top')
    const actions = node(`${key}:controls`, 'div', 'settings-skill-controls')
    const toggle = card.rows[0]!
    const controls: Node[] = []
    if (toggle.control.kind === 'toggle') {
      const { intentOnChange } = toggle.control
      controls.push(keptToggle(`toggle:${toggle.id}`, {
        value: toggle.control.value,
        ariaLabel: `启用 ${card.title}`,
        enabled: !toggle.pending,
        onChange: (enabled) => onIntent(intentOnChange(enabled)),
      }))
    }
    controls.push(keptButton(`${key}:close`, 'settings-dialog-close', '', { kind: 'close-skill-detail' }, { title: '关闭（Esc）', icon: 'close' }))
    reconcile(actions, controls)
    reconcile(top, [el('span', 'settings-row-icon settings-skill-icon', icon('package')), actions])
    reconcile(head, [
      top,
      el('div', 'settings-skill-title-line',
        titled(el('div', 'settings-dialog-title', card.title)),
        el('span', detail.enabled ? 'settings-skill-status on' : 'settings-skill-status', detail.enabled ? '已启用' : '已禁用'),
        el('span', 'settings-skill-kind', 'Skill'),
      ),
      hinted(el('div', 'settings-skill-description', card.note ?? ''), card.note),
      hinted(el('div', 'settings-skill-source', detail.badge), card.noteHint),
    ])
    const content = node(`${key}:body`, 'div', 'settings-dialog-body settings-skill-body')
    const markdown = node(`${key}:markdown`, 'div', 'md settings-skill-markdown')
    if (markdownSources.get(markdown) !== detail.content) {
      replace(markdown, ...markdownChildren(detail.content || '（正文为空）'))
      markdownSources.set(markdown, detail.content)
    }
    const info = node(`${key}:info`, 'details', 'settings-skill-info')
    reconcile(info, [
      el('summary', 'settings-skill-info-title', '技能信息'),
      ...card.rows.slice(1).map((row) => rowNode(card.id, row, {
        openMenu: undefined, justOpened: undefined, focusAfterPaint: () => {}, node, keptInput, keptToggle, actionButton, onIntent,
      })),
    ])
    reconcile(content, [markdown, detail.contentNote ? el('div', 'settings-skill-content-note', detail.contentNote) : null, info])
    const footer = node(`${key}:foot`, 'div', 'settings-dialog-foot settings-skill-foot')
    const fileActions = node(`${key}:files`, 'div', 'settings-skill-file-actions')
    reconcile(fileActions, (card.footerButtons ?? []).map((spec) => actionButton([key, 'footer'], spec)))
    reconcile(footer, [...(card.headerButtons ?? []).map((spec) => actionButton([key, 'header'], spec)), fileActions])
    if (view.error) dialog.setAttribute('aria-describedby', DIALOG_ERROR_ID)
    else dialog.removeAttribute('aria-describedby')
    return [
      head, content,
      view.error ? alerting(el('div', 'settings-error', view.error), DIALOG_ERROR_ID) : null,
      removal?.anchor.cardId === card.id ? removal.group : null,
      footer,
    ]
  }

  return {
    render(view: SettingsViewModel): void {
      presence.set(view.open)
      if (!view.open) {
        wasOpen = false
        removal = undefined
        // A dropdown left open must not keep claiming presses on the screens behind.
        lastOpenMenu = undefined
        // Closed with a form up: the dialog goes with the screen, not on its next opening.
        if (lastFormKey !== undefined) {
          dialogPresence.set(false, true)
          for (const region of [nav, body, close]) region.removeAttribute('inert')
          lastFormKey = undefined
          lastSkillName = undefined
          lastConfirmDiscard = false
          opener = undefined
        }
        return
      }
      // Only on the transition: focusing on every render would pull the caret out
      // of a form field mid-edit.
      const opening = !wasOpen
      wasOpen = true

      // The only write-back, and conditional on purpose: `input` is synchronous,
      // so the model can only disagree with the box when something *other* than
      // typing emptied the query — Escape, or reopening the screen.
      if (view.query === '' && search.value !== '') search.value = ''

      claimed = new Set<string>()
      pendingFocus.length = 0
      const justOpened = view.openMenu !== lastOpenMenu ? view.openMenu : undefined
      lastOpenMenu = view.openMenu
      // Was the user in this screen before the paint? A pill's shell is rebuilt on
      // every render, so the trigger they were standing on is about to be replaced;
      // without the rescue below, focus lands on `<body>` and this screen's own
      // keydown — Esc included — stops firing until something is clicked.
      const focusWasInside =
        document.activeElement instanceof Node && container.contains(document.activeElement)
      // Read before the column is rebuilt: the button that opened a form may not survive it.
      const activeLabel = document.activeElement?.getAttribute('aria-label') ?? undefined

      const navSignature = JSON.stringify(view.navGroups.map((group) => [group.label, group.items.map((item) => [item.category, item.label])]))
      if (navPainted?.signature === navSignature) {
        const selected = new Set(view.navGroups.flatMap((group) => group.items.filter((item) => item.selected).map((item) => item.category)))
        for (const { node, category } of navPainted.items) markNavItem(node, selected.has(category))
      } else {
        const items: Array<{ node: HTMLElement; category: SettingsNavItem['category'] }> = []
        replace(
          navList,
          ...view.navGroups.map((group) =>
            el(
              'div',
              'settings-nav-group',
              el('div', 'settings-nav-group-label', group.label),
              ...group.items.map((item) => {
                const node = navItemNode(item, onIntent)
                items.push({ node, category: item.category })
                return node
              }),
            ),
          ),
        )
        navPainted = { signature: navSignature, items }
      }

      // Keep both answers across repaints. A different target or changed
      // cascade is a new question; the old buttons may no longer answer it.
      const { form, skillDetail, confirming } = view
      const previous = removal
      const owner = view.cards.find((card) => card.id === confirming?.anchor.cardId)
      const rowIndex = owner?.rows.findIndex((row) => row.id === confirming?.anchor.rowId) ?? -1
      if (!confirming) removal = undefined
      else if (!previous || previous.anchor.cardId !== confirming.anchor.cardId
        || previous.anchor.rowId !== confirming.anchor.rowId || previous.message !== confirming.message) {
        const prompt = removalPrompt(confirming, rowIndex, (intent) => {
          if (removal === prompt) onIntent(intent)
        })
        removal = prompt
      }
      // Search can hide just the row, not only the whole card. The question
      // must remain visible and cancellable in either case.
      const inCard = owner && (confirming?.anchor.rowId === undefined || rowIndex !== -1)
      const modalOpen = form !== undefined || skillDetail !== undefined
      const menus: FormMenuContext = {
        justOpened,
        focusAfterPaint: (element) => {
          pendingFocus.push(element)
        },
      }
      // An error goes where the user is looking: into the open form, under the
      // row it is about, or — with neither on screen — pinned to the bottom of
      // the scroller, in view however far the page is scrolled.
      const errorRow = view.error && !modalOpen
        ? view.errorRows?.find((id) => view.cards.some((card) => card.rows.some((row) => row.id === id)))
        : undefined
      reconcile(column, [
        headerNode(view, view.skillProjectPicker ? (() => {
          const picker = view.skillProjectPicker!
          const scope = pillSelect({
            value: picker.value,
            ariaLabel: '选择技能范围',
            enabled: !view.busy,
            choices: picker.choices,
            open: view.openMenu === 'skill-project',
            ...(justOpened === 'skill-project' ? { onFirstItem: menus.focusAfterPaint } : {}),
            onCloseFocus: menus.focusAfterPaint,
            onToggle: () => onIntent({ kind: 'toggle-menu', menu: 'skill-project' }),
            onChange: (projectRoot) => onIntent({ kind: 'select-skill-project', ...(projectRoot ? { projectRoot } : {}) }),
          }, node('skill-project', 'div', 'settings-menu-shell settings-project-scope'))
          const clear = keptButton('skill-project:clear', 'settings-project-clear', '', { kind: 'select-skill-project' }, { title: '取消项目选择，查看个人技能', icon: 'close', enabled: !view.busy })
          clear.hidden = picker.value === ''
          if (clear.parentElement !== scope) scope.appendChild(clear)
          return scope
        })() : undefined),
        view.tabs ? tabsNode(view.tabs) : null,
        removal && !inCard && removal.anchor.cardId !== skillDetail?.card.id ? removal.group : null,
        view.searchEmpty ? el('div', 'settings-empty', view.searchEmpty) : null,
        view.editor ? editorNode(view.editor) : null,
        view.usageDashboard && usageDashboardElement ? usageDashboardElement : null,
        ...view.cards.map((card) =>
          cardNode(card, {
            openMenu: view.openMenu,
            justOpened,
            focusAfterPaint: menus.focusAfterPaint,
            confirm: inCard && card === owner ? removal : undefined,
            ...(errorRow && view.error ? { rowError: { rowId: errorRow, message: view.error } } : {}),
            node,
            keptInput,
            keptToggle,
            actionButton,
            onIntent,
          }),
        ),
        view.error && !modalOpen && !errorRow ? alerting(el('div', 'settings-error banner', view.error)) : null,
      ])

      // The dialog keeps its last content while it closes; only an open form repaints it.
      const formKey = form ? formKeyOf(form) : skillDetail ? `skill-dialog:${skillDetail.card.title}` : undefined
      if (form) reconcile(dialog, dialogNodes(form, view.error, menus))
      else if (skillDetail) reconcile(dialog, skillDialogNodes(skillDetail, view))
      dialog.classList.toggle('wide', form?.kind === 'provider')
      if (modalOpen) dialog.classList.toggle('settings-dialog--skill', skillDetail !== undefined)
      for (const region of [nav, body, close]) {
        if (modalOpen) region.setAttribute('inert', '')
        else region.removeAttribute('inert')
      }
      dialogPresence.set(modalOpen)
      const firstField = (): HTMLElement | null =>
        dialog.querySelector('.settings-dialog-body')?.querySelector('input, select, button') as HTMLElement | null
      if (formKey !== undefined && lastFormKey === undefined) {
        opener = activeLabel
        const first = skillDetail ? dialog.querySelector('.settings-dialog-close') as HTMLElement | null : firstField()
        if (first) pendingFocus.unshift(first)
      } else if (form?.kind === 'provider' && formKey === lastFormKey) {
        // A row 添加模型 just put in the table: straight to its model id.
        const added = form.models.at(-1)
        if (added && added.model === '' && !lastRowIds.has(added.rowId)) {
          const input = kept.get(`${formKey}:row:${added.rowId}:model`)
          if (input) pendingFocus.unshift(input)
        }
      } else if (form && !form.confirmDiscard && lastConfirmDiscard) {
        // The prompt's buttons are gone; back to the form rather than to nowhere.
        const first = firstField()
        if (first) pendingFocus.unshift(first)
      } else if (formKey === undefined && lastFormKey !== undefined) {
        const back = [...column.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === opener)
        pendingFocus.unshift(back ?? container)
        opener = undefined
      }
      if (form?.confirmDiscard && !lastConfirmDiscard) {
        const keep = dialog.querySelector('.settings-dialog-foot')?.querySelector('button')
        if (keep) pendingFocus.unshift(keep)
      }
      if (removal && removal !== previous) pendingFocus.unshift(removal.cancel)
      else if (previous && !removal && !form && formKey === lastFormKey) {
        // A cancelled removal returns to its opener. After an optimistic
        // deletion the next row (or the card's Add button) takes its place.
        const back = removalSuccessor(previous, view, kept)
        if (back) pendingFocus.push(back)
      }
      lastFormKey = formKey
      lastSkillName = skillDetail?.card.title
      lastRowIds = new Set(form?.kind === 'provider' ? form.models.map((row) => row.rowId) : [])
      lastConfirmDiscard = form?.confirmDiscard === true

      if (view.error && view.error !== lastError) {
        container.querySelector('.settings-error, .settings-row-error')?.scrollIntoView({ block: 'nearest' })
      }
      lastError = view.error
      // A menu opens downward, so one on a low row may start below the fold.
      if (justOpened !== undefined) {
        const trigger = [...container.querySelectorAll('[aria-expanded]')]
          .find((candidate) => candidate.getAttribute('aria-expanded') === 'true')
        trigger?.closest('.settings-menu-shell')?.querySelector('.settings-menu')?.scrollIntoView({ block: 'nearest' })
      }
      // A new page starts at its top, not at the previous page's scroll offset.
      if (view.title !== lastTitle) body.scrollTop = 0
      lastTitle = view.title

      // Everything this paint did not ask for is gone for good, refs included —
      // otherwise a kept node keeps answering with the state that built it.
      for (const key of [...kept.keys()]) {
        if (claimed.has(key)) continue
        finishPresenceWithin(kept.get(key)!)
        kept.delete(key)
        commits.delete(key)
        toggles.delete(key)
        buttonIntents.delete(key)
        tabIntents.delete(key)
      }

      // Only now: everything above is built before it is inserted, and `focus()`
      // on a node outside the document does nothing at all.
      container.classList.toggle('busy', view.busy)
      if (pendingFocus[0]) pendingFocus[0].focus()
      else if (opening) container.focus()
      else if (
        focusWasInside
        && !(document.activeElement instanceof Node && container.contains(document.activeElement))
      ) {
        // The paint took the focused node out from under the user. The screen is
        // the fallback rather than a guess at a replacement: it is what `Ctrl+,`
        // focuses too, and it is the node whose keydown answers Esc. With a form
        // up, the dialog is, for the same reasons.
        ;(modalOpen ? dialog : container).focus()
      }
    },
  }
}

/** The two kept-node factories, as the row and card builders below see them. */
type NodeFactory = <K extends keyof HTMLElementTagNameMap>(
  key: string,
  tag: K,
  className: string,
  create?: (element: HTMLElementTagNameMap[K]) => void,
) => HTMLElementTagNameMap[K]

type InputFactory = (
  key: string,
  options: {
    value: string
    ariaLabel: string
    placeholder?: string
    mono?: boolean
    secret?: boolean
    live?: boolean
    onEnter?: () => void
    intentOnCommit: (value: string) => SettingsIntent
  },
) => HTMLInputElement

type ActionFactory = (scope: readonly string[], spec: SettingsButton) => HTMLButtonElement

type ToggleFactory = (key: string, options: ToggleOptions) => HTMLButtonElement

type SelectFactory = (
  key: string,
  options: { value: string; ariaLabel: string; choices: ReadonlyArray<{ value: string; label: string }>; field: string },
) => HTMLSelectElement

const CATEGORY_ICONS: Record<SettingsNavItem['category'], IconName> = {
  general: 'gear',
  personalization: 'sliders-horizontal',
  appearance: 'palette',
  usage: 'chart-bar',
  provider: 'model',
  extensions: 'plug',
  permissions: 'shield',
}

function navItemNode(
  item: SettingsNavItem,
  onIntent: (intent: SettingsIntent) => void,
): HTMLButtonElement {
  const node = button(
    'settings-nav-item',
    item.label,
    item.label,
    () => onIntent({ kind: 'select-category', category: item.category }),
    { icon: CATEGORY_ICONS[item.category] },
  )
  markNavItem(node, item.selected)
  return node
}

/** The selected category is said, not only drawn: `.selected` is a fill. */
function markNavItem(node: HTMLElement, selected: boolean): void {
  node.classList.toggle('selected', selected)
  if (selected) node.setAttribute('aria-current', 'page')
  else node.removeAttribute('aria-current')
}

const DIALOG_TITLE_ID = 'settings-dialog-title'
const DIALOG_ERROR_ID = 'settings-dialog-error'

function titled(node: HTMLElement): HTMLElement {
  node.id = DIALOG_TITLE_ID
  return node
}

/** An error a screen reader hears when it appears, not only when it is read to. */
function alerting(node: HTMLElement, id?: string): HTMLElement {
  node.setAttribute('role', 'alert')
  if (id !== undefined) node.id = id
  return node
}

interface RemovalPrompt {
  readonly anchor: SettingsAnchor
  readonly message: string
  readonly rowIndex: number
  readonly group: HTMLElement
  readonly cancel: HTMLButtonElement
}

function removalPrompt(
  { anchor, message, actionLabel = '删除' }: NonNullable<SettingsViewModel['confirming']>,
  rowIndex: number,
  onIntent: (intent: SettingsIntent) => void,
): RemovalPrompt {
  const text = el('span', 'settings-confirm-text', message)
  text.id = `settings-remove-message-${anchor.cardId}`
  const cancel = button('settings-btn', '取消', '取消（Esc）', () => onIntent({ kind: 'cancel-remove' }))
  const yes = confirmationButton('settings-btn danger', actionLabel, `确认${actionLabel}`, () =>
    onIntent({ kind: 'confirm-remove' }),
  )
  const group = el('div', 'settings-confirm', text, el('div', 'settings-confirm-actions', cancel, yes))
  group.setAttribute('role', 'group')
  group.setAttribute('aria-label', `确认${actionLabel}`)
  group.setAttribute('aria-describedby', text.id)
  return { anchor, message, rowIndex, group, cancel }
}

function removalSuccessor(
  { anchor, rowIndex }: RemovalPrompt,
  view: SettingsViewModel,
  kept: ReadonlyMap<string, HTMLElement>,
): HTMLElement | undefined {
  if (view.skillDetail?.card.id === anchor.cardId) {
    return kept.get(`skill-dialog:${view.skillDetail.card.title}:foot`)?.querySelector('[data-remove-trigger]') ?? undefined
  }
  const card = view.cards.find((item) => item.id === anchor.cardId)
  if (!card) return undefined
  const original = card.rows.find((row) => row.id === anchor.rowId)
  const row = original ?? card.rows[rowIndex]
  const controls = row && kept.get(`control:${card.id}:${row.id}`)
  const target = controls?.querySelector<HTMLButtonElement>(original ? '[data-remove-trigger]' : 'button')
  if (target && !target.disabled) return target
  return kept.get(`card:${card.id}`)?.querySelector('.settings-card-footer, .settings-card-actions')?.querySelector('button') ?? undefined
}

function cardNode(
  card: SettingsCard,
  context: {
    openMenu: string | undefined
    justOpened: string | undefined
    focusAfterPaint: (element: HTMLElement) => void
    confirm?: RemovalPrompt
    rowError?: { rowId: string; message: string }
    node: NodeFactory
    keptInput: InputFactory
    keptToggle: ToggleFactory
    actionButton: ActionFactory
    onIntent: (intent: SettingsIntent) => void
  },
): HTMLElement {
  const { node, actionButton } = context
  // The id is a second class so a card can style its own rows: a skill row's
  // description is one line, and that must not decide how a rule row wraps.
  const section = node(`card:${card.id}`, 'section', `settings-card settings-card--${card.id}`)
  const title = el('div', 'settings-card-title', card.title)
  const children: Array<Node | null> = []
  if (card.headerButtons?.length) {
    const head = node(`card-header:${card.id}`, 'div', 'settings-card-header')
    const actions = node(`card-actions:${card.id}`, 'div', 'settings-card-actions')
    reconcile(actions, card.headerButtons.map((spec) => actionButton([card.id, 'header'], spec)))
    reconcile(head, [title, actions])
    children.push(head)
  } else {
    children.push(title)
  }
  if (card.note) children.push(hinted(el('div', 'settings-card-note', card.note), card.noteHint))
  for (const warning of card.warnings ?? []) {
    children.push(alerting(el('div', 'settings-card-warning', warning)))
  }
  if (card.rows.length === 0 && card.empty) {
    children.push(el('div', 'settings-empty', card.empty))
  }
  for (const row of card.rows) {
    children.push(rowNode(card.id, row, context))
    // Directly under the row they are about, so the reader does not hunt for them.
    if (context.rowError?.rowId === row.id) {
      children.push(alerting(el('div', 'settings-row-error', context.rowError.message)))
    }
    if (context.confirm?.anchor.rowId === row.id) {
      children.push(context.confirm.group)
    }
  }
  if (context.confirm && context.confirm.anchor.rowId === undefined) {
    children.push(context.confirm.group)
  }
  if (card.footerButtons?.length) {
    const footer = node(`card-footer:${card.id}`, 'div', 'settings-card-footer')
    reconcile(footer, card.footerButtons.map((spec) => actionButton([card.id, 'footer'], spec)))
    children.push(footer)
  }
  reconcile(section, children)
  return section
}

function rowNode(
  cardId: string,
  row: SettingsRow,
  context: {
    openMenu: string | undefined
    justOpened: string | undefined
    focusAfterPaint: (element: HTMLElement) => void
    node: NodeFactory
    keptInput: InputFactory
    keptToggle: ToggleFactory
    actionButton: ActionFactory
    onIntent: (intent: SettingsIntent) => void
  },
): HTMLElement {
  const { onIntent } = context
  // A row with an `open` intent has a name that is the way into its own page: a
  // real button, so it is a tab stop and Enter works, kept by row so a repaint
  // does not replace the node under the pointer. The intent is a function of the
  // row's identity alone, which is why the handler may capture it.
  const openIntent = row.open
  const name = openIntent
    ? context.node(`open:${cardId}:${row.id}`, 'button', 'settings-row-name settings-row-open', (made) => {
        made.type = 'button'
        made.addEventListener('click', (event) => {
          event.stopPropagation()
          onIntent(openIntent)
        })
      })
    : el('div', 'settings-row-name')
  if (openIntent) {
    name.setAttribute('aria-label', `查看 ${row.label} 的详情`)
    name.title = `查看 ${row.label} 的详情`
  }
  name.textContent = row.label
  const label = context.node(`row-label:${cardId}:${row.id}`, 'div', 'settings-row-label')
  reconcile(label, [
    name,
    row.detail && hinted(el('div', 'settings-row-desc', row.detail), row.detailHint),
    row.warning && el('div', 'settings-row-warning', row.warning),
  ])

  // Kept, like the row around it, and for a reason the row alone does not cover:
  // a kept `<input>` appended into a *freshly built* control cell is taken out of
  // the document to get there, and a node that leaves the document is blurred on
  // the spot. Keeping the leaf is only half of it — the cell it sits in has to be
  // the same cell too, or the caret is dropped once per keystroke.
  const control = context.node(`control:${cardId}:${row.id}`, 'div', 'settings-row-control')
  const controls: Node[] = []
  if (row.savedSeq !== undefined) {
    // Keyed by the batch, so a repaint keeps the node and its fade runs once;
    // the next save of this row is a new key and a new receipt.
    const receipt = context.node(`saved:${cardId}:${row.id}:${row.savedSeq}`, 'span', 'settings-saved')
    receipt.textContent = SETTINGS_SAVED_TEXT
    receipt.setAttribute('role', 'status')
    controls.push(receipt)
  }
  switch (row.control.kind) {
    case 'text':
      controls.push(
        el('span', row.control.muted ? 'settings-row-value muted' : 'settings-row-value', row.control.value),
      )
      break
    case 'select': {
      const { intentOnChange } = row.control
      // Keyed by row id, which is already unique per page. The key stays in the
      // DOM so `SettingsControl` — and every model test of it — is untouched.
      const menu = `row:${row.id}`
      controls.push(
        pillSelect({
          value: row.control.value,
          ariaLabel: row.label,
          choices: row.control.choices,
          open: context.openMenu === menu,
          ...(row.pending ? { enabled: false } : {}),
          // Only on the paint that opened it: a menu that was already open may
          // hold a reader who has arrowed down it, and re-focusing the first
          // option would drag them back to the top once per repaint.
          ...(context.justOpened === menu
            ? { onFirstItem: (item: HTMLElement) => context.focusAfterPaint(item) }
            : {}),
          onToggle: () => onIntent({ kind: 'toggle-menu', menu }),
          onCloseFocus: context.focusAfterPaint,
          onChange: (value) => onIntent(intentOnChange(value)),
        }, context.node(`menu:${row.id}`, 'div', 'settings-menu-shell')),
      )
      break
    }
    case 'toggle': {
      const { intentOnChange } = row.control
      controls.push(
        context.keptToggle(`toggle:${row.id}`, {
          value: row.control.value,
          ariaLabel: row.label,
          // A row waiting on its own change is not a second switch to flip.
          ...(row.control.disabled || row.pending ? { enabled: false } : {}),
          onChange: (value) => onIntent(intentOnChange(value)),
        }),
      )
      break
    }
    case 'input': {
      const { intentOnCommit } = row.control
      controls.push(
        context.keptInput(`input:${row.id}`, {
          value: row.control.value,
          ariaLabel: row.label,
          ...(row.control.placeholder !== undefined ? { placeholder: row.control.placeholder } : {}),
          ...(row.control.mono ? { mono: true } : {}),
          intentOnCommit,
        }),
      )
      if (row.control.unit) controls.push(el('span', 'settings-row-unit', row.control.unit))
      break
    }
    case 'buttons':
      for (const spec of row.control.buttons) {
        controls.push(context.actionButton([cardId, 'row', row.id], row.pending ? { ...spec, pending: true } : spec))
      }
      break
    case 'toggle-and-buttons': {
      const { intentOnChange } = row.control.toggle
      controls.push(
        context.keptToggle(`toggle:${row.id}:with-buttons`, {
          value: row.control.toggle.value,
          ariaLabel: row.label,
          ...(row.control.toggle.disabled || row.pending ? { enabled: false } : {}),
          onChange: (value) => onIntent(intentOnChange(value)),
        }),
      )
      for (const spec of row.control.buttons) {
        controls.push(context.actionButton([cardId, 'row', row.id], row.pending ? { ...spec, pending: true } : spec))
      }
      break
    }
    default:
      // A control kind with no case here would draw an *empty* cell — a row whose
      // setting silently cannot be changed. `runSidebarIntent` was caught by the
      // same omission, which is why this is a compile error instead.
      assertNeverControl(row.control)
  }
  reconcile(control, controls)
  const element = context.node(
    `row:${cardId}:${row.id}`,
    'div',
    `settings-row${row.pending ? ' pending' : ''}${openIntent ? ' settings-row--open' : ''}`,
    openIntent ? (made) => made.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('.settings-row-control, .settings-row-open')) return
      name.focus({ preventScroll: true })
      onIntent(openIntent)
    }) : undefined,
  )
  // Says "this row is waiting" to a screen reader, which the dimming alone does
  // not: colour may not be the only carrier.
  if (row.pending) element.setAttribute('aria-busy', 'true')
  else element.removeAttribute('aria-busy')
  const parts: Node[] = []
  if (row.icon) parts.push(el('span', 'settings-row-icon', icon(row.icon)))
  parts.push(label)
  if (row.badge) parts.push(el('span', 'settings-row-badge', row.badge))
  parts.push(control)
  reconcile(element, parts)
  return element
}

/** Hover text for the path or fine print a line of copy stands in for. */
function hinted(element: HTMLElement, hint: string | undefined): HTMLElement {
  if (hint) {
    element.title = hint
    element.classList.add('has-hint')
  }
  return element
}

function assertNeverControl(value: never): never {
  throw new Error(`Unhandled settings control: ${JSON.stringify(value)}`)
}

/** What a form's menu fields need from the paint, mirroring `cardNode`'s. */
export interface FormMenuContext {
  justOpened: string | undefined
  focusAfterPaint: (element: HTMLElement) => void
}

/**
 * The key a form's kept nodes share. From the anchor, never a counter: opening
 * a *different* form drops this one's nodes, while repainting the same form
 * keeps every field's caret.
 */
function formKeyOf(form: SettingsForm): string {
  return `form:${form.anchor.cardId}:${form.anchor.rowId ?? ''}${form.kind === 'mcp-server' ? ':mcp' : ''}`
}

function docLinkNode(link: HTMLAnchorElement): HTMLAnchorElement {
  if (!link.firstChild) {
    link.replaceChildren(el('span', 'btn-label', '文档'), icon('external'))
    link.href = 'https://modelcontextprotocol.io'
    link.target = '_blank'
    link.rel = 'noreferrer noopener'
    link.title = 'MCP 文档'
  }
  return link
}

/**
 * A form's fields, label above control. Every wrapper is kept, not just the
 * control: `appendChild` moves a node by detaching it first, and a focused
 * `<input>` that leaves the document for that instant is blurred — once per
 * character, since a form field commits `live`.
 */
function fieldNodes(
  form: { readonly fields: readonly SettingsFormField[]; readonly oauth?: SettingsOAuthView },
  key: string,
  context: {
    node: NodeFactory
    keptInput: InputFactory
    keptToggle: ToggleFactory
    keptSelect: SelectFactory
    onIntent: (intent: SettingsIntent) => void
    submit: () => void
    menus: FormMenuContext
  },
): Node[] {
  const { node, onIntent, menus } = context
  return form.fields.map((field) => {
    const wrapper = node(`${key}:field:${field.id}`, 'div', field.toggle ? 'settings-field switch' : 'settings-field')
    const label = el('div', 'settings-field-label', field.label)
    const note = field.note ? el('div', 'settings-field-note', field.note) : null
    if (field.toggle) {
      const control = context.keptToggle(`${key}:toggle:${field.id}`, {
        value: field.value === 'on',
        ariaLabel: field.label,
        onChange: (value) => onIntent({ kind: 'draft-field', field: field.id, value: value ? 'on' : '' }),
      })
      reconcile(wrapper, [el('div', 'settings-field-text', label, note), control])
      return wrapper
    }
    let control: HTMLElement
    if (field.multi) {
      const multi = field.multi
      control = multiSelectField({
        summary: multi.summary,
        ariaLabel: field.label,
        choices: multi.options,
        selected: multi.selected,
        open: multi.open,
        // Focus moves into the menu only on the paint that opened it; a click
        // that merely checks an item must leave the caret where it was.
        ...(menus.justOpened === multi.menuId
          ? { onFirstItem: (item: HTMLElement) => menus.focusAfterPaint(item) }
          : {}),
        onToggle: () => onIntent(multi.intentOnToggleMenu),
        onCloseFocus: menus.focusAfterPaint,
        onToggleValue: (value) => onIntent(multi.intentOnToggle(value)),
      }, node(`${key}:menu:${field.id}`, 'div', 'settings-menu-shell'))
    } else if (field.choices) {
      const select = context.keptSelect(`${key}:select:${field.id}`, {
        value: field.value,
        ariaLabel: field.label,
        choices: field.choices,
        field: field.id,
      })
      select.disabled = !!form.oauth?.busy
      control = select
    } else {
      const input = context.keptInput(`${key}:${field.id}`, {
        value: field.value,
        ariaLabel: field.label,
        ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
        ...(field.mono ? { mono: true } : {}),
        ...(field.secret ? { secret: true } : {}),
        live: true,
        onEnter: context.submit,
        intentOnCommit: (value) => ({ kind: 'draft-field', field: field.id, value }),
      })
      control = input
      if (field.reveal) {
        const { visible, intent } = field.reveal
        input.type = visible ? 'text' : 'password'
        control = node(`${key}:reveal:${field.id}`, 'div', 'settings-secret')
        reconcile(control, [
          input,
          // Rebuilt rather than kept: its glyph follows `visible`.
          button('settings-secret-toggle', '', visible ? '隐藏 API Key' : '显示 API Key', () => onIntent(intent), {
            icon: visible ? 'eye-off' : 'eye',
          }),
        ])
      }
    }
    reconcile(wrapper, [label, control, note])
    return wrapper
  })
}

/** The MCP server form's fields: identity, then the transport's own. */
function mcpFieldNodes(
  form: Extract<SettingsForm, { kind: 'mcp-server' }>,
  node: NodeFactory,
  keptInput: InputFactory,
  onIntent: (intent: SettingsIntent) => void,
  submit: () => void,
): Node[] {
  const { draft } = form
  const key = formKeyOf(form)
  const children: Node[] = []

  const identityCard = node(`${key}:card:identity`, 'div', 'mcp-form-card')
  const nameInput = keptInput(`${key}:name`, {
    value: draft.name,
    ariaLabel: '名称',
    placeholder: '例如 sqlite',
    live: true,
    onEnter: submit,
    intentOnCommit: (value) => ({ kind: 'draft-field', field: 'name', value }),
  })
  const typeRow = node(`${key}:type:row`, 'div', 'mcp-type-row')
  const segmented = node(`${key}:segmented:transport`, 'div', 'mcp-segmented-control')
  const stdioBtn = button(
    draft.transport === 'stdio' ? 'mcp-segmented-btn active' : 'mcp-segmented-btn',
    'STDIO',
    'STDIO',
    () => onIntent({ kind: 'draft-field', field: 'transport', value: 'stdio' }),
  )
  const sseBtn = button(
    draft.transport === 'sse' ? 'mcp-segmented-btn active' : 'mcp-segmented-btn',
    '流式 HTTP',
    '流式 HTTP',
    () => onIntent({ kind: 'draft-field', field: 'transport', value: 'sse' }),
  )
  reconcile(segmented, [stdioBtn, sseBtn])
  reconcile(typeRow, [el('div', 'mcp-form-label', '类型'), segmented])
  reconcile(identityCard, [el('div', 'mcp-form-label', '名称'), nameInput])
  children.push(identityCard, typeRow)

  /** One labelled single field. */
  const single = (slot: string, label: string, value: string, placeholder: string, field: string): HTMLElement => {
    const card = node(`${key}:card:${slot}`, 'div', 'mcp-form-card')
    reconcile(card, [
      el('div', 'mcp-form-label', label),
      keptInput(`${key}:${slot}`, {
        value,
        ariaLabel: label,
        placeholder,
        mono: true,
        live: true,
        onEnter: submit,
        intentOnCommit: (next) => ({ kind: 'draft-field', field, value: next }),
      }),
    ])
    return card
  }

  /** One labelled list of single values with a remove button each. */
  const list = (
    slot: string,
    label: string,
    noun: string,
    addLabel: string,
    values: readonly string[],
    placeholder: string | undefined,
    intents: {
      update: (index: number, value: string) => SettingsIntent
      remove: (index: number) => SettingsIntent
      add: SettingsIntent
    },
  ): HTMLElement => {
    const card = node(`${key}:card:${slot}`, 'div', 'mcp-form-card')
    const rows = node(`${key}:list:${slot}`, 'div', 'mcp-form-list')
    reconcile(rows, values.map((value, idx) => {
      const row = node(`${key}:${slot}:row:${idx}`, 'div', 'mcp-form-row')
      reconcile(row, [
        keptInput(`${key}:${slot}:${idx}`, {
          value,
          ariaLabel: `${noun} ${idx + 1}`,
          ...(placeholder !== undefined ? { placeholder } : {}),
          mono: true,
          live: true,
          onEnter: submit,
          intentOnCommit: (next) => intents.update(idx, next),
        }),
        button('mcp-btn-trash', '', `删除${noun} ${idx + 1}`, () => onIntent(intents.remove(idx)), { icon: 'trash' }),
      ])
      return row
    }))
    reconcile(card, [
      el('div', 'mcp-form-label', label),
      rows,
      button('mcp-form-add-btn', addLabel, addLabel, () => onIntent(intents.add), { icon: 'plus' }),
    ])
    return card
  }

  /** One labelled list of key/value pairs — the env list and the header list differ only in wording. */
  const pairs = (
    slot: string,
    label: string,
    noun: string,
    entries: readonly { readonly key: string; readonly value: string }[],
    intents: {
      update: (index: number, part: { key?: string; value?: string }) => SettingsIntent
      remove: (index: number) => SettingsIntent
      add: SettingsIntent
    },
  ): HTMLElement => {
    const card = node(`${key}:card:${slot}`, 'div', 'mcp-form-card')
    const rows = node(`${key}:list:${slot}`, 'div', 'mcp-form-list')
    reconcile(rows, entries.map((item, idx) => {
      const row = node(`${key}:${slot}:row:${idx}`, 'div', 'mcp-form-row mcp-env-row')
      reconcile(row, [
        keptInput(`${key}:${slot}:key:${idx}`, {
          value: item.key,
          ariaLabel: `${noun}键 ${idx + 1}`,
          placeholder: '键',
          mono: true,
          live: true,
          onEnter: submit,
          intentOnCommit: (next) => intents.update(idx, { key: next }),
        }),
        keptInput(`${key}:${slot}:val:${idx}`, {
          value: item.value,
          ariaLabel: `${noun}值 ${idx + 1}`,
          placeholder: '值',
          mono: true,
          live: true,
          onEnter: submit,
          intentOnCommit: (next) => intents.update(idx, { value: next }),
        }),
        button('mcp-btn-trash', '', `删除${noun} ${idx + 1}`, () => onIntent(intents.remove(idx)), { icon: 'trash' }),
      ])
      return row
    }))
    reconcile(card, [
      el('div', 'mcp-form-label', label),
      rows,
      button('mcp-form-add-btn', `添加${noun}`, `添加${noun}`, () => onIntent(intents.add), { icon: 'plus' }),
    ])
    return card
  }

  if (draft.transport === 'stdio') {
    children.push(
      single('command', '启动命令', draft.command, 'npx -y @modelcontextprotocol/server-sqlite', 'command'),
      list('args', '参数', '参数', '添加参数', draft.args, undefined, {
        update: (index, value) => ({ kind: 'mcp-update-arg', index, value }),
        remove: (index) => ({ kind: 'mcp-remove-arg', index }),
        add: { kind: 'mcp-add-arg' },
      }),
      // Only for stdio — an environment cannot follow an HTTP request.
      pairs('env', '环境变量', '环境变量', draft.env, {
        update: (index, part) => ({ kind: 'mcp-update-env', index, ...part }),
        remove: (index) => ({ kind: 'mcp-remove-env', index }),
        add: { kind: 'mcp-add-env' },
      }),
      list('pt', '环境变量传递', '环境变量传递', '添加变量', draft.envPassthrough, '例如 PATH 或 API_KEY', {
        update: (index, value) => ({ kind: 'mcp-update-env-passthrough', index, value }),
        remove: (index) => ({ kind: 'mcp-remove-env-passthrough', index }),
        add: { kind: 'mcp-add-env-passthrough' },
      }),
      single('cwd', '工作目录', draft.cwd, '~/code', 'cwd'),
    )
  } else {
    children.push(
      single('url', 'URL', draft.url, 'http://localhost:3000/sse', 'url'),
      // Where a hosted endpoint's bearer token goes.
      pairs('headers', '请求头', '请求头', draft.headers, {
        update: (index, part) => ({ kind: 'mcp-update-header', index, ...part }),
        remove: (index) => ({ kind: 'mcp-remove-header', index }),
        add: { kind: 'mcp-add-header' },
      }),
    )
  }
  return children
}
