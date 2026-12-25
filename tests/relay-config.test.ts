import { describe, expect, it, vi } from 'vitest'
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { STORE_KEYS, loadRelayOrigin, normalizeRelayOrigin, relayWsUrl, saveRelayOrigin } from '../src/lib/relay-config'
import { STRINGS } from '../src/lib/i18n'
import { bindRelayForm } from '../src/lib/relay-form'
import { MemoryStore } from '../src/lib/store'

const A = 'https://relay.alice.workers.dev'

describe('relay address', () => {
  it('accepts a bare host or a pasted link and keeps only the https origin', () => {
    for (const s of ['relay.alice.workers.dev', ' HTTPS://Relay.Alice.workers.dev/health ', A + '/', A]) expect(normalizeRelayOrigin(s)).toBe(A)
    expect(relayWsUrl(A)).toBe('wss://relay.alice.workers.dev/device')
  })

  it('rejects what the store build could not reach', () => {
    for (const s of ['', 'http://relay.alice.workers.dev', 'example.com', 'workers.dev', 'a.workers.dev.evil.com', 'evil.com/a.workers.dev', 'https://a.workers.dev@evil.com', 'a.workers.dev:8443'])
      expect(normalizeRelayOrigin(s)).toBeNull()
  })

  it('drops the old relay token, cursor, outbox and pairing when the address changes', async () => {
    const store = new MemoryStore()
    for (const k of [STORE_KEYS.token, STORE_KEYS.lastSeq, STORE_KEYS.outbox, STORE_KEYS.pairing]) store.map.set(k, 'old')
    store.map.set(STORE_KEYS.asrLang, 'zh')
    expect(await loadRelayOrigin(store)).toBeNull()
    await saveRelayOrigin(store, A)
    expect(await loadRelayOrigin(store)).toBe(A)
    expect(Object.fromEntries(store.map)).toEqual({ [STORE_KEYS.asrLang]: 'zh', [STORE_KEYS.origin]: A })
  })
})

describe('relay form', () => {
  const setup = (current: string | null) => {
    let submit: (ev: unknown) => void = () => {}
    const els: Record<string, Record<string, unknown>> = {
      'relay-form': { addEventListener: (_: string, fn: typeof submit) => (submit = fn) },
      'relay-origin': { value: '' },
      'relay-status': { textContent: '' },
    }
    const store = new MemoryStore()
    const reload = vi.fn()
    bindRelayForm({ getElementById: (id: string) => els[id] as unknown as HTMLElement }, store, current, reload, () => STRINGS.zh)
    const save = async (v: string) => {
      els['relay-origin'].value = v
      submit({ preventDefault() {} })
      await new Promise(r => setTimeout(r, 0))
    }
    return { store, reload, save, status: () => String(els['relay-status'].textContent) }
  }

  it('saves a valid address and reloads; explains a bad one; leaves an unchanged one alone', async () => {
    const f = setup(null)
    await f.save('example.com')
    expect(f.status()).toContain('.workers.dev')
    expect(f.reload).not.toHaveBeenCalled()
    await f.save('relay.alice.workers.dev')
    expect(f.store.map.get(STORE_KEYS.origin)).toBe(A)
    expect(f.reload).toHaveBeenCalledOnce()

    const g = setup(A)
    g.store.map.set(STORE_KEYS.token, 'keep')
    await g.save(A)
    expect(g.reload).not.toHaveBeenCalled()
    expect(g.store.map.get(STORE_KEYS.token)).toBe('keep')
  })
})

describe('first launch without a relay address', () => {
  it('shows setup steps on the lens and contacts nothing', async () => {
    const g = globalThis as Record<string, unknown>
    g.window = globalThis
    ;(globalThis as unknown as { addEventListener: unknown }).addEventListener = () => {}
    g.document = { visibilityState: 'visible', addEventListener() {} }
    const { App } = await import('../src/app')
    const bridge = {
      createStartUpPageContainer: vi.fn(async () => 0),
      rebuildPageContainer: vi.fn(async () => true),
      textContainerUpgrade: vi.fn(async () => true),
      onEvenHubEvent: vi.fn(),
      onLaunchSource: vi.fn(),
      onDeviceStatusChanged: vi.fn(),
      getDeviceInfo: vi.fn(async () => null),
      audioControl: vi.fn(async () => true),
    } as unknown as EvenAppBridge
    const ws = vi.fn()
    const fetchFn = vi.fn()
    const app = new App(bridge, { render() {} }, null, { uiLang: 'zh', store: new MemoryStore(), ws, fetch: fetchFn })
    await app.start()
    const a = app as unknown as { bodyText(): string; onEvent(e: unknown): void }
    expect(a.bodyText()).toContain('还没有填写 relay 地址')
    a.onEvent({ sysEvent: { eventType: 0 } })
    a.onEvent({ sysEvent: { eventType: 9 } })
    await new Promise(r => setTimeout(r, 20))
    expect(ws).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(bridge.audioControl).not.toHaveBeenCalled()
  })
})
