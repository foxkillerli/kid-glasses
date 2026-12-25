import { afterEach, describe, expect, it, vi } from 'vitest'
import { Conversation } from '../src/lib/conversation'
import { DisplayQueue, normalizeLayout, type Layout, type TextBox } from '../src/lib/display'
import { STRINGS } from '../src/lib/i18n'
import { wrapForLens } from '../src/lib/lens-text'
import { checkFrameSource } from '../src/lib/mic-control'
import { paginateLines } from '../src/lib/paginate'
import { PairingClient, type PairView } from '../src/lib/pairing-client'
import { bindRelayForm } from '../src/lib/relay-form'
import { MemoryKV, RingLog } from '../src/lib/ringlog'
import { BridgeStore, MemoryStore } from '../src/lib/store'
import { STORE_KEYS } from '../src/lib/relay-config'
import { settle } from './app-harness'
import { FakeTimers } from './relay-fakes'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('BridgeStore', () => {
  it('reads and writes through the bridge, and falls back to the page storage for missing keys', async () => {
    const native = new Map<string, string>()
    const page = new MemoryKV()
    page.setItem('old', 'from-page')
    const s = new BridgeStore({ getLocalStorage: async k => native.get(k) ?? '', setLocalStorage: async (k, v) => (native.set(k, v), true) }, page)
    await s.set('a', '1')
    expect(await s.get('a')).toBe('1')
    expect(await s.get('old')).toBe('from-page')
    expect(await s.get('none')).toBeNull()
    await s.remove('a')
    expect(native.get('a')).toBe('')
    expect(await s.get('a')).toBeNull()
  })

  it('a refused write goes to the page storage; a throwing bridge is not used again', async () => {
    const page = new MemoryKV()
    const refuse = new BridgeStore({ getLocalStorage: async () => '', setLocalStorage: async () => false }, page)
    await refuse.set('k', 'v')
    expect(await refuse.get('k')).toBe('v')
    const getLocalStorage = vi.fn(async () => Promise.reject(new Error('gone')))
    const broken = new BridgeStore({ getLocalStorage }, page)
    expect(await broken.get('k')).toBe('v')
    expect(await broken.get('k')).toBe('v')
    expect(getLocalStorage).toHaveBeenCalledTimes(1)
    const brokenSet = new BridgeStore({ setLocalStorage: async () => Promise.reject(new Error('gone')) }, page)
    await brokenSet.set('k', 'v2')
    expect(await brokenSet.get('k')).toBe('v2')
  })

  it('works with no page storage at all', async () => {
    const s = new BridgeStore({}, null)
    await s.set('k', 'v')
    await s.remove('k')
    expect(await s.get('k')).toBeNull()
    expect(await new BridgeStore({ getLocalStorage: async () => '' }, null).get('k')).toBeNull()
  })
})

describe('DisplayQueue edges', () => {
  const box = (id: number, over: Partial<TextBox> = {}): TextBox => ({ id, name: `b${id}`, x: 0, y: 0, w: 10, h: 10, content: 'x', padding: 0, ...over })
  const layout = (key: string, boxes = [box(1, { capture: true }), box(2)]): Layout => ({ key, boxes })

  it('rejects duplicate ids and container names over 16 characters', () => {
    expect(() => normalizeLayout(layout('d', [box(1, { capture: true }), box(1)]))).toThrow(/duplicate ids/)
    expect(() => normalizeLayout(layout('n', [box(1, { capture: true, name: 'n'.repeat(17) })]))).toThrow(/name too long/)
  })

  it('keeps going after a sink rejects or throws, and a failed upgrade can be sent again', async () => {
    const upgrade = vi.fn(async () => true)
    const rebuild = vi.fn(async () => true)
    const q = new DisplayQueue({ rebuild, upgrade })
    q.setText(2, 'too early')
    q.setLayout(layout('a'))
    await settle()
    q.setText(99, 'no such box')
    upgrade.mockRejectedValueOnce(new Error('ble'))
    q.setText(2, 'y')
    await settle()
    expect(q.lastError).toBe('Error: ble')
    expect(q.layout?.boxes[1].content).toBe('x')
    upgrade.mockImplementationOnce(() => {
      throw new Error('sync')
    })
    q.setText(2, 'y')
    await settle()
    expect(q.lastError).toBe('Error: sync')
    q.setText(2, 'y')
    await settle()
    expect(q.layout?.boxes[1].content).toBe('y')
    expect(q.failures).toBe(2)
    rebuild.mockResolvedValueOnce(false)
    q.setLayout(layout('b'))
    await settle()
    expect(q.layout?.key).toBe('a')
  })
})

describe('text and log edges', () => {
  it('a trailing space after a full line adds no empty line; paging handles nothing and refuses 0 lines', () => {
    expect(wrapForLens('x'.repeat(52) + ' ')).toEqual(['x'.repeat(52)])
    expect(paginateLines([], { maxLines: 1, maxBytes: 10 })).toEqual([])
    expect(() => paginateLines(['a'], { maxLines: 0, maxBytes: 10 })).toThrow(/maxLines/)
  })

  it('a frame without raw host data is accepted as unlabelled', () => {
    expect(checkFrameSource('glasses', undefined)).toEqual({ accept: true, hostLabel: 'absent' })
  })

  it('RingLog refuses no capacity, drops a non-list, returns nothing for last(0), and survives a store that is always full', () => {
    const kv = new MemoryKV()
    expect(() => new RingLog(kv, 'k', 0)).toThrow(/capacity/)
    kv.setItem('k', '{"a":1}')
    const log = new RingLog(kv, 'k', 5)
    expect(log.size).toBe(0)
    log.add(1, 1, 'm')
    expect(log.last(0)).toEqual([])
    const full = new RingLog({ getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => {} }, 'k', 5)
    expect(() => full.add(1, 1, 'm')).not.toThrow()
  })

  it('the conversation keeps the newest 40 items and labels quick answers', () => {
    const c = new Conversation({ progressiveReveal: false })
    for (let i = 1; i <= 45; i++) c.upsert([{ seq: i, from: 'fast', text: `n${i}`, at: 1, session: null }], 'live')
    const all = c.pages().flat()
    expect(all).toHaveLength(40)
    expect(all[0]).toBe('快答：n6')
  })
})

describe('relay form and build origin', () => {
  it('does nothing on a page without the form, and says when saving fails', async () => {
    expect(() => bindRelayForm({ getElementById: () => null }, new MemoryStore(), null, () => {}, () => STRINGS.zh)()).not.toThrow()
    let submit = (_e: { preventDefault(): void }) => {}
    const input = { value: 'a.b.workers.dev' }
    const status = { textContent: '' }
    const form = { addEventListener: (_t: string, fn: typeof submit) => (submit = fn) }
    const els: Record<string, unknown> = { 'relay-form': form, 'relay-origin': input, 'relay-status': status }
    const store = { get: async () => null, set: async () => Promise.reject(new Error('full')), remove: async () => {} }
    const reload = vi.fn()
    bindRelayForm({ getElementById: (id: string) => els[id] as HTMLElement }, store, null, reload, () => STRINGS.zh)
    input.value = 'a.b.workers.dev'
    submit({ preventDefault() {} })
    await settle()
    expect(status.textContent).toContain('保存失败')
    expect(reload).not.toHaveBeenCalled()
  })

  it('a custom build has a default origin, also when the store cannot be read', async () => {
    vi.stubEnv('VITE_RELAY_ORIGIN', ' https://relay.example.com/ ')
    vi.resetModules()
    const m = await import('../src/lib/relay-config')
    expect(m.BUILD_RELAY_ORIGIN).toBe('https://relay.example.com')
    expect(await m.loadRelayOrigin({ get: async () => Promise.reject(new Error('x')), set: async () => {}, remove: async () => {} })).toBe('https://relay.example.com')
  })
})

describe('PairingClient edges', () => {
  function setup(respond: (url: string) => Response | Promise<Response>, saved?: string) {
    const timers = new FakeTimers()
    const store = new MemoryStore()
    if (saved !== undefined) store.map.set(STORE_KEYS.pairing, saved)
    const views: PairView[] = []
    const fetch = vi.fn(async (url: string) => respond(url))
    const logs: string[] = []
    const c = new PairingClient({ origin: 'https://r.test', fetch, store, now: () => timers.now, pollMs: 1000, timers, onView: v => views.push(v), onToken: async () => {}, log: m => logs.push(m) })
    return { c, timers, store, views, fetch, logs }
  }

  it.each([
    ['an http error', () => new Response('x', { status: 503 }), 'relay 503'],
    ['a body that is not a pairing', () => new Response('not json'), 'bad-reply'],
    ['a pairing without a code', () => Response.json({ pairId: 'x' }), 'bad-reply'],
  ])('%s on start is shown', async (_n, respond, detail) => {
    const { c } = setup(respond)
    await c.begin()
    expect(c.view).toMatchObject({ phase: 'error', detail })
  })

  it('a second begin while one runs is ignored; a missing expiry defaults to 5 min; poll without a pairing does nothing', async () => {
    const { c, fetch, timers } = setup(() => Response.json({ pairId: 'p', code: '123456' }))
    await c.poll()
    await Promise.all([c.begin(), c.begin()])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(c.view.expiresAt).toBe(timers.now + 300_000)
  })

  it.each([['broken', '{bad'], ['expired', JSON.stringify({ pairId: 'p', code: '1', expiresAt: 1 })]])('a %s saved pairing is replaced by a fresh one', async (_n, saved) => {
    const { c, logs } = setup(() => Response.json({ pairId: 'p2', code: '654321', expiresAt: 9e12 }), saved)
    await c.begin()
    expect(c.view.code).toBe('654321')
    expect(logs).toHaveLength(saved === '{bad' ? 1 : 0)
  })
})
