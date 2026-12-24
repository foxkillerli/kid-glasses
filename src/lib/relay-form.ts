import { normalizeRelayOrigin, saveRelayOrigin } from './relay-config'
import type { AsyncStore } from './store'

/** Wires the phone page's relay form. A changed address reloads the page, which starts the app on the new relay. */
export function bindRelayForm(doc: Pick<Document, 'getElementById'>, store: AsyncStore, current: string | null, reload: () => void): void {
  const form = doc.getElementById('relay-form') as HTMLFormElement | null
  const input = doc.getElementById('relay-origin') as HTMLInputElement | null
  const status = doc.getElementById('relay-status')
  if (!form || !input || !status) return
  input.value = current ?? ''
  status.textContent = current ? '已保存 Saved' : '还没有设置 Not set'
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const origin = normalizeRelayOrigin(input.value)
    if (!origin) {
      status.textContent = '地址不对，要以 .workers.dev 结尾 The address must end in .workers.dev'
      return
    }
    if (origin === current) {
      input.value = origin
      status.textContent = '已保存 Saved'
      return
    }
    status.textContent = '正在保存 Saving'
    saveRelayOrigin(store, origin).then(reload, () => {
      status.textContent = '保存失败，请重试 Could not save, try again'
    })
  })
}
