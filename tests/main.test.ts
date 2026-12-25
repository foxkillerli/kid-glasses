import { afterEach, describe, expect, it, vi } from 'vitest'
import { STORE_KEYS } from '../src/lib/relay-config'
import { Page, fakeBridge, settle } from './app-harness'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('@evenrealities/even_hub_sdk')
  vi.resetModules()
})

async function load(o: { localStorage: unknown; els?: boolean; origin?: string }) {
  vi.resetModules()
  const { bridge } = fakeBridge({ getLocalStorage: async (k: string) => (k === STORE_KEYS.origin ? (o.origin ?? '') : ''), setLocalStorage: async () => true })
  vi.doMock('@evenrealities/even_hub_sdk', async real => ({ ...(await real<object>()), waitForEvenAppBridge: async () => bridge }))
  let submit = (_e: { preventDefault(): void }) => {}
  const els: Record<string, { textContent: string; value: string; addEventListener: unknown }> = {}
  if (o.els !== false) for (const id of ['mirror', 'extra', 'relay-form', 'relay-origin', 'relay-status', 'relay-save']) els[id] = { textContent: '', value: '', addEventListener: (_t: string, fn: typeof submit) => (submit = fn) }
  const reload = vi.fn()
  vi.stubGlobal('window', Object.assign(new Page(), { localStorage: o.localStorage, location: { reload } }))
  vi.stubGlobal('navigator', { language: 'zh-CN' })
  vi.stubGlobal('document', Object.assign(new Page(), { documentElement: { lang: '' }, getElementById: (id: string) => els[id] ?? null }))
  await import('../src/main')
  await settle()
  return { els, reload, save: () => submit({ preventDefault() {} }) }
}

describe('phone page entry', () => {
  it('mirrors the lens, shows diagnostics, and reloads after a new relay address is saved', async () => {
    const m = new Map<string, string>()
    const h = await load({ localStorage: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) } })
    expect(h.els.mirror.textContent).toContain('── body (576x224) ──\n还没有填写 relay 地址')
    expect(h.els.mirror.textContent).not.toContain('── cap')
    expect(h.els.extra.textContent).toContain('BOOT #1')
    expect(h.els['relay-status'].textContent).toBe('还没有设置')
    const app = (window as unknown as { kg: { screen: object; onEvent(e: unknown): void } }).kg
    app.screen = { kind: 'menu', cursor: 2 }
    app.onEvent({ sysEvent: { eventType: 0 } })
    expect(document.documentElement.lang).toBe('en')
    expect(h.els['relay-status'].textContent).toBe('Not set')
    expect(h.els['relay-save'].textContent).toBe('Save')
    h.els['relay-origin'].value = 'my-relay.me.workers.dev'
    h.save()
    await settle()
    expect(h.reload).toHaveBeenCalledTimes(1)
  })

  it('boots without page elements and without localStorage', async () => {
    const h = await load({ localStorage: undefined, els: false })
    expect((window as unknown as { kg: unknown }).kg).toBeDefined()
    expect(h.reload).not.toHaveBeenCalled()
  })
})
