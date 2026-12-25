import type { Strings } from './i18n'
import { normalizeRelayOrigin, saveRelayOrigin } from './relay-config'
import type { AsyncStore } from './store'

export function bindRelayForm(doc: Pick<Document, 'getElementById'>, store: AsyncStore, current: string | null, reload: () => void, strings: () => Strings): () => void {
  const form = doc.getElementById('relay-form') as HTMLFormElement | null
  const input = doc.getElementById('relay-origin') as HTMLInputElement | null
  const status = doc.getElementById('relay-status')
  if (!form || !input || !status) return () => {}
  let shown: keyof Strings['form'] = current ? 'saved' : 'notSet'
  const show = (key: keyof Strings['form']) => {
    shown = key
    status.textContent = strings().form[key]
  }
  input.value = current ?? ''
  show(shown)
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const origin = normalizeRelayOrigin(input.value)
    if (!origin) return show('invalid')
    if (origin === current) {
      input.value = origin
      return show('saved')
    }
    show('saving')
    saveRelayOrigin(store, origin).then(reload, () => show('failed'))
  })
  return () => show(shown)
}
