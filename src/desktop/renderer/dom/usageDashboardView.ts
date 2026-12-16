import { createUsagePricingView } from './usagePricingView.js'
import type { WireShellUsageDashboardResult } from '../../shellProtocol.js'
import {
  computeUsageDashboard,
  createDefaultDashboardQuery,
  DASHBOARD_RANGES,
  DASHBOARD_TABS,
  DEFAULT_DISPLAY_CURRENCY,
  DEFAULT_USD_TO_CNY_RATE,
  formatExactInt,
  formatHitRate,
  formatMoney,
  formatTokensCompact,
  LOG_PAGE_SIZES,
  normalizeRate,
  USAGE_CURRENCY_STORAGE_KEY,
  USAGE_RATE_STORAGE_KEY,
  type DashboardHeatCell,
  type DashboardMetric,
  type DashboardQuery,
  type DisplayCurrency,
  type StatsSortKey,
  type UsageDashboardViewModel,
  type UsageGroupRow,
  type UsageTrendPoint,
} from '../model/usageDashboard.js'
import { button, selectField } from './controls.js'
import { el, replace } from './dom.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

export interface UsageDashboardViewHandle {
  readonly element: HTMLElement
  /** Fetches fresh dashboard data from the host and repaints. */
  enter(): Promise<void>
  refresh(): Promise<void>
  /** Directly injects data (useful for tests). */
  setData(data: WireShellUsageDashboardResult): void
}

function readStoredCurrency(): DisplayCurrency {
  try {
    return localStorage.getItem(USAGE_CURRENCY_STORAGE_KEY) === 'USD' ? 'USD' : DEFAULT_DISPLAY_CURRENCY
  } catch {
    return DEFAULT_DISPLAY_CURRENCY
  }
}

const RATE_TIME_KEY = 'hanekawa:usage-rate-updated-at'

function readRateTime(): number {
  try {
    return Number(localStorage.getItem(RATE_TIME_KEY)) || 0
  } catch {
    return 0
  }
}

function readStoredRate(): number {
  try {
    return normalizeRate(localStorage.getItem(USAGE_RATE_STORAGE_KEY), DEFAULT_USD_TO_CNY_RATE)
  } catch {
    return DEFAULT_USD_TO_CNY_RATE
  }
}

function saveCurrencyPrefs(currency: DisplayCurrency, rate: number, updatedAt: number): void {
  try {
    localStorage.setItem(USAGE_CURRENCY_STORAGE_KEY, currency)
    localStorage.setItem(USAGE_RATE_STORAGE_KEY, String(rate))
    localStorage.setItem(RATE_TIME_KEY, String(updatedAt))
  } catch {
    // Storage may be unavailable in restricted contexts; ignore silently.
  }
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string | number>> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

export function createUsageDashboardView(
  loadDashboard: () => Promise<WireShellUsageDashboardResult>,
  pricingRequest: Parameters<typeof createUsagePricingView>[0],
  now: () => Date = () => new Date(),
): UsageDashboardViewHandle {
  let data: WireShellUsageDashboardResult | undefined
  let loading = false
  let error: string | undefined
  let loadSeq = 0
  let moreOpen = false
  let rateUpdatedAt = readRateTime()
  let query: DashboardQuery = createDefaultDashboardQuery({
    currency: readStoredCurrency(),
    usdToCny: readStoredRate(),
  })

  // --- persistent toolbar controls (kept across repaints so focus survives) ---
  const rangeButtons = new Map<DashboardQuery['range'], HTMLButtonElement>()
  const rangeGroup = el('div', 'ud-segments')
  rangeGroup.setAttribute('role', 'group')
  rangeGroup.setAttribute('aria-label', '统计时间范围')
  for (const opt of DASHBOARD_RANGES) {
    const btn = button('ud-segment', opt.label, opt.label, () => {
      query = { ...query, range: opt.id, page: 0 }
      paint()
    })
    rangeButtons.set(opt.id, btn)
    rangeGroup.appendChild(btn)
  }

  const endpointSelect = el('div', 'settings-menu-shell anchored-select ud-select')
  const modelSelect = el('div', 'settings-menu-shell anchored-select ud-select')
  function updateCurrency(next: DashboardQuery['currency']) {
    query = { ...query, currency: next }
    pricing.setCurrency(next)
    saveCurrencyPrefs(next.currency, next.usdToCny, rateUpdatedAt)
    paint()
  }

  const currencySelect = selectField({
    ariaLabel: '统一显示币种',
    value: query.currency.currency,
    choices: [{ value: 'CNY', label: 'CNY ¥' }, { value: 'USD', label: 'USD $' }],
    onChange(value) {
      const currency = value === 'USD' ? 'USD' : 'CNY'
      updateCurrency({ ...query.currency, currency })
    },
  })
  currencySelect.classList.add('ud-select')

  const rateInput = el('input', 'ud-rate-input')
  rateInput.type = 'text'
  rateInput.inputMode = 'decimal'
  rateInput.setAttribute('aria-label', '美元兑人民币汇率')
  rateInput.value = String(query.currency.usdToCny)
  const commitRate = (): void => {
    const next = normalizeRate(rateInput.value, query.currency.usdToCny)
    rateInput.value = String(next)
    if (next !== query.currency.usdToCny) {
      rateUpdatedAt = Date.now()
      rateWrap.title = '手动汇率，下次汇率同步成功后更新'
      updateCurrency({ ...query.currency, usdToCny: next })
    }
  }
  rateInput.addEventListener('change', commitRate)
  rateInput.addEventListener('blur', commitRate)
  rateInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commitRate()
      rateInput.blur()
    }
  })
  const rateWrap = el('label', 'ud-rate-wrap', el('span', 'ud-rate-prefix', '1$ ='), rateInput, el('span', 'ud-rate-suffix', '¥'))
  rateWrap.title = '统一币种换算汇率（美元兑人民币）'

  const refreshBtn = button('ud-icon-btn', '', '刷新用量统计', () => {
    void refresh()
  }, { icon: 'rotate-cw' })

  const toolbar = el(
    'div',
    'ud-toolbar',
    rangeGroup,
    el('div', 'ud-filters', endpointSelect, modelSelect, currencySelect, rateWrap, refreshBtn),
  )

  const body = el('div', 'ud-body')
  const pricing = createUsagePricingView(pricingRequest, query.currency, ({ exchange }, action) => {
    if (exchange && exchange.syncedAt >= rateUpdatedAt) {
      rateWrap.title = 'Frankfurter · ' + exchange.date + ' 美元兑人民币参考汇率'
      if (exchange.syncedAt > rateUpdatedAt) {
        rateUpdatedAt = exchange.syncedAt
        rateInput.value = String(exchange.rate)
        updateCurrency({ ...query.currency, usdToCny: exchange.rate })
      }
    }
    if (action.kind === 'manual' || action.kind === 'source' || action.kind === 'sync') void reloadDashboard()
  })
  const element = el('div', 'ud-root', toolbar, pricing.element, body)
  element.setAttribute('data-usage-dashboard', '')

  function filterChoices(all: string, options: UsageDashboardViewModel['modelOptions']) {
    return [
      { value: '', label: all },
      ...options.map(opt => ({ value: opt.value, label: opt.label + ' (' + formatExactInt(opt.count) + ')' })),
    ]
  }

  // --- section builders ---
  function buildHero(vm: UsageDashboardViewModel): HTMLElement {
    const { hero } = vm
    const metricCard = (
      metric: DashboardMetric,
      label: string,
      value: string,
      options: { title?: string; note?: string } = {},
    ): HTMLElement => {
      const selected = query.metric === metric
      const card = el('button', `ud-hero-cell${selected ? ' selected' : ''}`)
      card.type = 'button'
      card.setAttribute('aria-pressed', String(selected))
      if (options.title) card.title = options.title
      card.appendChild(el('span', 'ud-hero-label', label))
      card.appendChild(el('span', 'ud-hero-value', value))
      if (options.note) card.appendChild(el('span', 'ud-hero-sub', options.note))
      card.addEventListener('click', () => {
        if (query.metric === metric) return
        query = { ...query, metric }
        paint()
      })
      return card
    }

    const speedCard = el('div', 'ud-hero-cell static')
    speedCard.appendChild(el('span', 'ud-hero-label', '速度 / 首字'))
    speedCard.appendChild(el('span', 'ud-hero-value', hero.tpsText))
    speedCard.appendChild(el('span', 'ud-hero-sub', `首字中位 ${hero.firstTokenText}`))
    speedCard.title = 'TPS = 首块后的流式 token 总数 ÷ 首末块之间的总秒数。仅统计至少 3 块、持续至少 1 秒且首块后至少 50 token 的完整请求。首字为中位数。'

    const costNote = hero.hasUnpriced && hero.totalCost > 0 ? '部分未定价' : undefined
    const primaryRow = el(
      'div',
      'ud-hero-grid',
      metricCard('cost', '总成本', hero.costText, {
        title: hero.costExact ? `金额 ${hero.costExact}${hero.hasUnpriced ? '（不含未定价模型）' : ''}` : undefined,
        note: costNote,
      }),
      metricCard('tokens', '消耗 Token', hero.tokensText, {
        title: hero.tokensExact ? `${hero.tokensExact} token（输入 + 缓存写入 + 缓存命中 + 输出）` : undefined,
      }),
      metricCard('hitRate', '缓存命中率', hero.hitRateText, {
        title: '缓存命中 ÷（新增输入 + 缓存写入 + 缓存命中）',
      }),
      speedCard,
    )

    const subItem = (label: string, value: string, exact?: string): HTMLElement => {
      const node = el('div', 'ud-sub-cell', el('span', 'ud-sub-label', label), el('span', 'ud-sub-value', value))
      if (exact) node.title = exact
      return node
    }

    const moreToggle = button(
      `ud-more-toggle${moreOpen ? ' open' : ''}`,
      moreOpen ? '收起分项' : '更多指标',
      moreOpen ? '收起分项指标' : '展开 Token 分项与请求数',
      () => {
        moreOpen = !moreOpen
        paint()
      },
      { icon: moreOpen ? 'chevron-up' : 'chevron-down' },
    )
    moreToggle.setAttribute('aria-expanded', String(moreOpen))

    const children: HTMLElement[] = [primaryRow]
    if (moreOpen) {
      const subRow = el(
        'div',
        'ud-sub-grid',
        subItem('总请求数', hero.requests > 0 ? formatExactInt(hero.requests) : '—'),
        subItem('新增输入', hero.requests > 0 ? formatTokensCompact(hero.inputTokens) : '—', hero.requests > 0 ? formatExactInt(hero.inputTokens) : undefined),
        subItem(
          '缓存写入',
          hero.cacheCreationTokens === undefined ? '—' : formatTokensCompact(hero.cacheCreationTokens),
          hero.cacheCreationTokens === undefined ? '当前数据未上报缓存写入' : formatExactInt(hero.cacheCreationTokens),
        ),
        subItem('缓存命中', hero.requests > 0 ? formatTokensCompact(hero.cacheReadTokens) : '—', hero.requests > 0 ? formatExactInt(hero.cacheReadTokens) : undefined),
        subItem('输出 Token', hero.requests > 0 ? formatTokensCompact(hero.outputTokens) : '—', hero.requests > 0 ? formatExactInt(hero.outputTokens) : undefined),
      )
      children.push(subRow)
    }
    children.push(el('div', 'ud-more-bar', moreToggle))
    return el('section', 'ud-card ud-hero-card', ...children)
  }

  function buildTrendChart(vm: UsageDashboardViewModel): HTMLElement {
    const { trend } = vm
    const metricLabel = query.metric === 'cost' ? '成本趋势' : query.metric === 'tokens' ? 'Token 趋势' : '缓存命中率趋势'
    const granularityLabel = trend.granularity === 'hour' ? '按小时' : trend.granularity === 'week' ? '按周' : '按天'
    const head = el(
      'div',
      'ud-section-head',
      el('span', 'ud-section-title', metricLabel),
      el('span', 'ud-section-meta', granularityLabel),
    )

    const wrap = el('div', 'ud-chart-wrap')
    const tip = el('div', 'ud-float-tip')
    tip.setAttribute('role', 'tooltip')

    const hasAnyValue = trend.points.some((p) => p.value !== null && p.value > 0)
    if (!hasAnyValue) {
      wrap.appendChild(el('div', 'ud-empty-chart', '该时间范围内暂无用量数据'))
      return el('section', 'ud-card ud-chart-card', head, wrap)
    }

    const width = 720
    const height = 160
    const padLeft = 52
    const padRight = 10
    const padTop = 12
    const padBottom = 24
    const plotW = width - padLeft - padRight
    const plotH = height - padTop - padBottom

    const svg = svgEl('svg', {
      class: 'ud-trend-svg',
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `${metricLabel}（${granularityLabel}）`,
    })

    // Grid lines + Y-axis labels
    const midY = padTop + plotH / 2
    for (const y of [padTop, midY, padTop + plotH]) {
      svg.appendChild(svgEl('line', {
        class: 'ud-grid-line',
        x1: padLeft,
        y1: y,
        x2: width - padRight,
        y2: y,
      }))
    }
    const yTop = svgEl('text', { class: 'ud-axis-text', x: padLeft - 6, y: padTop + 4, 'text-anchor': 'end' })
    yTop.textContent = trend.yAxisTopLabel
    const yBot = svgEl('text', { class: 'ud-axis-text', x: padLeft - 6, y: padTop + plotH + 3, 'text-anchor': 'end' })
    yBot.textContent = trend.yAxisBottomLabel
    svg.appendChild(yTop)
    svg.appendChild(yBot)

    const count = trend.points.length
    const slotW = plotW / Math.max(1, count)
    const barW = Math.max(2, Math.min(26, slotW * 0.64))
    const labelStride = Math.max(1, Math.ceil(count / 8))

    const showTip = (point: UsageTrendPoint, index: number): void => {
      const currency = query.currency.currency
      replace(
        tip,
        el('div', 'ud-tip-title', point.tooltipLabel),
        el('div', 'ud-tip-row', el('span', undefined, '成本'), el('strong', undefined, formatMoney(point.cost, currency, 'table'))),
        el('div', 'ud-tip-row', el('span', undefined, 'Token'), el('strong', undefined, formatTokensCompact(point.tokens))),
        el('div', 'ud-tip-row', el('span', undefined, '请求数'), el('strong', undefined, formatExactInt(point.requests))),
        el('div', 'ud-tip-row', el('span', undefined, '命中率'), el('strong', undefined, formatHitRate(point.hitRate))),
      )
      const pctX = ((padLeft + (index + 0.5) * slotW) / width) * 100
      tip.style.setProperty('--usage-tip-x', `${Math.max(12, Math.min(88, pctX))}%`)
      tip.classList.add('open')
    }
    const hideTip = (): void => { tip.classList.remove('open') }

    trend.points.forEach((point, i) => {
      const cx = padLeft + (i + 0.5) * slotW
      const barH = Math.max(0, point.ratio * plotH)
      const x = cx - barW / 2
      const y = padTop + plotH - barH

      // Full-height hit area so hovering zero/small bars still shows the bucket tooltip.
      const hit = svgEl('rect', {
        class: 'ud-bar-hit',
        x: padLeft + i * slotW,
        y: padTop,
        width: slotW,
        height: plotH,
      })
      hit.addEventListener('mouseenter', () => showTip(point, i))
      svg.appendChild(hit)

      if (barH > 0) {
        const bar = svgEl('rect', {
          class: 'ud-bar',
          x,
          y,
          width: barW,
          height: barH,
          rx: Math.min(3, barW / 2),
        })
        bar.addEventListener('mouseenter', () => showTip(point, i))
        svg.appendChild(bar)
      }

      if (i % labelStride === 0 || i === count - 1) {
        const tick = svgEl('text', {
          class: 'ud-axis-text',
          x: cx,
          y: height - 6,
          'text-anchor': i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle',
        })
        tick.textContent = point.label
        svg.appendChild(tick)
      }
    })

    svg.addEventListener('mouseleave', hideTip)
    wrap.appendChild(svg)
    wrap.appendChild(tip)
    return el('section', 'ud-card ud-chart-card', head, wrap)
  }

  function buildHeatmap(vm: UsageDashboardViewModel): HTMLElement {
    const { heatmap } = vm
    const legend = el(
      'div',
      'ud-heat-legend',
      '少',
      ...[0, 1, 2, 3, 4].map((lvl) => {
        const sw = el('span', `usage-heat ud-heat-swatch level-${lvl}`)
        sw.setAttribute('aria-hidden', 'true')
        return sw
      }),
      '多',
    )
    const head = el(
      'div',
      'ud-section-head',
      el('span', 'ud-section-title', '用量热力图'),
      el('span', 'ud-section-meta', '近 53 周每日用量'),
      legend,
    )

    const wrap = el('div', 'ud-heat-wrap')
    const tip = el('div', 'ud-float-tip ud-heat-tip')
    tip.setAttribute('role', 'tooltip')

    const showHeatTip = (node: HTMLElement, cell: DashboardHeatCell): void => {
      const currency = query.currency.currency
      replace(
        tip,
        el('div', 'ud-tip-title', cell.day),
        el('div', 'ud-tip-row', el('span', undefined, '成本'), el('strong', undefined, formatMoney(cell.cost, currency, 'table'))),
        el('div', 'ud-tip-row', el('span', undefined, 'Token'), el('strong', undefined, formatTokensCompact(cell.tokens))),
        el('div', 'ud-tip-row', el('span', undefined, '请求数'), el('strong', undefined, formatExactInt(cell.requests))),
        el('div', 'ud-tip-row', el('span', undefined, '命中率'), el('strong', undefined, formatHitRate(cell.hitRate))),
      )
      const hostRect = wrap.getBoundingClientRect()
      const cellRect = node.getBoundingClientRect()
      const relX = hostRect.width > 0 ? ((cellRect.left - hostRect.left + cellRect.width / 2) / hostRect.width) * 100 : 50
      tip.style.setProperty('--usage-tip-x', `${Math.max(12, Math.min(88, relX))}%`)
      tip.classList.add('open')
    }
    const hideHeatTip = (): void => { tip.classList.remove('open') }

    const monthsRow = el('div', 'ud-heat-months', ...heatmap.monthLabels.map((label) =>
      el('span', 'ud-heat-month', label ?? ''),
    ))

    const weekdays = el(
      'div',
      'ud-heat-weekdays',
      el('span', undefined, '一'),
      el('span', undefined, ''),
      el('span', undefined, '三'),
      el('span', undefined, ''),
      el('span', undefined, '五'),
      el('span', undefined, ''),
      el('span', undefined, '日'),
    )

    const grid = el('div', 'ud-heat-grid', ...heatmap.weeks.map((week) =>
      el('div', 'ud-heat-col', ...week.map((cell) => {
        if (!cell) return el('span', 'usage-heat ud-heat-cell future')
        const node = el('button', `usage-heat ud-heat-cell level-${cell.level}${cell.selected ? ' selected' : ''}`)
        node.type = 'button'
        node.setAttribute('aria-label', `${cell.day}：${formatTokensCompact(cell.tokens)} token`)
        node.setAttribute('aria-pressed', String(cell.selected))
        node.addEventListener('mouseenter', () => showHeatTip(node, cell))
        node.addEventListener('focus', () => showHeatTip(node, cell))
        node.addEventListener('blur', hideHeatTip)
        node.addEventListener('click', () => {
          query = { ...query, selectedDay: query.selectedDay === cell.day ? null : cell.day }
          paint()
        })
        return node
      })),
    ))
    grid.addEventListener('mouseleave', hideHeatTip)

    const matrix = el('div', 'ud-heat-matrix', weekdays, el('div', 'ud-heat-cols-wrap', monthsRow, grid))
    wrap.appendChild(matrix)
    wrap.appendChild(tip)

    const children: HTMLElement[] = [head, wrap]
    if (heatmap.selectedDayDetail) {
      const detail = heatmap.selectedDayDetail
      const clearBtn = button('ud-inline-clear', '收起', '收起单日详情', () => {
        query = { ...query, selectedDay: null }
        paint()
      })
      children.push(
        el(
          'div',
          'ud-day-detail',
          el('strong', 'ud-day-detail-date', detail.day),
          el('span', undefined, `成本 ${detail.costText}`),
          el('span', undefined, `Token ${detail.tokensText}`),
          el('span', undefined, `请求 ${formatExactInt(detail.requests)}`),
          el('span', undefined, `命中率 ${detail.hitRateText}`),
          clearBtn,
        ),
      )
    }
    return el('section', 'ud-card ud-heat-card', ...children)
  }

  function buildSortableTh(label: string, key: StatsSortKey, numeric = true): HTMLTableCellElement {
    const th = el('th', numeric ? 'ud-th num' : 'ud-th')
    th.scope = 'col'
    const active = query.sortKey === key
    if (active) th.setAttribute('aria-sort', query.sortDir === 'asc' ? 'ascending' : 'descending')
    const arrow = active ? (query.sortDir === 'asc' ? ' ↑' : ' ↓') : ''
    const btn = button('ud-sort-btn', `${label}${arrow}`, `按${label}排序`, () => {
      if (query.sortKey === key) {
        query = { ...query, sortDir: query.sortDir === 'asc' ? 'desc' : 'asc' }
      } else {
        query = { ...query, sortKey: key, sortDir: key === 'name' || key === 'firstToken' ? 'asc' : 'desc' }
      }
      paint()
    })
    th.appendChild(btn)
    return th
  }

  function buildGroupTable(rows: readonly UsageGroupRow[], nameHeader: string): HTMLElement {
    const thead = el(
      'thead',
      undefined,
      el(
        'tr',
        undefined,
        buildSortableTh(nameHeader, 'name', false),
        buildSortableTh('请求数', 'requests'),
        buildSortableTh('成本', 'cost'),
        buildSortableTh('Token', 'tokens'),
        buildSortableTh('命中率', 'hitRate'),
        buildSortableTh('TPS（速度）', 'tps'),
        buildSortableTh('首字', 'firstToken'),
      ),
    )

    const tbody = el('tbody')
    if (rows.length === 0) {
      const td = el('td', 'ud-td-empty', '暂无统计数据')
      td.colSpan = 7
      tbody.appendChild(el('tr', undefined, td))
    } else {
      for (const row of rows) {
        const nameCell = el('td', 'ud-td mono ud-td-name', row.label)
        if (row.rawName && row.rawName !== row.label) nameCell.title = row.rawName
        const costCell = el('td', `ud-td num${row.hasUnpriced && row.cost === 0 ? ' muted' : ' strong'}`, row.costText)
        costCell.title = `单次均价 ${row.avgCostText}${row.hasUnpriced ? '（含未定价请求）' : ''}`
        const tokenCell = el('td', 'ud-td num', row.tokensText)
        tokenCell.title = `${row.tokensExact} token`
        const hitCell = el('td', `ud-td num${row.hitRate === null ? ' muted' : ''}`, row.hitRateText)
        hitCell.title = row.hitRateTitle
        const tpsCell = el('td', `ud-td num${row.tps === null ? ' muted' : ''}`, row.tpsText)
        const ttftCell = el('td', `ud-td num${row.firstTokenMedianMs === null ? ' muted' : ''}`, row.firstTokenText)

        tbody.appendChild(
          el(
            'tr',
            'ud-tr',
            nameCell,
            el('td', 'ud-td num', formatExactInt(row.requests)),
            costCell,
            tokenCell,
            hitCell,
            tpsCell,
            ttftCell,
          ),
        )
      }
    }

    const table = el('table', 'ud-table', thead, tbody)
    table.setAttribute('aria-label', `${nameHeader}统计`)
    return el('div', 'md-table-scroll ud-table-scroll', table)
  }

  function buildLogsTable(vm: UsageDashboardViewModel): HTMLElement {
    const { logs } = vm
    const headers: ReadonlyArray<readonly [string, boolean]> = [
      ['时间', false],
      ['供应商', false],
      ['模型', false],
      ['成本', true],
      ['新增输入', true],
      ['输出', true],
      ['缓存命中', true],
      ['TPS（速度）', true],
      ['首字', true],
    ]
    const thead = el(
      'thead',
      undefined,
      el('tr', undefined, ...headers.map(([label, numeric]) => {
        const th = el('th', numeric ? 'ud-th num' : 'ud-th', label)
        th.scope = 'col'
        return th
      })),
    )

    const tbody = el('tbody')
    if (logs.rows.length === 0) {
      const td = el('td', 'ud-td-empty', '该条件下暂无请求日志（仅保留近 30 天请求明细）')
      td.colSpan = headers.length
      tbody.appendChild(el('tr', undefined, td))
    } else {
      for (const row of logs.rows) {
        const timeCell = el('td', 'ud-td mono muted', row.timeShort)
        timeCell.title = row.timeFull
        const providerCell = el('td', 'ud-td ud-td-provider', row.provider)
        providerCell.title = row.provider
        const modelCell = el('td', 'ud-td mono ud-td-name', row.modelLabel)
        modelCell.title = row.modelRaw
        const costCell = el('td', `ud-td num${row.unpriced ? ' muted' : ' strong'}`, row.costText)
        costCell.title = row.costTitle
        const inputCell = el('td', 'ud-td num', row.inputText)
        inputCell.title = `${formatExactInt(row.inputTokens)} token`
        const outputCell = el('td', 'ud-td num', row.outputText)
        outputCell.title = `${formatExactInt(row.outputTokens)} token`
        const cacheCell = el('td', `ud-td num${row.cacheReadTokens === 0 ? ' muted' : ''}`, row.cacheReadText)
        cacheCell.title = `${formatExactInt(row.cacheReadTokens)} token · ${row.cacheTitle}`
        const tpsCell = el('td', `ud-td num${row.tps === null ? ' muted' : ''}`, row.tpsText)
        if (row.speedTitle) tpsCell.title = row.speedTitle
        const ttftCell = el('td', `ud-td num${row.firstTokenMs === undefined ? ' muted' : ''}`, row.firstTokenText)
        if (row.speedTitle) ttftCell.title = row.speedTitle

        tbody.appendChild(
          el(
            'tr',
            'ud-tr',
            timeCell,
            providerCell,
            modelCell,
            costCell,
            inputCell,
            outputCell,
            cacheCell,
            tpsCell,
            ttftCell,
          ),
        )
      }
    }

    const table = el('table', 'ud-table', thead, tbody)
    table.setAttribute('aria-label', '请求日志')
    const scroller = el('div', 'md-table-scroll ud-table-scroll', table)

    const pageSizeSelect = selectField({
      ariaLabel: '每页条数',
      value: String(logs.pageSize),
      choices: LOG_PAGE_SIZES.map(size => ({ value: String(size), label: size + ' 条/页' })),
      onChange(value) {
        query = { ...query, pageSize: Number(value), page: 0 }
        paint()
      },
    })
    pageSizeSelect.classList.add('ud-select')

    const prevBtn = button('ud-page-btn', '上一页', '上一页', () => {
      if (logs.page > 0) {
        query = { ...query, page: logs.page - 1 }
        paint()
      }
    })
    prevBtn.disabled = logs.page <= 0

    const nextBtn = button('ud-page-btn', '下一页', '下一页', () => {
      if (logs.page + 1 < logs.totalPages) {
        query = { ...query, page: logs.page + 1 }
        paint()
      }
    })
    nextBtn.disabled = logs.page + 1 >= logs.totalPages

    const pager = el(
      'div',
      'ud-pager',
      el('span', 'ud-pager-info', `共 ${formatExactInt(logs.total)} 条 · 第 ${logs.page + 1} / ${logs.totalPages} 页`),
      el('div', 'ud-pager-controls', pageSizeSelect, prevBtn, nextBtn),
    )

    return el('div', 'ud-table-panel', scroller, pager)
  }

  function buildDetailSection(vm: UsageDashboardViewModel): HTMLElement {
    const counts: Record<DashboardQuery['tab'], number> = {
      logs: vm.logs.total,
      models: vm.modelRows.length,
      providers: vm.providerRows.length,
    }
    const tabBar = el('div', 'ud-tabs')
    tabBar.setAttribute('role', 'tablist')
    for (const tab of DASHBOARD_TABS) {
      const selected = query.tab === tab.id
      const btn = button(
        `ud-tab${selected ? ' selected' : ''}`,
        `${tab.label} (${formatExactInt(counts[tab.id])})`,
        tab.label,
        () => {
          if (query.tab === tab.id) return
          query = { ...query, tab: tab.id, page: 0 }
          paint()
        },
      )
      btn.setAttribute('role', 'tab')
      btn.setAttribute('aria-selected', String(selected))
      tabBar.appendChild(btn)
    }

    const panel = query.tab === 'logs'
      ? buildLogsTable(vm)
      : query.tab === 'models'
        ? buildGroupTable(vm.modelRows, '模型')
        : buildGroupTable(vm.providerRows, '供应商')

    return el('section', 'ud-card ud-detail-card', tabBar, panel)
  }

  function paint(): void {
    for (const [id, btn] of rangeButtons) {
      const active = query.range === id
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
    refreshBtn.classList.toggle('spinning', loading)
    refreshBtn.disabled = loading

    if (error && !data) {
      replace(
        body,
        el(
          'div',
          'ud-state',
          el('div', 'ud-state-text', `无法加载用量统计：${error}`),
          button('settings-btn', '重试', '重新加载用量统计', () => { void refresh() }),
        ),
      )
      return
    }

    if (!data) {
      replace(body, el('div', 'ud-state', el('div', 'ud-state-text', '正在统计用量数据…')))
      return
    }

    const vm = computeUsageDashboard(data, query, now())
    selectField({
      ariaLabel: '按供应商筛选', value: query.endpoint,
      choices: filterChoices('全部供应商', vm.endpointOptions),
      onChange(endpoint) {
        query = { ...query, endpoint, model: '', page: 0 }
        paint()
      },
    }, endpointSelect)
    selectField({
      ariaLabel: '按模型筛选', value: query.model,
      choices: filterChoices('全部模型', vm.modelOptions),
      onChange(model) {
        query = { ...query, model, page: 0 }
        paint()
      },
    }, modelSelect)

    replace(
      body,
      buildHero(vm),
      buildTrendChart(vm),
      buildHeatmap(vm),
      buildDetailSection(vm),
    )
  }

  async function refresh(): Promise<void> {
    void pricing.refresh()
    return reloadDashboard()
  }

  async function reloadDashboard(): Promise<void> {
    const seq = ++loadSeq
    loading = true
    error = undefined
    paint()
    try {
      const next = await loadDashboard()
      if (seq !== loadSeq) return
      data = next
      loading = false
      paint()
    } catch (err) {
      if (seq !== loadSeq) return
      loading = false
      error = err instanceof Error ? err.message : String(err)
      paint()
    }
  }

  paint()

  return {
    element,
    enter() {
      query = createDefaultDashboardQuery(query.currency)
      moreOpen = false
      return refresh()
    },
    refresh,
    setData(next) {
      data = next
      loading = false
      error = undefined
      paint()
    },
  }
}
