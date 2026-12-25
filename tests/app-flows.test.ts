import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryKV } from '../src/lib/ringlog'
import { STORE_KEYS } from '../src/lib/relay-config'
import { MemoryStore } from '../src/lib/store'
import { bootApp, settle } from './app-harness'
import { FakeWs } from './relay-fakes'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const kid = (seq: number, text: string) => ({ t: 'msg', seq, from: 'kid', text, at: 1, session: null })

describe('App voice failures', () => {
  it('a mic that refuses or throws cancels the turn and says so', async () => {
    for (const audioControl of [vi.fn(async (open: boolean) => !open), vi.fn(async () => Promise.reject(new Error('no mic')))]) {
      const h = await bootApp({ bridge: { audioControl } })
      await h.gesture('longStart')
      expect(h.a.hintText()).toBe('!! 眼镜麦克风没打开')
      expect(h.ws().types()).toContain('audio.cancel')
      expect(h.a.voice.active).toBe(false)
    }
  })

  it('a mic that opens late for a turn that already ended does not cancel anything', async () => {
    let answer = (_v: unknown) => {}
    const audioControl = vi.fn((open: boolean) => (open ? new Promise(r => (answer = r)) : Promise.resolve(true)))
    const h = await bootApp({ bridge: { audioControl } })
    await h.gesture('longStart')
    h.audio()
    await h.gesture('longEnd')
    answer(false)
    await settle()
    expect(h.ws().types()).not.toContain('audio.cancel')
  })

  it('no audio at all is reported after release', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    await h.gesture('longEnd')
    expect(h.a.hintText()).toBe('!! 没收到眼镜的声音，这句没发出去')
  })

  it('a dropped connection ends an active turn and a tailing turn', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.ws().drop()
    await settle()
    expect(h.a.voice.active).toBe(false)
    expect(h.a.flash?.text).toBe('连接断了，这句没发出去')

    const t = await bootApp({ app: { voiceTailMs: 200 } })
    await t.gesture('longStart')
    t.audio()
    await t.gesture('longEnd')
    expect(t.a.voice.tailing).toBe(true)
    await t.gesture('click')
    await t.gesture('longStart')
    expect(t.ws().types().filter(x => x === 'audio.start')).toHaveLength(1)
    t.ws().drop()
    await new Promise(r => setTimeout(r, 250))
    expect(t.a.voice.tailing).toBe(false)
    expect(t.a.flash?.text).toBe('连接断了，这句没发出去')
    expect(t.ws().types()).not.toContain('audio.stop')
  })

  it('a socket that refuses a frame ends the turn; frames that fail while tailing are only dropped', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.ws().readyState = 2
    h.audio()
    await settle()
    expect(h.a.flash?.text).toBe('连接断了，这句没发出去')

    const t = await bootApp({ app: { voiceTailMs: 200 } })
    await t.gesture('longStart')
    t.audio()
    await t.gesture('longEnd')
    t.ws().readyState = 2
    t.audio()
    expect(t.a.voice.frames).toBe(1)
    expect(t.a.flash).toBeNull()
  })

  it('talking and new sessions are refused while offline or when the socket is closing', async () => {
    const h = await bootApp({ online: false })
    await h.gesture('longStart')
    expect(h.a.hintText()).toBe('!! 现在连接中，不能说话')
    h.a.screen = { kind: 'menu', cursor: 2 }
    await h.gesture('click')
    expect(h.a.hintText()).toBe('!! 现在连接中，等连上再开新对话')
    await h.online()
    h.ws().readyState = 2
    await h.gesture('longStart')
    expect(h.a.hintText()).toBe('!! 连不上 relay，不能说话')
    h.a.screen = { kind: 'menu', cursor: 2 }
    await h.gesture('click')
    expect(h.a.hintText()).toBe('!! 没发出去，等连上再开新对话')
    h.ws().drop()
    expect(h.a.statusLine()).toMatch(/^KK · 离线·\d+秒后重连 · \d\d:\d\d$/)
  })

  it('60 s of talking is sent automatically', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.audio()
    h.a.onVoiceTick()
    expect(h.a.statusLine()).toContain('● 录音 0s')
    h.a.voice.startedAt -= 60_001
    h.a.onVoiceTick()
    await settle()
    expect(h.a.hintText()).toBe('!! 说满 60 秒，已自动发送')
    expect(h.ws().types()).toContain('audio.stop')
    await h.gesture('longEnd')
    expect(h.ws().types().filter(x => x === 'audio.stop')).toHaveLength(1)
  })

  it('a tap right after a long-press release does not start a new turn, and a long-press during a tap turn changes nothing', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.audio()
    await h.gesture('longEnd')
    await h.gesture('click')
    expect(h.ws().types().filter(x => x === 'audio.start')).toHaveLength(1)
    const t = await bootApp()
    await t.gesture('click')
    await t.gesture('longStart')
    await t.gesture('longEnd')
    expect(t.a.voice.active).toBe(true)
    expect(t.ws().types().filter(x => x === 'audio.start')).toHaveLength(1)
  })

  it('leaving to the menu or exiting cancels the turn; coming back re-arms the mic', async () => {
    const h = await bootApp()
    await h.gesture('fgEnter')
    await h.gesture('longStart')
    await h.gesture('fgEnter')
    expect(h.bridge.audioControl.mock.calls.filter(c => c[0])).toHaveLength(2)
    await h.gesture('double')
    expect(h.a.screen.kind).toBe('menu')
    expect(h.ws().types()).toContain('audio.cancel')
    for (const g of ['abnormalExit', 'systemExit'] as const) {
      const e = await bootApp()
      await e.gesture('longStart')
      await e.gesture(g)
      expect(e.a.voice.active).toBe(false)
      await e.gesture(g)
      expect(e.ws().types().filter(x => x === 'audio.cancel')).toHaveLength(1)
    }
  })

  it('a mic close that throws still sends the turn', async () => {
    const audioControl = vi.fn(async (open: boolean) => {
      if (!open) throw new Error('close failed')
      return true
    })
    const h = await bootApp({ bridge: { audioControl } })
    await h.gesture('longStart')
    h.audio()
    await h.gesture('longEnd')
    expect(h.ws().types()).toContain('audio.stop')
  })

  it('a relay error for the turn that is waiting clears its live line; an unknown code is shown as is', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.audio()
    await h.gesture('longEnd')
    const cid = h.a.voice.cid
    h.ws().frame({ t: 'asr.partial', text: '半句', cid })
    expect(h.a.bodyText()).toContain('你说：半句')
    h.ws().frame({ t: 'error', code: 'brand-new', message: 'x', cid })
    expect(h.a.bodyText()).not.toContain('你说：')
    expect(h.a.hintText()).toBe('!! 出错了：brand-new')
  })

  it('an empty final clears the live line', async () => {
    const h = await bootApp()
    await h.gesture('longStart')
    h.audio()
    const cid = h.a.voice.cid
    h.ws().frame({ t: 'asr.partial', text: '嗯', cid })
    await h.gesture('longEnd')
    h.ws().frame({ t: 'asr.final', text: '', cid })
    expect(h.a.bodyText()).not.toContain('你说：')
  })
})

describe('App screens and gestures', () => {
  it('menu moves both ways, opens KK, and a double tap exits', async () => {
    const h = await bootApp()
    await h.gesture('double')
    await h.gesture('up')
    expect(h.a.bodyText()).toContain('> 3. 新对话')
    await h.gesture('down')
    expect(h.a.bodyText()).toContain('> 1. KK')
    await h.gesture('longStart')
    expect(h.a.screen.kind).toBe('menu')
    expect(h.a.statusLine()).toMatch(/^Grok Connector · Menu · /)
    await h.gesture('click')
    expect(h.a.screen.kind).toBe('kid')
    await h.gesture('double')
    await h.gesture('double')
    expect(h.bridge.shutDownPageContainer).toHaveBeenCalledWith(1)
  })

  it('a KK reply on the menu opens the conversation; swipes finish the reveal; the reveal advances with time', async () => {
    const h = await bootApp()
    await h.gesture('double')
    h.ws().frame(kid(1, '回复'.repeat(300)))
    expect(h.a.screen.kind).toBe('kid')
    h.a.onVoiceTick()
    expect(h.a.conv.revealing).toBe(true)
    await h.gesture('double')
    h.a.onVoiceTick()
    await h.gesture('double')
    h.a.screen = { kind: 'kid' }
    await h.gesture('down')
    expect(h.a.conv.revealing).toBe(false)
    h.ws().frame(kid(2, '第二'.repeat(300)))
    await h.gesture('up')
    expect(h.a.conv.revealing).toBe(false)
    h.a.onVoiceTick()
  })

  it('without a relay address the lens shows setup and ignores talk gestures', async () => {
    const h = await bootApp({ app: { relayOrigin: null } })
    expect(h.sockets).toHaveLength(0)
    expect(h.a.bodyText()).toContain('还没有填写 relay 地址')
    expect(h.a.hintText()).toContain('在手机上设置')
    expect(h.a.statusLine()).toContain('未设置')
    await h.gesture('longStart')
    expect(h.bridge.audioControl).not.toHaveBeenCalled()
  })

  it('odd host events are logged or ignored, never acted on', async () => {
    const h = await bootApp()
    h.a.onEvent({ menuItemClickEvent: { id: 1 } })
    h.a.onEvent({ sysEvent: { eventType: 99 }, jsonData: { x: 1 } })
    h.a.onEvent({})
    h.a.onEvent({ audioEvent: {} })
    h.audio()
    await h.gesture('imu')
    h.a.onEvent({ sysEvent: { eventType: 5, eventSource: 2 } })
    expect(h.notes()).toEqual(expect.arrayContaining([expect.stringContaining('menuItemClick'), 'unclassified event {"x":1}', 'unclassified event {}', 'event fgExit(sys src2)']))
    expect(h.a.voice.frames).toBe(0)
  })
})

describe('App pairing screens', () => {
  it('a reply missed while offline is shown whole at once, not letter by letter', async () => {
    const h = await bootApp({ online: false })
    h.ws().open()
    h.ws().frame({ t: 'auth.ok' })
    h.ws().frame(kid(1, '离线时错过的回复'))
    h.ws().frame({ t: 'replay.done', upTo: 1 })
    expect(h.a.conv.revealing).toBe(false)
    expect(h.a.bodyText()).toBe('KK：离线时错过的回复')
  })

  it('a damaged saved pairing is dropped and logged', async () => {
    const store = new MemoryStore()
    store.map.set(STORE_KEYS.pairing, '{bad')
    const h = await bootApp({ app: { store } })
    expect(h.notes()).toContain('pairing: stale saved state dropped')
  })

  const pairApp = (fetch: (url: string) => Promise<Response>) => bootApp({ token: null, app: { fetch } })

  it('shows expiry, and a tap gets a new code; other gestures do nothing', async () => {
    let n = 0
    const h = await pairApp(async url => {
      if (url.endsWith('/pair/start')) return Response.json({ pairId: 'f'.repeat(32), code: `11111${++n}`, expiresAt: Date.now() + 300_000 })
      return Response.json({ status: 'expired' })
    })
    expect(h.a.bodyText()).toContain('配对码：111111')
    expect(h.a.statusLine()).toContain('未配对')
    await h.gesture('click')
    expect(n).toBe(1)
    await h.a.pairing.poll()
    expect(h.a.bodyText()).toContain('配对码已过期')
    await h.gesture('longStart')
    await h.gesture('click')
    expect(h.a.bodyText()).toContain('配对码：111112')
  })

  it('shows start errors with a retry, poll trouble next to the code, and success', async () => {
    let mode: 'down' | 'ok' | 'paired' = 'down'
    const h = await pairApp(async url => {
      if (mode === 'down') throw new Error('network')
      if (url.endsWith('/pair/start')) return Response.json({ pairId: 'f'.repeat(32), code: '222222', expiresAt: Date.now() + 300_000 })
      return Response.json(mode === 'paired' ? { status: 'paired', token: 'kgd_new' } : { status: 'pending' })
    })
    expect(h.a.bodyText()).toContain('拿不到配对码：\n网络不通')
    mode = 'ok'
    await h.gesture('click')
    expect(h.a.bodyText()).toContain('222222')
    mode = 'down'
    await h.a.pairing.poll()
    expect(h.a.bodyText()).toContain('网络不通，正在重试')
    mode = 'paired'
    await h.a.pairing.poll()
    expect(h.store.map.get(STORE_KEYS.token)).toBe('kgd_new')
    h.ws().open()
    h.ws().frame({ t: 'error', code: 'unauthorized', message: '' })
    await settle()
    expect(h.store.map.has(STORE_KEYS.token)).toBe(false)
    expect(h.a.bodyText()).toContain('222222')
  })
})

describe('App lifecycle and diagnostics', () => {
  it('page and device events are logged, and coming back nudges the relay', async () => {
    const h = await bootApp({ bridge: { getDeviceInfo: vi.fn(async () => ({ model: 'G2', status: { connectType: 'connected', isWearing: true, batteryLevel: 80, isCharging: false, isInCase: false } })) } })
    const pings = () => h.ws().types().filter(t => t === 'ping').length
    h.doc.emit('visibilitychange')
    expect(pings()).toBe(1)
    h.doc.visibilityState = 'hidden'
    h.doc.emit('visibilitychange')
    expect(pings()).toBe(1)
    h.win.emit('pagehide', { persisted: true })
    h.win.emit('pageshow', { persisted: true })
    h.win.emit('online')
    expect(pings()).toBe(3)
    for (const e of ['freeze', 'resume']) h.doc.emit(e)
    for (const e of ['offline', 'focus', 'blur']) h.win.emit(e)
    h.handlers.launch?.('menu')
    h.handlers.status?.({ connectType: 'connected', isWearing: true, batteryLevel: 80, isCharging: false, isInCase: false })
    h.handlers.status?.({ connectType: 'connected', isWearing: false, batteryLevel: 79, isCharging: false, isInCase: false })
    h.handlers.event?.({ sysEvent: { eventType: 5 } })
    expect(h.notes()).toEqual(
      expect.arrayContaining(['visibility=hidden', 'pagehide persisted=true', 'pageshow persisted=true', 'online', 'freeze', 'resume', 'offline', 'window focus', 'window blur', 'launchSource=menu', 'device conn=connected wear=false bat=79 chg=false case=false']),
    )
    expect(h.notes().filter(m => m.startsWith('device'))).toHaveLength(2)
  })

  it('a host without the optional hooks still boots', async () => {
    const boom = () => {
      throw new Error('missing')
    }
    const h = await bootApp({ bridge: { onLaunchSource: boom, onDeviceStatusChanged: boom, getDeviceInfo: async () => Promise.reject(new Error('gone')) } })
    expect(h.notes()).toEqual(expect.arrayContaining(['onLaunchSource failed Error: missing', 'onDeviceStatusChanged failed Error: missing', 'getDeviceInfo failed Error: gone']))
    expect(h.a.statusLine()).toContain('在线')
  })

  it('a failed create falls back to rebuild, and a failed rebuild is retried on the next render', async () => {
    const rebuildPageContainer = vi.fn(async () => true)
    const h = await bootApp({ bridge: { createStartUpPageContainer: vi.fn(async () => 1), rebuildPageContainer } })
    expect(rebuildPageContainer).toHaveBeenCalledTimes(1)
    rebuildPageContainer.mockResolvedValueOnce(false)
    await h.gesture('double')
    expect(h.notes()).toContain('rebuildPageContainer(menu) -> false')
    expect(h.notes()).toContain('rebuild menu failed (false), will retry')
    const before = rebuildPageContainer.mock.calls.length
    h.a.onHeartbeat()
    await settle()
    expect(rebuildPageContainer.mock.calls.length).toBe(before + 1)
  })

  it('a rebuild that fails after the screen moved on does not disturb the new screen', async () => {
    let fail = (_e: Error) => {}
    const rebuildPageContainer = vi.fn((): Promise<boolean> => Promise.resolve(true))
    const h = await bootApp({ bridge: { rebuildPageContainer } })
    rebuildPageContainer.mockImplementationOnce(() => new Promise((_r, reject) => (fail = reject)))
    await h.gesture('double')
    await h.gesture('click')
    fail(new Error('boom'))
    await settle()
    expect(h.notes()).toContain('rebuild menu failed (Error: boom), will retry')
    expect(h.a.screen.kind).toBe('kid')
  })

  it('the heartbeat is saved, reports gaps, and the next boot knows about the last one', async () => {
    const kv = new MemoryKV()
    const h = await bootApp({ kv })
    h.a.hb = { ...h.a.hb, ticks: 29 }
    h.a.onHeartbeat()
    h.a.hb = { ...h.a.hb, lastTickAt: Date.now() - 10_000 }
    h.a.onHeartbeat()
    expect(h.notes().some(m => m.startsWith('tick 30 exp'))).toBe(true)
    expect(h.notes().some(m => /^tick gap 10\.\ds at tick 31$/.test(m))).toBe(true)
    const again = await bootApp({ kv })
    expect(again.notes().some(m => m.startsWith('BOOT #2 prevBoot#1 lastTick 0s ago'))).toBe(true)
    kv.setItem('kg.hb', '{broken')
    expect((await bootApp({ kv })).notes().some(m => /^BOOT #3 vis=/.test(m))).toBe(true)
  })

  it('the 1 s and 250 ms timers and the default clock wiring run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const h = await bootApp()
    vi.advanceTimersByTime(1000)
    expect(h.a.hb.ticks).toBe(1)
  })

  it('relay notices are logged: posted, dup and webhook results', async () => {
    const h = await bootApp()
    h.ws().frame({ t: 'posted', seq: 1, text: 'a' })
    h.ws().frame({ t: 'posted', seq: 1, text: 'a', cid: 'cid-00000001', dup: true })
    h.ws().frame({ t: 'kid-webhook', seq: 1, result: 'ok', status: 200 })
    h.ws().frame({ t: 'kid-webhook', seq: 1, result: 'skipped', status: null })
    h.ws().frame({ t: 'kid-webhook', seq: 1, result: 'failed', status: 502 })
    const n = h.notes()
    expect(n).toEqual(expect.arrayContaining(['posted seq=1', 'posted seq=1 cid dup', 'kid webhook skipped', 'kid webhook failed 502']))
    expect(n).not.toContain('kid webhook ok 200')
  })

  it('a failing store does not stop boot or the language switch', async () => {
    const store = { get: async (k: string) => (k === STORE_KEYS.token ? 'kgd_x' : k === STORE_KEYS.asrLang ? Promise.reject(new Error('x')) : null), set: async () => Promise.reject(new Error('full')), remove: async () => {} }
    const h = await bootApp({ app: { store } })
    h.a.screen = { kind: 'menu', cursor: 1 }
    await h.gesture('click')
    expect(h.a.bodyText()).toContain('语言：中文')
    expect(h.notes()).toContain('asr lang save failed')
  })

  it('by default it uses the browser WebSocket, fetch, bridge storage and crypto', async () => {
    const made: FakeWs[] = []
    vi.stubGlobal('WebSocket', class extends FakeWs {
      constructor(u: string, p: string[]) {
        super(u, p)
        made.push(this)
      }
    })
    const fetchFn = vi.fn(async () => Response.json({ pairId: 'f'.repeat(32), code: '444444', expiresAt: 0 }))
    vi.stubGlobal('fetch', fetchFn)
    const saved = new Map<string, string>()
    const storage = { getLocalStorage: async (k: string) => saved.get(k) ?? '', setLocalStorage: async (k: string, v: string) => (saved.set(k, v), true) }
    const h = await bootApp({ bridge: storage, app: { ws: undefined, fetch: undefined, store: undefined } })
    expect(fetchFn).toHaveBeenCalled()
    expect(h.a.bodyText()).toContain('444444')
    saved.set(STORE_KEYS.token, 'kgd_x')
    await bootApp({ bridge: storage, app: { ws: undefined, store: undefined } })
    expect(made).toHaveLength(1)
  })

  it.each([
    ['getRandomValues only', { getRandomValues: (a: Uint8Array) => a.fill(7) }, /^(07){16}$/],
    ['no crypto', undefined, /^[0-9a-f]{32}$/],
  ])('turn ids work with %s', async (_n, crypto, re) => {
    vi.stubGlobal('crypto', crypto)
    const h = await bootApp()
    await h.gesture('longStart')
    expect(h.a.voice.cid).toMatch(re)
  })
})
