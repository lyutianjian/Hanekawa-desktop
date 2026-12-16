import type { CurrencyConfig } from '../model/usageDashboard.js'
import { formatUnitPrice, parseManualPricing, priceDraft, priceFields, type PriceDraft, type PricingRow } from '../model/usagePricing.js'
import type { PricingAction, PricingReport } from '../../shellProtocol.js'
import { button, selectField, textField, toggleField, updateToggleField } from './controls.js'
import { el, replace } from './dom.js'

export function createUsagePricingView(
  request: (action: PricingAction) => Promise<PricingReport>,
  display: CurrencyConfig,
  onReport?: (report: PricingReport, action: PricingAction) => void,
) {
  const amounts: { cell: HTMLTableCellElement; value: number; currency: string }[] = []

  function setCurrency(next: CurrencyConfig) {
    display = next
    for (const { cell, value, currency } of amounts) {
      cell.textContent = formatUnitPrice(value, currency, display)
    }
  }

  let report: PricingReport | undefined
  let editing: { key: string; draft: PriceDraft } | undefined
  let busy = false
  let failure = ''
  const details = el('div', 'ud-prices-detail')
  details.hidden = true
  const expand = button('settings-btn', '模型定价', '查看模型单价和同步来源', () => {
    details.hidden = !details.hidden
    expand.setAttribute('aria-expanded', String(!details.hidden))
  }, { trailingIcon: 'chevron-down' })
  expand.setAttribute('aria-expanded', 'false')
  const status = el('span', 'ud-section-meta')
  status.setAttribute('role', 'status')
  const sync = button('settings-btn', '立即同步', '同步模型价格和美元兑人民币汇率', () => void run({ kind: 'sync' }))
  const autoOptions = {
    ariaLabel: '每 24 小时自动同步模型价格和汇率', value: false,
    onChange: (enabled: boolean) => void run({ kind: 'auto', enabled }),
  }
  const auto = toggleField(autoOptions)
  const element = el('section', 'ud-card ud-prices',
    el('div', 'ud-price-head', expand, status, el('span', 'ud-section-meta', '每 24 小时同步'), auto, sync),
    details,
  )

  function editPrices(row: PricingRow, draft: PriceDraft): HTMLTableRowElement {
    const error = el('span', 'ud-price-error')
    error.setAttribute('role', 'alert')
    function save() {
      const pricing = parseManualPricing(draft)
      if ('error' in pricing) {
        error.textContent = pricing.error
        return
      }
      void run({ kind: 'manual', key: row.key, pricing })
    }
    const currency = selectField({
      ariaLabel: '单价币种', value: draft.currency,
      choices: [...new Set(['USD', 'CNY', draft.currency])].map(value => ({ value, label: value })),
      onChange(value) { draft.currency = value },
    })
    const fields = priceFields.map(([key, label]) => {
      const input = textField({
        ariaLabel: label + '单价', value: draft[key], live: true,
        placeholder: key.startsWith('cache') ? '同输入' : '必填',
        onCommit(value) { draft[key] = value },
        onEnter: save,
      })
      input.inputMode = 'decimal'
      return el('label', 'ud-price-field', label, input)
    })
    const cancel = () => {
      editing = undefined
      paint()
    }
    const editor = el('div', 'ud-price-editor',
      el('div', 'ud-price-fields', el('div', 'ud-price-field', '币种', currency), ...fields),
      el('div', 'ud-price-actions', error,
        button('settings-btn', '取消', '取消修改价格', cancel),
        button('settings-btn primary', '保存', '保存手动价格', save),
      ),
    )
    editor.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    })
    const cell = el('td', 'ud-td', editor)
    cell.colSpan = 6
    return el('tr', undefined, cell)
  }

  function paint() {
    sync.disabled = busy
    updateToggleField(auto, { ...autoOptions, enabled: !busy && !!report, value: !!report?.auto })
    details.inert = busy
    const last = report?.syncedAt ? new Date(report.syncedAt).toLocaleString() : '尚未同步'
    const error = failure || report?.error
    status.textContent = busy ? '正在更新价格和汇率…' : 'models.dev · ' + last + (error ? ' · ' + error : '')
    if (!report || busy) return

    amounts.length = 0
    const head = el('tr', undefined, ...['模型', '价格来源', ...priceFields.map(([, label]) => label)].map(
      (name, i) => el('th', i < 2 ? 'ud-th' : 'ud-th num', name),
    ))
    const body = el('tbody')
    for (const row of report.rows) {
      const price = row.price
      const active = editing?.key === row.key
      const source = selectField({
        ariaLabel: row.key + ' 的价格来源',
        value: active ? 'manual' : row.source,
        enabled: !editing,
        choices: [
          { value: 'auto', label: row.source !== 'auto' ? '自动匹配' : '自动 · ' + (row.matched ?? '未匹配') },
          { value: 'manual', label: '手动设置' },
          { value: 'off', label: '不使用同步价格' },
          ...row.choices.map(value => ({ value, label: value })),
        ],
        onChange(source) {
          if (source === 'manual') {
            editing = { key: row.key, draft: priceDraft(row) }
            paint()
            details.querySelector('input')?.focus()
          } else if (source !== row.source) {
            void run({ kind: 'source', key: row.key, source })
          }
        },
      })
      const amount = (value?: number) => {
        const cell = el('td', 'ud-td num', '—')
        if (value !== undefined) {
          const currency = price?.currency ?? 'USD'
          cell.title = '原价 ' + currency + ' ' + value
          amounts.push({ cell, value, currency })
        }
        return cell
      }
      const label = el('td', 'ud-td', row.key)
      label.title = row.model
      body.appendChild(el('tr', undefined, label, el('td', 'ud-td', source),
        amount(price?.inputPerMillionTokens), amount(price?.outputPerMillionTokens),
        amount(price?.cacheReadInputPerMillionTokens ?? price?.inputPerMillionTokens),
        amount(price?.cacheWriteInputPerMillionTokens ?? price?.inputPerMillionTokens),
      ))
      if (editing?.key === row.key) body.appendChild(editPrices(row, editing.draft))
    }
    setCurrency(display)
    replace(details,
      el('div', 'ud-section-meta', '用量统计按当前单价计算，每百万 Token 计价。缓存单价留空时按输入单价计算。'),
      report.rows.length
        ? el('div', 'md-table-scroll ud-table-scroll', el('table', 'ud-table', el('thead', undefined, head), body))
        : el('div', 'ud-section-meta', '请先在模型供应商中添加模型。'),
    )
  }

  async function run(action: PricingAction) {
    if (busy) return
    busy = true
    failure = ''
    paint()
    try {
      report = await request(action)
      onReport?.(report, action)
      if (action.kind === 'manual' || !report.rows.some(row => row.key === editing?.key)) editing = undefined
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    } finally {
      busy = false
      paint()
    }
  }

  return { element, setCurrency, refresh: () => run({ kind: 'read' }) }
}
