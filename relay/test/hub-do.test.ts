import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/env'
import { RelayHub } from '../src/hub'
import worker from '../src/index'
import { slackSignature } from '../src/slack-verify'
import { FakeAsr, FakeDevice, FakeStorage, flush } from './fakes'

const DEVICE = 'd'.repeat(40)
const KID = 'D0123ABCDEF'

class ServerSocket extends FakeDevice {
  readyState = 1
}

class UpgradeResponse extends Response {
  readonly upgrade: { status: number; headers: Headers } | null
  constructor(body?: BodyInit | null, init: ResponseInit = {}) {
    super(body, init.status === 101 ? { headers: init.headers } : init)
    this.upgrade = init.status === 101 ? { status: 101, headers: new Headers(init.headers) } : null
  }
}

function boot(over: Partial<Env> = {}) {
  const kv = new FakeStorage()
  let alarm: number | null = null
  const sockets: ServerSocket[] = []
  const storage = {
    get: (k: string) => kv.get(k),
    put: (k: string | Record<string, unknown>, v?: unknown) => (typeof k === 'string' ? kv.put(k, v) : kv.putAll(k)),
    delete: (k: string) => kv.delete(k),
    list: (o: object) => kv.list(o),
    getAlarm: async () => alarm,
    setAlarm: vi.fn(async (at: number) => void (alarm = at)),
  }
  const env = { SLACK_USER_TOKEN: ['xoxp', 'x'].join('-'), KID_DM_CHANNEL_ID: KID, DEVICE_TOKEN: DEVICE, DEEPGRAM_API_KEY: 'dg', SLACK_SIGNING_SECRET: 'sig', KID_WEBHOOK_URL: 'https://hook.test', KID_WEBHOOK_SECRET: 's', ...over } as Env
  const state = { storage, acceptWebSocket: (ws: ServerSocket) => sockets.push(ws), getWebSockets: () => sockets }
  const hub = new RelayHub(state as unknown as DurableObjectState, env)
  env.HUB = { idFromName: () => 'id', get: () => ({ fetch: (u: string | Request, i?: RequestInit) => hub.fetch(new Request(u, i)) }) } as unknown as DurableObjectNamespace
  const ask = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://relay.test${path}`, init), env)
  const connect = async (protocol?: string) => {
    const res = (await ask('/device', { headers: { Upgrade: 'websocket', ...(protocol ? { 'Sec-WebSocket-Protocol': protocol } : {}) } })) as UpgradeResponse
    return { res, ws: sockets[sockets.length - 1] }
  }
  const msg = (ws: ServerSocket, m: unknown) => hub.webSocketMessage(ws as unknown as WebSocket, m instanceof ArrayBuffer ? m : JSON.stringify(m))
  return { hub, env, storage, sockets, ask, connect, msg, setAlarm: (v: number | null) => (alarm = v) }
}

beforeEach(() => {
  vi.stubGlobal('WebSocketPair', class {
    0 = {}
    1 = new ServerSocket(false)
  })
  vi.stubGlobal('Response', UpgradeResponse)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('RelayHub behind the Worker', () => {
  it('runs a voice turn end to end: auth, audio to Deepgram, Slack post, webhook, and the reply back', async () => {
    const dg = Object.assign(new FakeAsr(), { accept: vi.fn() })
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(new URL(url).host)
      if (url.startsWith('https://api.deepgram.com')) return { status: 101, webSocket: dg }
      if (url.includes('auth.test')) return Response.json({ ok: true, user_id: 'UFOX' })
      if (url.includes('chat.postMessage')) return Response.json({ ok: true, ts: '1.1', channel: KID })
      return new Response('')
    })
    const h = boot()
    const { res, ws } = await h.connect('kg.v1')
    expect(res.upgrade?.headers.get('Sec-WebSocket-Protocol')).toBe('kg.v1')
    await h.msg(ws, { t: 'auth', token: DEVICE })
    await h.msg(ws, { t: 'audio.start', cid: 'cid-00000001' })
    await h.msg(ws, new ArrayBuffer(3200))
    await h.msg(ws, { t: 'audio.stop' })
    dg.result('几点放学', true, { duration: 0.1, fromFinalize: true })
    for (let i = 0; i < 20; i++) await flush()
    expect(ws.of('posted')).toEqual([{ t: 'posted', seq: 1, text: '几点放学', cid: 'cid-00000001' }])
    expect(ws.of('kid-webhook')[0].result).toBe('ok')
    expect(calls).toEqual(['api.deepgram.com', 'slack.com', 'hook.test'])
    const body = JSON.stringify({ type: 'event_callback', event_id: 'E1', event: { type: 'message', channel: KID, user: 'UKID', text: '三点半', ts: '2.2', thread_ts: '1.1' } })
    const ts = String(Math.floor(Date.now() / 1000))
    const r = await h.ask('/slack/events', { method: 'POST', body, headers: { 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': await slackSignature('sig', ts, body) } })
    expect(await r.text()).toBe('ok')
    expect(ws.of('msg')[0]).toMatchObject({ from: 'kid', text: '三点半' })
    await h.msg(ws, { t: 'history' })
    expect(ws.of('history')[0].items).toHaveLength(2)
  })

  it('works without Deepgram and a webhook', async () => {
    const h = boot({ DEEPGRAM_API_KEY: undefined, KID_WEBHOOK_URL: undefined })
    const { res, ws } = await h.connect()
    expect(res.upgrade?.headers.get('Sec-WebSocket-Protocol')).toBeNull()
    await h.msg(ws, { t: 'auth', token: DEVICE })
    await h.msg(ws, { t: 'audio.start' })
    expect(ws.of('error')[0].code).toBe('asr-not-configured')
  })

  it('pairs over HTTP, answers preflight and wrong methods, and 404s the rest', async () => {
    const h = boot()
    const start = await h.ask('/pair/start', { method: 'POST' })
    const { pairId } = (await start.json()) as { pairId: string }
    const poll = await h.ask('/pair/poll', { method: 'POST', body: JSON.stringify({ pairId }), headers: { 'CF-Connecting-IP': '1.2.3.4' } })
    expect(await poll.json()).toMatchObject({ status: 'pending' })
    expect((await h.ask('/pair/poll', { method: 'POST', body: '{bad' })).status).toBe(400)
    expect((await h.ask('/pair/poll', { method: 'POST', body: '7' })).status).toBe(400)
    expect((await h.ask('/pair/start', { method: 'OPTIONS' })).status).toBe(204)
    expect((await h.ask('/pair/start')).status).toBe(405)
    expect((await h.ask('/pair/start', { method: 'POST' })).headers.get('Access-Control-Allow-Origin')).toBe('*')
    for (const [p, m] of [['/', 'GET'], ['/health', 'POST'], ['/slack/events', 'GET']]) expect((await h.ask(p, { method: m })).status).toBe(404)
    expect((await h.ask('/health')).status).toBe(200)
    expect((await h.ask('/device')).status).toBe(426)
    h.env.HUB = { idFromName: () => 'id', get: () => ({ fetch: async () => Promise.reject(new Error('down')) }) } as unknown as DurableObjectNamespace
    expect((await h.ask('/pair/start', { method: 'POST' })).status).toBe(503)
  })

  it('the hub itself refuses other methods, paths and broken bodies', async () => {
    const { hub } = boot()
    const at = async (path: string, init?: RequestInit) => (await hub.fetch(new Request(`https://hub${path}`, init))).status
    expect(await at('/x')).toBe(404)
    expect(await at('/x', { method: 'POST' })).toBe(404)
    expect(await at('/kid-message', { method: 'POST', body: 'x' })).toBe(400)
  })

  it('a signed Slack request that is not JSON is refused, and a revoke is routed', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, user_id: 'UFOX' }))
    const h = boot()
    const signed = async (body: string) => {
      const ts = String(Math.floor(Date.now() / 1000))
      return h.ask('/slack/events', { method: 'POST', body, headers: { 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': await slackSignature('sig', ts, body) } })
    }
    expect((await signed('nope')).status).toBe(400)
    const cmd = (text: string) => JSON.stringify({ type: 'event_callback', event: { type: 'message', channel: KID, user: 'UFOX', text, ts: '1.1' } })
    expect(await (await signed(cmd('撤销配对'))).text()).toBe('ok')
    expect(await (await signed(cmd('配对 123456'))).text()).toBe('ok')
  })
})

describe('RelayHub alarms and closing', () => {
  it('history keeps 500 entries: the 501st removes the first', async () => {
    const h = boot()
    await h.storage.put({ 'meta:hseq': 500, 'h:0000000001': { seq: 1 } })
    await h.hub.fetch(new Request('https://hub/kid-message', { method: 'POST', body: JSON.stringify({ eventId: 'E', text: 'x', ts: '1.1', threadTs: null, user: null, kind: 'message' }) }))
    expect(await h.storage.get('h:0000000001')).toBeUndefined()
    expect(await h.storage.get('h:0000000501')).toMatchObject({ text: 'x' })
  })

  it('keeps the earliest alarm, closes silent sockets when it fires, and re-arms for the rest', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    const h = boot()
    const a = await h.connect()
    expect(h.storage.setAlarm).toHaveBeenLastCalledWith(1_010_100)
    vi.setSystemTime(1_005_000)
    const b = await h.connect()
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1)
    h.setAlarm(9_999_999)
    const c = await h.connect()
    expect(h.storage.setAlarm).toHaveBeenLastCalledWith(1_015_100)
    vi.setSystemTime(1_010_100)
    a.ws.send = () => {
      throw new Error('gone')
    }
    c.ws.deserializeAttachment = () => {
      throw new Error('gone')
    }
    await h.hub.alarm()
    expect(a.ws.closed).toEqual({ code: 4408, reason: 'auth timeout' })
    expect(b.ws.closed).toBeNull()
    expect(h.storage.setAlarm).toHaveBeenLastCalledWith(1_015_100)
    a.ws.readyState = 3
    vi.setSystemTime(1_015_100)
    await h.hub.alarm()
    expect(b.ws.of('error')[0].code).toBe('auth-timeout')
    b.ws.readyState = 3
    const armed = h.storage.setAlarm.mock.calls.length
    await h.hub.alarm()
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(armed)
  })

  it('the turn stops when the last signed-in socket closes or fails, and goes on while another is open', async () => {
    const dg = Object.assign(new FakeAsr(), { accept() {} })
    vi.stubGlobal('fetch', async () => ({ status: 101, webSocket: dg }))
    const h = boot()
    const { ws: one } = await h.connect()
    const { ws: two } = await h.connect()
    for (const ws of [one, two]) await h.msg(ws, { t: 'auth', token: DEVICE })
    await h.msg(one, { t: 'audio.start' })
    await h.hub.webSocketClose(two as unknown as WebSocket, 1000, 'bye')
    two.readyState = 3
    expect(dg.closedWith).toBeNull()
    await h.hub.webSocketError(one as unknown as WebSocket)
    expect(dg.closedWith).toBe(1000)
  })
})
