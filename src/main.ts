import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { App, type Mirror } from './app'
import type { Layout } from './lib/display'
import type { KV } from './lib/ringlog'
import { loadRelayOrigin } from './lib/relay-config'
import { bindRelayForm } from './lib/relay-form'
import { BridgeStore } from './lib/store'

function pickStorage(): KV | null {
  try {
    const probe = '__kg_probe__'
    window.localStorage.setItem(probe, '1')
    window.localStorage.removeItem(probe)
    return window.localStorage
  } catch {
    return null
  }
}

const mirrorEl = document.getElementById('mirror')
const extraEl = document.getElementById('extra')

const mirror: Mirror = {
  render(layout: Layout | null, extra: string) {
    if (mirrorEl && layout) {
      mirrorEl.textContent = layout.boxes
        .filter(b => b.name !== 'cap')
        .map(b => `── ${b.name} (${b.w}x${b.h}) ──\n${b.content}`)
        .join('\n')
    }
    if (extraEl) extraEl.textContent = extra
  },
}

const bridge = await waitForEvenAppBridge()
const storage = pickStorage()
const store = new BridgeStore(bridge, storage)
const relayOrigin = await loadRelayOrigin(store)
bindRelayForm(document, store, relayOrigin, () => window.location.reload())
const app = new App(bridge, mirror, storage, { store, relayOrigin })
;(window as unknown as { kg: App }).kg = app
await app.start()
console.log('[kg] APP_READY')
