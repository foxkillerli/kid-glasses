import { afterEach, describe, expect, it, vi } from 'vitest'
import { AsrTurn, realTimers, type AsrLimits, type AsrOutcome, type AsrSocket } from '../src/asr-turn'
import { CLOSE_STREAM, DeepgramUpgradeError, buildListenUrl, connectDeepgram, parseDeepgramEvent } from '../src/deepgram'
import { sweepUnauthed } from '../src/device-auth'
import { configStatus, type Env } from '../src/env'
import { DISABLED_FAST_LANE, fastLaneFor } from '../src/fast-lane'
import { CIDS_KEY, HubCore, RECONCILE_SETTLE_MS, THREAD_PREFIX, VOICE_PENDING_KEY, type DeviceSocket, type HubDeps } from '../src/hub-core'
import { KidWebhookClient } from '../src/kid-webhook'
import { errorName } from '../src/log'
import { DEVICES_KEY, PENDING_KEY, Pairing } from '../src/pairing'
import { parseClientMessage } from '../src/protocol'
import { fromSlack } from '../src/sanitize'
import { KidDmClient, SlackApiError, SlackConfigError } from '../src/slack-client'
import { routeSlackEvent, type KidMessage } from '../src/slack-events'
import { FakeAsr, FakeDevice, FakeStorage, FakeTimers, flush } from './fakes'

const KID = 'D0123ABCDEF'
const TOKEN = ['xoxp', 'fake', 'token'].join('-')

afterEach(() => vi.unstubAllGlobals())

describe('AsrTurn edges', () => {
  const frame = (ms: number) => new Uint8Array(ms * 32).fill(1)
  function turn(connect: () => Promise<AsrSocket>, limits?: Partial<AsrLimits>) {
    const timers = new FakeTimers()
    const outcomes: AsrOutcome[] = []
    const logs: string[] = []
    const t = new AsrTurn({ connector: { connect }, lang: 'auto', timers, now: () => timers.now, limits, log: m => logs.push(m), onPartial: () => {}, onDone: o => outcomes.push(o) })
    return { t, timers, outcomes, logs }
  }

  it('takes an ArrayBuffer, skips empty frames, and a second stop or cancel changes nothing', async () => {
    const dg = new FakeAsr()
    const { t, outcomes, logs } = turn(async () => dg)
    await t.start()
    t.push(new ArrayBuffer(64))
    t.push(new Uint8Array(0))
    expect(dg.audio()).toHaveLength(1)
    t.stop('a')
    t.stop('b')
    expect(logs.filter(l => l.startsWith('asr stop'))).toHaveLength(1)
    t.cancel('x')
    t.cancel('y')
    t.stop('c')
    expect(outcomes).toEqual([{ ok: false, code: null }])
  })

  it('a connector that throws at once is retried like a failed connect', async () => {
    const { t, timers, outcomes } = turn(() => {
      throw new Error('sync')
    })
    await t.start()
    for (let i = 0; i < 3; i++) {
      timers.advance(300)
      await flush()
    }
    expect(outcomes).toEqual([expect.objectContaining({ code: 'asr-connect-failed' })])
  })

  it('a connect that succeeds or fails after its timeout is closed or ignored', async () => {
    const waits: Array<{ ok: (s: AsrSocket) => void; no: (e: Error) => void }> = []
    const { t, timers, outcomes } = turn(() => new Promise((ok, no) => waits.push({ ok, no })), { noAudioMs: 60_000 })
    const started = t.start()
    timers.advance(5_000)
    await started
    timers.advance(300)
    const late = new FakeAsr()
    waits[0].ok(late)
    await flush()
    expect(late.closedWith).toBe(1000)
    timers.advance(5_000)
    waits[1].no(new Error('late'))
    await flush()
    expect(outcomes).toEqual([])
  })

  it('a 400 on the fallback URL is retried and logged as fallback=1', async () => {
    const { t, logs, timers } = turn(async () => Promise.reject(new DeepgramUpgradeError(400)))
    await t.start()
    timers.advance(300)
    await flush()
    expect(logs).toContain('asr connect failed status=400 err=DeepgramUpgradeError fallback=1')
  })

  it('a close without a code is a drop, and an error after the close is ignored', async () => {
    const a = new FakeAsr()
    const { t, logs } = turn(async () => a)
    await t.start()
    a.emit('close', {})
    a.emit('error', {})
    expect(logs.filter(l => l.startsWith('asr retry'))).toEqual(['asr retry n=1 reason=close close=none'])
  })

  it('too much audio before the first connect is reported as a connect failure', async () => {
    let open = (_s: AsrSocket) => {}
    const { t, outcomes } = turn(() => new Promise(r => (open = r)), { retryBufferMs: 100 })
    const started = t.start()
    for (let i = 0; i < 5; i++) t.push(frame(100))
    open(new FakeAsr())
    await started
    expect(outcomes).toEqual([expect.objectContaining({ code: 'asr-connect-failed' })])
  })

  class Flaky extends FakeAsr {
    constructor(private readonly failOn: (d: unknown) => boolean) {
      super()
    }
    send(d: string | ArrayBuffer | ArrayBufferView) {
      if (this.failOn(d)) throw new Error('broken pipe')
      super.send(d)
    }
    close(): void {
      throw new Error('already closed')
    }
  }

  it('a socket that breaks while sending audio, replaying, or finalizing is replaced and the turn still completes', async () => {
    const good = new FakeAsr()
    const audioFails = (d: unknown) => typeof d !== 'string'
    const queue: AsrSocket[] = [new Flaky(audioFails), new Flaky(audioFails), good]
    const { t, timers, outcomes } = turn(async () => queue.shift() as AsrSocket)
    await t.start()
    t.push(frame(100))
    t.push(frame(100))
    for (let i = 0; i < 2; i++) {
      timers.advance(300)
      await flush()
    }
    expect(good.audio()).toHaveLength(2)
    t.stop('device')
    good.result('好', true, { duration: 0.2, fromFinalize: true })
    expect(outcomes).toEqual([{ ok: true, text: '好', reason: 'finalize' }])

    const q2: AsrSocket[] = [new Flaky(d => typeof d === 'string'), new FakeAsr()]
    const f = turn(async () => q2.shift() as AsrSocket)
    await f.t.start()
    f.t.push(frame(100))
    f.t.stop('device')
    expect(f.logs).toContain('asr send failed Error')
    f.timers.advance(5_000)
    expect(f.outcomes).toEqual([{ ok: true, text: '', reason: 'timeout' }])
  })

  it('a KeepAlive that breaks the last allowed socket ends the turn and stops the clock', async () => {
    const { t, timers, outcomes } = turn(async () => new Flaky(d => d !== CLOSE_STREAM || true), { maxReconnects: 0 })
    await t.start()
    timers.advance(3_000)
    expect(outcomes).toEqual([expect.objectContaining({ code: 'asr-interrupted' })])
    expect(timers.pending).toBe(0)
  })

  it('cancelling a socket that cannot send or close does not throw', async () => {
    const { t, outcomes } = turn(async () => new Flaky(() => true))
    await t.start()
    t.cancel('x')
    expect(outcomes).toEqual([{ ok: false, code: null }])
  })

  it('realTimers sets and clears', async () => {
    const fn = vi.fn()
    realTimers.clear(realTimers.set(fn, 1))
    await new Promise(r => {
      realTimers.set(() => r(null), 5)
    })
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('small modules', () => {
  it('Deepgram: defaults, error and odd messages, and the upgrade', async () => {
    expect(buildListenUrl()).toContain('model=nova-3&language=multi')
    expect(parseDeepgramEvent('1')).toBeNull()
    expect(parseDeepgramEvent('{"type":"Error"}')).toEqual({ kind: 'error' })
    const ws = { accept: vi.fn() }
    const f = vi.fn(async (_u: string, _i: RequestInit) => ({ status: 101, webSocket: ws }))
    vi.stubGlobal('fetch', f)
    expect(await connectDeepgram('https://dg.test', 'key')).toBe(ws)
    expect(ws.accept).toHaveBeenCalled()
    expect(f.mock.calls[0][1].headers).toEqual({ Upgrade: 'websocket', Authorization: 'Token key' })
    vi.stubGlobal('fetch', async () => ({ status: 402, webSocket: null }))
    await expect(connectDeepgram('https://dg.test', 'key')).rejects.toMatchObject({ status: 402 })
  })

  it('fast lane, config, error names and the sweep default', async () => {
    expect(await DISABLED_FAST_LANE.answer('q')).toBeNull()
    const e = { FAST_LANE_ENABLED: 'true', FAST_LLM_KEY: 'k' } as Env
    expect(await fastLaneFor(e).answer('q')).toBeNull()
    expect(configStatus(e).fastLane).toBe(true)
    expect(configStatus({ FAST_LANE_ENABLED: 'true' } as Env).fastLane).toBe(false)
    expect(errorName('text')).toBe('string')
    const broken = { send() {}, deserializeAttachment: () => { throw new Error('gone') } }
    expect(sweepUnauthed([broken], 1)).toEqual({ expired: [], nextAlarmAt: null })
  })

  it('the webhook client uses fetch and a real pause by default', async () => {
    const f = vi.fn().mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(new Response('', { status: 200 }))
    vi.stubGlobal('fetch', f)
    const c = new KidWebhookClient('https://hook.test', 's', { retryDelayMs: 1 })
    expect(await c.notify({ v: 1, source: 'kid-glasses', session: 's', channel: KID, thread_ts: '1', message_ts: '1', text: 't', at: 1 })).toEqual({ ok: true, status: 200, attempts: 2 })
  })

  it('fromSlack names channels and groups, with a fallback when the name is missing', () => {
    expect(fromSlack('<#C0123|general> <#C0123|> <!subteam^S01|@team> <!subteam^S01>')).toBe('#general #channel @team @group')
  })

  it.each([
    ['1', 'not-object'],
    ['{"t":"auth"}', 'bad-token'],
    ['{"t":"hello","lastSeq":-1}', 'bad-lastSeq'],
    ['{"t":"audio.start","cid":"x"}', 'bad-cid'],
    [JSON.stringify({ t: 'say', text: 'x'.repeat(3001) }), 'text-too-long'],
    ['{"t":"history","before":"x"}', 'bad-before'],
    ['{"t":"history","limit":1.5}', 'bad-limit'],
    ['{"t":"nope"}', 'unknown-type'],
  ])('refuses %s', (raw, error) => {
    expect(parseClientMessage(raw)).toEqual({ ok: false, error })
  })
})

describe('routeSlackEvent edges', () => {
  const FOX = 'UFOX12345'
  const ev = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'event_callback', event_id: 'Ev1', authorizations: [{ user_id: FOX, is_bot: false }], event: { type: 'message', channel: KID, channel_type: 'im', ...event }, ...extra })

  it.each(['`配对 123456`', '```配对 123456```', '*配对 123456*', '配对：123456', '配对 123456。', 'pair 123456', '`Pair: 123456`', '\u200b配对 123456\ufeff'])('accepts the pairing command as people paste it: %s', text => {
    expect(routeSlackEvent(ev({ user: FOX, text, ts: '1.1' }), KID)).toMatchObject({ kind: 'pair-confirm', code: '123456' })
  })

  it('accepts a pasted revoke, and still refuses text around the command', () => {
    for (const text of ['`撤销配对`', 'unpair', 'Unpair.']) expect(routeSlackEvent(ev({ user: FOX, text, ts: '1.1' }), KID)).toMatchObject({ kind: 'pair-revoke' })
    for (const text of ['please pair 123456', 'repair 123456', 'unpair 123456', '请配对 123456', '配对 123456 谢谢', '配对 1234567', '不要撤销配对']) expect(routeSlackEvent(ev({ user: FOX, text, ts: '1.1' }), KID)).toEqual({ kind: 'ignore', reason: 'own-message' })
  })

  it.each([
    [ev({ text: '配对 123456', ts: '1.1' }), 'pair-no-user'],
    [ev({ user: FOX, text: '配对 123456' }), 'pair-no-ts'],
    [ev({ user: FOX, text: '配对 123456', ts: 'abc' }), 'pair-no-ts'],
    [{ type: 'app_rate_limited' }, 'type:app_rate_limited'],
    [{ type: 'event_callback' }, 'event:undefined'],
    [ev({ channel_type: 'mpim', text: 'x' }), 'not-im'],
    [ev({ user: 'UKID', text: 'hi' }), 'no-ts'],
    [ev({ user: 'UKID', attachments: [{}], ts: '1.1' }), 'empty'],
  ])('ignores %j', (body, reason) => {
    expect(routeSlackEvent(body, KID)).toEqual({ kind: 'ignore', reason })
  })

  it('builds an event id when Slack sends none, reads a file message without files, and skips bot authorizations', () => {
    const r = (event: Record<string, unknown>) => routeSlackEvent(ev({ user: 'UKID', ts: '1.1', ...event }, { event_id: undefined, authorizations: [null, { user_id: 'UKID', is_bot: true }] }), KID)
    expect(r({ text: 'hi' })).toMatchObject({ message: { eventId: 'message:1.1:' } })
    expect(r({ text: 'hi', event_ts: '2.2' })).toMatchObject({ message: { eventId: 'message:1.1:2.2' } })
    expect(r({ subtype: 'file_share' })).toMatchObject({ message: { text: '[文件/File]' } })
  })
})

describe('KidDmClient edges', () => {
  const reply = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init)
  const client = (...replies: Response[]) => new KidDmClient(TOKEN, KID, async () => replies.shift() as Response)

  it('uses fetch by default, and fills in a missing channel', async () => {
    vi.stubGlobal('fetch', async () => reply({ ok: true, ts: '1.1' }))
    expect(await new KidDmClient(TOKEN, KID).postToKid('x', null)).toEqual({ ts: '1.1', channel: KID })
  })

  it('maps rate limits without a delay, empty bodies and bare failures', async () => {
    await expect(client(new Response('', { status: 429 })).postToKid('x', null)).rejects.toMatchObject({ code: 'ratelimited', retryAfterSeconds: 1 })
    await expect(client(reply(null)).postToKid('x', null)).rejects.toMatchObject({ code: 'http_200' })
    expect(await client(reply(null)).selfUserId()).toBeNull()
  })

  it('findOwnPost needs a channel, a user token and its own id', async () => {
    await expect(new KidDmClient(TOKEN, undefined).findOwnPost('x', null, 0)).rejects.toBeInstanceOf(SlackConfigError)
    await expect(new KidDmClient('xoxb-1', KID).findOwnPost('x', null, 0)).rejects.toBeInstanceOf(SlackConfigError)
    await expect(client(reply({ ok: false })).findOwnPost('x', null, 0)).rejects.toMatchObject({ code: 'self_unknown' })
  })

  it('findOwnPost reports rate limits, refusals, and server errors after one retry', async () => {
    const self = () => reply({ ok: true, user_id: 'UFOX' })
    const find = (...r: Response[]) => client(self(), ...r).findOwnPost('x', null, 0)
    await expect(find(new Response('', { status: 429 }))).rejects.toMatchObject({ code: 'ratelimited', retryAfterSeconds: 1 })
    await expect(find(reply(null))).rejects.toMatchObject({ code: 'http_200' })
    await expect(find(reply({ ok: false, error: 'missing_scope' }))).rejects.toMatchObject({ code: 'missing_scope' })
    await expect(find(reply({}, { status: 502 }), reply({}, { status: 502 }))).rejects.toMatchObject({ code: 'http_502' })
    expect(await find(reply({ ok: true }))).toBeNull()
  })
})

describe('Pairing edges', () => {
  function setup(bytes?: (n: number) => Uint8Array) {
    let now = 1_000_000
    const storage = new FakeStorage()
    return { p: new Pairing({ storage, now: () => now, randomBytes: bytes }), storage, advance: (ms: number) => (now += ms) }
  }
  const meta = (eventId: string, atMs = 1_000_000) => ({ eventId, atMs })

  it('draws again on a biased value and on a code already in use', async () => {
    const queue = [[255, 255, 255, 255], [0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 2]]
    const { p } = setup(n => (n === 4 ? Uint8Array.from(queue.shift() as number[]) : new Uint8Array(n)))
    const a = await p.start('a')
    const b = await p.start('b')
    expect([a.ok && a.code, b.ok && b.code]).toEqual(['000001', '000002'])
  })

  it('a storage failure is reported once and the next request still works', async () => {
    const { p, storage } = setup()
    const put = storage.put
    storage.put = async () => Promise.reject(new Error('disk'))
    await expect(p.start('a')).rejects.toThrow('disk')
    storage.put = put
    expect((await p.start('a')).ok).toBe(true)
  })

  it('old rate-limit counters are dropped once there are over 1000 clients', async () => {
    const { p, advance } = setup()
    for (let i = 0; i < 1000; i++) await p.poll('x', `old${i}`)
    advance(61_000)
    await p.poll('x', 'new1')
    expect((p as unknown as { hits: Map<string, number[]> }).hits.size).toBe(1)
    for (let i = 0; i < 1001; i++) await p.poll('x', `n${i}`)
    expect((p as unknown as { hits: Map<string, number[]> }).hits.size).toBe(1002)
  })

  it('wrong codes are counted from zero again after the window, and a poll finds the right pairing among several', async () => {
    const { p, advance } = setup()
    await p.confirm('000000', meta('e1'))
    advance(11 * 60_000)
    expect(await p.confirm('000000', meta('e2'))).toEqual({ ok: false, reason: 'no-match' })
    const a = await p.start('a')
    const b = await p.start('b')
    expect(b.ok && (await p.poll(b.pairId, 'b')).status).toBe('pending')
    expect(a.ok && (await p.poll(a.pairId, 'a')).status).toBe('pending')
  })

  it('handles records written before confirmedAtMs existed, and revoke with nothing stored', async () => {
    const { p, storage } = setup()
    expect(await p.verify('kgd_x')).toBeNull()
    expect(await p.revokeAll(meta('r0'))).toEqual({ ok: true, revoked: [] })
    const base = { code: '111111', createdAt: 1_000_000, expiresAt: 2_000_000, client: 'c' }
    await storage.put(PENDING_KEY, [{ ...base, pairId: 'f'.repeat(32), confirmed: true }])
    expect((await p.poll('f'.repeat(32), 'c')).status).toBe('paired')
    await storage.put(DEVICES_KEY, [{ id: 'old', hash: 'h', createdAt: 5 }])
    await storage.put(PENDING_KEY, [
      { ...base, pairId: 'a', createdAt: 5, confirmed: false },
      { ...base, pairId: 'b', createdAt: 50, confirmed: false },
      { ...base, pairId: 'c', createdAt: 50, confirmed: true },
      { ...base, pairId: 'd', createdAt: 50, confirmed: true, confirmedAtMs: 60 },
    ])
    expect(await p.revokeAll(meta('r1', 10))).toEqual({ ok: true, revoked: ['old'] })
    expect((await storage.get<Array<{ pairId: string }>>(PENDING_KEY))?.map(x => x.pairId)).toEqual(['b', 'd'])
  })
})

describe('HubCore edges', () => {
  function setup(over: Partial<HubDeps> = {}) {
    let now = 1_000_000
    let n = 0
    const storage = new FakeStorage()
    const device = new FakeDevice()
    const posts: Array<{ text: string; threadTs: string | null }> = []
    const deps: HubDeps = {
      storage,
      sockets: () => [device],
      slack: { selfUserId: async () => 'UFOX', postToKid: async (text, threadTs) => (posts.push({ text, threadTs }), { ts: `1.${++n}`, channel: KID }) },
      asr: null,
      timers: new FakeTimers(),
      fastLane: DISABLED_FAST_LANE,
      now: () => now,
      ...over,
    }
    const core = new HubCore(deps)
    const send = (m: unknown, ws: DeviceSocket = device) => core.onDeviceMessage(ws, typeof m === 'string' ? m : JSON.stringify(m))
    return { core, storage, device, posts, send, advance: (ms: number) => (now += ms) }
  }
  const kid = (id: string, over: Partial<KidMessage> = {}): KidMessage => ({ eventId: id, channel: KID, user: 'UKID', botId: null, text: id, ts: id, threadTs: null, kind: 'message', verifiedKid: false, ...over })

  it('a socket whose attachment cannot be read counts as signed out; one that cannot be written or closed does not break the hub', async () => {
    const logs: string[] = []
    const { core, send } = setup({ log: m => logs.push(m), deviceToken: 'd'.repeat(40) })
    const dead: DeviceSocket = {
      send: () => {
        throw new Error('gone')
      },
      close: () => {
        throw new Error('gone')
      },
      serializeAttachment() {},
      deserializeAttachment: () => {
        throw new Error('gone')
      },
    }
    await send({ t: 'ping' }, dead)
    await core.onDeviceMessage(dead, new Uint8Array(2))
    expect(logs).toContain('send failed Error')
  })

  it('auth again is acknowledged, hello without lastSeq replays nothing, history has defaults', async () => {
    const { device, send, core } = setup()
    await core.onKidMessage(kid('a'))
    await send({ t: 'auth', token: 'x' })
    await send({ t: 'hello' })
    await send({ t: 'history' })
    expect(device.of('auth.ok')).toHaveLength(1)
    expect(device.of('replay.done')).toHaveLength(0)
    expect(device.of('history')[0].items).toHaveLength(1)
  })

  it('replay stops when the history is shorter than the counter, and leaves out what arrives meanwhile', async () => {
    const { device, send, core, storage } = setup()
    await storage.put('meta:hseq', 5)
    await send({ t: 'hello', lastSeq: 0 })
    expect(device.of('replay.done')).toEqual([{ t: 'replay.done', upTo: 5 }])
    await core.onKidMessage(kid('a'))
    const last = core.history.lastSeq.bind(core.history)
    core.history.lastSeq = async () => (await last()) - 1
    await core.onKidMessage(kid('b'))
    const before = device.of('msg').length
    await send({ t: 'hello', lastSeq: 5 })
    expect(device.of('msg').slice(before).map(m => m.text)).toEqual(['a'])
  })

  it('invisible text is refused with and without a cid', async () => {
    const { device, core, posts } = setup()
    await core.sayFromGlasses('\u200b')
    await core.sayFromGlasses('\u200b', 'cid-00000001')
    expect(posts).toEqual([])
    expect(device.of('error').map(e => [e.code, e.cid])).toEqual([['empty-text', undefined], ['empty-text', 'cid-00000001']])
  })

  it('a storage failure while posting rejects that post only', async () => {
    const { core, storage, posts } = setup()
    storage.failNextPutAll = true
    await expect(core.sayFromGlasses('a')).rejects.toThrow('storage write failed')
    expect(await core.sayFromGlasses('b')).not.toBeNull()
    expect(posts).toHaveLength(2)
  })

  it('a reply in a thread the hub did not open goes to the active session', async () => {
    const { core } = setup()
    const mine = await core.sayFromGlasses('a')
    const item = await core.onKidMessage(kid('r', { threadTs: '9.9' }))
    expect(item?.session).toBe(mine?.session)
  })

  it('cid records without a state count as posted; pending voice without a thread posts at top level of its session', async () => {
    const { core, storage, device, posts } = setup()
    await storage.put(CIDS_KEY, [{ cid: 'cid-00000001', seq: 7, at: 1_000_000 }])
    await core.sayFromGlasses('a', 'cid-00000001')
    expect(posts).toEqual([])
    expect(device.of('posted')).toEqual([{ t: 'posted', seq: 7, text: '', cid: 'cid-00000001', dup: true }])
    await storage.put(VOICE_PENDING_KEY, [{ cid: 'cid-00000002', text: 'v', at: 1_000_000, session: 'sold' }])
    const item = await core.sayFromGlasses('v', 'cid-00000002')
    expect(item?.session).toBe('sold')
    expect(await storage.get(`${THREAD_PREFIX}1.1`)).toBe('sold')
  })

  it('reconcile looks through several pages of history; a second failure of the same turn is offered once', async () => {
    const seen: Array<Set<string>> = []
    let fail = false
    let n = 0
    const slack = {
      selfUserId: async () => 'UFOX',
      postToKid: async () => {
        if (fail) throw new SlackApiError('internal_error')
        return { ts: `2.${++n}`, channel: KID }
      },
      findOwnPost: async (_t: string, _th: string | null, _s: number, ex?: Set<string>) => (seen.push(ex as Set<string>), null),
    }
    const asr = new FakeAsr()
    const { core, device, send, advance } = setup({ slack, asr: { connect: async () => asr } })
    for (let i = 0; i < 60; i++) await core.sayFromGlasses(`m${i}`)
    await core.onKidMessage(kid('k'))
    fail = true
    await send({ t: 'audio.start', cid: 'cid-voice-01' })
    await core.onDeviceMessage(device, new Uint8Array(3200))
    await send({ t: 'audio.stop' })
    asr.result('说的话', true, { duration: 0.1, fromFinalize: true })
    await core.turnsSettled
    advance(RECONCILE_SETTLE_MS)
    await core.sayFromGlasses('说的话', 'cid-voice-01')
    expect(seen[0].size).toBe(60)
    expect(device.of('turn.pending')).toHaveLength(1)
  })

  it('a turn with no words says asr-empty; a post that crashes does not stop the next turn', async () => {
    const asrs: FakeAsr[] = []
    const { core, storage, device, send, posts } = setup({ asr: { connect: async () => (asrs.push(new FakeAsr()), asrs[asrs.length - 1]) } })
    const speak = async (text: string, cid?: string) => {
      await send({ t: 'audio.start', ...(cid ? { cid } : {}) })
      await core.onDeviceMessage(device, new Uint8Array(3200))
      await send({ t: 'audio.stop' })
      asrs[asrs.length - 1].result(text, true, { duration: 0.1, fromFinalize: true })
      await core.turnsSettled
    }
    await speak('')
    expect(device.of('error')).toEqual([{ t: 'error', code: 'asr-empty', message: 'no speech recognised; nothing was sent' }])
    storage.failNextPutAll = true
    await speak('一')
    await speak('二')
    expect(posts.map(p => p.text)).toEqual(['〔眼镜〕一', '〔眼镜〕二'])
  })

  it('a busy microphone is reported with and without a cid, using real timers by default', async () => {
    const { core, device, send } = setup({ timers: undefined, asr: { connect: async () => new FakeAsr() } })
    await send({ t: 'audio.start' })
    await send({ t: 'audio.start' })
    await send({ t: 'audio.start', cid: 'cid-00000001' })
    expect(device.of('error').map(e => [e.code, e.cid])).toEqual([['asr-busy', undefined], ['asr-busy', 'cid-00000001']])
    core.cancelAsr('test')
  })

  it('an enabled fast lane with no answer adds nothing', async () => {
    const { core, device } = setup({ fastLane: { enabled: true, answer: async () => null } })
    await core.sayFromGlasses('a')
    expect(device.of('msg')).toEqual([])
  })

  it('pairing requests: no pairing store, unknown paths and malformed commands', async () => {
    expect(await setup().core.pairRequest('/pair/start', null, 'c')).toBeNull()
    const storage = new FakeStorage()
    const { core } = setup({ storage, pairing: new Pairing({ storage, now: () => 1_000_000 }) })
    expect(await core.pairRequest('/nope', null, 'c')).toBeNull()
    for (const b of [null, { user: 1 }, { user: 'UFOX', eventId: 'e' }, { user: 'UFOX', eventId: 'e', atMs: Infinity }, { user: 'UFOX', eventId: 'e', atMs: 1 }, { user: 'UFOX', eventId: 'e', atMs: 1, code: 'x' }]) {
      expect(await core.pairRequest('/pair-confirm', b, '')).toEqual({ status: 200, body: { ok: false } })
    }
    expect(await core.pairRequest('/pair-revoke', { user: 'UFOX', eventId: 'r', atMs: 1 }, '')).toMatchObject({ body: { ok: true } })
    expect(await core.pairRequest('/pair-revoke', { user: 'UFOX', eventId: 'r', atMs: 1 }, '')).toMatchObject({ body: { ok: false, reason: 'duplicate-event' } })
    for (let i = 0; i < 60; i++) await core.pairRequest('/pair/poll', { pairId: 'f'.repeat(32) }, 'c')
    expect((await core.pairRequest('/pair/poll', { pairId: 'f'.repeat(32) }, 'c'))?.status).toBe(429)
  })

  it('revoking skips a socket that cannot be read', async () => {
    const storage = new FakeStorage()
    const paired = new FakeDevice()
    paired.serializeAttachment({ authed: true, connectedAt: 0, deviceId: 'dev' })
    const broken = { ...paired, deserializeAttachment: () => { throw new Error('gone') } } as unknown as DeviceSocket
    await storage.put(DEVICES_KEY, [{ id: 'dev', hash: 'h', createdAt: 1 }])
    const { core } = setup({ storage, sockets: () => [broken, paired], pairing: new Pairing({ storage, now: () => 1_000_000 }) })
    await core.pairRequest('/pair-revoke', { user: 'UFOX', eventId: 'r', atMs: 10 }, '')
    expect(paired.closed).toEqual({ code: 4401, reason: 'revoked' })
  })
})
