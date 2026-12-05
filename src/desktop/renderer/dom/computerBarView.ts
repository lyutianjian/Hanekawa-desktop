import type { computerBarView } from '../model/computerBar.js'
import { el, replace, show } from './dom.js'
import { button } from './controls.js'

export function createComputerBarView(container: HTMLElement, release: (id: string) => void) {
  let previous: string | undefined
  return (rows: ReturnType<typeof computerBarView>) => {
    const signature = JSON.stringify(rows)
    if (signature === previous) return
    previous = signature
    show(container, rows.length > 0)
    replace(container, ...rows.map(row => el('div', 'computer-binding',
      el('span', '', row.label), button('computer-release', '释放控制', '释放此应用的桌面控制', () => {
        if (!row.pending) release(row.appId)
      }, { enabled: !row.pending }))))
  }
}
